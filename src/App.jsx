import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Broom, Gear, Palette } from "@phosphor-icons/react";
import { WardrobeImportFlow } from "./import-flow.jsx";
import { api } from "./api.js";
import { buildOutfitIndex } from "../shared/outfit-index.mjs";
import { ColorProfileModal, SEASONS, itemMatchesPalette } from "./color-profile.jsx";
import { Mirror } from "./mirror.jsx";
import { Inspo } from "./inspo.jsx";
import { Overview } from "./overview.jsx";
import { GalleryItem, ItemViewer } from "./item-editor.jsx";
import { WARDROBE_TYPES as TYPES, TYPE_MAP } from "./categories.js";
import { PageShell } from "./components/PageShell.jsx";
import { HotCards } from "./components/HotCards.jsx";
import { DeclutterPanel } from "./declutter.jsx";
import "./components/hot-cards.css";
import { PageStatus } from "./components/PageStatus.jsx";
import { useTypeFilteredItems } from "./hooks/useTypeFilteredItems.js";
import { BottomNav } from "./components/BottomNav.jsx";
import { MobileCompactBar, MobileHeadRow, useMobileHeaderScroll } from "./components/MobileHeader.jsx";
import { useChromeScroll } from "./hooks/useChromeScroll.js";
import "./components/mobile-chrome.css";
import { Onboarding, RESUME_KEY as ONBOARDING_RESUME_KEY, SWITCHED_KEY as PROVIDER_SWITCHED_KEY } from "./onboarding.jsx";
import { resolveOutfitPieces } from "../shared/wardrobe-model.mjs";
import { ensureBrowserStateReady, refreshBrowserState, updateBrowserState, useBrowserState } from "./browser-state.js";
import { SettingsModal } from "./settings-modal.jsx";
import { R2_SETTINGS_RESUME_KEY } from "./cloudflare-r2-storage.js";

const EMPTY_OUTFIT_INDEX = { outfits: {}, byItem: {} };
const VIEW_TITLES = {
  wardrobe: "Wardrobe",
  overview: "Overview",
  inspo: "Inspo",
};

// A developer setting, findable but quiet: a small dot on the gear button and
// the AI tab reporting the current Gemini mode, nothing more. The actual switch
// lives in the AI tab of Settings — see AiModeToggle in onboarding.jsx.
function AiModeBadge({ setup }) {
  if (!setup || setup.provider !== "gemini") return null;
  const missingKey = setup.mode === "test" ? !setup.hasTestKey : !setup.hasProdKey;
  return (
    <span
      className={`setup-trigger__badge${missingKey ? " is-warning" : ""}`}
      aria-hidden="true"
      title={`Gemini: ${setup.mode === "prod" ? "Prod" : "Test"}${missingKey ? " (key missing)" : ""}`}
    >
      {setup.mode === "prod" ? "P" : "T"}
    </span>
  );
}

