import { createHash, randomUUID } from "node:crypto";
import http from "node:http";

/**
 * An in-memory S3 server on loopback for the R2 tests (never a real bucket).
 * The AWS SDK reaches it through `CLOUDFLARE_R2_ENDPOINT` / the client's
 * `endpoint` with path-style URLs (`/<bucket>/<key>`).
 *
 * Covered: PutObject, GetObject (Range), HeadObject, DeleteObject,
 * ListObjectsV2 (pagination), multipart (create, upload part, list parts,
 * complete, abort) with R2's "equal parts except the last" rule, atomic
 * If-Match / If-None-Match on PutObject and CompleteMultipartUpload,
 * x-amz-checksum-sha256 and Content-MD5 verification, MD5 ETags (and
 * `"<md5>-N"` for multipart). The signature is required but not verified.
 *
 * Faults: `fail({ op, key, times, kind, ms })` where op is one of put, get,
 * head, delete, list, create, part, listParts, complete, abort ("*" = any),
 * key a string, RegExp or predicate, and kind one of 500, slowdown, reset,
 * truncate, lostAck (apply, then drop the connection), skew, denied,
 * latency (`ms`), hang.
 *
 * `counts` tracks operations and Class A / Class B totals for cost tests.
 */
const xmlEscape = (value) => String(value).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]));
const md5 = (bytes) => createHash("md5").update(bytes).digest();
const CLASS_A = new Set(["put", "list", "create", "part", "complete", "listParts"]);
const CLASS_B = new Set(["get", "head"]);

