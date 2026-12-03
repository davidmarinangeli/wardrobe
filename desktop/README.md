# Wardrobe desktop app

A Tauri 2 shell around the Wardrobe server. It ships Node as a sidecar, runs
the server from `scripts/server.mjs` on `127.0.0.1:5173`, shows the web app
in a window, keeps running in the tray (Windows) or menu bar (macOS), and has
a small control panel. The web app and `npm run dev` at the repo root are
unchanged; this folder is additive.

Targets: `aarch64-apple-darwin` (Apple Silicon) and `x86_64-pc-windows-msvc`.

## Prerequisites

- Node 24 and npm 11 (to build; the app ships its own Node).
- Rust stable (`rustup`), plus the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
  for your OS (Xcode Command Line Tools on macOS; Microsoft C++ Build Tools and
  WebView2 on Windows, which Windows 11 already has).
- `npm install` at the repo root and in `desktop/`.

## Develop

```bash
npm run build            # at the repo root, once (the server serves dist/)
cd desktop
npm install
npm run tauri dev
```

Debug builds never use the packaged sidecar. They run `node` from `PATH` with
the repo's `scripts/server.mjs --root <repo> --dist <repo>/dist`, so
`prepare:app` is not needed. Server code changes need an app restart (or
**Restart server** in the control panel); web app changes need `npm run build`
at the root. The control panel itself is served by Vite on `localhost:1420`
with hot reload.

Debug builds use the same per-user directories as the installed app (see
"Where things live"), never the repo's `data/`.

Two environment variables exist for debug builds only:

| Variable | Effect |
| --- | --- |
| `WARDROBE_DESKTOP_SIDECAR=bundled` | Use the packaged sidecar from the resource directory, as a release build does. Needs `prepare:app`. |
| `WARDROBE_DESKTOP_NODE=<path>` | The Node binary for the dev sidecar (default `node` from `PATH`). |

## Build installers locally

```bash
cd desktop
npm run prepare:app      # host target; or: npm run prepare:app -- --target aarch64-apple-darwin
npm run smoke            # optional: start the packaged sidecar and check /api/health
npm run tauri build
```

Installers land in `src-tauri/target/release/bundle/` (`dmg/` and `macos/` on
macOS, `nsis/` on Windows). A release build refuses to compile until
`prepare:app` has produced the sidecar for that target, so an installer never
ships without its server.

`prepare:app` (`scripts/prepare.mjs`) runs, in order:

1. `npm run build` at the repo root, then copies `dist/` to `src-tauri/resources/web/`
   (`--skip-web-build` reuses an existing `dist/`).
2. `scripts/bundle-server.mjs`: esbuild bundles `scripts/server.mjs` and its imports
   into `src-tauri/resources/server/server.cjs` (CommonJS, `node24`,
   `WARDROBE_VERSION` defined from the root `package.json`, external source map).
   `sharp`, `@img/*`, `onnxruntime-node`, `@huggingface/transformers` and `ipx` stay external.
3. `scripts/install-native.mjs`: writes `resources/server/package.json` with exactly
   those packages at the root lockfile's versions and runs
   `npm install --omit=dev --ignore-scripts --os=<os> --cpu=<cpu>` there, then removes
   the other platforms' `onnxruntime-node/bin/napi-v6/*` folders, `onnxruntime-web`
   (only the browser build of transformers uses it) and `node_modules/.bin`.
   For Windows it then copies the Visual C++ runtime DLLs that the native
   modules import (`msvcp140.dll`, `vcruntime140.dll` and the like, read from
   their import tables by `scripts/msvc-runtime.mjs`) next to them, so
   background removal works on a PC without the Visual C++ Redistributable.
   They come from the newest `VC\Redist\MSVC\<version>\x64\Microsoft.VC*.CRT`
   of the Visual Studio or Build Tools on the build machine
   (`WARDROBE_DESKTOP_MSVC_REDIST=<folder>` overrides the lookup); a Windows
   build without one fails here, and `npm run smoke` fails when a DLL is missing.
4. `scripts/fetch-node.mjs`: downloads the Node version in `node-version.txt` from
   nodejs.org, verifies it against `SHASUMS256.txt`, and extracts it to
   `src-tauri/binaries/node-<triple>[.exe]` (archives are cached in `desktop/.cache/`).

Each step also runs alone: `npm run bundle-server`, `npm run install-native`,
`npm run fetch-node` (the last two take `-- --target <triple>`). Everything they
write is git-ignored.

