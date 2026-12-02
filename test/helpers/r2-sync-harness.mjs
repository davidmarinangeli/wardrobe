import { createR2Client } from "../../scripts/cloudflare-r2-client.mjs";
import { createR2SyncWorker } from "../../scripts/cloudflare-r2-sync.mjs";
import { r2Fingerprints } from "../../scripts/cloudflare-r2-verify.mjs";
import { readCloudflareR2Config } from "../../shared/cloudflare-r2-config.mjs";
import { startFakeS3 } from "./fake-s3.mjs";

export const TEST_ACCESS_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
export const TEST_SECRET = "5ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e75ec4e7abcd";

export function r2Env(fake, { prefix = "wardrobe" } = {}) {
  return {
    CLOUDFLARE_R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_R2_BUCKET: fake.bucket,
    CLOUDFLARE_R2_PREFIX: prefix,
    CLOUDFLARE_R2_ACCESS_KEY_ID: TEST_ACCESS_KEY,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: TEST_SECRET,
    CLOUDFLARE_R2_ENDPOINT: fake.endpoint,
  };
}

export function r2Config(fake, options) {
  const env = r2Env(fake, options);
  return readCloudflareR2Config((name) => env[name] || "");
}

export const testClientFactory = (config) => createR2Client({ endpoint: config.endpoint, bucket: config.values.bucket, ...config.credentials, timeoutMs: 5_000 });

export async function fakeS3(t, options = {}) {
  const fake = await startFakeS3({ minPartSize: 1024, ...options });
  t.after(() => fake.close());
  return fake;
}

/** A clock tests move by hand. */
export function manualClock(start = Date.parse("2026-12-02T10:00:00.000Z")) {
  let current = start;
  const now = () => current;
  now.advance = (ms) => { current += ms; };
  return now;
}

export function makeWorker(t, { dataDir, fake, config = r2Config(fake), now = manualClock(), limits = {}, intervals = {}, hostname = "Test-PC", log = () => {} }) {
  const worker = createR2SyncWorker({
    dataDir, getConfig: () => config, clientFactory: testClientFactory, now, hostname, log,
    limits: { multipartThreshold: 64 * 1024, partSize: 16 * 1024, ...limits },
    intervals: { stopTimeoutMs: 2_000, ...intervals },
  });
  t.after(() => worker.stop());
  return { worker, config, now };
}

export async function activateLocal(worker, config, { remote = null, choice = "use-local" } = {}) {
  await worker.activate({ choice, remote, targetFingerprints: r2Fingerprints(config) });
  // The activation queues a forced cycle; this waits for it (cycles are serialized).
  return worker.runOnce();
}
