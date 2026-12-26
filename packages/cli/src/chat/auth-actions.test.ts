import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ConnectCredential } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  API_KEY_VENDOR_CHOICES,
  API_KEY_VENDORS,
  apiKeyRefusalNotice,
  importedProviderKeysNote,
  modelPickNeedsApiKey,
  reuseExistingLogin,
  savedKeyNotInUseLine,
  storeProviderApiKey,
  vendorOfApiKey
} from "./auth-actions.js";
import { CONNECT_VENDORS, VENDOR_PROFILES } from "../connect/backend.js";

function fakeStore(held: Partial<Record<string, ConnectCredential>> = {}) {
  const saved: ConnectCredential[] = [];
  return {
    saved,
    setCredential: async (c: ConnectCredential) => { saved.push(c); return c; },
    storedCredential: async (vendor: string) => held[vendor]
  };
}

describe("auth-actions (Phase AUTH — real in-TUI auth)", () => {
  it("reuse: persists an existing Codex login + reports the vendor", async () => {
    const store = fakeStore();
    const codexCred: ConnectCredential = { vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("k", "openai-apiKey"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: true, credential: codexCred })
    });
    expect(out).toEqual({ ok: true, vendor: "openai" });
    expect(store.saved[0]!.vendor).toBe("openai");
  });

  it("reuse: imports Claude Code after Codex misses", async () => {
    const store = fakeStore();
    const claudeCred: ConnectCredential = { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("claude-token", "anthropic-oauth"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readClaudeCode: async () => ({ ok: true, credential: claudeCred })
    });
    expect(out).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]!.vendor).toBe("anthropic");
    // The mark by which an open window tells this sign-in from the one it started with.
    expect(store.saved[0]!.meta?.signInId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reuse: imports a GitHub Copilot editor login when Codex is absent", async () => {
    const store = fakeStore();
    const copilotCred: ConnectCredential = { vendor: "github-copilot", authMode: "oauth", secret: new RedactedSecret("gho-editor", "github-copilot-oauth"), source: "reuse" };
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readCopilot: async () => ({ ok: true, credential: copilotCred })
    }, ["codex", "github-copilot"]);
    expect(out).toEqual({ ok: true, vendor: "github-copilot" });
    expect(store.saved[0]!.vendor).toBe("github-copilot");
  });

  it("reuse: reports a clean reason when nothing is reusable (never throws)", async () => {
    const store = fakeStore();
    const out = await reuseExistingLogin({
      setCredential: store.setCredential,
      readCodex: async () => ({ ok: false, reason: "no codex" }),
      readClaudeCode: async () => ({ ok: false, reason: "no claude" }),
      readCopilot: async () => ({ ok: false, reason: "no copilot" })
    });
    expect(out.ok).toBe(false);
    expect(out.reason).toMatch(/no codex/);
    expect(out.reason).toMatch(/no claude/);
    expect(store.saved).toHaveLength(0);
  });

  it("api key: persists a pasted key as an apiKey credential", async () => {
    const store = fakeStore();
    const out = await storeProviderApiKey(store, "anthropic", "  sk-ant-xyz  ");
    expect(out).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]!.authMode).toBe("apiKey");
    expect(store.saved[0]!.source).toBe("manual");
  });

  it("api key: rejects an unknown vendor + an empty key", async () => {
    const store = fakeStore();
    expect((await storeProviderApiKey(store, "nope", "k")).ok).toBe(false);
    expect((await storeProviderApiKey(store, "anthropic", "   ")).ok).toBe(false);
    expect(store.saved).toHaveLength(0);
  });

  it("api key: replaces a stored Anthropic OAuth credential when explicitly provided", async () => {
    const token: ConnectCredential = { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("oauth-held", "anthropic-oauth"), source: "login" };
    const store = fakeStore({ anthropic: token });
    expect(await storeProviderApiKey(store, "anthropic", "sk-ant-api03-NEW")).toEqual({ ok: true, vendor: "anthropic" });
    expect(store.saved[0]?.secret.reveal()).toBe("sk-ant-api03-NEW");
    expect(store.saved[0]?.authMode).toBe("apiKey");
  });

  it("/import <tool> keys names the vendors imported, then each key not stored and why", () => {
    expect(importedProviderKeysNote("codex", ["openai"], [])).toBe("imported openai from codex (values not shown)");
    expect(importedProviderKeysNote("codex", [], [])).toBe("nothing imported");
    expect(importedProviderKeysNote("codex", ["openai"], ["anthropic API key not stored: why."]))
      .toBe("imported openai from codex (values not shown). anthropic API key not stored: why.");
  });
});

/**
 * TUI-B06 (audit FR-03): `/model` lists every Connect vendor, so every one that takes a key must be able to be
 * given one in the TUI. The list was 8 hand-written vendors; picking any of the other 23 was a dead end.
 */
