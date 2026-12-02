// Child process for test/cloudflare-r2-restore-crash.test.mjs: starts an R2
// restore of DATA_DIR from the fake S3 and exits hard (no cleanup, like a
// crash) at the CRASH_AT-th swap boundary (rename or journal record).
import { createR2ArchiveManager } from "../../scripts/cloudflare-r2-archive.mjs";
import { createR2SyncWorker } from "../../scripts/cloudflare-r2-sync.mjs";
import { readCloudflareR2Config } from "../../shared/cloudflare-r2-config.mjs";
import { testClientFactory } from "./r2-sync-harness.mjs";

const env = JSON.parse(process.env.R2_ENV_JSON);
const config = readCloudflareR2Config((name) => env[name] || "");
const dataDir = process.env.DATA_DIR;
const crashAt = Number(process.env.CRASH_AT);
let boundary = 0;
const hook = async () => { if (++boundary === crashAt) process.exit(42); };
const worker = createR2SyncWorker({ dataDir, getConfig: () => config, clientFactory: testClientFactory, log: () => {} });
const manager = createR2ArchiveManager({ dataDir, worker, getConfig: () => config, clientFactory: testClientFactory, onRename: hook, onJournalSave: hook });
await manager.init();
const preview = await manager.preview("restore");
await manager.choose({ actionToken: preview.actionToken, choice: "use-r2", operation: "restore" });
for (;;) {
  const status = await manager.status();
  if (status && ["complete", "failed", "recovery_required"].includes(status.stage)) {
    process.stdout.write(`${status.stage} ${boundary}\n`);
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
}