Not named `prepare` on purpose: npm runs a script called `prepare` on every
`npm install`, and this one downloads Node and builds the whole app.

### Testing build ("Wardrobe Dev")

```bash
npm run prepare:app
npm run tauri build -- --config src-tauri/tauri.dev.conf.json --features dev-channel
```

Installs next to production as a separate app: its own name, identifier
(`app.wardrobe.desktop.dev`, so its own data, config and cache directories),
icon (`src-tauri/icons-dev/`, black with an amber DEV chip; `icon.svg` is the
source), keychain service (`wardrobe-dev`), and default port (`5183`). It has no
updater endpoints and never checks for updates on its own. Both flags are
needed: the config renames and re-icons the app, the `dev-channel` Cargo
feature changes the keychain service, port, window titles and update checks.

## Changing the Node version

Edit `node-version.txt` (one line, for example `24.22.3`) and run
`npm run prepare:app` again. The sidecar's Node is independent of the Node
used for CI or development.

## How the app runs the server

- Command (release): `<app>/node resources/server/server.cjs --port <port> --host 127.0.0.1
  --root resources/server --dist resources/web --data-dir <data> --cache-dir <cache>
  --watch-stdin on [--allowed-hosts …]`.
- Environment: the server is configured only by the control panel and the
  keychain. The inherited environment (on Windows it includes the user
  variables of `HKCU\Environment`, also those set with `setx`) is passed on
  without any configuration: every `OPENAI_*`, `OPENROUTER_*`, `GEMINI_*`
  (including the legacy `GEMINI_API_KEY`), `MINIMAX_*`, `GOOGLE_DRIVE_*`,
  `CLOUDFLARE_R2_*` and `WARDROBE_*` variable, `AI_PROVIDER`, `NODE_OPTIONS`, `NODE_ENV` and
  `NODE_PATH` are dropped (`is_stripped_env_key` in `src/sidecar.rs`;
  case-insensitive on Windows). Then come `WARDROBE_MANAGED_CONFIG=1`, the
  non-secret overrides (which can set any non-secret value again), the Google
  Drive values from the panel, the Cloudflare R2 values from the panel (only
  when an R2 value or the R2 credential pair is stored), `AI_PROVIDER` (when
  set in the panel) and every stored secret. The app counts as configured only when the keychain holds a
  key for the provider chosen in the panel (`openai` when none is chosen).
- Ready when the server prints `READY` or `/api/health` answers (polled every
  250 ms), within 30 s. Otherwise the process is killed and the state is Failed.
