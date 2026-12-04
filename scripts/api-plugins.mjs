import { wardrobeImportApi } from "./import-job-api.mjs";
import { outfitsApi } from "./outfits-api.mjs";
import { inspoApi } from "./inspo-api.mjs";
import { wishlistApi } from "./wishlist-api.mjs";
import { suggestionsApi } from "./suggestions-api.mjs";
import { mirrorApi } from "./mirror-api.mjs";
import { responsiveImageApi } from "./responsive-image-api.mjs";
import { wardrobeSetupApi } from "./setup-api.mjs";
import { preferencesApi } from "./preferences-api.mjs";
import { colorProfileApi } from "./color-profile-api.mjs";
import { variantApi } from "./variant-api.mjs";
import { cheatSheetsApi } from "./cheat-sheets-api.mjs";
import { browserStateApi } from "./browser-state-api.mjs";
import { googleDriveApi } from "./google-drive-api.mjs";
import { cloudflareR2SettingsApi } from "./cloudflare-r2-settings-api.mjs";
import { cloudflareR2ArchiveApi } from "./cloudflare-r2-archive-api.mjs";
import { localBackupApi } from "./local-backup-api.mjs";

/**
 * The one ordered list of Wardrobe server plugins, shared by `vite.config.mjs`
 * (dev and preview) and the standalone `scripts/server.mjs`.
 *
 * `googleDriveApi` always comes first: it mounts the private-file guard and the
 * archive admission middleware in front of every other API. The optional
 * `react` slot keeps `@vitejs/plugin-react` exactly where Vite has always had
 * it (right after the Drive plugin); the standalone server leaves it empty.
 *
 * `env` is the settings object every plugin reads before `process.env`.
 * `onEnvSaved` is the standalone server's hook for reloading `.env` after the
 * setup API writes it (Vite restarts itself instead); see wardrobeSetupApi.
 */
export function apiPlugins({ env, react, onEnvSaved } = {}) {
  // One Drive instance, shared with the R2 archive plugin: R2 replaces the
  // Drive sync and turns it off after its first complete snapshot.
  const drive = googleDriveApi({ env });
  const r2Archive = cloudflareR2ArchiveApi({ env, drivePlugin: drive });
  return [
    drive,
    ...(react ? [react] : []),
    responsiveImageApi(),
    wardrobeImportApi({ env }),
    outfitsApi({ env }),
    inspoApi({ env }),
    wishlistApi({ env }),
    suggestionsApi({ env }),
    mirrorApi({ env }),
    wardrobeSetupApi({ env, onEnvSaved }),
    cloudflareR2SettingsApi({ env, onEnvSaved, isBackupActive: () => r2Archive.isBackupActive(), archiveStatus: () => r2Archive.archiveStatus() }),
    r2Archive,
    // Local backup export and web import (docs/local-backup-feature-06.md):
    // the import reads the sync state through these accessors (the Drive sync
    // state from the archive's own `.google-drive/`), pauses the R2 sync
    // before it replaces the archive and refuses while Drive syncs.
    localBackupApi({
      env,
      onEnvSaved,
      sync: {
        r2Worker: () => r2Archive.getWorker(),
        r2Manager: () => r2Archive.getManager(),
        driveService: () => drive.getService?.() || null,
      },
    }),
    preferencesApi({ env }),
    colorProfileApi({ env }),
    variantApi({ env }),
    cheatSheetsApi({ env }),
    browserStateApi({ env }),
  ];
}
