// The Cloudflare R2 screen against a fake Rust side: the destination goes
// through set_config, the credential pair through r2_set_credentials, the
// connection test through r2_verify. No secret ever comes back.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { R2Section } from "../src/sections/R2Section.jsx";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ACCESS_KEY_ID = "abcdef0123456789abcdef0123456789";
const SECRET = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const RUNNING = { state: "running", port: 5173 };

function configView(r2 = {}, overrides = []) {
  return {
    config: {
      overrides,
      cloudflare_r2: { account_id: "", jurisdiction: null, bucket: "", prefix: "", ...r2 },
    },
    r2_endpoint: null,
  };
}

function secretsView(stored) {
  const status = (name) => (stored.has(name) ? { present: true, hint: `…${stored.get(name).slice(-4)}` } : { present: false, hint: null });
  return {
    CLOUDFLARE_R2_ACCESS_KEY_ID: status("CLOUDFLARE_R2_ACCESS_KEY_ID"),
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: status("CLOUDFLARE_R2_SECRET_ACCESS_KEY"),
  };
}

function backend({ verify = { verification: { ok: true, checkedAt: new Date().toISOString(), current: true, capabilities: { list: true, write: true, delete: true }, error: null } }, verifyError = null, status = null } = {}) {
  const calls = [];
  const stored = new Map();
  mockIPC((cmd, args) => {
    calls.push([cmd, args]);
    switch (cmd) {
      case "set_config": return configView();
      case "r2_set_credentials":
        stored.set("CLOUDFLARE_R2_ACCESS_KEY_ID", args.accessKeyId);
        stored.set("CLOUDFLARE_R2_SECRET_ACCESS_KEY", args.secretAccessKey);
        return null;
      case "r2_clear_credentials": stored.clear(); return null;
      case "r2_status": return status;
      case "r2_verify":
        if (verifyError) throw verifyError;
        return verify;
      case "open_help": return null;
      default: throw new Error(`unexpected command ${cmd}`);
    }
  });
  return { calls, stored, commands: () => calls.map(([cmd]) => cmd) };
}

let container;
let root;

async function settle() {
  for (let i = 0; i < 6; i += 1) await act(async () => { await Promise.resolve(); });
}

async function render(element) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
}

async function rerender(element) {
  await act(async () => { root.render(element); });
  await settle();
}

async function click(node) {
  expect(node, "element to click").toBeTruthy();
  await act(async () => { node.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
}

async function type(node, value) {
  const proto = node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(node, value);
  await act(async () => { node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })); });
  await settle();
}

async function submit(form) {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
}

const byText = (selector, text) => [...container.querySelectorAll(selector)].find((node) => node.textContent.trim() === text);
const testId = (id) => container.querySelector(`[data-testid="${id}"]`);
const field = (label) => [...container.querySelectorAll("label.field")].find((node) => node.querySelector(".field-label")?.textContent.trim() === label);
const input = (label) => field(label).querySelector("input, select");

beforeEach(() => { document.body.innerHTML = ""; });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  clearMocks();
  vi.restoreAllMocks();
});

