import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, ListPartsCommand, PutObjectCommand, S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";
import { R2_REGION } from "../shared/cloudflare-r2-config.mjs";

/**
 * The S3 client for one Cloudflare R2 bucket, on the official AWS SDK v3
 * (`@aws-sdk/client-s3`, exact version pinned in package.json).
 *
 * - region `auto`, path-style URLs (`<endpoint>/<bucket>/<key>`), which R2
 *   and local S3 emulators accept;
 * - SDK retries off (`maxAttempts: 1`): the sync owns a persistent backoff;
 * - `requestChecksumCalculation` / `responseChecksumValidation` set to
 *   `WHEN_REQUIRED`: SDK releases since early 2025 add CRC32 checksums by
 *   default, which some S3-compatible services refuse. Integrity is ours:
 *   an explicit `x-amz-checksum-sha256` on uploads where asked, and a SHA-256
 *   of every downloaded byte;
 * - `requestHandler` is injectable; `fetchImpl` (a WHATWG fetch) is still
 *   accepted and wrapped in a tiny handler, so the connection-test tests and
 *   any fetch-based fake keep working.
 *
 * Failures throw `R2RequestError` carrying only the operation, HTTP status,
 * the S3 `<Code>` and flags (`network`, `aborted`, `retryable`): never the
 * response body, request headers, signed URLs or credentials.
 */

export const R2_REQUEST_TIMEOUT_MS = 15_000;

const RETRYABLE_CODES = new Set(["SlowDown", "ServiceUnavailable", "InternalError", "RequestTimeout", "RequestTimeTooSkewed", "TooManyRequests"]);
// Codes the SDK synthesizes from a bare HTTP status (HEAD responses have no body).
const SYNTHETIC_CODES = new Set(["Unknown", "UnknownError", "NotFound", "Forbidden", "BadRequest", "Error", "TimeoutError", "AbortError"]);

/** True when retrying later can succeed (network, 5xx, 429, throttling, clock skew). */
export function isRetryableR2Failure({ network = false, status = 0, code = "" } = {}) {
  return Boolean(network) || status >= 500 || status === 429 || RETRYABLE_CODES.has(code);
}

export class R2RequestError extends Error {
  constructor({ operation, status = 0, code = "", network = false, aborted = false, cause } = {}) {
    super(`R2 ${operation} failed${status ? ` with HTTP ${status}` : ""}${code ? ` (${code})` : ""}${aborted ? " (aborted)" : ""}`, cause ? { cause } : undefined);
    this.name = "R2RequestError";
    this.operation = operation;
    this.status = status;
    this.s3Code = code;
    this.network = network;
    this.aborted = aborted;
    this.retryable = !aborted && isRetryableR2Failure({ network, status, code });
    if (status === 412 || code === "PreconditionFailed") this.code = "r2_precondition_failed";
    else if (code === "NoSuchKey") this.code = "r2_not_found";
    else if (code === "NoSuchUpload") this.code = "r2_upload_not_found";
  }
}

/** The S3 error `<Code>` of an XML error body, or "". */
export function s3ErrorCode(xml) {
  const match = String(xml || "").match(/<Code>\s*([A-Za-z0-9.]{1,64})\s*<\/Code>/);
  return match ? match[1] : "";
}

function toR2Error(operation, error, signal) {
  if (error instanceof R2RequestError) return error;
  const status = Number(error?.$metadata?.httpStatusCode) || 0;
  const aborted = Boolean(signal?.aborted) || error?.name === "AbortError";
  if (!status) return new R2RequestError({ operation, network: true, aborted });
  let code = typeof error?.Code === "string" ? error.Code : typeof error?.name === "string" ? error.name : "";
  if (!/^[A-Za-z][A-Za-z0-9.]{0,63}$/.test(code) || SYNTHETIC_CODES.has(code)) code = "";
  return new R2RequestError({ operation, status, code, aborted });
}

/** Hex SHA-256 → the base64 form S3 checksum headers use. */
export function sha256Base64(hex) {
  return Buffer.from(hex, "hex").toString("base64");
}

/**
 * A request handler over a WHATWG `fetch`: the SDK's HttpRequest becomes a
 * `Request`, the `Response` becomes the SDK's response shape. `timeoutMs`
 * bounds each whole request.
 */
