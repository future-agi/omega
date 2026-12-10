// The LangGraph wire's assistant view carries the config and context a Studio preset holds, on GET /assistants/{id},
// POST /assistants/search and the version list, and the entry's implicit assistant carries what the entry's default preset
// applies to a run that names none. A caller who may not read a preset sees what a missing one looks like. Real agent server,
// real SQLite seeded with presets that hold configurable keys and a context (a workflow entry's own validation would refuse
// them at create, so they are stored directly, as a bridge entry's preset holds them).
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const AT = "2026-11-12T10:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => { const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[headers['x-api-key']]; return id ? { kind: 'user', id } : undefined; },
    auth: { '*': request => request.principal.id === 'bob' && request.operationId === 'getPreset'
      ? { allow: false, status: 403, reason: 'secret bob reason' } : { allow: true } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-wire-assistant-config-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" }, { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }],
    auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.presets.create({ id: "p-fast", entryId: "greet", name: "Fast", description: null, config: { configurable: { tier: "fast" }, context: { region: "eu" }, metadata: { m: 1 } }, note: null, makeDefault: false, at: AT });
  seed.presets.addVersion("p-fast", { configurable: { tier: "faster", extra: [1, 2] }, context: { region: "us", limit: 3 }, metadata: { m: 2 } }, null, AT);
  seed.presets.create({ id: "p-default", entryId: "greet", name: "Default", description: null, config: { configurable: { mode: "house" }, context: { owner: "ops" } }, note: null, makeDefault: true, at: AT });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, user: "alice" | "bob", body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-api-key": `${user}-key`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { call };
}
const view = (item: any) => ({ config: item.config, context: item.context });

describe("assistant config and context come from the preset", () => {
  it("GET /assistants/{id} answers the active version's configurable keys and context", { timeout: 90_000 }, async () => {
    const { call } = await fixture();
    const got = await call("GET", "/assistants/p-fast", "alice");
    expect(got.status).toBe(200);
    expect(view(got.json)).toEqual({ config: { configurable: { tier: "faster", extra: [1, 2] } }, context: { region: "us", limit: 3 } });
    expect(got.json.metadata).toEqual({ m: 2 });
  });

  it("POST /assistants/search answers the same config and context for the preset", { timeout: 90_000 }, async () => {
    const { call } = await fixture();
    const found = await call("POST", "/assistants/search", "alice", { graph_id: "greet" });
    expect(found.status).toBe(200);
    const fast = found.json.find((item: any) => item.assistant_id === "p-fast");
    expect(view(fast)).toEqual({ config: { configurable: { tier: "faster", extra: [1, 2] } }, context: { region: "us", limit: 3 } });
  });

  it("the version list answers each version's own config and context", { timeout: 90_000 }, async () => {
    const { call } = await fixture();
    const versions = await call("POST", "/assistants/p-fast/versions", "alice", {});
    expect(versions.status).toBe(200);
    expect(versions.json.map((item: any) => [item.version, view(item)])).toEqual([
      [2, { config: { configurable: { tier: "faster", extra: [1, 2] } }, context: { region: "us", limit: 3 } }],
      [1, { config: { configurable: { tier: "fast" } }, context: { region: "eu" } }]
    ]);
  });

  it("the entry's implicit assistant answers the config and context of the entry's default preset, on get and on search", { timeout: 90_000 }, async () => {
    const { call } = await fixture();
    const expected = { config: { configurable: { mode: "house" } }, context: { owner: "ops" } };
    expect(view((await call("GET", "/assistants/greet", "alice")).json)).toEqual(expected);
    const found = await call("POST", "/assistants/search", "alice", { graph_id: "greet" });
    expect(view(found.json.find((item: any) => item.assistant_id === "greet"))).toEqual(expected);
    // An entry with no default preset has nothing to apply.
    expect(view((await call("GET", "/assistants/wait", "alice")).json)).toEqual({ config: { configurable: {} }, context: {} });
  });
});

describe("a caller who may not read the preset", () => {
  it("gets the 404 a missing assistant gets, on get and versions, is listed by search as id, graph and name only, and the implicit assistant names none of its config", { timeout: 120_000 }, async () => {
    const { call } = await fixture();
    const hidden = await call("GET", "/assistants/p-fast", "bob");
    const missing = await call("GET", "/assistants/p-nothing", "bob");
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(hidden.text.replace("p-fast", "X")).toBe(missing.text.replace("p-nothing", "X"));
    const versions = await call("POST", "/assistants/p-fast/versions", "bob", {});
    expect(versions.status).toBe(404);
    const found = await call("POST", "/assistants/search", "bob", { graph_id: "greet" });
    expect(found.status).toBe(200);
    const listed = found.json.find((item: any) => item.assistant_id === "p-fast");
    expect(Object.keys(listed).sort()).toEqual(["assistant_id", "graph_id", "name"]);
    const entry = await call("GET", "/assistants/greet", "bob");
    expect(entry.status).toBe(200);
    expect(view(entry.json)).toEqual({ config: { configurable: {} }, context: {} });
    for (const text of [hidden.text, versions.text, found.text, entry.text]) {
      expect(text).not.toContain("tier");
      expect(text).not.toContain("region");
      expect(text).not.toContain("house");
      expect(text).not.toContain("ops");
      expect(text).not.toContain("secret");
    }
  });
});
