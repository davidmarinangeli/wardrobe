import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  deriveR2Endpoint,
  normalizeR2Field,
  parseR2EndpointPaste,
  r2Hint,
  r2KeyPrefix,
  readCloudflareR2Config,
  R2_ENV,
  validateR2Field,
  validateR2Values,
} from "../shared/cloudflare-r2-config.mjs";

const fixture = JSON.parse(readFileSync(new URL("../shared/fixtures/cloudflare-r2-validation.json", import.meta.url), "utf8"));
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const SECRET = "f".repeat(64);

test("every shared field case normalizes and validates as the fixture says", () => {
  for (const item of fixture.fields) {
    const normalized = normalizeR2Field(item.field, item.input);
    assert.equal(normalized, item.normalized, `${item.field} ${JSON.stringify(item.input)}`);
    const { error, warning } = validateR2Field(item.field, normalized);
    assert.equal(!error, item.valid, `${item.field} ${JSON.stringify(item.input)}: ${error}`);
    assert.equal(Boolean(warning), item.warning, `${item.field} ${JSON.stringify(item.input)} warning`);
  }
});

test("endpoint paste, derived endpoints and hints follow the fixture", () => {
  for (const item of fixture.endpointPaste) {
    const parsed = parseR2EndpointPaste(item.input);
    assert.deepEqual(parsed, item.accountId ? { accountId: item.accountId, jurisdiction: item.jurisdiction } : null, item.input);
  }
  for (const item of fixture.endpoints) assert.equal(deriveR2Endpoint(item.accountId, item.jurisdiction), item.endpoint);
  assert.equal(deriveR2Endpoint("nope", "eu"), null);
  for (const item of fixture.hints) assert.equal(r2Hint(item.input), item.hint);
  assert.equal(r2Hint(""), null);
});

test("key prefix always ends with a slash unless it is the bucket root", () => {
  assert.equal(r2KeyPrefix(""), "");
  assert.equal(r2KeyPrefix("/wardrobe/"), "wardrobe/");
  assert.equal(r2KeyPrefix("a/b"), "a/b/");
});

test("validateR2Values reports required, invalid and warning fields separately", () => {
  const result = validateR2Values({ accountId: ACCOUNT.toUpperCase(), bucket: "Bad", accessKeyId: "AKIAEXAMPLEKEY123456" }, { required: ["accountId", "bucket", "secretAccessKey"] });
  assert.equal(result.valid, false);
  assert.equal(result.values.accountId, ACCOUNT);
  assert.ok(result.fields.bucket);
  assert.ok(result.fields.secretAccessKey);
  assert.ok(!result.fields.accountId);
  assert.ok(result.warnings.accessKeyId);
  assert.ok(validateR2Values({ unknown: "x" }).fields.unknown);
  assert.ok(validateR2Values({ bucket: 12 }).fields.bucket);
});

test("readCloudflareR2Config distinguishes unconfigured, incomplete, invalid and configured", () => {
  assert.equal(readCloudflareR2Config({}).state, "unconfigured");
  // A jurisdiction alone is a default, not a half configuration.
  assert.equal(readCloudflareR2Config({ [R2_ENV.jurisdiction]: "eu" }).state, "unconfigured");

  const partial = readCloudflareR2Config({ [R2_ENV.accountId]: ACCOUNT, [R2_ENV.bucket]: "wardrobe" });
  assert.equal(partial.state, "configuration_incomplete");
  assert.deepEqual(partial.missing, ["accessKeyId", "secretAccessKey"]);

  const invalid = readCloudflareR2Config({ [R2_ENV.accountId]: "x", [R2_ENV.bucket]: "wardrobe" });
  assert.equal(invalid.state, "configuration_invalid");
  assert.deepEqual(invalid.invalid, ["accountId"]);

  const full = {
    [R2_ENV.accountId]: ` ${ACCOUNT.toUpperCase()} `,
    [R2_ENV.jurisdiction]: "eu",
    [R2_ENV.bucket]: "wardrobe-backup",
    [R2_ENV.prefix]: "/wardrobe/",
    [R2_ENV.accessKeyId]: ACCOUNT,
    [R2_ENV.secretAccessKey]: SECRET,
  };
  const configured = readCloudflareR2Config((name) => full[name]);
  assert.equal(configured.state, "configured");
  assert.equal(configured.configured, true);
  assert.equal(configured.endpoint, `https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);
  assert.equal(configured.keyPrefix, "wardrobe/");
  assert.equal(configured.values.prefix, "wardrobe");
  assert.equal(configured.endpointOverridden, false);

  const overridden = readCloudflareR2Config({ ...full, [R2_ENV.endpoint]: "http://127.0.0.1:9000/" });
  assert.equal(overridden.endpoint, "http://127.0.0.1:9000");
  assert.equal(overridden.endpointOverridden, true);
  const badOverride = readCloudflareR2Config({ ...full, [R2_ENV.endpoint]: "http://example.com" });
  assert.equal(badOverride.state, "configuration_invalid");
  assert.deepEqual(badOverride.invalid, ["endpoint"]);
});
