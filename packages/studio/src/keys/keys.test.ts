// Model keys (lane L3): providers found by variable NAME as core reads them; a key checked with one request that needs
// it (a fake fetch here, never the network), refused or kept by what the provider answers; a Vertex service-account
// file checked before anything is sent; session keys set in, and restored to, the environment runs read; and an
// entry's model need, which never asks about a model the project's own code provides.

import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resetHostLaunchEnvironmentForTest } from "../boundary/host-launch-environment.js";
import type { StudioProjectEntry } from "../project/types.js";
import { checkStudioKey, MAX_SERVICE_ACCOUNT_BYTES, ownKeyAddress } from "./key-check.js";
import { entryModels, modelNeedOf } from "./model-need.js";
import { environmentReady, setupCommandFor, STUDIO_PROVIDERS, studioProvider, studioProviderOfModel } from "./providers.js";
import { StudioSessionKeys } from "./session-keys.js";
import { execFileChild } from "../../e2e/run-child.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-keys-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const vertex = studioProvider("vertex")!;
const google = studioProvider("google")!;
const anthropic = studioProvider("anthropic")!;

/** A service-account key file with a real (throwaway) RSA key, as Google issues them. */
function serviceAccount(name: string, fields: Record<string, unknown> = {}): string {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const file = path.join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify({
    type: "service_account", client_email: "studio@example.iam.gserviceaccount.com", project_id: "studio-test",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }), ...fields
  }));
  return file;
}

/** A fetch that answers `status` and records what it was asked (never a real request). */
function answering(status: number, body: unknown = {}) {
  const asked: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    asked.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  return { fetch, asked };
}

describe("providers, by variable name", () => {
  it("routes a model id by its prefix as core does, and knows nothing of an id without one", () => {
    expect(studioProviderOfModel("vertex:gemini-3.5-flash")?.id).toBe("vertex");
    expect(studioProviderOfModel("vertex:gemini-3.5-flash@us-central1")?.id).toBe("vertex");
    expect(studioProviderOfModel("gemini:gemini-3.5-flash")?.id).toBe("google");
    expect(studioProviderOfModel("claude:claude-sonnet-4-6")?.id).toBe("anthropic");
    expect(studioProviderOfModel("support-tools-function-deterministic")).toBeUndefined();
    expect(studioProviderOfModel("acme:house-model")).toBeUndefined();
    expect(new Set(STUDIO_PROVIDERS.map((provider) => provider.id)).size).toBe(STUDIO_PROVIDERS.length);
  });

  it("reads the FIRST set variable, as core does: a Vertex variable naming a missing file is not a credential", () => {
    const good = serviceAccount("detect");
    expect(environmentReady(vertex, {})).toBe(false);
    expect(environmentReady(vertex, { GOOGLE_APPLICATION_CREDENTIALS: good })).toBe(true);
    expect(environmentReady(vertex, { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "missing.json") })).toBe(false);
    expect(environmentReady(vertex, { OMEGA_VERTEX_CREDS: path.join(dir, "missing.json"), GOOGLE_APPLICATION_CREDENTIALS: good })).toBe(false);
    expect(environmentReady(vertex, { GOOGLE_APPLICATION_CREDENTIALS: dir })).toBe(false);
  });

  it("names the variable core reads in the setup line: a bad OMEGA_VERTEX_CREDS is the one to fix, not a later one", () => {
    const good = serviceAccount("setup-good");
    const usual = "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>";
    expect(setupCommandFor(vertex, {})).toBe(usual);
    expect(setupCommandFor(vertex, { GOOGLE_APPLICATION_CREDENTIALS: path.join(dir, "missing.json") })).toBe(usual);
    expect(setupCommandFor(vertex, { OMEGA_VERTEX_CREDS: path.join(dir, "missing.json"), GOOGLE_APPLICATION_CREDENTIALS: good }))
      .toBe("export OMEGA_VERTEX_CREDS=<path to a service-account key file>");
    expect(setupCommandFor(vertex, { OMEGA_VERTEX_SA: dir })).toBe("export OMEGA_VERTEX_SA=<path to a service-account key file>");
    expect(setupCommandFor(google, {})).toBe("export GEMINI_API_KEY=<your Gemini API key>");
    const keys = new StudioSessionKeys({ env: { OMEGA_VERTEX_CREDS: path.join(dir, "missing.json") } });
    expect(keys.setupCommand(vertex)).toBe("export OMEGA_VERTEX_CREDS=<path to a service-account key file>");
    expect(environmentReady(google, { GOOGLE_API_KEY: "AIza-set" })).toBe(true);
    expect(environmentReady(google, { GEMINI_API_KEY: "  " })).toBe(false);
  });
});