- Port: fixed (5173 unless changed in the panel). If the port is taken by a
  Wardrobe server of the same version that a desktop app started (`managed` in
  `/api/health`, for example the server of an app instance that was killed),
  the app uses it. A server it did not start, such as `npm run start` (which
  reads the clone's `.env`), is not adopted even at the same version: that is a
  failure asking to stop it or choose another port, like anything else on the
  port. A server that answers `/api/health` with `503 shuttingDown` is never
  adopted, whatever its version: the app logs "waiting for the previous server
  (pid N) to finish shutting down", stays Starting, and starts its own server
  once the port is free (at most 12 s, then a failure naming that pid). The app
  never picks another port by itself.
- Stop: closes the server's stdin (graceful shutdown) and kills it after 10 s.
  Quit from the tray stops the server; closing the Wardrobe window only hides it.
  The server answers 503 to new requests, lets the ones in flight finish, stops
  the Drive sync, waits for archive writes, and only then releases the port.
  If the app itself is killed, the server sees its stdin close and shuts down
  the same way (exit 0: writes to its orphaned stdout/stderr are ignored). An
  app reopened right away waits for that shutdown instead of adopting the old
  server.
- Logs: the last 500 lines in memory (control panel) and
  `<log dir>/server.log`, rotated to `server.log.1` at 5 MB. The shell's own log is
  `<log dir>/desktop.log`.
  - If another program holds `server.log` open so it cannot be renamed (on
    Windows, a viewer that opened it without delete sharing), the app copies it
    to `server.log.1` and empties it in place instead.
  - If that fails too (`server.log.1` locked or not a file, a log folder the user
    cannot write to), rotation is suspended: `server.log` keeps growing up to
    10 MB (2 × 5 MB), later lines stay only in memory, rotation is retried at
    most every 30 s, and a single warning appears in the control panel's log
    (and in `desktop.log`) until a rotation succeeds.
  - If `desktop.log` is over 5 MB and cannot be replaced at launch, the app
    still starts: the shell logs to stdout only for that run and the warning
    appears in the control panel's log. Known limit: if `desktop.log` cannot be
    replaced while the app runs, its new lines wait in memory until it can (the
    shell writes very few lines).

## Where things live

Identifier: `app.wardrobe.desktop`. It must never change: the store location,
the data directory and (Feature 04) the keychain entries are keyed on it.

| What | macOS | Windows |
| --- | --- | --- |
| Data (`<app data>/data`) | `~/Library/Application Support/app.wardrobe.desktop/data` | `%APPDATA%\app.wardrobe.desktop\data` |
| Cache (model, drapes) | `~/Library/Caches/app.wardrobe.desktop` | `%LOCALAPPDATA%\app.wardrobe.desktop` |
| Settings (`config.json`) | `~/Library/Application Support/app.wardrobe.desktop/config.json` | `%APPDATA%\app.wardrobe.desktop\config.json` |
| Logs | `~/Library/Logs/app.wardrobe.desktop` | `%LOCALAPPDATA%\app.wardrobe.desktop\logs` |
| Window size and position | `.window-state.json` next to `config.json` | same |
| API keys, Drive client secret, R2 credential pair | Keychain, service `wardrobe (app.wardrobe.desktop)`, one item per name | Credential Manager, generic credentials `<NAME>.wardrobe` |
| WebView data | managed by WKWebView | `%LOCALAPPDATA%\app.wardrobe.desktop\EBWebView` |

On Windows the default cache directory is the same folder as the logs and the
WebView2 data; the server only creates `transformers/` and `drapes/` in it.
The installed bundle is never written to.

## Control panel

The control window (tray › Settings…) has the sections Status (server, updates,
folders and log), General and AI provider, then Storage, Google Drive and
Cloudflare R2, then Remote access. It replaces `.env` editing:

- API keys, the Google Drive client secret and the Cloudflare R2 Access Key
  ID and Secret Access Key go to the OS keychain and reach
  the server only as environment variables. The panel only ever sees
  "Set, ends with …ab12".
- Provider, non-secret overrides (`KEY=value` lines), port, data directory,
  Drive client ID / redirect URI / folder ID, the R2 account ID / jurisdiction /
  bucket / prefix (`cloudflare_r2`) and the general options are in
  `config.json`.
- Every change that affects the server restarts it; the Wardrobe window
  reloads when it is back.
- **Cloudflare R2** stores the destination in `config.json` and the credential
  pair in the keychain. The pair is saved with `r2_set_credentials` (both
  halves validated, one restart; if the second keychain write fails the first
  is put back) and removed with `r2_clear_credentials`. Pasting the S3
  endpoint into the account ID field fills the account ID and the jurisdiction.
  **Test connection** asks the running server (`r2_verify` →
  `POST /api/cloudflare-r2/verify` on `127.0.0.1`, empty body): the keys never
  travel over HTTP. Its error codes are shown in English. The endpoint can be
  pointed at a local S3 emulator with the `CLOUDFLARE_R2_ENDPOINT` override;
  the other `CLOUDFLARE_R2_*` names are refused as overrides. Backup mode, sync
  and restore stay in the web app's Settings › Cloud backup. The testing build
  has its own keychain entries and suggests the prefix `wardrobe-dev`: never
  point both builds at the same bucket and prefix. Guide:
  [docs/cloudflare-r2-operations.md](../docs/cloudflare-r2-operations.md).
- **Import data folder…** runs `import-data` (Feature 02) with the sidecar's
  Node while the server is stopped, then starts it again. **Export backup…**
  and **Import backup file…** handle backup files (see below).
- **Remote access** drives `tailscale serve --bg --https=443
  http://127.0.0.1:<port>` and passes the machine's `*.ts.net` name to the
  server in `--allowed-hosts`; it shows the URL, a QR code and a health check
  through the tailnet. User guide: [docs/tailscale-remote-access.md](../docs/tailscale-remote-access.md).
  `WARDROBE_DESKTOP_TAILSCALE=<path>` overrides where the Tailscale CLI is
  looked for.

### Backup file export and import

Settings › Storage has two cards for local backup files
(`wardrobe-backup-<date>.zip`, the format of
[docs/local-backup-implementation.md](../docs/local-backup-implementation.md);
the same file imports in the web app and the CLI):

- **Export backup** asks where to save the file (native Save dialog, which
  confirms an overwrite) and runs `export-data --source desktop --force
  --progress` with the sidecar's Node while the server keeps running. The
  CLI gets the server's own environment (`build_env` with `config.json` and,
  only when the keys are exported, the keychain values), so it collects the
  portable settings by their variable names. "Include settings" adds the
  provider, models and the Google Drive / Cloudflare R2 destinations; "Include
  API keys and tokens" adds the keys encrypted with a passphrase (12 to 1024
  characters, typed twice), which goes to the CLI on stdin and is never
  stored. The result lists setting names, never values.
