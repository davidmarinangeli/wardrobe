// Child process for test/local-backup-restore-crash.test.mjs: imports the
// backup ZIP into DATA_DIR through the web import manager (with the R2 sync
// worker of R2_ENV_JSON, so it is paused first) and exits hard (no cleanup,
// like a crash) at the CRASH_AT-th swap boundary (rename or journal record).
// A clean run prints "<stage> <boundaries>".
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createLocalBackupImportManager } from "../../scripts/local-backup-restore.mjs";
import { createR2SyncWorker } from "../../scripts/cloudflare-r2-sync.mjs";
import { readCloudflareR2Config } from "../../shared/cloudflare-r2-config.mjs";
import { testClientFactory } from "./r2-sync-harness.mjs";

const dataDir = process.env.DATA_DIR;
const zip = process.env.ZIP;
const crashAt = Number(process.env.CRASH_AT);
const groups = process.env.SETTINGS_GROUPS ? process.env.SETTINGS_GROUPS.split(",") : [];
const passphrase = process.env.PASSPHRASE || null;
const r2Env = process.env.R2_ENV_JSON ? JSON.parse(process.env.R2_ENV_JSON) : null;
const config = r2Env ? readCloudflareR2Config((name) => r2Env[name] || "") : null;
const worker = config ? createR2SyncWorker({ dataDir, getConfig: () => config, clientFactory: testClientFactory, log: () => {} }) : null;

let boundary = 0;
const hook = async () => { if (++boundary === crashAt) process.exit(42); };
const manager = createLocalBackupImportManager({
  dataDir, root: process.env.ROOT, env: {}, log: () => {},
  sync: { r2Worker: () => worker },
  swapHooks: { onRename: hook, onJournalSave: hook },
});
await manager.init();

async function waitFor(stages) {
  for (;;) {
    const status = await manager.status();
    if (status && stages.includes(status.stage)) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

await manager.receiveUpload(createReadStream(zip), { contentLength: (await stat(zip)).size });
const ready = await waitFor(["ready", "failed"]);
if (ready.stage !== "ready") { process.stdout.write(`failed-preview ${JSON.stringify(ready.error)}\n`); process.exit(1); }
await manager.confirm({
  importId: ready.importId, actionToken: ready.preview.actionToken, replaceConfirmed: true,
  settings: groups.length ? { groups, passphrase } : null,
});
const done = await waitFor(["complete", "failed", "recovery_required", "ready"]);
process.stdout.write(`${done.stage} ${boundary}\n`);
process.exit(0);
