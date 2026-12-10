// ONE KEY through the real /studio/v1 routes, in process, on a
// file-backed dev store, with declared-only entries (nothing runs here). The one key's names are written out here
// (AGENTCC_API_KEY, AGENTCC_BASE_URL, provider id futureagi) and this file imports no ONE KEY module, so where the
// module is missing it fails on its assertions, not on loading. The gateway is a mock: a local http server on
// 127.0.0.1, given as AGENTCC_BASE_URL under the explicit-loopback allowance; every global fetch is watched, and one
// anywhere but this machine's 127.0.0.1 (the hosted gateway above all) is refused before it leaves and fails the test. While Core's route is not there (the default) nothing a person sees changes, whatever
// is set (the retired FUTUREAGI_* names included: no alias). With the route on (`oneKeyRoute: true`): no vendor's
// line or readiness changes without a one key; the one key is listed beside the vendors, never instead of one;
// a model is ready through it only for an exact catalogue id the gateway lists; a platform key is
// refused before any call, an EE agent key in Core's words, credits and budgets in Studio's words by code.
// A Vertex path field never repeats what was pasted into it. Keys are redacted from every body and are in no
// file, database row or log line.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken, type StudioModelKeys, type StudioModelNeed, type StudioProviderStatus
} from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioSessionKeys } from "./session-keys.js";
import { mintStudioToken } from "../auth/token.js";

// A valid Studio token (32 random bytes, base64url): minted, not a literal.
const TOKEN = mintStudioToken();
const KEY_ENV = "AGENTCC_API_KEY";
const URL_ENV = "AGENTCC_BASE_URL";
const ID = "futureagi";
const HOSTED = "gateway.futureagi.com";
const RAW = "raw gateway words";
/** Made-up values, built at run time so no credential-shaped literal sits in this file. */
const SESSION_KEY = ["sk", "agentcc", "session-key-must-reach-no-file-0042"].join("-");
const ENV_KEY = ["sk", "agentcc", "env-key-must-reach-no-file-or-log-0042"].join("-");
const PLATFORM = "fedcba9876543210".repeat(2);
const OWN = ["sk", "own-openai-key-for-byok-not-real-000042"].join("-");
const VENDORS = ["vertex", "google", "openai", "anthropic", "groq", "openrouter", "xai", "deepseek", "mistral"];
const LISTED = "openai/gpt-4o-mini";
const ONE_KEY_LINE = "export AGENTCC_API_KEY=<your Future AGI key (sk-agentcc-...)>";
const SAYS = {
  notAGatewayKey: "AGENTCC_API_KEY is set but is not a gateway key. Gateway keys start with sk-agentcc- and are created on Gateway > API Keys.",
  scope: "This key is not authorized for this operation. Use a key authorized for this operation or have an authorized administrator issue an appropriately scoped key.",
  credits: "Out of Future AGI credits. Add credit on Settings Billing; on a grant-only install ask its operator to grant credit; alternatively use your own provider key on Gateway Providers.",
  keyBudget: "A gateway budget has been reached. Ask an authorized administrator to raise the binding budget.",
  orgBudget: "Your organization's budget or daily cap has been reached. Ask an authorized administrator to raise the binding budget or daily cap.",
  kept: "Your key is kept for this session. Paste it again after resolving this to re-check its model catalogue."
} as const;

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const fetchWith: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const shapeOf = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);
const urlOf = (input: Parameters<typeof fetch>[0]): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
const cleanups: Array<() => Promise<void> | void> = [];

/** Everything written to the console, stdout or stderr while a test runs (each spy passes the call through). */
let spies: Array<{ readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> } }> = [];
const strayed: string[] = [];
beforeEach(() => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (!urlOf(input).startsWith("http://127.0.0.1:")) {
      strayed.push(urlOf(input));
      return Promise.reject(new TypeError("a test reaches only this machine's loopback (Studio and the mock gateway)"));
    }
    return real(input, init);
  });
  spies = [
    vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "debug"),
    vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")
  ];
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  const left = strayed.splice(0);
  expect(left.filter((url) => url.includes(HOSTED)), "no test reaches the hosted gateway").toEqual([]);
  expect(left, "no test reaches past this machine's loopback").toEqual([]);
});
const logged = (): string => spies.flatMap((spy) => spy.mock.calls.flat())
  .map((part) => (typeof part === "string" ? part : part instanceof Uint8Array ? Buffer.from(part).toString("utf8") : String(part))).join("\n");

