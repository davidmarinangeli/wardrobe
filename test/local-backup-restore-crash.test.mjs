import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureArchiveRecovered, withArchiveWriteLease } from "../scripts/archive-coordinator.mjs";
import { buildArchiveInventory, validateArchive } from "../scripts/archive-store.mjs";
import { readR2SyncState } from "../scripts/cloudflare-r2-sync.mjs";
import { readLastImportResult } from "../scripts/local-backup-recovery.mjs";
import { seedPopulated } from "./helpers/r2-archive-fixture.mjs";
import { activateLocal, fakeS3, makeWorker, r2Env } from "./helpers/r2-sync-harness.mjs";
import { sentinelSettings, tempDir } from "./helpers/local-backup-fixture.mjs";
import { contentMap, makeBackupZip } from "./helpers/local-backup-import-fixture.mjs";

const CHILD = fileURLToPath(new URL("./helpers/local-backup-restore-child.mjs", import.meta.url));

function runChild(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function exists(file) {
  try { await lstat(file); return true; } catch { return false; }
}

const sameMap = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** The previous archives kept next to the data folder of `root`. */
async function keptBeside(root) {
  return (await readdir(root)).filter((name) => name.startsWith("data.before-import-"));
}

/** A local archive with the R2 sync on (a snapshot published to the fake S3). */
async function localWithR2(t, fake) {
  const root = await tempDir(t, "wardrobe-local-import-crash-");
  const dataDir = path.join(root, "data");
  await seedPopulated(dataDir, { count: 2, tag: "local", generation: 5 });
  const { worker, config } = makeWorker(t, { dataDir, fake });
  await activateLocal(worker, config);
  await worker.stop();
  return { root, dataDir };
}

test("a crash at swap boundaries is resolved by the default recovery, without any plugin: rollback or finalization, never a mixed archive", async (t) => {
  const fake = await fakeS3(t);
  const settings = sentinelSettings();
  const backup = await makeBackupZip(t, { settings });
  const backupContent = await contentMap(backup.sourceDir);
  const childEnv = (local, crashAt) => ({
    DATA_DIR: local.dataDir, ROOT: local.root, ZIP: backup.zip, CRASH_AT: String(crashAt),
    R2_ENV_JSON: JSON.stringify(r2Env(fake)), SETTINGS_GROUPS: "ai", PASSPHRASE: settings.passphrase,
  });

  // Count the boundaries of one clean run first.
  const probe = await localWithR2(t, fake);
  const clean = await runChild(childEnv(probe, 1_000_000));
  assert.match(clean.output, /^complete \d+/, clean.output);
  const total = Number(clean.output.trim().split(" ").at(-1));
  assert.ok(total > 10, `boundaries: ${total}`);
  assert.ok(sameMap(await contentMap(probe.dataDir), backupContent));
  assert.equal((await keptBeside(probe.root)).length, 1, "a clean run keeps the previous archive");

  // The last two boundaries are the rename that keeps the previous archive
  // (`keep:beside_data:before` and `:after`), after the commit marker.
  const points = [...new Set([1, 2, 3, Math.floor(total / 3), Math.floor(total / 2), total - 2, total - 1, total])];
  let index = 0;
  const outcomes = { committed: 0, rolledBackWithJournal: 0 };
  const committedWithJournal = new Set();
  for (const crashAt of points) {
    const local = await localWithR2(t, fake);
    const before = await buildArchiveInventory(local.dataDir);
    const generationBefore = JSON.parse(await readFile(path.join(local.dataDir, "archive-metadata.json"), "utf8")).archiveGeneration;
    const run = await runChild(childEnv(local, crashAt));
    assert.equal(run.code, 42, `crash ${crashAt}: ${run.output}`);
    const journal = path.join(local.dataDir, ".local-backup", "import", "restore-journal.json");
    const hadJournal = await exists(journal);

    // Startup with no plugin registered for this folder: the coordinator's
    // default recovery runs before the first writer (or explicitly).
    if (index++ % 2 === 0) await ensureArchiveRecovered(local.dataDir);
    else await withArchiveWriteLease(local.dataDir, async () => {});

    assert.equal(await exists(journal), false, `crash ${crashAt}: journal resolved`);
    const after = await buildArchiveInventory(local.dataDir);
    assert.equal((await validateArchive(local.dataDir, after)).valid, true, `crash ${crashAt}: valid archive`);
    const committed = sameMap(await contentMap(local.dataDir), backupContent);
    const kept = await keptBeside(local.root);
    if (committed) {
      const generation = JSON.parse(await readFile(path.join(local.dataDir, "archive-metadata.json"), "utf8")).archiveGeneration;
      assert.ok(generation > generationBefore, `crash ${crashAt}: generation above the previous one`);
      // The previous archive is kept, whether the crash came before or after its rename.
      assert.equal(kept.length, 1, `crash ${crashAt}: ${kept.join(", ")}`);
      assert.deepEqual(await buildArchiveInventory(path.join(local.root, kept[0])), before, `crash ${crashAt}: the kept copy is the previous archive`);
    } else {
      assert.deepEqual(after, before, `crash ${crashAt}: rolled back byte for byte`);
      assert.deepEqual(kept, [], `crash ${crashAt}: nothing kept after a rollback`);
    }

    // The R2 sync stays paused for the user's choice, whatever the outcome.
    const state = await readR2SyncState(local.dataDir);
    assert.equal(state.enabled, true, `crash ${crashAt}`);
    assert.equal(state.paused, true, `crash ${crashAt}`);
    assert.equal(state.pausedReason, "local_import", `crash ${crashAt}`);

    // The settings were never applied; the outcome says so.
    assert.equal(await exists(path.join(local.root, ".env")), false, `crash ${crashAt}: no .env`);
    const last = await readLastImportResult(local.dataDir);
    if (hadJournal) {
      outcomes[committed ? "committed" : "rolledBackWithJournal"] += 1;
      assert.ok(last, `crash ${crashAt}: last-result.json written`);
      assert.equal(last.recoveredAfterCrash, true);
      assert.equal(last.outcome, committed ? "committed" : "rolled_back");
      assert.deepEqual(last.settings, { applied: [], skipped: [{ group: "*", reason: "interrupted" }], shadowed: [] });
      if (committed) {
        committedWithJournal.add(crashAt);
        assert.equal(last.previousArchive.kept, true, `crash ${crashAt}`);
        assert.equal(last.previousArchive.location, "beside_data", `crash ${crashAt}`);
        assert.equal(last.previousArchive.name, kept[0], `crash ${crashAt}`);
      } else {
        assert.equal(last.previousArchive, null, `crash ${crashAt}`);
      }
    } else {
      assert.equal(committed, false, `crash ${crashAt}: no journal, nothing moved`);
    }
    const lastText = await readFile(path.join(local.dataDir, ".local-backup", "import", "last-result.json"), "utf8").catch(() => "");
    for (const secret of [...Object.values(settings.secrets), settings.passphrase]) assert.equal(lastText.includes(secret), false);
    assert.ok(!(await readdir(path.join(local.dataDir, ".local-backup", "import"))).includes("restore-journal.json"));
  }
  // Both recovery paths were exercised.
  assert.ok(outcomes.committed >= 1, JSON.stringify(outcomes));
  assert.ok(outcomes.rolledBackWithJournal >= 3, JSON.stringify(outcomes));
  // A crash right before and right after the rename of the previous archive: both committed, both kept.
  assert.ok(committedWithJournal.has(total - 1) && committedWithJournal.has(total), [...committedWithJournal].join(", "));
});