export function createFetchRequestHandler(fetchImpl, { timeoutMs = R2_REQUEST_TIMEOUT_MS } = {}) {
  return {
    metadata: { handlerProtocol: "http/1.1" },
    async handle(request, { abortSignal } = {}) {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(request.query || {})) {
        if (Array.isArray(value)) for (const item of value) query.append(name, item);
        else if (value === null || value === undefined) query.append(name, "");
        else query.append(name, value);
      }
      const search = query.toString();
      const url = `${request.protocol}//${request.hostname}${request.port ? `:${request.port}` : ""}${request.path}${search ? `?${search}` : ""}`;
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers || {})) {
        if (!["host", "content-length", "transfer-encoding"].includes(name.toLowerCase())) headers.set(name, value);
      }
      let body = request.body;
      if (body instanceof Readable) body = Readable.toWeb(body);
      const signals = [AbortSignal.timeout(timeoutMs)];
      if (abortSignal) signals.push(abortSignal);
      const init = { method: request.method, headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : body, duplex: "half" };
      const response = await fetchImpl(new Request(url, init), { signal: AbortSignal.any(signals) });
      const responseHeaders = {};
      response.headers.forEach((value, name) => { responseHeaders[name] = value; });
      return {
        response: {
          statusCode: response.status,
          reason: response.statusText,
          headers: responseHeaders,
          body: response.body ? Readable.fromWeb(response.body) : Readable.from([]),
        },
      };
    },
    updateHttpClientConfig() {},
    httpHandlerConfigs() { return {}; },
    destroy() {},
  };
}