describe("Cloudflare R2 section", () => {
  it("validates the destination, fills it from a pasted endpoint and saves it normalized", async () => {
    const fake = backend();
    const onConfigChanged = vi.fn();
    await render(<R2Section config={configView()} secrets={secretsView(new Map())} server={RUNNING} info={{ identifier: "app.wardrobe.desktop" }} onConfigChanged={onConfigChanged} />);
    const save = byText("button", "Save");
    expect(save.disabled).toBe(true);
    expect(testId("r2-dev-channel")).toBeNull();

    await type(input("Bucket"), "Bad_Bucket");
    expect(field("Bucket").querySelector(".error").textContent).toContain("3 to 63");
    expect(save.disabled).toBe(true);

    await type(input("Account ID"), `https://${ACCOUNT.toUpperCase()}.eu.r2.cloudflarestorage.com/wardrobe-backup`);
    expect(input("Account ID").value).toBe(ACCOUNT);
    expect(input("Jurisdiction").value).toBe("eu");
    expect(testId("r2-pasted")).toBeTruthy();
    expect(testId("r2-endpoint").textContent).toBe(`https://${ACCOUNT}.eu.r2.cloudflarestorage.com`);

    await type(input("Bucket"), " wardrobe-backup ");
    await type(input("Prefix (optional)"), "/wardrobe/main/");
    expect(field("Prefix (optional)").textContent).toContain("wardrobe/main/");
    await submit(container.querySelector('form[aria-label="Cloudflare R2 destination"]'));
    const patch = fake.calls.find(([cmd]) => cmd === "set_config")[1].patch;
    expect(patch).toEqual({ cloudflare_r2: { account_id: ACCOUNT, jurisdiction: "eu", bucket: "wardrobe-backup", prefix: "wardrobe/main" } });
    expect(onConfigChanged).toHaveBeenCalled();
  });

  it("saves the credential pair in one call and never shows it again", async () => {
    const fake = backend();
    const onSecretsChanged = vi.fn();
    await render(<R2Section config={configView()} secrets={secretsView(new Map())} server={RUNNING} onSecretsChanged={onSecretsChanged} />);
    expect(testId("status-CLOUDFLARE_R2_ACCESS_KEY_ID").textContent).toBe("Not set");
    await click(byText("button", "Add credentials"));
    const form = container.querySelector('form[aria-label="Cloudflare R2 credentials"]');
    const [idInput, secretInput] = form.querySelectorAll('input[type="password"]');
    const saveButton = [...form.querySelectorAll("button")].find((node) => node.textContent === "Save");
    await type(idInput, ACCESS_KEY_ID);
    expect(saveButton.disabled, "both halves are needed").toBe(true);
    await type(secretInput, "short");
    expect(form.textContent).toContain("32 to 256");
    expect(saveButton.disabled).toBe(true);
    await type(secretInput, `  ${SECRET}  `);
    expect(saveButton.disabled).toBe(false);
    await submit(form);
    expect(fake.calls.filter(([cmd]) => cmd === "r2_set_credentials")).toEqual([["r2_set_credentials", { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET }]]);
    expect(onSecretsChanged).toHaveBeenCalled();

    await rerender(<R2Section config={configView()} secrets={secretsView(fake.stored)} server={RUNNING} onSecretsChanged={onSecretsChanged} />);
    expect(testId("status-CLOUDFLARE_R2_SECRET_ACCESS_KEY").textContent).toBe("Set, ends with …3210");
    expect(container.innerHTML).not.toContain(SECRET);
    expect(container.innerHTML).not.toContain(ACCESS_KEY_ID);
    for (const node of container.querySelectorAll("input")) expect(node.value).not.toBe(SECRET);
  });

  it("warns about a token value pasted instead of the key pair, without blocking", async () => {
    backend();
    await render(<R2Section config={configView()} secrets={secretsView(new Map())} server={RUNNING} />);
    await click(byText("button", "Add credentials"));
    const [idInput] = container.querySelectorAll('input[type="password"]');
    await type(idInput, "AKIAEXAMPLEKEY123456");
    expect(container.querySelector(".warning").textContent).toContain("API token");
  });

  it("removes both credentials after a confirmation", async () => {
    const fake = backend();
    const stored = new Map([["CLOUDFLARE_R2_ACCESS_KEY_ID", ACCESS_KEY_ID], ["CLOUDFLARE_R2_SECRET_ACCESS_KEY", SECRET]]);
    await render(<R2Section config={configView()} secrets={secretsView(stored)} server={RUNNING} onSecretsChanged={vi.fn()} />);
    await click(byText("button", "Remove"));
    expect(fake.commands()).not.toContain("r2_clear_credentials");
    await click(container.querySelector(".confirm button.danger"));
    expect(fake.commands()).toContain("r2_clear_credentials");
  });

  it("tests the connection only when complete and running, and words the outcome", async () => {
    const status = { configured: true, state: "configured", verification: null };
    const fake = backend({ status });
    const stored = new Map([["CLOUDFLARE_R2_ACCESS_KEY_ID", ACCESS_KEY_ID], ["CLOUDFLARE_R2_SECRET_ACCESS_KEY", SECRET]]);
    const complete = configView({ account_id: ACCOUNT, bucket: "wardrobe-backup" });

    await render(<R2Section config={configView()} secrets={secretsView(new Map())} server={RUNNING} />);
    expect(byText("button", "Test connection").disabled).toBe(true);

    await rerender(<R2Section config={complete} secrets={secretsView(stored)} server={{ state: "stopped" }} />);
    expect(byText("button", "Test connection").disabled).toBe(true);
    expect(testId("r2-state").textContent).toBe("The server is not running.");

    await rerender(<R2Section config={complete} secrets={secretsView(stored)} server={RUNNING} />);
    expect(testId("r2-state").textContent).toBe("Not tested yet");
    await click(byText("button", "Test connection"));
    expect(fake.commands()).toContain("r2_verify");
    expect(fake.calls.find(([cmd]) => cmd === "r2_verify")[1]).toEqual({});
    expect(testId("r2-result").textContent).toContain("Connected");
    expect(testId("r2-result").textContent).toContain("delete ✓");
  });

  it("shows a failed test and a server error in English", async () => {
    const stored = new Map([["CLOUDFLARE_R2_ACCESS_KEY_ID", ACCESS_KEY_ID], ["CLOUDFLARE_R2_SECRET_ACCESS_KEY", SECRET]]);
    const complete = configView({ account_id: ACCOUNT, bucket: "wardrobe-backup" });
    backend({ verify: { verification: { ok: false, current: true, error: { code: "r2_bucket_not_found", message: "Il bucket non esiste", retryable: false } } } });
    await render(<R2Section config={complete} secrets={secretsView(stored)} server={RUNNING} />);
    await click(byText("button", "Test connection"));
    expect(testId("r2-result").textContent).toContain("(an EU bucket needs EU)");
    expect(testId("r2-result").textContent).not.toContain("Il bucket");
    await act(async () => { root.unmount(); });
    clearMocks();

    backend({ verify: { error: { code: "archive_maintenance", message: "L’archivio è in manutenzione.", retryable: true } } });
    await render(<R2Section config={complete} secrets={secretsView(stored)} server={RUNNING} />);
    await click(byText("button", "Test connection"));
    expect(testId("r2-result").textContent).toContain("busy");
    await act(async () => { root.unmount(); });
    clearMocks();

    backend({ verifyError: "Start the server to test the connection." });
    await render(<R2Section config={complete} secrets={secretsView(stored)} server={RUNNING} />);
    await click(byText("button", "Test connection"));
    expect(container.querySelector('[role="alert"]').textContent).toBe("Start the server to test the connection.");
  });

  it("warns the testing build away from the production destination", async () => {
    backend();
    await render(<R2Section config={configView()} secrets={secretsView(new Map())} server={RUNNING} info={{ identifier: "app.wardrobe.desktop.dev" }} />);
    expect(testId("r2-dev-channel").textContent).toContain("wardrobe-dev");
    expect(input("Prefix (optional)").placeholder).toBe("wardrobe-dev");
  });

  it("shows the endpoint override instead of the derived endpoint", async () => {
    backend();
    const config = { ...configView({ account_id: ACCOUNT }, [{ key: "CLOUDFLARE_R2_ENDPOINT", value: "http://127.0.0.1:9000" }]), r2_endpoint: "http://127.0.0.1:9000" };
    await render(<R2Section config={config} secrets={secretsView(new Map())} server={RUNNING} />);
    expect(testId("r2-endpoint").textContent).toBe("http://127.0.0.1:9000");
    expect(container.textContent).toContain("CLOUDFLARE_R2_ENDPOINT override");
  });
});
