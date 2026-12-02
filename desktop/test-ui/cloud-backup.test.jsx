// The control panel's Cloud backup row (docs/cloudflare-r2-feature-06.md):
// every state of the R2 envelope, the English transfer formatter, the link
// into the web UI, and "Install and restart" blocked during a restore.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { CloudBackupCard } from "../src/sections/CloudBackupCard.jsx";
import { UpdatesCard } from "../src/sections/UpdatesCard.jsx";
import { formatTransferEn, r2BackupSummary, r2RestoreBusy } from "../src/validation.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const TRANSFER = { direction: "upload", phase: "transferring", files: 450, doneFiles: 120, bytes: 312_000_000, doneBytes: 85_300_000, bytesPerSecond: 2_400_000, etaSeconds: 94 };
const base = { configured: true, state: "connected", restore: null, maintenance: { active: false } };
const on = (backup) => ({ ...base, backup: { enabled: true, state: "idle", transfer: null, error: null, ...backup } });

describe("formatTransferEn", () => {
  it("mirrors the web UI line in English", () => {
    expect(formatTransferEn(TRANSFER).line).toBe("Uploading · 120/450 files · 85.3/312.0 MB · 2.4 MB/s · about 2 min");
    expect(formatTransferEn({ direction: "download", files: 1, doneFiles: 0, bytes: 0, doneBytes: 0, bytesPerSecond: null, etaSeconds: null }).line).toBe("Downloading · 0/1 file");
    expect(formatTransferEn({ direction: "download", files: 3120, doneFiles: 1204, bytes: 2_034_000_000, doneBytes: 1_017_000_000, bytesPerSecond: 800_000, etaSeconds: 7200 }).line)
      .toBe("Downloading · 1,204/3,120 files · 1.0/2.0 GB · 800.0 kB/s · about 2 h");
    expect(formatTransferEn({ ...TRANSFER, etaSeconds: 30 }).etaText).toBe("less than a minute");
    expect(formatTransferEn(null)).toBe(null);
  });
});

describe("r2BackupSummary", () => {
  it("covers every state of the envelope", () => {
    const cases = [
      [null, "Unknown: the server is not running."],
      [{ ...base, configured: false, backup: null }, "Not configured."],
      [{ ...base, backup: { enabled: false, state: "disabled" } }, "Off: the archive is only on this computer."],
      [on({ lastCompletedAt: "2026-12-02T10:15:00.000Z" }), /^Up to date · last backup /],
      [on({}), "On: the first backup starts shortly."],
      [on({ state: "syncing", transfer: TRANSFER }), "Uploading · 120/450 files · 85.3/312.0 MB · 2.4 MB/s · about 2 min"],
      [on({ state: "conflict", paused: true }), "Paused: another computer updated the backup."],
      [on({ state: "paused", pausedReason: "target_changed" }), "Paused: the bucket or prefix changed."],
      [on({ state: "retry_wait", retryAt: "2026-12-02T12:30:00.000Z", outageNotice: "x", error: { code: "r2_unreachable" } }), "Offline: changes are kept on this computer."],
      [on({ state: "retry_wait", retryAt: "2026-12-02T12:30:00.000Z", error: { code: "r2_unavailable" } }), /^Retrying at /],
      [on({ state: "error", error: { code: "r2_access_denied", message: "Il token non ha accesso a questo bucket." } }), /^Stopped: /],
      [{ ...on({}), restore: { stage: "downloading", transfer: { ...TRANSFER, direction: "download" } } }, /^Restoring… Downloading · 120\/450 files/],
      [{ ...on({}), restore: { stage: "swapping" } }, "Restoring… replacing the archive"],
      [{ ...on({}), restore: { stage: "interrupted", resumable: true } }, "Restore interrupted: resume it in Wardrobe."],
    ];
    for (const [status, expected] of cases) {
      const { text } = r2BackupSummary(status, NOW);
      if (expected instanceof RegExp) expect(text).toMatch(expected);
      else expect(text).toBe(expected);
    }
  });

  it("a restore or maintenance blocks updates; an upload does not", () => {
    expect(r2RestoreBusy({ ...on({}), restore: { stage: "downloading" } })).toBe(true);
    expect(r2RestoreBusy({ ...on({}), restore: { stage: "swapping" } })).toBe(true);
    expect(r2RestoreBusy({ ...on({}), maintenance: { active: true } })).toBe(true);
    expect(r2RestoreBusy(on({ state: "syncing", transfer: TRANSFER }))).toBe(false);
    expect(r2RestoreBusy(null)).toBe(false);
  });
});

describe("Cloud backup card and Updates", () => {
  let container;
  let root;
  let calls;
  beforeEach(() => {
    calls = [];
    mockIPC((cmd, args) => { calls.push([cmd, args]); return null; });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearMocks();
  });

  it("opens Settings › Cloud backup in the web UI", async () => {
    await act(async () => root.render(<CloudBackupCard status={on({ state: "syncing", transfer: TRANSFER })} running />));
    expect(container.querySelector("[data-testid=cloud-backup-summary]").textContent).toContain("Uploading · 120/450 files");
    const button = [...container.querySelectorAll("button")].find((element) => element.textContent === "Open in Wardrobe");
    await act(async () => { button.click(); });
    expect(calls).toContainEqual(["open_wardrobe", { section: "cloud-backup" }]);
  });

  it("disables Install and restart during a restore, with the note", async () => {
    const updates = { state: "available", version: "0.3.0", current: "0.2.0", notes: "", skipped: false, autoCheck: true };
    await act(async () => root.render(<UpdatesCard updates={updates} onStatus={() => {}} info={{}} restoreBusy />));
    const install = [...container.querySelectorAll("button")].find((element) => element.textContent === "Install and restart");
    expect(install.disabled).toBe(true);
    expect(container.querySelector("[data-testid=update-blocked]").textContent).toBe("A restore is in progress. Install the update when it finishes.");
    await act(async () => root.render(<UpdatesCard updates={updates} onStatus={() => {}} info={{}} restoreBusy={false} />));
    expect([...container.querySelectorAll("button")].find((element) => element.textContent === "Install and restart").disabled).toBe(false);
    expect(container.querySelector("[data-testid=update-blocked]")).toBe(null);
  });
});