interface Asked { readonly method: string; readonly url: string; readonly authorization: string | undefined }

/** A stand-in gateway on 127.0.0.1: records every request and answers `answer`'s. */
async function mockGateway(answer: (asked: Asked) => { readonly status: number; readonly body: unknown }) {
  const asked: Asked[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const item: Asked = { method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization };
      asked.push(item);
      const reply = answer(item);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => resolve()); });
  const { port } = server.address() as AddressInfo;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });
  return { url: `http://127.0.0.1:${port}/v1`, asked };
}

const list = (ids: readonly string[]) => ({ object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: id === "auto" ? "agentcc" : "openai" })) });
const refusal = (status: number, code: string, type: string) => ({ status, body: { error: { code, type, message: `${RAW} ${SESSION_KEY}` } } });

/** An agent entry declared only: its agent on the first model, the rest on its agents; `label` may echo a key. */
function declared(id: string, models: readonly string[], label: string) {
  const agent = (model: string, index: number) => ({ id: `${id}-${index}`, model, instructions: "" }) as never;
  return {
    id, kind: "agent", label, source: { module: `./entries/${id}.ts`, export: "agent" },
    body: { agent: agent(models[0]!, 0), agents: models.slice(1).map((model, index) => agent(model, index + 1)), tools: [] }
  };
}

const ENTRIES = ["three-models", "vertex-agent", "gateway-listed", "gateway-unlisted"] as const;

async function start(env: NodeJS.ProcessEnv, on?: boolean, label = "Three models") {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-one-key-r3-"));
  const sessionKeys = new StudioSessionKeys({ env, ...(on === undefined ? {} : { oneKeyRoute: on }) });
  const project: StudioProject = {
    name: "one-key-unit", root: dir, source: "manifest", secretValues: [],
    entries: [
      declared("three-models", ["openai:gpt-4o-mini", "google:gemini-3.5-flash", "anthropic:claude-sonnet-4-6"], label),
      declared("vertex-agent", ["vertex:gemini-3.5-flash"], "Vertex agent"),
      declared("gateway-listed", [`futureagi:${LISTED}`], "Listed by the gateway"),
      declared("gateway-unlisted", ["futureagi:acme/not-in-the-catalogue"], "Not listed by the gateway")
    ]
  };
  const store = path.join(dir, ".omega", "studio", "studio.sqlite");
  const devStore = await StudioDevStore.open({ location: store });
  const server = await startStudioServer({ token: TOKEN, project, devStore, sessionKeys });
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await server.close();
    devStore.close();
  };
  cleanups.push(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  return { server, dir, store, env, close };
}

async function call<T = any>(server: StudioServerHandle, method: string, route: string, body?: unknown) {
  const response = await fetchWith(server.url + route, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return { status: response.status, text, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

const need = (server: StudioServerHandle, entry: string) => call<StudioModelNeed>(server, "GET", `/studio/v1/entries/${entry}/model-need`);
const keysOf = (server: StudioServerHandle) => call<StudioModelKeys>(server, "GET", "/studio/v1/model-keys");
const statusOf = (keys: StudioModelKeys, id: string): StudioProviderStatus | undefined => keys.providers.find((item) => item.id === id);

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const full = path.join(dir, item.name);
    return item.isDirectory() ? filesUnder(full) : [full];
  });
}