async function readAll(body, maxBytes = Infinity) {
  if (!body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) {
      body.destroy?.();
      throw Object.assign(new Error("R2 object too large"), { code: "r2_layout_invalid" });
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function unquote(etag) {
  return typeof etag === "string" ? etag.replace(/^W\//, "").replace(/"/g, "") : null;
}

export function createR2Client({
  endpoint, bucket, accessKeyId, secretAccessKey, requestHandler, fetchImpl,
  timeoutMs = R2_REQUEST_TIMEOUT_MS, maxAttempts = 1,
} = {}) {
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new TypeError("endpoint, bucket and credentials are required");
  const handler = requestHandler
    || (fetchImpl ? createFetchRequestHandler(fetchImpl, { timeoutMs }) : { requestTimeout: timeoutMs, connectionTimeout: timeoutMs });
  const s3 = new S3Client({
    endpoint: String(endpoint).replace(/\/+$/, ""),
    region: R2_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: handler,
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
  });
  // Keep the URLs of the previous client: no `x-id=<Operation>` query (R2
  // ignores it) and the bucket-level listing on `/<bucket>`, not `/<bucket>/`.
  // Runs at the build step, before signing.
  s3.middlewareStack.add((next) => async (args) => {
    const request = args.request;
    if (request && typeof request === "object" && request.query) {
      delete request.query["x-id"];
      if (request.path === `/${encodeURIComponent(bucket)}/`) request.path = `/${encodeURIComponent(bucket)}`;
    }
    return next(args);
  }, { step: "build", name: "wardrobeR2CanonicalUrl", priority: "low" });

  /**
   * One SDK call with a deadline: `timeoutMs`, plus time for the body at a
   * floor of 256 KiB/s for uploads (`bytes`). The SDK's own socket timeout is
   * not relied on. A deadline is a retryable network failure; the caller's
   * `signal` (shutdown) is an abort, not retryable.
   */
  async function send(operation, command, signal, { bytes = 0 } = {}) {
    const deadline = new AbortController();
    const limit = timeoutMs + Math.ceil((Number(bytes) || 0) / (256 * 1024)) * 1000;
    const timer = setTimeout(() => deadline.abort(new Error("R2 request deadline")), limit);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    try { return await s3.send(command, { abortSignal: combined }); }
    catch (error) {
      if (deadline.signal.aborted && !signal?.aborted) throw new R2RequestError({ operation, network: true });
      throw toR2Error(operation, error, signal);
    } finally { clearTimeout(timer); }
  }

  const isMissing = (error) => error.status === 404 && (error.s3Code === "NoSuchKey" || error.s3Code === "");

  return {
    bucket,
    /** ListObjectsV2 → `{ keyCount }`. Never ListBuckets: bucket-scoped tokens may not call it. */
    async listObjects({ prefix = "", maxKeys = 1, signal } = {}) {
      const output = await send("list", new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix || undefined, MaxKeys: maxKeys }), signal);
      const count = Number(output.KeyCount ?? (output.Contents?.length || 0));
      return { keyCount: Number.isFinite(count) ? count : 0 };
    },

    /**
     * One ListObjectsV2 page → `{ keys: [{ key, size, lastModified, etag }], nextToken }`.
     * A truncated page without a continuation token is an error, never a
     * shorter listing.
     */
    async listKeys({ prefix = "", continuationToken, maxKeys = 1000, signal } = {}) {
      const output = await send("list", new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix || undefined, ContinuationToken: continuationToken || undefined, MaxKeys: maxKeys }), signal);
      if (output.Contents !== undefined && !Array.isArray(output.Contents)) throw new R2RequestError({ operation: "list", status: 200, code: "MalformedListing" });
      if (output.IsTruncated && !output.NextContinuationToken) throw new R2RequestError({ operation: "list", status: 200, code: "MalformedListing" });
      const keys = (output.Contents || []).map((entry) => {
        if (typeof entry.Key !== "string") throw new R2RequestError({ operation: "list", status: 200, code: "MalformedListing" });
        return { key: entry.Key, size: Number(entry.Size) || 0, lastModified: entry.LastModified ? new Date(entry.LastModified).getTime() : null, etag: unquote(entry.ETag) };
      });
      return { keys, nextToken: output.IsTruncated ? output.NextContinuationToken : null };
    },

    /** Every key under a prefix, page by page; any failed page throws (never a partial list). */
    async listAllKeys({ prefix = "", signal, maxPages = 10_000 } = {}) {
      const all = [];
      let token = null;
      for (let page = 0; page < maxPages; page += 1) {
        const result = await this.listKeys({ prefix, continuationToken: token, signal });
        all.push(...result.keys);
        if (!result.nextToken) return all;
        if (result.nextToken === token) throw new R2RequestError({ operation: "list", status: 200, code: "MalformedListing" });
        token = result.nextToken;
      }
      throw new R2RequestError({ operation: "list", status: 200, code: "MalformedListing" });
    },

    /**
     * PUT → `{ etag }`. The third argument is the content type (connection
     * test) or `{ contentType, contentLength, checksumSha256 (hex),
     * contentMd5 (base64), ifMatch, ifNoneMatch, metadata, signal }`.
     */
    async putObject(key, body, options = {}) {
      const opts = typeof options === "string" ? { contentType: options } : options;
      const output = await send("put", new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body,
        ContentType: opts.contentType || "application/octet-stream",
        ContentLength: opts.contentLength,
        ChecksumSHA256: opts.checksumSha256 ? sha256Base64(opts.checksumSha256) : undefined,
        ContentMD5: opts.contentMd5,
        IfMatch: opts.ifMatch ? `"${unquote(opts.ifMatch)}"` : undefined,
        IfNoneMatch: opts.ifNoneMatch,
        Metadata: opts.metadata,
      }), opts.signal, { bytes: opts.contentLength ?? body?.length });
      return { etag: unquote(output.ETag) };
    },

    /** GET → `{ bytes }` (Uint8Array), as the connection test expects. */
    async getObject(key, { signal } = {}) {
      const output = await send("get", new GetObjectCommand({ Bucket: bucket, Key: key }), signal);
      try { return { bytes: new Uint8Array(await readAll(output.Body)) }; }
      catch (error) { throw toR2Error("get", error, signal); }
    },

    /**
     * Streaming GET → `{ body (Readable), size, etag, contentRange }`, or null
     * when the key does not exist. `range` is `{ start, end? }` (inclusive).
     */
    async getObjectStream(key, { range, signal } = {}) {
      let output;
      try {
        output = await send("get", new GetObjectCommand({ Bucket: bucket, Key: key, Range: range ? `bytes=${range.start}-${range.end ?? ""}` : undefined }), signal);
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
      return { body: output.Body, size: Number(output.ContentLength), etag: unquote(output.ETag), contentRange: output.ContentRange || null };
    },

    /** GET of a small JSON document → `{ value, etag, bytes }`, or null on 404. */
    async getJson(key, { maxBytes = 64 * 1024, signal } = {}) {
      const object = await this.getObjectStream(key, { signal });
      if (!object) return null;
      let bytes;
      try { bytes = await readAll(object.body, maxBytes); }
      catch (error) {
        if (error?.code === "r2_layout_invalid") throw error;
        throw toR2Error("get", error, signal);
      }
      let value;
      try { value = JSON.parse(bytes.toString("utf8")); }
      catch { throw Object.assign(new Error("R2 document is not JSON"), { code: "r2_layout_invalid", retryable: false }); }
      return { value, etag: object.etag, bytes };
    },

    /** HEAD → `{ size, etag, metadata }`, or null on 404. The size may be unreliable through Cloudflare's edge. */
    async headObject(key, { signal } = {}) {
      try {
        const output = await send("head", new HeadObjectCommand({ Bucket: bucket, Key: key }), signal);
        return { size: Number(output.ContentLength), etag: unquote(output.ETag), metadata: output.Metadata || {} };
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },

    async deleteObject(key, { signal } = {}) {
      await send("delete", new DeleteObjectCommand({ Bucket: bucket, Key: key }), signal);
    },

    /** CreateMultipartUpload → `{ uploadId }`. */
    async createMultipart(key, { contentType = "application/octet-stream", metadata, checksumAlgorithm, signal } = {}) {
      const output = await send("create", new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType, Metadata: metadata, ChecksumAlgorithm: checksumAlgorithm }), signal);
      if (!output.UploadId) throw new R2RequestError({ operation: "create", status: 200, code: "MalformedResponse" });
      return { uploadId: output.UploadId };
    },

    /** UploadPart → `{ etag }`. */
    async uploadPart({ key, uploadId, partNumber, body, contentLength, checksumSha256, signal }) {
      const output = await send("part", new UploadPartCommand({
        Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: contentLength,
        ChecksumSHA256: checksumSha256 ? sha256Base64(checksumSha256) : undefined,
      }), signal, { bytes: contentLength ?? body?.length });
      return { etag: unquote(output.ETag) };
    },

    /** Every confirmed part → `[{ partNumber, etag, size }]`, or null when the upload no longer exists. */
    async listParts({ key, uploadId, signal }) {
      const parts = [];
      let marker;
      for (let page = 0; page < 100; page += 1) {
        let output;
        try {
          output = await send("listParts", new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }), signal);
        } catch (error) {
          if (error.status === 404) return null;
          throw error;
        }
        for (const part of output.Parts || []) parts.push({ partNumber: Number(part.PartNumber), etag: unquote(part.ETag), size: Number(part.Size) });
        if (!output.IsTruncated) return parts.sort((a, b) => a.partNumber - b.partNumber);
        if (!output.NextPartNumberMarker || String(output.NextPartNumberMarker) === String(marker)) throw new R2RequestError({ operation: "listParts", status: 200, code: "MalformedListing" });
        marker = output.NextPartNumberMarker;
      }
      throw new R2RequestError({ operation: "listParts", status: 200, code: "MalformedListing" });
    },

    /** CompleteMultipartUpload → `{ etag }`. `parts`: `[{ partNumber, etag }]` in order. */
    async completeMultipart({ key, uploadId, parts, ifNoneMatch, ifMatch, signal }) {
      const output = await send("complete", new CompleteMultipartUploadCommand({
        Bucket: bucket, Key: key, UploadId: uploadId,
        MultipartUpload: { Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: `"${unquote(part.etag)}"` })) },
        IfNoneMatch: ifNoneMatch, IfMatch: ifMatch ? `"${unquote(ifMatch)}"` : undefined,
      }), signal);
      return { etag: unquote(output.ETag) };
    },

    async abortMultipart({ key, uploadId, signal }) {
      try { await send("abort", new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }), signal); }
      catch (error) { if (error.status !== 404) throw error; }
    },

    destroy() { s3.destroy(); },
  };
}