describe("API-key vendors (FR-03)", () => {
  // Not secret-shaped: a test value, built from parts.
  const testKey = ["test", "value", "0000"].join("-");

  it("is every Connect vendor except the keyless local servers, with its profile label", () => {
    expect([...API_KEY_VENDORS]).toEqual(CONNECT_VENDORS.filter((vendor) => VENDOR_PROFILES[vendor].keyless !== true));
    expect(API_KEY_VENDORS).toHaveLength(39);
    expect(API_KEY_VENDORS).not.toContain("ollama");
    expect(API_KEY_VENDORS).not.toContain("lmstudio");
    expect(API_KEY_VENDOR_CHOICES.find((choice) => choice.id === "together")).toEqual({ id: "together", label: "Together AI" });
  });

  it("stores a key for a vendor past the old eight (Together AI)", async () => {
    const store = fakeStore();
    expect(await storeProviderApiKey(store, "together", testKey)).toEqual({ ok: true, vendor: "together" });
    expect(store.saved[0]).toMatchObject({ vendor: "together", authMode: "apiKey", source: "manual" });
    expect(store.saved[0]!.secret.reveal()).toBe(testKey);
    expect((await storeProviderApiKey(store, "ollama", testKey)).ok).toBe(false);
  });

  it("a /model pick asks for a key only for an unconfigured vendor that takes one", () => {
    expect(modelPickNeedsApiKey({ vendor: "together", configured: false, via: "none" })).toBe(true);
    expect(modelPickNeedsApiKey({ vendor: "openai", configured: false })).toBe(true);
    expect(modelPickNeedsApiKey({ vendor: "openai", configured: true, via: "env" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "ollama", configured: false, via: "local" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "vertex", configured: false, via: "none", credential: "service-account" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "claude-code", configured: false, via: "local", credential: "local-cli" })).toBe(false);
    expect(modelPickNeedsApiKey({ vendor: "local-llama", configured: false, via: "none" })).toBe(false);
    expect(modelPickNeedsApiKey(undefined)).toBe(false);
  });
});

describe("a key pasted in the chat", () => {
  const testKey = ["test", "value", "0001"].join("-");
  const answer = (status: number, body: string): typeof fetch => (async () => new Response(body, { status })) as typeof fetch;

  it("names the provider only for a prefix no other provider uses", () => {
    expect(["sk-ant-x", "sk-or-x", "sk-proj-x", "gsk_x", "xai-x", "hf_x"].map(vendorOfApiKey))
      .toEqual(["anthropic", "openrouter", "openai", "groq", "xai", "huggingface"]);
    expect(["AIzaSy-x", "AQ.Ab8-x"].map(vendorOfApiKey)).toEqual(["google", "google"]);
    expect(vendorOfApiKey("AQx")).toBeUndefined();
    expect(vendorOfApiKey("sk-x")).toBeUndefined();
    expect(vendorOfApiKey("x")).toBeUndefined();
  });

  it("is refused in plain words when the provider refuses it, without repeating the key", async () => {
    const notice = await apiKeyRefusalNotice("groq", testKey, { env: {}, fetch: answer(401, "{}") });
    expect(notice).toContain("Groq did not accept this key (HTTP 401");
    expect(notice).toContain("Nothing was saved. Copy the whole key and paste it again.");
    expect(notice).not.toContain(testKey);
  });

  it("is let through when the provider accepts it or cannot be asked", async () => {
    const offline = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect(await apiKeyRefusalNotice("groq", testKey, { env: {}, fetch: answer(200, '{"data":[]}') })).toBeUndefined();
    expect(await apiKeyRefusalNotice("groq", testKey, { env: {}, fetch: offline })).toBeUndefined();
    expect(await apiKeyRefusalNotice("ollama", testKey, { env: {}, fetch: answer(401, "{}") })).toBeUndefined();
  });

  it("is let through for GitLab without a request: its model address refuses every token that was not exchanged first", async () => {
    let asked = 0;
    const refuses = (async () => { asked += 1; return new Response("{}", { status: 401 }); }) as typeof fetch;
    expect(await apiKeyRefusalNotice("gitlab", testKey, { env: {}, fetch: refuses })).toBeUndefined();
    expect(asked).toBe(0);
  });

  it("names the variable or the key file that is used before it, and never a key", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-key-order-"));
    try {
      expect(await savedKeyNotInUseLine("openai", testKey, {}, dir)).toBeUndefined();
      expect(await savedKeyNotInUseLine("openai", testKey, { OPENAI_API_KEY: ` ${testKey} ` }, dir)).toBeUndefined();
      expect(await savedKeyNotInUseLine("openai", testKey, { OPENAI_API_KEY: "test-old-value" }, dir))
        .toBe("OPENAI_API_KEY in the environment is used first. To use the new key, remove that variable and start omega again.");
      const file = path.join(dir, "openai.key");
      writeFileSync(file, "test-old-value\n");
      expect(await savedKeyNotInUseLine("openai", testKey, {}, dir))
        .toBe(`The key in ${file} is used first. To use the new key, remove that file and start omega again.`);
      writeFileSync(file, `${testKey}\n`);
      expect(await savedKeyNotInUseLine("openai", testKey, {}, dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