describe("a key check", () => {
  it("sends the key only in the request header, and keeps it when the provider answers 2xx", async () => {
    const { fetch, asked } = answering(200);
    expect(await checkStudioKey(google, "AIza-good", { fetch })).toEqual({ outcome: "ok" });
    expect(asked).toEqual([{ url: "https://generativelanguage.googleapis.com/v1beta/openai/models", headers: { accept: "application/json", authorization: "Bearer AIza-good" } }]);
    const claude = answering(200);
    await checkStudioKey(anthropic, "sk-ant-good", { fetch: claude.fetch });
    expect(claude.asked[0]!.headers).toMatchObject({ "x-api-key": "sk-ant-good", "anthropic-version": "2023-06-01" });
  });

  describe("at the address runs use", () => {
    afterEach(() => { vi.unstubAllEnvs(); resetHostLaunchEnvironmentForTest(); });

    it.each([
      ["openai", "OPENAI_BASE_URL", " http://127.0.0.1:9/v1/ ", "http://127.0.0.1:9/v1/models"],
      ["openai", "OPENAI_BASE_URL", "http://127.0.0.1:9/v1/chat/completions", "http://127.0.0.1:9/v1/models"],
      ["openai", "OPENAI_BASE_URL", "  ", "https://api.openai.com/v1/models"],
      ["anthropic", "ANTHROPIC_BASE_URL", "http://127.0.0.1:9", "http://127.0.0.1:9/v1/models"],
      ["anthropic", "ANTHROPIC_BASE_URL", "http://127.0.0.1:9/claude/v1/messages", "http://127.0.0.1:9/claude/v1/models"],
      ["groq", "OPENAI_BASE_URL", "http://127.0.0.1:9/v1", "https://api.groq.com/openai/v1/models"]
    ])("%s with %s=%j is checked at %s", async (id, name, value, url) => {
      // As omega dev makes it: no environment is handed over, so the one this process was started with decides.
      vi.stubEnv(name, value);
      resetHostLaunchEnvironmentForTest();
      const { fetch, asked } = answering(200);
      expect(await checkStudioKey(studioProvider(id)!, "made-up", { ...new StudioSessionKeys().check, fetch })).toEqual({ outcome: "ok" });
      expect(asked.map((item) => item.url)).toEqual([url]);
      // As omega serve makes it: with the environment its worker runs in, not the one of this process.
      const served = answering(200);
      await checkStudioKey(studioProvider(id)!, "made-up", { ...new StudioSessionKeys({ env: { [name]: "http://127.0.0.1:8/v1" } }).check, fetch: served.fetch });
      expect(served.asked.map((item) => item.url)).toEqual([id === "groq" ? url : "http://127.0.0.1:8/v1/models"]);
    });
  });

  it("at an address of one's own is named by it, with http:// when nothing hides the key, and only 401 and 403 refuse", async () => {
    const openai = studioProvider("openai")!, claude = studioProvider("anthropic")!;
    const named = (env: Record<string, string>, provider = openai) => ownKeyAddress(provider, env);
    expect(named({})).toBeUndefined();
    expect(named({ OPENAI_BASE_URL: "https://api.openai.com/v1/" })).toBeUndefined();
    expect(named({ OPENAI_BASE_URL: "https://gateway.example.com/openai/v1/responses" })).toBe("gateway.example.com");
    expect(named({ OPENAI_BASE_URL: "http://gateway.example.com:8080/v1" })).toBe("http://gateway.example.com:8080");
    expect(named({ OPENAI_BASE_URL: "http://api.openai.com/v1" })).toBe("http://api.openai.com");
    expect(named({ OPENAI_BASE_URL: "https://me:secret@gateway.example.com/v1" })).toBe("gateway.example.com");
    expect(named({ OPENAI_BASE_URL: "gateway.example.com/v1" })).toBe("the address in OPENAI_BASE_URL");
    expect(named({ ANTHROPIC_BASE_URL: "https://gateway.example.com" }, claude)).toBe("gateway.example.com");
    // Runs read no other variable, so no other one is named; and one provider's address says nothing about another's.
    expect(named({ OPENAI_API_BASE: "https://gateway.example.com/v1", ANTHROPIC_BASE_URL: "https://gateway.example.com" })).toBeUndefined();
    expect(named({ OPENAI_BASE_URL: "https://gateway.example.com/v1" }, google)).toBeUndefined();
    expect(named({ OPENAI_BASE_URL: "https://gateway.example.com/v1" }, vertex)).toBeUndefined();
    const env = { OPENAI_BASE_URL: "https://gateway.example.com/v1" };
    const at = async (status: number) => checkStudioKey(openai, "k", { fetch: answering(status).fetch, env });
    for (const status of [401, 403]) expect(await at(status)).toEqual({ outcome: "refused", why: `gateway.example.com refused this key (${status}).` });
    for (const status of [400, 404]) expect(await at(status)).toEqual({ outcome: "unreachable", why: `gateway.example.com answered ${status}, so the key could not be checked.` });
  });

  it("is refused on 400, 401 or 403, and never repeats what the provider said (some echo the key)", async () => {
    for (const status of [400, 401, 403]) {
      const check = await checkStudioKey(google, "AIza-bad", { fetch: answering(status, { error: "Incorrect API key provided: AIza-bad" }).fetch });
      expect(check).toEqual({ outcome: "refused", why: `Google Gemini API refused this key (${status}).` });
    }
  });

  it("is unreachable on a 429, a 5xx, no network or a timeout", async () => {
    for (const status of [429, 500, 503]) expect((await checkStudioKey(google, "k", { fetch: answering(status).fetch })).outcome).toBe("unreachable");
    const offline: typeof fetch = async () => { throw new TypeError("fetch failed"); };
    expect(await checkStudioKey(google, "k", { fetch: offline })).toEqual({ outcome: "unreachable", why: "Couldn't reach Google Gemini API." });
    const hangs: typeof fetch = (_input, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
    expect(await checkStudioKey(google, "k", { fetch: hangs, timeoutMs: 50 })).toEqual({ outcome: "unreachable", why: "Google Gemini API did not answer within 0.05 s." });
  });

  it("checks a Vertex service-account file before anything is sent, then mints one token with it", async () => {
    const none = answering(200, { access_token: "t" });
    const notJson = path.join(dir, "not-json.json");
    writeFileSync(notJson, "{ nope");
    expect((await checkStudioKey(vertex, path.join(dir, "missing.json"), { fetch: none.fetch })).outcome).toBe("invalid");
    expect((await checkStudioKey(vertex, notJson, { fetch: none.fetch })).outcome).toBe("invalid");
    expect((await checkStudioKey(vertex, serviceAccount("no-email", { client_email: undefined }), { fetch: none.fetch })).outcome).toBe("invalid");
    expect((await checkStudioKey(vertex, serviceAccount("bad-key", { private_key: ["-----BEGIN ", "-----\nnope\n-----END ", "-----\n"].join(["PRIVATE", "KEY"].join(" ")) }),
      { fetch: none.fetch })).outcome).toBe("invalid");
    expect(await checkStudioKey(vertex, serviceAccount("no-project", { project_id: undefined }), { fetch: none.fetch, env: {} }))
      .toMatchObject({ outcome: "invalid" });
    expect(none.asked).toEqual([]);
    const minted = answering(200, { access_token: "ya29.token", expires_in: 3600 });
    expect(await checkStudioKey(vertex, serviceAccount("good"), { fetch: minted.fetch })).toEqual({ outcome: "ok" });
    expect(minted.asked.map((item) => item.url)).toEqual(["https://oauth2.googleapis.com/token"]);
    expect(await checkStudioKey(vertex, serviceAccount("revoked"), { fetch: answering(400, { error: "invalid_grant" }).fetch }))
      .toEqual({ outcome: "refused", why: "Google refused this service-account key (400)." });
    expect((await checkStudioKey(vertex, serviceAccount("busy"), { fetch: answering(503).fetch })).outcome).toBe("unreachable");
  });

  // A path is typed into a browser field, so a wrong one is the usual mistake. Reading it synchronously once froze all
  // of omega dev on a FIFO (every request, /info included, hung until something wrote to it).
  it.skipIf(process.platform === "win32")("refuses a FIFO, a directory or an oversized file at once, without reading or sending anything", async () => {
    const none = answering(200, { access_token: "t" });
    const fifo = path.join(dir, "sa.fifo");
    await execFileChild("mkfifo", [fifo]);
    const begun = Date.now();
    expect(await checkStudioKey(vertex, fifo, { fetch: none.fetch }))
      .toEqual({ outcome: "invalid", why: "That path is not a file; give the path of a service-account key file (.json)." });
    expect(await checkStudioKey(vertex, dir, { fetch: none.fetch }))
      .toEqual({ outcome: "invalid", why: "That path is not a file; give the path of a service-account key file (.json)." });
    const big = path.join(dir, "big.log");
    writeFileSync(big, "x".repeat(MAX_SERVICE_ACCOUNT_BYTES + 1));
    expect(await checkStudioKey(vertex, big, { fetch: none.fetch }))
      .toEqual({ outcome: "invalid", why: "That file is 65 KB, too large for a service-account key file (at most 64 KB)." });
    expect(await checkStudioKey(vertex, path.join(dir, "missing.json"), { fetch: none.fetch }))
      .toEqual({ outcome: "invalid", why: "There is no readable file at that path." });
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(none.asked).toEqual([]);
    // The event loop was never held: a timer set before the FIFO check fires on time.
    let ticked = false;
    const tick = new Promise<void>((resolve) => setTimeout(() => { ticked = true; resolve(); }, 10));
    const pending = checkStudioKey(vertex, fifo, { fetch: none.fetch });
    await tick;
    expect(ticked).toBe(true);
    expect((await pending).outcome).toBe("invalid");
  });

  // F7 (ONEKEY-STUDIO-KEYS r3): a key pasted where a file path goes, or a path that holds one, is never said back.
  it("never repeats what was put in a Vertex path field, whatever is wrong with it", async () => {
    const none = answering(200, { access_token: "t" });
    const pasted = ["sk", "agentcc", "pasted-in-the-path-field-0001"].join("-");
    const named = (name: string, text: string): string => {
      const file = path.join(dir, `${pasted}-${name}.json`);
      writeFileSync(file, text);
      return file;
    };
    const folder = path.join(dir, `${pasted}-folder`);
    mkdirSync(folder);
    const cases: ReadonlyArray<readonly [string, string, Readonly<Record<string, string>>]> = [
      ["a key, not a path", pasted, {}],
      ["no such file", path.join(dir, `${pasted}-missing.json`), {}],
      ["a directory", folder, {}],
      ["too large", named("big", "x".repeat(MAX_SERVICE_ACCOUNT_BYTES + 1)), {}],
      ["not JSON", named("not-json", "{ nope"), {}],
      ["not an object", named("null", "null"), {}],
      ["no client_email", named("no-email", JSON.stringify({ private_key: "x" })), {}],
      ["an unreadable private key", serviceAccount(`${pasted}-bad-key`, { private_key: ["-----BEGIN ", "-----\nnope\n-----END ", "-----\n"].join(["PRIVATE", "KEY"].join(" ")) }), {}],
      ["no project", serviceAccount(`${pasted}-no-project`, { project_id: undefined }), {}]
    ];
    for (const [label, value, env] of cases) {
      const check = await checkStudioKey(vertex, value, { fetch: none.fetch, env });
      expect(check.outcome, label).toBe("invalid");
      expect(JSON.stringify(check), label).not.toContain(pasted);
      expect(JSON.stringify(check), label).not.toContain(dir);
    }
    expect(none.asked).toEqual([]);
  });
});

describe("session keys", () => {
  it("set the provider's first variable in the environment runs read, send it to the worker, and restore it when forgotten", async () => {
    const env: NodeJS.ProcessEnv = { GOOGLE_API_KEY: "from-the-shell" };
    const sent: Array<Record<string, string | null>> = [];
    const keys = new StudioSessionKeys({ env, apply: (values) => { sent.push({ ...values }); } });
    const told: string[][] = [];
    keys.onSecretValues((values) => told.push([...values]));
    expect(await keys.give(google, "AIza-session-key-1")).toBe("GEMINI_API_KEY");
    expect(env.GEMINI_API_KEY).toBe("AIza-session-key-1");
    expect(told).toEqual([["AIza-session-key-1"]]);
    const status = keys.statuses().find((item) => item.id === "google")!;
    expect(status).toMatchObject({ source: "session", variables: [{ name: "GEMINI_API_KEY", set: false }, { name: "GOOGLE_API_KEY", set: true }] });
    expect(JSON.stringify(keys.statuses())).not.toContain("AIza-session-key-1");
    await keys.give(google, "AIza-session-key-2");
    await keys.forget(google);
    expect(env).toEqual({ GOOGLE_API_KEY: "from-the-shell" });
    expect(sent).toEqual([{ GEMINI_API_KEY: "AIza-session-key-1" }, { GEMINI_API_KEY: "AIza-session-key-2" }, { GEMINI_API_KEY: null }]);
    expect(keys.statuses().find((item) => item.id === "google")!.source).toBe("environment");
    await keys.forget(google); // nothing to forget is fine
    expect(sent).toHaveLength(3);
  });

  it("a Vertex file path is set for runs but is not a secret to redact; a shell value comes back on forget", async () => {
    const file = serviceAccount("session");
    const env: NodeJS.ProcessEnv = { OMEGA_VERTEX_CREDS: "/elsewhere/old.json" };
    const keys = new StudioSessionKeys({ env });
    await keys.give(vertex, file);
    expect(env.OMEGA_VERTEX_CREDS).toBe(file);
    expect(keys.ready(vertex)).toBe(true);
    expect(keys.secretValues()).toEqual([]);
    await keys.forget(vertex);
    expect(env.OMEGA_VERTEX_CREDS).toBe("/elsewhere/old.json");
    expect(keys.ready(vertex)).toBe(false);
  });
});

describe("an entry's model need", () => {
  const entry = (models: readonly string[], inline?: string): StudioProjectEntry => ({
    id: "support", kind: "workflow", label: "Support", source: { module: "./support.ts", export: "workflow" },
    body: {
      agents: models.map((model, index) => ({ id: `a${index}`, model, instructions: "" }) as never), tools: [],
      ...(inline === undefined ? {} : { workflow: { id: "w", nodes: [{ id: "n", kind: "agent", config: { agent: { id: "x", model: inline } } }], edges: [] } as never })
    }
  });

  it("names the first model with no credential here, its provider and setup line; ready once every known one has one", () => {
    const need = modelNeedOf(entry(["vertex:gemini-3.5-flash", "openai:gpt-x"]), (provider) => provider.id === "openai");
    expect(need).toMatchObject({
      model: "vertex:gemini-3.5-flash", ready: false, provider: { id: "vertex", credential: "service-account-file" }, alternatives: [],
      setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>", setupNeedsRestart: true,
      models: [{ model: "vertex:gemini-3.5-flash", provider: "vertex", ready: false }, { model: "openai:gpt-x", provider: "openai", ready: true }]
    });
    expect(modelNeedOf(entry(["vertex:gemini-3.5-flash"]), () => true))
      .toMatchObject({ model: "vertex:gemini-3.5-flash", ready: true, setupCommand: null, setupNeedsRestart: false });
  });

  it("never asks about a model the project's own code provides, or a workflow with no model", () => {
    expect(modelNeedOf(entry(["support-tools-function-deterministic"]), () => false))
      .toMatchObject({ model: null, ready: true, provider: null, models: [] });
    expect(modelNeedOf({ ...entry([]), body: undefined } as unknown as StudioProjectEntry, () => false)).toMatchObject({ model: null, ready: true });
  });

  it("reads models from the entry's agents and from agents inline in its graph, once each", () => {
    expect(entryModels(entry(["vertex:gemini-3.5-flash", "vertex:gemini-3.5-flash"], "anthropic:claude-x")))
      .toEqual(["vertex:gemini-3.5-flash", "anthropic:claude-x"]);
  });
});
