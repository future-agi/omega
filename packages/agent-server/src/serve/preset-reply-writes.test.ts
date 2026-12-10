// A caller allowed to create or update an assistant but refused assistants:read: the LangGraph write answers and the MCP tool
// list carry ids and names only; a missing and a refused single read are the same bytes. Through the real serve front, proxy,
// Studio worker and SQLite store.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-preset-reply-writes-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'reader' }),
    auth: { assistants: request => {
      if (request.principal.id === 'blind' && request.action === 'read') return { allow: false, status: 403, reason: 'No preset read.' };
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "preset-reply-writes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.presets.create({ id: "preset_greet", entryId: "greet", name: "Greet preset", description: "A description", config: { metadata: { owner: "alice" } }, note: null, makeDefault: false, at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (method: string, pathname: string, user: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-api-key": TOKEN, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
}
const REDUCED = (id: string, graph: string, name: string) => ({ assistant_id: id, graph_id: graph, name });
const noContent = (text: string) => expect(text).not.toMatch(/A description|owner|alice|versions|incarnation|activeVersion|configurable/);

describe("LangGraph assistant write answers for a caller without assistants:read", () => {
  it("POST /assistants answers id, graph and name only", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const created = await call("POST", "/assistants", "blind", { graph_id: "greet", assistant_id: "preset_new", name: "New one", metadata: { owner: "blind" } });
    expect(created.status).toBe(200);
    expect(created.json).toEqual(REDUCED("preset_new", "greet", "New one"));
    noContent(created.text);
  });
  it("POST /assistants/{id}/latest and PATCH /assistants/{id} refuse the caller like a missing assistant, with no preset content", { timeout: 60_000 }, async () => {
    const call = await fixture();
    for (const [method, suffix, body] of [["POST", "/latest", { version: 1 }], ["PATCH", "", { metadata: { owner: "blind" } }]] as const) {
      const present = await call(method, `/assistants/preset_greet${suffix}`, "blind", body);
      const missing = await call(method, `/assistants/preset_nowhere${suffix}`, "blind", body);
      // The mount echoes the caller's own path id in its 404 detail, so the two bodies match once that id is masked.
      expect([present.status, present.text.replace("preset_greet", "ID")]).toEqual([missing.status, missing.text.replace("preset_nowhere", "ID")]);
      noContent(present.text);
    }
  });
  it("control: assistants:read allowed gets the full assistant from a create and from latest", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const created = await call("POST", "/assistants", "reader", { graph_id: "greet", assistant_id: "preset_new", name: "New one", metadata: { owner: "reader" } });
    expect(created.json).toMatchObject({ assistant_id: "preset_new", graph_id: "greet", name: "New one", version: 1 });
    expect(Object.keys(created.json).length).toBeGreaterThan(3);
    const latest = await call("POST", "/assistants/preset_greet/latest", "reader", { version: 1 });
    expect(latest.json).toMatchObject({ assistant_id: "preset_greet", description: "A description" });
  });
});

describe("single preset reads for a caller without assistants:read", () => {
  it("getPreset: a present and a missing preset answer the same bytes", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const present = await call("GET", "/studio/v1/presets/preset_greet", "blind");
    const missing = await call("GET", "/studio/v1/presets/preset_nowhere", "blind");
    expect([present.status, present.text]).toEqual([missing.status, missing.text]);
    noContent(present.text);
  });
  it("diffPresetVersions: a present and a missing preset answer the same bytes", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const present = await call("GET", "/studio/v1/presets/preset_greet/diff?from=1&to=1", "blind");
    const missing = await call("GET", "/studio/v1/presets/preset_nowhere/diff?from=1&to=1", "blind");
    expect([present.status, present.text]).toEqual([missing.status, missing.text]);
    noContent(present.text);
  });
  it("LangGraph GET /assistants/{id} and POST /assistants/{id}/versions: a present and a missing preset answer the same bytes", { timeout: 60_000 }, async () => {
    const call = await fixture();
    for (const [method, suffix, body] of [["GET", "", undefined], ["POST", "/versions", {}]] as const) {
      const present = await call(method, `/assistants/preset_greet${suffix}`, "blind", body);
      const missing = await call(method, `/assistants/preset_nowhere${suffix}`, "blind", body);
      // The mount echoes the caller's own path id in its 404 detail, so the two bodies match once that id is masked.
      expect([present.status, present.text.replace("preset_greet", "ID")]).toEqual([missing.status, missing.text.replace("preset_nowhere", "ID")]);
      noContent(present.text);
    }
  });
  it("control: assistants:read allowed reads the preset, its diff and its versions", { timeout: 60_000 }, async () => {
    const call = await fixture();
    expect((await call("GET", "/studio/v1/presets/preset_greet", "reader")).json).toMatchObject({ id: "preset_greet", description: "A description" });
    expect((await call("GET", "/studio/v1/presets/preset_greet/diff?from=1&to=1", "reader")).status).toBe(200);
    expect((await call("POST", "/assistants/preset_greet/versions", "reader", {})).status).toBe(200);
  });
});
