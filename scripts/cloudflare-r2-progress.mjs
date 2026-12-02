/**
 * The transfer tracker shared by the R2 backup (upload) and restore
 * (download). It guarantees, within one transfer:
 *
 * - totals (`files`, `bytes`, `skippedFiles`) fixed at `begin`;
 * - monotonic counters, never above the totals (`doneFiles <= files`,
 *   `doneBytes <= bytes`), even when a file is retried: bytes of one file
 *   are credited up to the most ever sent for it;
 * - `bytesPerSecond`: an exponentially weighted average of the rate over a
 *   sliding 5 s window, `null` during the first 3 s;
 * - `etaSeconds`: remaining bytes / rate, `null` when the rate is unknown
 *   or zero.
 *
 * `snapshot()` is the JSON shape of `backup.transfer` / `restore.transfer`.
 */
export const TRANSFER_PHASES = Object.freeze(["scanning", "transferring", "verifying", "publishing", "swapping"]);

export function createTransferTracker({ now = Date.now, windowMs = 5_000, warmupMs = 3_000, alpha = 0.3 } = {}) {
  let current = null;

  function sample() {
    if (!current) return;
    const at = now();
    current.samples.push([at, current.doneBytes]);
    while (current.samples.length > 2 && at - current.samples[0][0] > windowMs) current.samples.shift();
    const [firstAt, firstBytes] = current.samples[0];
    const elapsed = (at - firstAt) / 1000;
    if (elapsed <= 0) return;
    const instant = (current.doneBytes - firstBytes) / elapsed;
    current.rate = current.rate === null ? instant : alpha * instant + (1 - alpha) * current.rate;
  }

  return {
    /** Starts a transfer with fixed totals. */
    begin({ direction, files = 0, bytes = 0, skippedFiles = 0, phase = "transferring" } = {}) {
      if (!["upload", "download"].includes(direction)) throw new TypeError("direction must be upload or download");
      const startedAtMs = now();
      current = {
        direction, phase,
        files: Math.max(0, files | 0), bytes: Math.max(0, Number(bytes) || 0), skippedFiles: Math.max(0, skippedFiles | 0),
        doneFiles: 0, doneBytes: 0, perFile: new Map(), finished: new Set(),
        startedAtMs, samples: [[startedAtMs, 0]], rate: null,
      };
      return this;
    },
    get active() { return Boolean(current); },
    phase(name) {
      if (!current) return;
      if (!TRANSFER_PHASES.includes(name)) throw new TypeError(`Unknown transfer phase ${name}`);
      current.phase = name;
    },
    /** Credits `sent` bytes of file `id` (cumulative for that file, never decreasing). */
    progress(id, sent) {
      if (!current) return;
      const previous = current.perFile.get(id) || 0;
      if (sent <= previous) return;
      current.perFile.set(id, sent);
      current.doneBytes = Math.min(current.bytes, current.doneBytes + (sent - previous));
      sample();
    },
    /** Marks file `id` complete with its full `size` credited. */
    fileDone(id, size = 0) {
      if (!current || current.finished.has(id)) return;
      this.progress(id, size);
      current.finished.add(id);
      current.doneFiles = Math.min(current.files, current.doneFiles + 1);
    },
    end() { current = null; },
    snapshot() {
      if (!current) return null;
      const elapsed = now() - current.startedAtMs;
      const rate = elapsed < warmupMs || current.rate === null ? null : Math.max(0, Math.round(current.rate));
      const remaining = Math.max(0, current.bytes - current.doneBytes);
      return {
        direction: current.direction,
        phase: current.phase,
        files: current.files,
        doneFiles: current.doneFiles,
        bytes: current.bytes,
        doneBytes: current.doneBytes,
        skippedFiles: current.skippedFiles,
        bytesPerSecond: rate,
        etaSeconds: rate ? Math.ceil(remaining / rate) : null,
        startedAt: new Date(current.startedAtMs).toISOString(),
      };
    },
  };
}