- **Import backup file…** first runs `backup-inspect` (server still running)
  and shows the backup's date, version, size, AI mode, its non-secret
  settings and the names of its keys, with one checkbox per group (AI,
  Google Drive, Cloudflare R2; unticked by default). A group that cannot be
  applied here (for example an unknown provider) is disabled with the reason.
  On **Import**, chosen groups are read with `backup-inspect
  --passphrase-stdin --settings-out <file>` (a random file in
  `<config dir>/backup-settings/`, read and deleted at once) and checked
  against `config.json` (`backup::plan_settings`): a wrong passphrase or a
  refused group changes nothing and the card stays open. Then the server
  stops, `import-data --from <zip> --settings skip --progress` replaces the
  data directory (Replace as for folders), the chosen groups are written to
  `config.json` and the keychain one at a time (`backup::apply_settings`; a
  keychain error on one group leaves the others applied and is reported),
  and the server starts again with them. Google Drive must be connected
  again and the Cloudflare R2 backup turned on again in Wardrobe › Settings ›
  Cloud backup: no sync restarts by itself after an import.
- Progress comes from the CLI's `--progress` lines (`backup-progress`
  events). A subcommand that prints nothing for 5 minutes is stopped
  (`IMPORT_IDLE_TIMEOUT`; the CLI prints a line at least every 5 s), with a
  6 hour ceiling. One export or import runs at a time.

### Cloud backup (Cloudflare R2)