async function sqliteText(file: string): Promise<string> {
  const db = await openStudioSqlite(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
    return tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM "${table}"`).all())).join("\n");
  } finally { db.close(); }
}

describe("with the route switched off (oneKeyRoute: false), nothing a person sees changes", () => {
  it("GET /model-keys, every model need, and POST and DELETE for futureagi read exactly as with no one-key variable set", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const oneKeyVariables = { [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url, FUTUREAGI_API_KEY: ENV_KEY, FUTUREAGI_GATEWAY_URL: gateway.url };
    for (const env of [{}, { OPENAI_API_KEY: OWN }, { OMEGA_VERTEX_CREDS: path.join(tmpdir(), "omega-one-key-missing.json") }]) {
      const plain = await start({ ...env }, false);
      const set = await start({ ...env, ...oneKeyVariables }, false);
      const label = JSON.stringify(Object.keys(env));
      const plainKeys = await keysOf(plain.server);
      expect(plainKeys.body.providers.map((item) => item.id), label).toEqual(VENDORS);
      expect((await keysOf(set.server)).body, label).toEqual(plainKeys.body);
      for (const entry of ENTRIES) expect((await need(set.server, entry)).body, `${label} ${entry}`).toEqual((await need(plain.server, entry)).body);
      for (const server of [plain.server, set.server]) {
        const given = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
        expect(given, label).toMatchObject({ status: 404, body: { error: { code: "not_found", message: `Studio knows no model provider "${ID}".` } } });
        expect(given.text).not.toContain(SESSION_KEY);
        expect((await call(server, "DELETE", `/studio/v1/model-keys/${ID}`)).status, label).toBe(404);
      }
      expect(set.env[KEY_ENV]).toBe(ENV_KEY);
    }
    expect(gateway.asked).toEqual([]);
  });

  it("still keeps a key found in AGENTCC_API_KEY out of every body: redaction is not part of the switch", async () => {
    const { server } = await start({ [KEY_ENV]: ENV_KEY }, undefined, `Echoes ${ENV_KEY}`);
    const entries = await call(server, "GET", "/studio/v1/entries");
    expect(entries.text).toContain("Echoes ");
    expect(entries.text).not.toContain(ENV_KEY);
    const keys = new StudioSessionKeys({ env: { [KEY_ENV]: ENV_KEY } });
    const told: string[][] = [];
    keys.onSecretValues((values) => { told.push([...values]); });
    expect(told).toEqual([[ENV_KEY]]);
    expect(keys.secretValues()).toEqual([]);
  });
});

describe("F1: with no one key set, every vendor's line and readiness are as at base (route on)", () => {
  it("keeps each vendor's own setup line and readiness, BYOK user or not, and the vendor rows of GET /model-keys", async () => {
    const own = await start({ OPENAI_API_KEY: OWN }, true);
    expect((await need(own.server, "three-models")).body).toMatchObject({
      model: "google:gemini-3.5-flash", ready: false, provider: { id: "google" }, setupCommand: "export GEMINI_API_KEY=<your Gemini API key>", setupNeedsRestart: true,
      models: [{ provider: "openai", ready: true }, { provider: "google", ready: false }, { provider: "anthropic", ready: false }]
    });
    expect((await need(own.server, "vertex-agent")).body).toMatchObject({
      ready: false, provider: { id: "vertex" }, setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>"
    });
    const none = await start({}, true);
    expect((await need(none.server, "three-models")).body).toMatchObject({ model: "openai:gpt-4o-mini", ready: false, setupCommand: "export OPENAI_API_KEY=<your OpenAI API key>" });
    const broken = await start({ OMEGA_VERTEX_CREDS: path.join(none.dir, "missing.json") }, true);
    expect((await need(broken.server, "vertex-agent")).body).toMatchObject({ ready: false, setupCommand: "export OMEGA_VERTEX_CREDS=<path to a service-account key file>" });
    for (const env of [{ OPENAI_API_KEY: OWN }, {}]) {
      const on = (await keysOf((await start({ ...env }, true)).server)).body;
      const off = (await keysOf((await start({ ...env }, false)).server)).body;
      expect(on.providers.filter((item) => item.id !== ID)).toEqual(off.providers);
    }
  });
});

describe("the route ships on", () => {
  it("lists Future AGI after every vendor by default", () => {
    const ids = new StudioSessionKeys({ env: {} }).statuses().map((item) => item.id);
    expect(ids.at(-1)).toBe("futureagi");
    expect(ids.slice(0, -1)).toEqual(VENDORS);
  });
});

describe("P2: the one key is offered beside the vendors, never instead of a vendor's line (route on)", () => {
  it("lists Future AGI after every vendor, by its gateway key's name; a vendor's line stays its own, with or without the one key", async () => {
    const { server } = await start({}, true);
    const keys = (await keysOf(server)).body;
    expect(keys.providers.map((item) => item.id)).toEqual([...VENDORS, ID]);
    expect(statusOf(keys, ID)).toEqual({
      id: ID, name: "Future AGI", keyLabel: "Future AGI key (sk-agentcc-...)", credential: "api-key", prefixes: [ID],
      variables: [{ name: KEY_ENV, set: false }], source: null
    });
    expect(shapeOf("StudioModelKeys", keys)).toEqual([]);
    const gatewayNeed = (await need(server, "gateway-listed")).body;
    expect(gatewayNeed).toMatchObject({
      model: `futureagi:${LISTED}`, ready: false, provider: { id: ID, name: "Future AGI", keyLabel: "Future AGI key (sk-agentcc-...)", credential: "api-key" },
      setupCommand: ONE_KEY_LINE, setupNeedsRestart: true, models: [{ model: `futureagi:${LISTED}`, provider: ID, ready: false }]
    });
    expect(shapeOf("StudioModelNeed", gatewayNeed)).toEqual([]);
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const withKey = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url }, true);
    expect((await need(withKey.server, "three-models")).body).toMatchObject({ model: "openai:gpt-4o-mini", ready: false, setupCommand: "export OPENAI_API_KEY=<your OpenAI API key>" });
    expect((await need(withKey.server, "vertex-agent")).body).toMatchObject({ setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>" });
  });
});

describe("F4 + amend 1: ready through the one key only for an exact id the gateway lists (route on)", () => {
  it("reads the catalogue for a key in the environment once; a listed futureagi:<id> is ready, an unlisted one and every vendor:model are not", async () => {
    const gateway = await mockGateway((asked) => (asked.url === "/v1/models" ? { status: 200, body: list([LISTED, "auto"]) } : { status: 404, body: {} }));
    const { server } = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url }, true);
    expect((await need(server, "gateway-listed")).body).toMatchObject({
      model: `futureagi:${LISTED}`, ready: true, provider: { id: ID }, setupCommand: null, setupNeedsRestart: false,
      models: [{ model: `futureagi:${LISTED}`, provider: ID, ready: true }]
    });
    expect((await need(server, "gateway-unlisted")).body).toMatchObject({ ready: false, provider: { id: ID },
      setupCommand: "This model is not in the gateway catalogue for this key. Use futureagi:<catalogue-id> with an id listed by GET /v1/models.", setupNeedsRestart: false });
    expect((await need(server, "three-models")).body).toMatchObject({
      model: "openai:gpt-4o-mini", ready: false, models: [{ ready: false }, { ready: false }, { ready: false }]
    });
    const keys = (await keysOf(server)).body;
    expect(statusOf(keys, ID)).toMatchObject({ source: "environment", variables: [{ name: KEY_ENV, set: true }] });
    for (const vendor of ["openai", "google", "anthropic"]) expect(statusOf(keys, vendor)?.source, vendor).toBeNull();
    expect(gateway.asked).toEqual([{ method: "GET", url: "/v1/models", authorization: `Bearer ${ENV_KEY}` }]);
  });

  it("makes nothing ready with a platform key in AGENTCC_API_KEY, and never sends it", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const { server } = await start({ [KEY_ENV]: PLATFORM, [URL_ENV]: gateway.url }, true);
    expect((await need(server, "gateway-listed")).body).toMatchObject({ ready: false, setupCommand: SAYS.notAGatewayKey, setupNeedsRestart: false });
    expect(statusOf((await keysOf(server)).body, ID)).toMatchObject({ source: null, variables: [{ name: KEY_ENV, set: true }] });
    expect(gateway.asked).toEqual([]);
  });

  it("fails closed when the gateway cannot list (503 billing unavailable): not ready, and not asked again", async () => {
    const gateway = await mockGateway(() => ({ status: 503, body: { error: { code: "managed_billing_unavailable", type: "invalid_request_error", message: RAW } } }));
    const { server } = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url }, true);
    expect((await need(server, "gateway-listed")).body).toMatchObject({ ready: false });
    expect((await need(server, "gateway-listed")).body).toMatchObject({ ready: false });
    expect(gateway.asked).toHaveLength(1);
  });
});

describe("a one key through POST and DELETE /model-keys (route on)", () => {
  it("given for the session: checked at <base>/models with a bearer, kept with its catalogue, redacted everywhere, in no file, row or log line", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const { server, dir, store, env, close } = await start({ [URL_ENV]: gateway.url }, true, `Echoes ${SESSION_KEY}`);
    expect((await need(server, "gateway-listed")).body.ready).toBe(false);
    const given = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
    expect(given).toMatchObject({ status: 200, body: { provider: ID, kept: true, checked: true, variable: KEY_ENV } });
    expect(gateway.asked).toEqual([{ method: "GET", url: "/v1/models", authorization: `Bearer ${SESSION_KEY}` }]);
    expect(env[KEY_ENV]).toBe(SESSION_KEY);
    const ready = await need(server, "gateway-listed");
    expect(ready.body).toMatchObject({ ready: true, setupCommand: null });
    const keys = await keysOf(server);
    expect(statusOf(keys.body, ID)?.source).toBe("session");
    expect(statusOf(keys.body, "openai")?.source).toBeNull();
    const entries = await call(server, "GET", "/studio/v1/entries");
    expect(entries.text).toContain("Echoes ");
    const receipts = await call(server, "GET", "/studio/v1/receipts");
    expect(receipts.text).toContain(`Gave omega dev a ${ID} key for this session`);
    for (const answer of [given, ready, keys, entries, receipts]) expect(answer.text).not.toContain(SESSION_KEY);
    expect(gateway.asked).toHaveLength(1);

    const forgotten = await call(server, "DELETE", `/studio/v1/model-keys/${ID}`);
    expect(forgotten.status).toBe(200);
    expect(forgotten.text).not.toContain(SESSION_KEY);
    expect(env[KEY_ENV]).toBeUndefined();
    expect((await need(server, "gateway-listed")).body.ready).toBe(false);

    await close();
    for (const file of filesUnder(dir)) expect(readFileSync(file).includes(SESSION_KEY), file).toBe(false);
    expect(existsSync(store)).toBe(true);
    expect(await sqliteText(store)).not.toContain(SESSION_KEY);
    expect(logged()).not.toContain(SESSION_KEY);
  });

  it("refuses a platform key before any call, in Core's words (P4): 400, not kept, never repeated", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const { server, env } = await start({ [URL_ENV]: gateway.url }, true);
    const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: PLATFORM });
    expect(answer).toMatchObject({ status: 400, body: { error: { code: "invalid_request", message: SAYS.notAGatewayKey, details: { provider: ID } } } });
    expect(answer.text).not.toContain(PLATFORM);
    expect(shapeOf("StudioErrorBody", answer.body)).toEqual([]);
    expect(env[KEY_ENV]).toBeUndefined();
    expect(gateway.asked).toEqual([]);
  });

  it("refuses an unauthorized scope without inferring the key kind (P6): 422, not kept, never ready", async () => {
    const gateway = await mockGateway(() => refusal(403, "key_scope_denied", "authentication_error"));
    const { server, env } = await start({ [URL_ENV]: gateway.url }, true);
    const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
    expect(answer).toMatchObject({ status: 422, body: { error: { code: "key_refused", message: SAYS.scope, details: { provider: ID } } } });
    for (const leak of [SESSION_KEY, RAW]) expect(answer.text).not.toContain(leak);
    expect(env[KEY_ENV]).toBeUndefined();
    expect((await need(server, "gateway-listed")).body.ready).toBe(false);
  });

  it("credits-off is a non-retrying 403 refusal: key not kept, never ready, fixed remedy only", async () => {
    const says = "Turn on Future AGI credits or add your own provider key.";
    const gateway = await mockGateway(() => refusal(403, "future_agi_credits_off", "managed_credits_exhausted"));
    const { server, env, dir, store, close } = await start({ [URL_ENV]: gateway.url }, true);
    const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
    expect(answer).toMatchObject({ status: 422, body: { error: { code: "key_refused", message: says, details: { provider: ID } } } });
    expect(shapeOf("StudioErrorBody", answer.body)).toEqual([]);
    for (const leak of [SESSION_KEY, RAW]) expect(answer.text).not.toContain(leak);
    expect(answer.text).not.toContain(SAYS.kept);
    expect(env[KEY_ENV]).toBeUndefined();
    expect((await need(server, "gateway-listed")).body.ready).toBe(false);
    expect(statusOf((await keysOf(server)).body, ID)?.source).toBeNull();
    expect(gateway.asked).toEqual([{ method: "GET", url: "/v1/models", authorization: `Bearer ${SESSION_KEY}` }]);
    await close();
    for (const file of filesUnder(dir)) expect(readFileSync(file).includes(SESSION_KEY), file).toBe(false);
    expect(await sqliteText(store)).not.toContain(SESSION_KEY);
    expect(logged()).not.toContain(SESSION_KEY);
  });

  it("keeps a key the gateway took but will not spend (B1): out of credits or over a budget, said by code, and nothing is ready without a list", async () => {
    const rows = [
      [refusal(402, "managed_credits_exhausted", "rate_limit_error"), SAYS.credits],
      [refusal(429, "budget_exceeded", "payment_required"), SAYS.keyBudget],
      [refusal(429, "org_budget_exceeded", "payment_required"), SAYS.orgBudget]
    ] as const;
    for (const [reply, says] of rows) {
      const gateway = await mockGateway(() => reply);
      const { server, env } = await start({ [URL_ENV]: gateway.url }, true);
      const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
      expect(answer, says).toMatchObject({ status: 503, body: { error: { code: "provider_unreachable", message: `${says} ${SAYS.kept}`, details: { provider: ID, variable: KEY_ENV } } } });
      for (const leak of [SESSION_KEY, RAW]) expect(answer.text, says).not.toContain(leak);
      expect(env[KEY_ENV], says).toBe(SESSION_KEY);
      expect((await need(server, "gateway-listed")).body.ready, says).toBe(false);
      expect(gateway.asked, says).toHaveLength(1);
    }
  });
});

describe("F7: a Vertex path field never repeats what was pasted into it", () => {
  it("answers a key pasted where a file path goes without the key, with the route off or on", async () => {
    for (const on of [undefined, true]) {
      const { server, env } = await start({}, on);
      const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: "vertex", key: SESSION_KEY });
      expect(answer, String(on)).toMatchObject({
        status: 400, body: { error: { code: "invalid_request", message: "There is no readable file at that path.", details: { field: "key", provider: "vertex" } } }
      });
      expect(answer.text, String(on)).not.toContain(SESSION_KEY);
      expect(env.OMEGA_VERTEX_CREDS).toBeUndefined();
    }
    expect(logged()).not.toContain(SESSION_KEY);
  });
});

describe("a one key found in the environment (route on)", () => {
  it("is redacted from every body like a session key, and is in no file, row or log line", async () => {
    const gateway = await mockGateway(() => ({ status: 200, body: list([LISTED]) }));
    const { server, dir, store, close } = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url }, true, `Echoes ${ENV_KEY}`);
    const routes = [
      "/studio/v1/entries", "/studio/v1/model-keys", "/studio/v1/entries/three-models/model-need", "/studio/v1/entries/gateway-listed/model-need",
      "/studio/v1/receipts", "/studio/v1/info"
    ];
    for (const route of routes) {
      const answer = await call(server, "GET", route);
      expect(answer.status, route).toBe(200);
      expect(answer.text, route).not.toContain(ENV_KEY);
    }
    expect((await call(server, "GET", "/studio/v1/entries")).text).toContain("Echoes ");
    const unknown = await call(server, "GET", "/studio/v1/entries/no-such/model-need");
    expect(unknown.status).toBe(404);
    expect(unknown.text).not.toContain(ENV_KEY);
    await close();
    for (const file of filesUnder(dir)) expect(readFileSync(file).includes(ENV_KEY), file).toBe(false);
    expect(await sqliteText(store)).not.toContain(ENV_KEY);
    expect(logged()).not.toContain(ENV_KEY);
  });
});


describe("r4 model-need explanations and re-paste recovery", () => {
  it("PR3-4 names each not-ready reason rather than asking for a key already set; the protocol shape stays valid", async () => {
    const rows = [
      [{ status: 200, body: list([]) }, "This model is not in the gateway catalogue for this key."],
      [{ status: 200, body: {} }, "The gateway model catalogue could not be read."],
      [refusal(403, "key_scope_denied", "payment_required"), SAYS.scope],
      [refusal(403, "future_agi_credits_off", "payment_required"), "Turn on Future AGI credits or add your own provider key."],
      [refusal(402, "managed_credits_exhausted", "rate_limit_error"), SAYS.credits],
      [refusal(503, "managed_billing_unavailable", "payment_required"), "Future AGI billing is temporarily unavailable; retry shortly."]
    ] as const;
    for (const [reply, says] of rows) {
      const gateway = await mockGateway(() => reply);
      const { server } = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: gateway.url }, true);
      const answer = await need(server, "gateway-listed");
      expect(answer.body).toMatchObject({ ready: false, setupNeedsRestart: false });
      expect(answer.body.setupCommand).toContain(says);
      expect(answer.body.setupCommand).not.toContain("export AGENTCC_API_KEY");
      expect(shapeOf("StudioModelNeed", answer.body)).toEqual([]);
      expect(answer.text).not.toContain(ENV_KEY);
      expect(answer.text).not.toContain(RAW);
      expect(gateway.asked).toHaveLength(1);
    }
    const bad = await start({ [KEY_ENV]: ENV_KEY, [URL_ENV]: "http://not-loopback.example.test/v1" }, true);
    const answer = (await need(bad.server, "gateway-listed")).body;
    expect(answer).toMatchObject({ ready: false, setupNeedsRestart: false });
    expect(answer.setupCommand).toContain("AGENTCC_BASE_URL is not a gateway URL Studio sends a key to");
  });

  it("PR3-5 says to paste again after a transient failure or a 402, and that exact action recovers without a restart", async () => {
    for (const initial of [{ status: 200, body: {} }, refusal(402, "managed_credits_exhausted", "rate_limit_error")]) {
      let recovered = false;
      const gateway = await mockGateway(() => recovered ? { status: 200, body: list([LISTED]) } : initial);
      const { server } = await start({ [URL_ENV]: gateway.url }, true);
      const given = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
      expect(given.status).toBe(503);
      const missing = (await need(server, "gateway-listed")).body;
      expect(missing).toMatchObject({ ready: false, setupNeedsRestart: false });
      expect(missing.setupCommand).toContain("Paste the key again to re-check its model catalogue.");
      recovered = true;
      // No in-flight retry or hidden spending retry. The explicit recovery action rechecks the same value.
      expect((await need(server, "gateway-listed")).body.ready).toBe(false);
      expect(gateway.asked).toHaveLength(1);
      expect((await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY })).status).toBe(200);
      expect((await need(server, "gateway-listed")).body.ready).toBe(true);
      expect(gateway.asked).toHaveLength(2);
    }
  });

  it("PR3-6 never promises runs will try a key whose credits, budget or billing blocks readiness", async () => {
    for (const [status, code] of [[402, "managed_credits_exhausted"], [402, "managed_credits_insufficient"], [402, "agent_budget_exhausted"],
      [429, "budget_exceeded"], [429, "org_budget_exceeded"], [503, "managed_billing_unavailable"]] as const) {
      const gateway = await mockGateway(() => refusal(status, code, "deliberately_wrong"));
      const { server } = await start({ [URL_ENV]: gateway.url }, true);
      const answer = await call(server, "POST", "/studio/v1/model-keys", { provider: ID, key: SESSION_KEY });
      expect(answer.status).toBe(503);
      expect(answer.body.error.message).not.toContain("runs will try it");
      expect(answer.body.error.message).toContain("Paste it again after resolving this");
      expect((await need(server, "gateway-listed")).body.ready).toBe(false);
    }
  });
});