export async function startFakeS3({ bucket = "wardrobe-backup", minPartSize = 5 * 1024 * 1024, listPageSize = 1000 } = {}) {
  const objects = new Map();
  const uploads = new Map();
  const faults = [];
  const log = [];
  const counts = { classA: 0, classB: 0, byOp: {} };
  const sockets = new Set();

  function count(op) {
    counts.byOp[op] = (counts.byOp[op] || 0) + 1;
    if (CLASS_A.has(op)) counts.classA += 1;
    if (CLASS_B.has(op)) counts.classB += 1;
  }

  function matchFault(op, key) {
    for (const fault of faults) {
      if (fault.times <= 0) continue;
      if (fault.op !== "*" && fault.op !== op) continue;
      if (fault.key !== undefined) {
        const ok = typeof fault.key === "function" ? fault.key(key) : fault.key instanceof RegExp ? fault.key.test(key) : fault.key === key;
        if (!ok) continue;
      }
      fault.times -= 1;
      return fault;
    }
    return null;
  }

  function sendXml(res, status, body, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/xml", ...headers });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
  }
  function sendError(res, status, code, method) {
    if (method === "HEAD") { res.writeHead(status); res.end(); return; }
    sendXml(res, status, `<Error><Code>${code}</Code><Message>fake ${code}</Message></Error>`);
  }

  function operation(method, query, key) {
    if (!key) {
      if (method === "GET" && query.get("list-type") === "2") return "list";
      return "bucket";
    }
    if (method === "POST" && query.has("uploads")) return "create";
    if (method === "POST" && query.has("uploadId")) return "complete";
    if (method === "PUT" && query.has("uploadId")) return "part";
    if (method === "GET" && query.has("uploadId")) return "listParts";
    if (method === "DELETE" && query.has("uploadId")) return "abort";
    return { PUT: "put", GET: "get", HEAD: "head", DELETE: "delete" }[method] || "unknown";
  }

  function etagOf(object) { return `"${object.etag}"`; }

  function checkPreconditions(req, existing) {
    const ifNoneMatch = req.headers["if-none-match"];
    const ifMatch = req.headers["if-match"];
    if (ifNoneMatch === "*" && existing) return false;
    if (ifMatch !== undefined && (!existing || ifMatch.replace(/"/g, "") !== existing.etag)) return false;
    return true;
  }

  function checksumOk(req, bytes) {
    const sha = req.headers["x-amz-checksum-sha256"];
    if (sha && createHash("sha256").update(bytes).digest("base64") !== sha) return "BadDigest";
    const contentMd5 = req.headers["content-md5"];
    if (contentMd5 && md5(bytes).toString("base64") !== contentMd5) return "BadDigest";
    return null;
  }

  function metadataOf(req) {
    const metadata = {};
    for (const [name, value] of Object.entries(req.headers)) if (name.startsWith("x-amz-meta-")) metadata[name.slice("x-amz-meta-".length)] = value;
    return metadata;
  }

  function parseRange(header, size) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(header || "");
    if (!match) return null;
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start >= size || end < start) return "invalid";
    return { start, end };
  }

  async function handle(req, res, body) {
    const url = new URL(req.url, "http://localhost");
    const query = url.searchParams;
    const segments = url.pathname.split("/").slice(1);
    const requestBucket = decodeURIComponent(segments.shift() || "");
    const key = segments.map(decodeURIComponent).join("/");
    const op = operation(req.method, query, key);
    log.push({ method: req.method, op, key, query: url.search, headers: { ...req.headers } });
    count(op);
    if (!String(req.headers.authorization || "").startsWith("AWS4-HMAC-SHA256 ")) return sendError(res, 403, "AccessDenied", req.method);
    if (requestBucket !== bucket) return sendError(res, 404, "NoSuchBucket", req.method);

    const fault = matchFault(op, key);
    let lostAck = false;
    if (fault) {
      switch (fault.kind) {
        case "latency": await new Promise((resolve) => setTimeout(resolve, fault.ms || 50)); break;
        case "hang": return; // never answers
        case "500": return sendError(res, 500, "InternalError", req.method);
        case "slowdown": return sendError(res, 503, "SlowDown", req.method);
        case "skew": return sendError(res, 403, "RequestTimeTooSkewed", req.method);
        case "denied": return sendError(res, 403, "AccessDenied", req.method);
        case "reset": req.socket.destroy(); return;
        case "lostAck": lostAck = true; break;
        case "truncate": break;
        default: break;
      }
    }
    const answer = (fn) => {
      if (lostAck) { req.socket.destroy(); return; }
      fn();
    };

    if (op === "list") {
      const prefix = query.get("prefix") || "";
      const max = Math.min(Number(query.get("max-keys") || 1000), listPageSize);
      const after = query.get("continuation-token") ? Buffer.from(query.get("continuation-token"), "base64url").toString("utf8") : (query.get("start-after") || "");
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
      const page = keys.slice(0, max);
      const truncated = keys.length > page.length;
      const contents = page.map((k) => {
        const o = objects.get(k);
        return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(o.lastModified).toISOString()}</LastModified><ETag>${xmlEscape(etagOf(o))}</ETag><Size>${o.bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      }).join("");
      const next = truncated ? `<NextContinuationToken>${Buffer.from(page.at(-1)).toString("base64url")}</NextContinuationToken>` : "";
      const xml = `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${next}</ListBucketResult>`;
      if (fault?.kind === "truncate") {
        res.writeHead(200, { "Content-Type": "application/xml", "Content-Length": String(xml.length + 100) });
        res.write(`<?xml version="1.0" encoding="UTF-8"?>${xml.slice(0, Math.floor(xml.length / 2))}`);
        req.socket.destroy();
        return;
      }
      return sendXml(res, 200, xml);
    }

    if (op === "put") {
      const existing = objects.get(key);
      if (!checkPreconditions(req, existing)) return sendError(res, 412, "PreconditionFailed", req.method);
      const bad = checksumOk(req, body);
      if (bad) return sendError(res, 400, bad, req.method);
      const object = { bytes: body, etag: md5(body).toString("hex"), metadata: metadataOf(req), contentType: req.headers["content-type"] || "application/octet-stream", lastModified: Date.now() };
      objects.set(key, object);
      return answer(() => { res.writeHead(200, { ETag: etagOf(object) }); res.end(); });
    }

    if (op === "get" || op === "head") {
      const object = objects.get(key);
      if (!object) return sendError(res, 404, "NoSuchKey", req.method);
      const range = parseRange(req.headers.range, object.bytes.length);
      if (range === "invalid") return sendError(res, 416, "InvalidRange", req.method);
      const slice = range ? object.bytes.subarray(range.start, range.end + 1) : object.bytes;
      const headers = {
        ETag: etagOf(object), "Content-Type": object.contentType, "Content-Length": String(slice.length),
        "Last-Modified": new Date(object.lastModified).toUTCString(), "Accept-Ranges": "bytes",
        ...Object.fromEntries(Object.entries(object.metadata).map(([name, value]) => [`x-amz-meta-${name}`, value])),
      };
      if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${object.bytes.length}`;
      res.writeHead(range ? 206 : 200, headers);
      if (op === "head") return res.end();
      if (fault?.kind === "truncate") { res.write(slice.subarray(0, Math.floor(slice.length / 2))); req.socket.destroy(); return; }
      return res.end(slice);
    }

    if (op === "delete") {
      objects.delete(key);
      return answer(() => { res.writeHead(204); res.end(); });
    }

    if (op === "create") {
      const uploadId = randomUUID().replace(/-/g, "");
      uploads.set(uploadId, { key, parts: new Map(), metadata: metadataOf(req), contentType: req.headers["content-type"] || "application/octet-stream", createdAt: Date.now() });
      return answer(() => sendXml(res, 200, `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`));
    }

    if (op === "part") {
      const upload = uploads.get(query.get("uploadId"));
      if (!upload || upload.key !== key) return sendError(res, 404, "NoSuchUpload", req.method);
      const bad = checksumOk(req, body);
      if (bad) return sendError(res, 400, bad, req.method);
      const partNumber = Number(query.get("partNumber"));
      const etag = md5(body).toString("hex");
      upload.parts.set(partNumber, { bytes: body, etag, lastModified: Date.now() });
      return answer(() => { res.writeHead(200, { ETag: `"${etag}"` }); res.end(); });
    }

    if (op === "listParts") {
      const upload = uploads.get(query.get("uploadId"));
      if (!upload || upload.key !== key) return sendError(res, 404, "NoSuchUpload", req.method);
      const marker = Number(query.get("part-number-marker") || 0);
      const max = Number(query.get("max-parts") || 1000);
      const numbers = [...upload.parts.keys()].filter((n) => n > marker).sort((a, b) => a - b);
      const page = numbers.slice(0, max);
      const truncated = numbers.length > page.length;
      const parts = page.map((n) => `<Part><PartNumber>${n}</PartNumber><ETag>"${upload.parts.get(n).etag}"</ETag><Size>${upload.parts.get(n).bytes.length}</Size><LastModified>${new Date(upload.parts.get(n).lastModified).toISOString()}</LastModified></Part>`).join("");
      return sendXml(res, 200, `<ListPartsResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${query.get("uploadId")}</UploadId><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextPartNumberMarker>${page.at(-1)}</NextPartNumberMarker>` : ""}${parts}</ListPartsResult>`);
    }

    if (op === "complete") {
      const uploadId = query.get("uploadId");
      const upload = uploads.get(uploadId);
      if (!upload || upload.key !== key) return sendError(res, 404, "NoSuchUpload", req.method);
      const xml = body.toString("utf8");
      const requested = [...xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((match) => ({
        n: Number(/<PartNumber>(\d+)<\/PartNumber>/.exec(match[1])?.[1]),
        etag: (/<ETag>([^<]*)<\/ETag>/.exec(match[1])?.[1] || "").replace(/&quot;|"/g, ""),
      }));
      if (!requested.length) return sendError(res, 400, "MalformedXML", req.method);
      const chosen = [];
      for (const [index, part] of requested.entries()) {
        const stored = upload.parts.get(part.n);
        if (!stored || stored.etag !== part.etag || (index > 0 && requested[index - 1].n >= part.n)) return sendError(res, 400, "InvalidPart", req.method);
        chosen.push(stored);
      }
      const first = chosen[0].bytes.length;
      for (const [index, part] of chosen.entries()) {
        const last = index === chosen.length - 1;
        if (!last && (part.bytes.length !== first || part.bytes.length < minPartSize)) return sendError(res, 400, "InvalidPart", req.method);
        if (last && part.bytes.length > first) return sendError(res, 400, "InvalidPart", req.method);
      }
      const existing = objects.get(key);
      if (!checkPreconditions(req, existing)) return sendError(res, 412, "PreconditionFailed", req.method);
      const bytes = Buffer.concat(chosen.map((part) => part.bytes));
      const etag = `${md5(Buffer.concat(chosen.map((part) => md5(part.bytes)))).toString("hex")}-${chosen.length}`;
      const object = { bytes, etag, metadata: upload.metadata, contentType: upload.contentType, lastModified: Date.now() };
      objects.set(key, object);
      uploads.delete(uploadId);
      return answer(() => sendXml(res, 200, `<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`));
    }

    if (op === "abort") {
      uploads.delete(query.get("uploadId"));
      res.writeHead(204); res.end(); return;
    }

    return sendError(res, 400, "NotImplemented", req.method);
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      handle(req, res, Buffer.concat(chunks)).catch(() => { try { sendError(res, 500, "InternalError", req.method); } catch { /* closed */ } });
    });
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  return {
    endpoint,
    bucket,
    objects,
    uploads,
    log,
    counts,
    fail(fault) { faults.push({ times: 1, op: "*", ...fault }); },
    clearFaults() { faults.length = 0; },
    resetCounts() { counts.classA = 0; counts.classB = 0; counts.byOp = {}; log.length = 0; },
    /** Bytes of an object (or undefined). */
    get(key) { return objects.get(key)?.bytes; },
    keys(prefix = "") { return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort(); },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Client options for a fake: endpoint, bucket and throwaway credentials. */
export function fakeClientOptions(fake, extra = {}) {
  return { endpoint: fake.endpoint, bucket: fake.bucket, accessKeyId: "AKIAFAKEFAKEFAKEFAKE0000", secretAccessKey: "fake-secret-0000000000000000000000000000000000", ...extra };
}