The Status screen has a **Cloud backup** row: `Up to date · last backup 10:15`,
`Uploading · 120/450 files · 85.3/312.0 MB · 2.4 MB/s`, `Restoring…`,
`Paused: another computer updated the backup`, `Offline: changes are kept on
this computer`. It reads `r2_status` (the server's `GET
/api/cloudflare-r2/status`, filtered) every 2 s while something transfers and
every 15 s otherwise, never while the panel is hidden. **Open in Wardrobe**
opens the main window on Settings › Cloud backup › Cloudflare R2
(`open_wardrobe` with `section: "cloud-backup"`, i.e.
`?settings=archive&provider=r2`). The panel has no sync or restore action:
activation, conflicts and restore confirmations live only in the web UI.

- The private sync state is in `<app data>/data/.cloudflare-r2/` (sync state,
  multipart sessions, restore journal). **Import existing data…** never copies
  it, and it must not be deleted while a restore runs.
- On a new computer: enter the credentials in the panel, then **Open in
  Wardrobe** › **Ripristina da Cloudflare R2** (or the welcome screen's **Ho già
  un backup su Cloudflare R2**). The sync turns on by itself after the restore.
- **Install and restart** is disabled while a restore downloads or swaps the
  archive ("A restore is in progress. Install the update when it finishes.").
  An upload does not block an update: its multipart resumes after the restart,
  as it does after every configuration save (each save restarts the sidecar).
- The testing build (`dev-channel`) must use a different prefix from the
  production app: one installation writes a destination, and two builds on
  the same prefix keep pausing each other in `conflict`.
- No taskbar/Dock progress: skipped (see docs/cloudflare-r2-feature-06.md).

On macOS, an unsigned build changes its signature with every update, so the
Keychain asks "Wardrobe wants to use your confidential information" once per
key after an update. Choose **Always Allow**.

`WARDROBE_DESKTOP_SECRETS=memory` keeps secrets in memory for the session
instead of the keychain (manual testing on a machine whose keychain must not be
touched). Enter the keys in the panel in every session: keys exported in the
shell that starts the app are not used.

## Updates

The app updates itself from the latest GitHub release with
`tauri-plugin-updater` (`plugins.updater` in `src-tauri/tauri.conf.json`):

- It reads
  `https://github.com/davidmarinangeli/wardrobe/releases/latest/download/latest.json`
  15 s after launch, every 6 hours while running, from the tray item
  **Check for updates…** and from **Check for updates** in Settings › Status.
  Drafts and prereleases are invisible to `releases/latest`.
- A newer version shows in the Updates card of Settings › Status (the Status
  item in the rail gets a "1" badge) with its release notes, an
  **Install and restart** button and **Skip this version**. The tray item then
  reads **Update to vX.Y.Z…** (not for a skipped version) and opens that card.
  Nothing installs without the click.
- Install downloads and verifies the update while the server keeps running,
  then stops the server, installs and restarts. On Windows the NSIS installer
  runs in passive mode (a progress bar, no questions) and starts the new
  version; on macOS the bundle is replaced in place and the app relaunches.
  A failed download leaves everything as it was; a failed install starts the
  server again. Both show the reason in Settings.
- Failed automatic checks are silent apart from the "Last check failed…" line;
  a failed manual check shows its error.
- The signature must verify against `plugins.updater.pubkey` and, with
  `requireSignedVersion`, carry the version `latest.json` announces, so an
  older signed build cannot be passed off as a newer one.
- `config.json` keeps `update_last_check`, `update_skipped_version`, and
  `update_installed_from` (written just before an install, removed at the next
  launch, which then always opens its windows even with `--hidden`).

Automatic checks run in release builds only. `WARDROBE_DESKTOP_UPDATE_CHECKS=on`
(or `off`) forces them either way; manual checks always work.

To exercise the updater without publishing anything, run `npm run tauri dev --
--config <overlay.json>` with an overlay that points `plugins.updater.endpoints`
at a local server, sets `"dangerousInsecureTransportProtocol": true` and a
throwaway `pubkey`, and serve a `latest.json` whose artifact is signed with
`npm run tauri signer sign -- -f <key> -p "" --app-version <version> <file>`.
Feature 06's implementation notes describe the run done this way.

## Tests

```bash
cd desktop
npm test                         # build-script tests (no network), then the
                                 # control-panel tests (Vitest, jsdom, mocked IPC)
npm run build                    # control panel, needed once by cargo
cd src-tauri && cargo test       # config, secrets (keyring mock store), sidecar,
                                 # storage, updater state machine (mocked updater),
                                 # Tailscale status/serve parsing (fixtures in
                                 # src-tauri/fixtures/tailscale, scripted CLI);
                                 # lifecycle, import-data and local backup tests
                                 # run the real server with node from PATH and
                                 # the root dist/
```

CI (`.github/workflows/desktop.yml`) runs `desktop-smoke` (prepare, then the
packaged sidecar's `/api/health`) and `desktop-rust` (`cargo test`) on
`macos-latest` and `windows-latest` for pull requests touching `desktop/`,
`scripts/`, `shared/` or `package.json`.

## Releases

Releases are built by `.github/workflows/release.yml` from a manual `v*` tag
and land as a **draft** on
[davidmarinangeli/wardrobe](https://github.com/davidmarinangeli/wardrobe/releases).
Nothing is published until the owner publishes the draft.

### Version

The root `package.json` is the only version. `src-tauri/tauri.conf.json` says
`"version": "../../package.json"`, the server bundle reports the same value on
`/api/health`, and `desktop/package.json` (`0.0.0`) and `Cargo.toml` are not
used for it. The tag must be exactly `v<version>`; the workflow's first step
fails otherwise.

### Cutting a release

```bash
git checkout main && git pull
npm version minor          # or patch / major / 0.1.0: bumps package.json, commits, tags vX.Y.Z
git push --follow-tags
```

Then, in the Actions tab, wait for the **Release** run to be green:

1. `verify` (Ubuntu): `node desktop/scripts/release.mjs check --tag <tag>`
   (tag equals `v<package.json version>`, bundle targets `app`/`dmg`/`nsis`,
   ad-hoc signing, updater public key present, release overlay present), then
   `npm ci` and `npm run check`.
2. `draft`: finds or creates the draft release `Wardrobe <tag>` (`release.mjs draft`).
3. `build` on `macos-latest` (`aarch64-apple-darwin`) and `windows-latest`
   (`x86_64-pc-windows-msvc`): `npm ci` at the root and here,
   `node desktop/scripts/prepare.mjs --target <triple>`, then
   `tauri-apps/tauri-action@v0` builds with
   `--config src-tauri/tauri.release.conf.json` and uploads to the draft. On
   macOS the job then checks `codesign -dv` reports `Signature=adhoc` and
   `codesign --verify --deep --strict` passes. Both legs then run the smoke
   test against the built app (`smoke-sidecar.mjs --app <bundle>`).
4. `finalize`: `release.mjs latest-json --verify-artifacts --upload` rebuilds
   `latest.json` from both legs' `.sig` files, downloads both updater artifacts
   and verifies their signatures against the committed public key, then
   replaces the release's `latest.json`.

Finally write the release notes in the draft, run

```bash
node desktop/scripts/release.mjs latest-json --tag vX.Y.Z --upload
```

so `latest.json` carries the notes the updater shows (it uses `GH_TOKEN`, or
`gh auth token`), and publish the draft. Only publish a draft whose run was
entirely green: a failed leg leaves an incomplete draft, which you delete
(together with the tag, if the version is abandoned).

A broken tag can be rebuilt while its release is still a draft: delete the
draft's assets or the draft itself, fix, move the tag
(`git tag -f vX.Y.Z && git push -f origin vX.Y.Z`) and the workflow runs again.
`release.mjs draft` refuses a tag whose release is already published; bump the
version instead.

### Release assets

| Asset | What it is |
| --- | --- |
| `Wardrobe_<ver>_aarch64.dmg` | macOS installer (drag to Applications) |
| `Wardrobe_aarch64.app.tar.gz` + `.sig` | macOS updater archive and its signature (`tauri-action` adds the `_aarch64` suffix) |
| `Wardrobe_<ver>_x64-setup.exe` + `.sig` | Windows NSIS installer (current-user), also the Windows updater payload |
| `latest.json` | Updater manifest with `darwin-aarch64`, `darwin-aarch64-app`, `windows-x86_64` and `windows-x86_64-nsis` |

There is no MSI. The updater (see "Updates" above) reads
`https://github.com/davidmarinangeli/wardrobe/releases/latest/download/latest.json`,
so an installed app sees a release only once it is **published**.

### Updater signing key

The updater only installs files signed with the project's own minisign key.
This has nothing to do with Apple or Windows code signing. Generate it once:

```bash
cd desktop
npm run tauri signer generate -- -w ~/.tauri/wardrobe.key
```

Choose a password when asked. Then:

1. Put the content of `~/.tauri/wardrobe.key.pub` (one base64 line) into
   `src-tauri/tauri.conf.json` as `plugins.updater.pubkey` and commit it. It is
   public. Until it is there, `release.mjs check` fails every tag.
2. In GitHub › Settings › Secrets and variables › Actions, add the repository
   secrets `TAURI_SIGNING_PRIVATE_KEY` (the content of `~/.tauri/wardrobe.key`)
   and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
3. Keep a backup of the private key and its password outside this computer
   (a password manager).

**If the private key or its password is lost, installed copies can never
auto-update again**: every user would have to download and install a new
version by hand once, after a new key is committed. Never commit the private key.

Local builds do not need the key: `bundle.createUpdaterArtifacts` lives only in
`src-tauri/tauri.release.conf.json`. To produce the updater files locally, set
`TAURI_SIGNING_PRIVATE_KEY` (a path or the key itself) and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, then run
`npm run tauri build -- --config src-tauri/tauri.release.conf.json`.

### Signing on macOS and Windows

There is no Apple Developer ID and no Windows certificate.

- macOS: `bundle.macOS.signingIdentity` is `"-"` (CI also sets
  `APPLE_SIGNING_IDENTITY=-`), so the bundler **ad-hoc signs** the app,
  including the Node sidecar. Apple Silicon refuses to run unsigned code, so
  this is required. `bundle.macOS.hardenedRuntime` is `false`. The hardened
  runtime only matters for notarization, and it would stop the re-signed Node
  from using its JIT without extra entitlements. Users clear the quarantine once
  per download (README, "Install on macOS").
- Windows: unsigned; SmartScreen asks once (README, "Install on Windows").

### Dry run

To exercise the pipeline without a real version, on a throwaway branch: set
the root version to a prerelease such as `0.0.1-rc1` (`npm version 0.0.1-rc1`),
push the branch and the tag `v0.0.1-rc1`, and check the draft's assets and
`latest.json`. Afterwards delete the draft and the tag
(`git push origin :refs/tags/v0.0.1-rc1`). NSIS accepts prerelease versions.