export function App() {
  const [view, setView] = useState("wardrobe");
  const { barRef, largeRef } = useMobileHeaderScroll(VIEW_TITLES[view] || "Wardrobe");
  // Mobile chrome: the bottom nav contracts and the relocated action row hides
  // as you scroll. Both are no-ops above 860px, where CSS leaves the desktop
  // top bar alone and the nav is not rendered at all.
  const bottomNavRef = useRef(null);
  const topActionsRef = useRef(null);
  useChromeScroll(bottomNavRef, topActionsRef);
  const [items, setItems] = useState([]);
  const [overviewSelectionCount, setOverviewSelectionCount] = useState(0);
  const [activeType, setActiveType] = useState("all");
  const [selectedId, setSelectedId] = useState(null);
  // The card the viewer should grow out of. The element itself, not its
  // coordinates — opening the viewer reflows the page behind it, so the rect is
  // read later, once that has settled. See useExpandOrigin.
  const [openedFrom, setOpenedFrom] = useState(null);
  // Which variant the card was showing when it was tapped, so a peeked variant
  // is the one the sheet opens on. Null means "whatever the item's default is".
  const [openedVariantId, setOpenedVariantId] = useState(null);
  // Stable, so memo(GalleryItem) can skip every card whose `selected` did not change.
  const openItem = useCallback((id, element, variantId = null) => {
    setOpenedFrom(element);
    setOpenedVariantId(variantId);
    setSelectedId(id);
  }, []);
  const [loading, setLoading] = useState(true);
  const [loadedArchiveGeneration, setLoadedArchiveGeneration] = useState(null);
  const [error, setError] = useState("");
  const [colorProfile, setColorProfile] = useState(null);
  const browserStateSnapshot = useBrowserState();
  const browserState = browserStateSnapshot.state;
  const [showColorQuiz, setShowColorQuiz] = useState(false);
  const [onlyMatches, setOnlyMatches] = useState(false);
  const [aiSetup, setAiSetup] = useState(null);
  const [showOnboarding, setShowOnboarding] = useState(false);
  // Which Settings tab is open ("ai" | "archive" | "local"), or null when Settings is closed.
  const [settingsTab, setSettingsTab] = useState(null);
  // `{ provider, action }` for Settings › Cloud backup, from a link or a shortcut.
  const [archiveRequest, setArchiveRequest] = useState(null);
  const [settingsReturnToWizard, setSettingsReturnToWizard] = useState(false);
  const [archiveMaintenanceActive, setArchiveMaintenanceActive] = useState(false);
  const [showInspoImporter, setShowInspoImporter] = useState(false);
  // Which Overview section is showing. Session state only, never persisted;
  // reset to Outfits whenever you leave Overview, so it always opens there.
  const [overviewSection, setOverviewSection] = useState("outfits");
  // Which saved outfits use each piece. Lives here rather than in the Outfits
  // section because the wardrobe grid is the surface that asks the question,
  // and that view must not have to mount Overview › Outfits (or wait on the
  // full outfit list) to answer it. Refetched on every return to the wardrobe
  // so an outfit built in the meantime is reflected.
  const [outfitIndex, setOutfitIndex] = useState(EMPTY_OUTFIT_INDEX);
  const [openOutfitId, setOpenOutfitId] = useState(null);
  // Pieces triaged out of the wardrobe. Held apart from `items` so that every
  // existing consumer of `items` keeps meaning "the wardrobe you dress from"
  // without a single call site having to learn about status.
  const [retiredItems, setRetiredItems] = useState([]);
  const [wear, setWear] = useState(null);
  const [showDeclutter, setShowDeclutter] = useState(false);
  const observedArchiveGeneration = useRef(null);
  const initialArchiveLoadStarted = useRef(false);
  const currentArchiveGeneration = useRef(browserState?.archiveGeneration ?? 0);
  currentArchiveGeneration.current = browserState?.archiveGeneration ?? 0;
  const archiveReady = browserStateSnapshot.status === "ready" && !loading && !archiveMaintenanceActive
    && loadedArchiveGeneration === (browserState?.archiveGeneration ?? 0);

  useEffect(() => {
    if (view !== "overview") {
      setOverviewSelectionCount(0);
      setOverviewSection("outfits");
    }
  }, [view, browserState?.archiveGeneration]);

  useEffect(() => {
    if (view !== "wardrobe") return undefined;
    let cancelled = false;
    // Silent on failure: the count is an enrichment, and a piece with no
    // outfits looks exactly like a piece whose index didn't load — neither is
    // an error worth putting in front of someone.
    const generation = currentArchiveGeneration.current;
    api("/api/outfits/index")
      .then((payload) => { if (!cancelled && generation === currentArchiveGeneration.current) setOutfitIndex(buildOutfitIndex(payload.outfits)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [view, browserState?.archiveGeneration]);

  // Refetched whenever it is missing — on mount, on returning to the wardrobe,
  // and after a triage decision nulls it. Silent on failure: the hot card simply
  // does not appear, which is the same thing the user sees when there is nothing
  // to say, and neither is an error worth interrupting them for.
  const refreshWear = useCallback(() => {
    const generation = currentArchiveGeneration.current;
    return api("/api/preferences/wear")
      .then((profile) => { if (generation === currentArchiveGeneration.current) setWear(profile); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (wear || view !== "wardrobe") return undefined;
    refreshWear();
    return undefined;
  }, [wear, view, refreshWear]);

  useEffect(() => {
    fetch("/api/import/config", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null)
      .then(setAiSetup)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const acceptedResults = new Set([
      "connected", "oauth_state_invalid", "oauth_denied", "oauth_code_missing", "oauth_scope_insufficient",
      "oauth_refresh_missing", "configuration_incomplete", "configuration_invalid", "private_state_invalid",
      "target_changed", "reconnect_required", "google_unavailable", "google_permission_denied", "folder_access_denied",
    ]);
    const url = new URL(window.location.href);
    const result = url.searchParams.get("googleDrive");
    if (!acceptedResults.has(result)) return;
    url.searchParams.delete("googleDrive");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    setShowOnboarding(false);
    setSettingsReturnToWizard(false);
    setSettingsTab("archive");
  }, []);

  // The desktop control panel opens the main window on Settings › Cloud
  // backup › R2 with `?settings=archive&provider=r2` (consumed like googleDrive).
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("settings") !== "archive") return;
    const provider = url.searchParams.get("provider");
    url.searchParams.delete("settings");
    url.searchParams.delete("provider");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    setShowOnboarding(false);
    setSettingsReturnToWizard(false);
    if (provider === "r2" || provider === "drive") setArchiveRequest({ provider });
    setSettingsTab("archive");
  }, []);

  // A Cloudflare R2 save rewrote .env and Vite reloaded the page: reopen
  // Settings on the Cloud backup tab (the modal picks the R2 panel and its
  // controller resumes the connection test from the same flag, read earlier).
  useEffect(() => {
    let resume = null;
    try { resume = sessionStorage.getItem(R2_SETTINGS_RESUME_KEY); sessionStorage.removeItem(R2_SETTINGS_RESUME_KEY); } catch { resume = null; }
    if (!resume) return;
    setShowOnboarding(false);
    setSettingsTab("archive");
  }, []);

  useEffect(() => {
    if (!aiSetup || loading) return;
    // A provider switch reloads the page mid-Settings; bring Settings back so
    // the switch can be confirmed where it was made. The picker clears the key.
    if (sessionStorage.getItem(PROVIDER_SWITCHED_KEY)) {
      setSettingsTab("ai");
      return;
    }
    if (aiSetup.ready) return;
    const resuming = sessionStorage.getItem(ONBOARDING_RESUME_KEY) === "1";
    const dismissed = browserState?.onboardingDismissed === true;
    if (resuming || (!dismissed && items.length === 0)) setShowOnboarding(true);
  }, [aiSetup, loading, items.length, browserState]);

  const setAiMode = useCallback(async (mode) => {
    const response = await fetch("/api/import/mode", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    if (!response.ok) return;
    const configResponse = await fetch("/api/import/config", { cache: "no-store" });
    if (configResponse.ok) setAiSetup(await configResponse.json());
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await ensureBrowserStateReady();
      if (cancelled) return;
      if (initialArchiveLoadStarted.current) return;
      initialArchiveLoadStarted.current = true;
      const generation = currentArchiveGeneration.current;
      const loadedItems = await api("/api/import/wardrobe", { cache: "no-store" });
      if (cancelled || generation !== currentArchiveGeneration.current) return;
      setItems(loadedItems.filter((item) => !item.status || item.status === "active"));
      setRetiredItems(loadedItems.filter((item) => item.status && item.status !== "active"));
      setLoadedArchiveGeneration(generation);
    })()
      .catch((requestError) => { if (!cancelled) setError(requestError.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [browserState?.archiveGeneration]);

  // Sync color profile from server database on mount
  useEffect(() => {
    if (!browserState) return undefined;
    let cancelled = false;
    const generation = browserState.archiveGeneration;
    fetch("/api/color-profile/status", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || generation !== currentArchiveGeneration.current) return;
        if (data?.hasProfile && data.profile?.season) {
          const resolvedSeason = SEASONS[data.profile.season] || SEASONS[data.profile.parentSeason] || SEASONS["autumn-deep"];
          const fullProfile = {
            ...data.profile,
            season: resolvedSeason.id,
            parentSeason: resolvedSeason.parentSeason,
            palette: Array.isArray(data.profile.palette) && data.profile.palette.length ? data.profile.palette : (resolvedSeason.palette || []),
          };
          setColorProfile(fullProfile);
        } else setColorProfile(null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [browserState?.revision, browserState?.archiveGeneration]);

  useEffect(() => {
    const generation = browserState?.archiveGeneration;
    if (!generation) return undefined;
    if (observedArchiveGeneration.current === null) {
      observedArchiveGeneration.current = generation;
      return undefined;
    }
    if (observedArchiveGeneration.current === generation) return undefined;
    observedArchiveGeneration.current = generation;
    // Local state can include references to records that no longer exist in
    // the selected archive. Clear every domain cache and open surface before
    // reloading so no dialog or background closure can keep rendering it.
    setItems([]);
    setLoading(true);
    setError("");
    setLoadedArchiveGeneration(null);
    setRetiredItems([]);
    setOutfitIndex(EMPTY_OUTFIT_INDEX);
    setWear(null);
    setColorProfile(null);
    setSelectedId(null);
    setOpenedFrom(null);
    setOpenedVariantId(null);
    setOpenOutfitId(null);
    setOnlyMatches(false);
    setOverviewSelectionCount(0);
    setShowColorQuiz(false);
    setShowDeclutter(false);
    setShowInspoImporter(false);
    let cancelled = false;
    Promise.all([
      api("/api/import/wardrobe", { cache: "no-store" }),
      api("/api/outfits/index", { cache: "no-store" }),
      api("/api/preferences/wear", { cache: "no-store" }),
    ]).then(([loadedItems, outfitPayload, wearProfile]) => {
      if (cancelled || generation !== currentArchiveGeneration.current) return;
      setItems(loadedItems.filter((item) => !item.status || item.status === "active"));
      setRetiredItems(loadedItems.filter((item) => item.status && item.status !== "active"));
      setOutfitIndex(buildOutfitIndex(outfitPayload.outfits));
      setWear(wearProfile);
      setLoadedArchiveGeneration(generation);
      setLoading(false);
      setSelectedId(null);
      setOpenOutfitId(null);
    }).catch((requestError) => { if (!cancelled) { setError(requestError.message); setLoading(false); } });
    return () => { cancelled = true; };
  }, [browserState?.archiveGeneration]);

  const selectedItem = items.find((item) => item.id === selectedId) || null;

  const itemsById = useMemo(() => Object.fromEntries(items.map((item) => [item.id, item])), [items]);
  // Declutter is the one surface that has to see both: a candidate still in the
  // wardrobe, and a piece already moved to a pile whose photo it still renders.
  const declutterItemsById = useMemo(
    () => Object.fromEntries([...items, ...retiredItems].map((item) => [item.id, item])),
    [items, retiredItems],
  );

  // Resolved here (not in the viewer) because the piece images the thumbnails
  // are built from are already in this component's state — the index only
  // carries ids.
  const selectedItemOutfits = useMemo(() => {
    if (!selectedId) return [];
    return (outfitIndex.byItem[selectedId] || [])
      .map((id) => outfitIndex.outfits[id])
      .filter(Boolean)
      .map((outfit) => ({ ...outfit, pieces: resolveOutfitPieces(outfit, itemsById) }));
  }, [selectedId, outfitIndex, itemsById]);

  const openOutfit = useCallback((outfitId) => {
    setSelectedId(null);
    setOpenOutfitId(outfitId);
    setOverviewSection("outfits");
    setView("overview");
  }, []);

  // Your palette, as a card that actually shows the palette. It used to be a
  // pill in the header reading "DEEP AUTUMN", which named a season to someone
  // who had already taken the quiz and meant nothing to anyone who hadn't. The
  // strip has room to show the colours themselves.
  const colorCard = useMemo(() => {
    const season = colorProfile && (SEASONS[colorProfile.season] || SEASONS[colorProfile.parentSeason]);

    if (!season) {
      return {
        id: "colors",
        icon: <Palette size={15} weight="regular" />,
        eyebrow: "My colours",
        title: "Find your colours",
        body: "Match every suggestion to your skin tone.",
        onOpen: () => setShowColorQuiz(true),
      };
    }

    return {
      id: "colors",
      icon: <Palette size={15} weight="regular" />,
      accent: season.accent,
      eyebrow: "My colours",
      title: season.label,
      swatches: colorProfile.palette?.length ? colorProfile.palette : season.palette,
      onOpen: () => setShowColorQuiz(true),
    };
  }, [colorProfile]);

  // The declutter card ships in both states. Locked, it is the reveal path: it
  // says plainly that the app cannot answer yet and shows how far off it is.
  // Unlocked, it is the way into the deck. It is never a countdown to something
  // that will not arrive — with nothing to review, it does not render at all.
  const declutterCard = useMemo(() => {
    if (!wear) return null;
    const retired = retiredItems.length;

    if (wear.unlocked) {
      if (!wear.candidates.length) {
        return retired ? {
          id: "declutter",
          icon: <Broom size={15} weight="regular" />,
          eyebrow: "Declutter",
          title: `${retired} ${retired === 1 ? "piece" : "pieces"} set aside`,
          body: "Nothing else is going unworn right now.",
          onOpen: () => setShowDeclutter(true),
        } : null;
      }
      return {
        id: "declutter",
        icon: <Broom size={15} weight="regular" />,
        eyebrow: "Declutter",
        title: `${wear.candidates.length} ${wear.candidates.length === 1 ? "piece you haven't" : "pieces you haven't"} worn`,
        body: "Decide what to keep, sell, or give away.",
        onOpen: () => setShowDeclutter(true),
      };
    }

    // Nothing to learn from yet and nothing to preview: an empty wardrobe does
    // not need to be told it is not being worn.
    if (!wear.provisional.length && !wear.loggedDays) return null;

    return {
      id: "declutter",
      icon: <Broom size={15} weight="regular" />,
      eyebrow: "Declutter",
      title: "Learning what you actually wear",
      body: "Log what you wear and I can tell you what's worth letting go.",
      progress: { value: wear.loggedDays, total: wear.daysNeeded },
      onOpen: () => setShowDeclutter(true),
    };
  }, [wear, retiredItems.length]);

  const paletteFilter = useCallback(
    (item) => itemMatchesPalette(item, colorProfile),
    [colorProfile],
  );
  const visibleItems = useTypeFilteredItems(items, activeType, onlyMatches && colorProfile ? paletteFilter : undefined);

  // The vocabulary covers garments this wardrobe may not own (nobody's closet
  // has every category), so a type only earns a filter pill once something is
  // filed under it — otherwise widening the vocabulary just adds dead chips.
  // "All", and whatever is currently selected, always stay so the nav can't
  // drop the pill you're standing on.
  const availableTypes = useMemo(() => {
    const filled = new Set(items.map((item) => item.part));
    return TYPES.filter((type) => type.id === "all" || type.id === activeType || filled.has(type.id));
  }, [items, activeType]);

  const chooseType = (typeId) => {
    setActiveType(typeId);
    setSelectedId(null);
  };

  const saveItem = async (updatedItem) => {
    const generation = currentArchiveGeneration.current;
    try {
      const response = await fetch(`/api/wardrobe/items/${encodeURIComponent(updatedItem.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: updatedItem.name, part: updatedItem.part, color: updatedItem.color, secondaryColor: updatedItem.secondaryColor, tags: updatedItem.tags }) });
      const value = await response.json().catch(() => ({}));
      // The server's reason (for instance a catalog still in use) beats a generic one.
      if (!response.ok) throw new Error((typeof value.error === "string" ? value.error : value.error?.message) || "Could not save wardrobe item.");
      updatedItem = value;
    } catch (requestError) {
      if (generation === currentArchiveGeneration.current) setError(requestError.message);
      return;
    }
    if (generation !== currentArchiveGeneration.current) return;
    setItems((current) => current.map((item) => item.id === updatedItem.id ? updatedItem : item));
  };

  const applyBulkItemUpdates = useCallback((updatedItems) => {
    if (currentArchiveGeneration.current !== (browserState?.archiveGeneration ?? 0)) return;
    const updates = new Map(updatedItems.map((item) => [item.id, item]));
    setItems((current) => current.map((item) => updates.has(item.id) ? updates.get(item.id) : item));
  }, [browserState?.archiveGeneration]);

  const deleteItem = async (id) => {
    const generation = currentArchiveGeneration.current;
    try {
      await api(`/api/wardrobe/items/${encodeURIComponent(id)}`, { method: "DELETE" });
    } catch (requestError) {
      if (generation === currentArchiveGeneration.current) setError(requestError.message);
      return;
    }
    if (generation !== currentArchiveGeneration.current) return;
    setItems((current) => current.filter((item) => item.id !== id));
    setSelectedId(null);
  };

  const dismissOnboarding = useCallback(async () => {
    try {
      await updateBrowserState("onboardingDismissed", true);
      setShowOnboarding(false);
    } catch (requestError) {
      setError(requestError.message);
    }
  }, []);

  const openSettings = useCallback(() => {
    setSettingsReturnToWizard(false);
    setShowOnboarding(false);
    setSettingsTab("ai");
  }, []);

  const openArchiveFromWizard = useCallback(() => {
    setSettingsReturnToWizard(true);
    setSettingsTab("archive");
  }, []);

  const openArchiveProvider = useCallback((provider) => {
    setSettingsReturnToWizard(false);
    setShowOnboarding(false);
    setArchiveRequest({ provider });
    setSettingsTab("archive");
  }, []);

  // Onboarding: "Ho già un backup su Cloudflare R2" opens the R2 restore preview (no AI key needed).
  const restoreFromR2 = useCallback(() => {
    setSettingsReturnToWizard(true);
    setArchiveRequest({ provider: "r2", action: "restore-preview" });
    setSettingsTab("archive");
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsTab(null);
    setShowOnboarding(settingsReturnToWizard);
    setSettingsReturnToWizard(false);
  }, [settingsReturnToWizard]);

  const onArchiveChanged = useCallback(async () => {
    setError("");
    if (loadedArchiveGeneration === null || error) {
      initialArchiveLoadStarted.current = false;
      setLoading(true);
    }
    try { await refreshBrowserState(); } catch { /* The settings surface keeps the safe status error visible. */ }
  }, [loadedArchiveGeneration, error]);

  const onArchiveMaintenanceChange = useCallback((active) => {
    setArchiveMaintenanceActive(active);
    if (active) setError("");
  }, []);

  /**
   * Move a piece between the wardrobe and a pile. Never deletes: the photos stay
   * on disk and every outfit the piece appears in is left exactly as it was,
   * because those outfits are history and history does not change when you sell
   * a jacket. Reversible in one tap from the piles.
   */
  const setItemStatus = useCallback(async (id, status) => {
    const generation = currentArchiveGeneration.current;
    let updated;
    try {
      updated = await api(`/api/import/wardrobe/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
    } catch (requestError) {
      if (generation === currentArchiveGeneration.current) setError(requestError.message);
      return;
    }
    if (generation !== currentArchiveGeneration.current) return;

    const active = !updated.status || updated.status === "active";
    // Local edits are an overlay the server knows nothing about, so they have to
    // be re-applied here or a rename would silently revert on the way to a pile.
    const merged = updated;

    setItems((current) => {
      const without = current.filter((item) => item.id !== id);
      return active ? [...without, merged] : without;
    });
    setRetiredItems((current) => {
      const without = current.filter((item) => item.id !== id);
      return active ? without : [...without, merged];
    });
    // Advance the deck now rather than after a round trip, then reconcile. The
    // previous version nulled `wear` to force a refetch, which pulled the state
    // out from under the panel still rendering it.
    setWear((current) => (current ? {
      ...current,
      candidates: current.candidates.filter((entry) => entry.id !== id),
      provisional: current.provisional.filter((entry) => entry.id !== id),
    } : current));
    refreshWear();
  }, [refreshWear]);

  const addImportedItem = useCallback((newItem) => {
    if (currentArchiveGeneration.current !== (browserState?.archiveGeneration ?? 0)) return;
    setItems((current) => current.some((item) => item.id === newItem.id) ? current : [...current, newItem]);
  }, [browserState?.archiveGeneration]);

  const generateModeledPhoto = useCallback(async (item, tier, prompt, variantId = item.defaultVariantId) => {
    const generation = currentArchiveGeneration.current;
    const response = await fetch(`/api/wardrobe/items/${encodeURIComponent(item.id)}/variants/${encodeURIComponent(variantId)}/modeled`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tier, prompt }),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(value.error || "Could not start generating a model photo.");
    if (generation !== currentArchiveGeneration.current) return;
    setItems((current) => current.map((existing) => existing.id === item.id
      ? { ...existing, ...value, variants: value.variants || existing.variants }
      : existing));
  }, []);

  useEffect(() => {
    if (!items.some((item) => item.modeledStatus === "processing" || item.variants?.some((variant) => variant.modeledStatus === "processing" || variant.processingStatus === "processing"))) return undefined;
    const timer = setInterval(() => {
      fetch("/api/import/wardrobe", { cache: "no-store" })
        .then((response) => response.ok ? response.json() : Promise.reject(new Error("Could not refresh the wardrobe.")))
        .then((freshItems) => {
          const freshById = Object.fromEntries(freshItems.map((item) => [item.id, item]));
          setItems((current) => current.map((item) => {
            const fresh = freshById[item.id];
            return fresh ? { ...item, ...fresh, variants: fresh.variants || item.variants } : item;
          }));
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [items]);

  const premiumAllowed = !aiSetup || aiSetup.provider !== "gemini" || aiSetup.mode === "prod";

  return (
    <div key={browserState?.archiveGeneration ?? 0} className={`app-shell${selectedItem ? " has-selection" : ""}`}>
      <MobileCompactBar
        title={VIEW_TITLES[view] || "Wardrobe"}
        barRef={barRef}
      />
      <div className="app-top-bar">
        <nav className="app-view-switch" aria-label="Switch between wardrobe, overview, and inspo">
          <button type="button" className={view === "wardrobe" ? "active" : ""} onClick={() => setView("wardrobe")} aria-pressed={view === "wardrobe"}>Wardrobe</button>
          <button type="button" className={view === "overview" ? "active" : ""} onClick={() => setView("overview")} aria-pressed={view === "overview"}>Overview</button>
          <button type="button" className={view === "inspo" ? "active" : ""} onClick={() => setView("inspo")} aria-pressed={view === "inspo"}>Inspo</button>
        </nav>
        <div className="app-top-bar__right">
          {/* Global tools, always in the same place: one import primary per
              view (relabelled to Add Inspo on Inspo) and Mirror as the
              secondary everywhere. Overview's sections carry their own
              + Outfit / Suggest outfit / + Cheat sheet in their header rows. */}
          {!archiveMaintenanceActive && <div className="top-actions" ref={topActionsRef} data-hidden="false" data-overview-selection={view === "overview" && overviewSelectionCount > 0 ? "true" : "false"}>
            <WardrobeImportFlow
              onGarmentApproved={addImportedItem}
              externalSetup={aiSetup}
              idleLabel={view === "inspo" ? "Add Inspo" : undefined}
              onIdleActivate={view === "inspo" ? () => setShowInspoImporter(true) : undefined}
            />
            {/* Remounts on every view change (key={view}) so the spark
                animation replays on arrival. */}
            <Mirror key={view} items={items} />
          </div>}
          <button type="button" className="setup-trigger" onClick={openSettings} aria-label="Open settings">
            <Gear size={16} />
            <AiModeBadge setup={aiSetup} />
          </button>
        </div>
      </div>

      <div className="app-shell__page">
        <MobileHeadRow
          title={VIEW_TITLES[view] || "Wardrobe"}
          onSettings={openSettings}
          badge={<AiModeBadge setup={aiSetup} />}
          largeRef={largeRef}
        />

        {!archiveReady ? (
          <PageStatus
            loading={!archiveMaintenanceActive && !error}
            error={error}
            empty={archiveMaintenanceActive}
            emptyMessage="È in corso un’operazione sull’archivio: il guardaroba torna disponibile appena finisce. Dettagli in Settings › Archive."
            noun="archive"
          />
        ) : view === "overview" ? (
          <Overview
            items={items}
            premiumAllowed={premiumAllowed}
            provider={aiSetup?.provider ?? null}
            loading={loading}
            error={error}
            selectedItemId={selectedId}
            onOpenItem={openItem}
            onItemsUpdated={applyBulkItemUpdates}
            onSelectionChange={setOverviewSelectionCount}
            section={overviewSection}
            onSectionChange={setOverviewSection}
            colorProfile={colorProfile}
            onOpenColorQuiz={() => setShowColorQuiz(true)}
            openOutfitId={openOutfitId}
            onOutfitOpened={() => setOpenOutfitId(null)}
            archiveGeneration={browserState?.archiveGeneration}
          />
        ) : view === "inspo" ? (
        <Inspo showImporter={showInspoImporter} onImporterClose={() => setShowInspoImporter(false)} />
      ) : (
        <PageShell
          count={onlyMatches ? visibleItems.length : items.length}
          noun={onlyMatches && colorProfile ? `${(SEASONS[colorProfile.season] || SEASONS[colorProfile.parentSeason])?.label || "palette"} match` : "piece"}
          categories={availableTypes}
          activeCategory={activeType}
          onCategory={chooseType}
          navLabel="Filter wardrobe by item type"
          navExtra={colorProfile && (
            <button
              type="button"
              className={`color-filter-btn${onlyMatches ? " active" : ""}`}
              onClick={() => setOnlyMatches((current) => !current)}
              aria-pressed={onlyMatches}
              title={onlyMatches ? "Show all pieces" : `Show only pieces matching your ${(SEASONS[colorProfile.season] || SEASONS[colorProfile.parentSeason])?.label || "palette"}`}
            >
              <span
                className="season-dot"
                style={{ backgroundColor: (SEASONS[colorProfile.season] || SEASONS[colorProfile.parentSeason])?.accent }}
                aria-hidden="true"
              />
              Matches my colors
            </button>
          )}
          beforeContent={<HotCards cards={[colorCard, declutterCard].filter(Boolean)} label="Wardrobe shortcuts" />}
        >
          <PageStatus
            loading={loading}
            error={error}
            empty={!items.length}
            emptyMessage="Drop, paste, or add a photo to import your first piece."
            noun="wardrobe"
          />

          {!!items.length && (
            visibleItems.length === 0 ? (
              <p className="empty" style={{ margin: "48px 0", textAlign: "center" }}>
                No pieces match your {(SEASONS[colorProfile?.season] || SEASONS[colorProfile?.parentSeason])?.label || "seasonal"} palette.
              </p>
            ) : (
              <section className="gallery-grid" aria-label={`${TYPE_MAP[activeType]?.label || "All"} wardrobe items`}>
                {visibleItems.map((item, index) => (
                  <GalleryItem
                    key={item.id}
                    item={item}
                    index={index}
                    selected={selectedId === item.id}
                    outfitCount={outfitIndex.byItem[item.id]?.length || 0}
                    onOpen={openItem}
                  />
                ))}
              </section>
            )
          )}
        </PageShell>
      )}
      </div>

      <BottomNav view={view} onSelect={setView} navRef={bottomNavRef} />

      {archiveReady && selectedItem && <ItemViewer item={selectedItem} openedFrom={openedFrom} initialVariantId={openedVariantId} onClose={() => setSelectedId(null)} onSave={saveItem} onDelete={deleteItem} onGenerateModeled={generateModeledPhoto} premiumAllowed={premiumAllowed} provider={aiSetup?.provider ?? null} outfits={selectedItemOutfits} onOpenOutfit={openOutfit} />}
      {archiveReady && showColorQuiz && (
        <ColorProfileModal
          initialProfile={colorProfile}
          onClose={() => setShowColorQuiz(false)}
          onSave={(profile) => { setColorProfile(profile); setShowColorQuiz(false); }}
        />
      )}
      {archiveReady && showDeclutter && (
        <DeclutterPanel
          wear={wear}
          itemsById={declutterItemsById}
          retiredItems={retiredItems}
          onSetStatus={setItemStatus}
          onClose={() => setShowDeclutter(false)}
          onGoToOutfits={() => { setShowDeclutter(false); setOverviewSection("outfits"); setView("overview"); }}
        />
      )}

      {(showOnboarding || settingsReturnToWizard) && (
        <Onboarding
          setup={aiSetup}
          onSetupChange={setAiSetup}
          onModeChange={setAiMode}
          onClose={dismissOnboarding}
          onOpenStorage={openArchiveFromWizard}
          onRestoreFromR2={restoreFromR2}
          active={showOnboarding && !settingsTab}
        />
      )}
      <SettingsModal
        open={settingsTab !== null}
        tab={settingsTab ?? "ai"}
        onTabChange={setSettingsTab}
        onClose={closeSettings}
        aiSetup={aiSetup}
        aiBadge={<AiModeBadge setup={aiSetup} />}
        onAiSetupChange={setAiSetup}
        onAiModeChange={setAiMode}
        onArchiveChanged={onArchiveChanged}
        onMaintenanceChange={onArchiveMaintenanceChange}
        providerRequest={archiveRequest}
        onOpenArchive={openArchiveProvider}
      />
    </div>
  );
}
