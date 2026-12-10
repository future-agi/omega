// Every Studio route that answers with a preset runs the preset read decision (servePresetReadable) first, through the real
// serve front, proxy, Studio worker and SQLite store. A caller allowed assistants:search, update and create but refused
// assistants:read receives ids and names only: exactly { id, entryId, name }. A caller with assistants:read receives the full body.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-read-decision-token-00000000000";
const at = "2026-01-01T00:00:00.000Z";
const SECRET = "Secret instructions text";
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
const CONFIG = { metadata: { owner: "alice" } };

async function fixture(policy: string | undefined = POLICY) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-read-decision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  if (policy !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), policy);
  }
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  for (const [id, entryId, name] of [["p-greet", "greet", "Greet preset"], ["p-wait", "wait", "Wait preset"]]) {
    seed.presets.create({ id: id!, entryId: entryId!, name: name!, description: "A description", config: { metadata: { owner: "alice" } }, note: null, makeDefault: false, at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (method: string, pathname: string, user: string, body?: unknown) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
}

const REDUCED = (id: string, entryId: string, name: string) => ({ id, entryId, name });
const noContent = (text: string) => expect(text).not.toMatch(/Secret|instructions|owner|A description|versions|incarnation|activeVersion/);

describe("a caller without assistants:read receives ids and names only", () => {
  it("listPresets: every item is exactly { id, entryId, name }", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("GET", "/studio/v1/entries/greet/presets", "blind");
    expect(blind.status).toBe(200);
    expect(blind.json.presets).toEqual([REDUCED("p-greet", "greet", "Greet preset")]);
    noContent(JSON.stringify(blind.json.presets));
  });
  it("listPresets control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const full = await call("GET", "/studio/v1/entries/greet/presets", "reader");
    expect(full.json.presets[0]).toMatchObject({ id: "p-greet", name: "Greet preset", description: "A description", activeVersion: 1, versions: [{ version: 1 }], incarnation: expect.any(String) });
  });
  it("searchPresets: every item is exactly { id, entryId, name }", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("POST", "/studio/v1/presets/search", "blind", {});
    expect(blind.status).toBe(200);
    expect(blind.json.total).toBe(2);
    expect(blind.json.presets).toEqual([REDUCED("p-wait", "wait", "Wait preset"), REDUCED("p-greet", "greet", "Greet preset")]);
  });
  it("searchPresets control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const full = await call("POST", "/studio/v1/presets/search", "reader", {});
    expect(full.json.presets[0]).toMatchObject({ id: "p-wait", versions: [{ version: 1 }], activeVersion: 1 });
  });
  it("updatePreset: the write succeeds and the reply is the reduced view, also for an unchanged update", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const renamed = await call("PATCH", "/studio/v1/presets/p-greet", "blind", { name: "Renamed" });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toEqual(REDUCED("p-greet", "greet", "Renamed"));
    const unchanged = await call("PATCH", "/studio/v1/presets/p-greet", "blind", { name: "Renamed" });
    expect(unchanged.status).toBe(200);
    expect(unchanged.json).toEqual(REDUCED("p-greet", "greet", "Renamed"));
    expect((await call("GET", "/studio/v1/presets/p-greet", "reader")).json.name).toBe("Renamed");
  });
  it("updatePreset control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const renamed = await call("PATCH", "/studio/v1/presets/p-greet", "reader", { name: "Renamed" });
    expect(renamed.json).toMatchObject({ id: "p-greet", name: "Renamed", description: "A description", versions: [{ version: 1 }] });
  });
  it("activatePresetVersion: the reduced view", { timeout: 60_000 }, async () => {
    const call = await fixture();
    expect((await call("POST", "/studio/v1/presets/p-greet/versions", "reader", { config: { metadata: { owner: "bob" } } })).status).toBe(201);
    const blind = await call("POST", "/studio/v1/presets/p-greet/activate", "blind", { version: 1 });
    expect(blind.status).toBe(200);
    expect(blind.json).toEqual(REDUCED("p-greet", "greet", "Greet preset"));
  });
  it("activatePresetVersion control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    await call("POST", "/studio/v1/presets/p-greet/versions", "reader", { config: { metadata: { owner: "bob" } } });
    const full = await call("POST", "/studio/v1/presets/p-greet/activate", "reader", { version: 1 });
    expect(full.json).toMatchObject({ id: "p-greet", activeVersion: 1, latestVersion: 2, versions: [{}, {}] });
  });
  it("createPresetVersion: the reduced view", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("POST", "/studio/v1/presets/p-greet/versions", "blind", { config: { metadata: { owner: "bob" } } });
    expect(blind.status).toBe(201);
    expect(blind.json).toEqual(REDUCED("p-greet", "greet", "Greet preset"));
  });
  it("createPresetVersion control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const full = await call("POST", "/studio/v1/presets/p-greet/versions", "reader", { config: { metadata: { owner: "bob" } } });
    expect(full.json).toMatchObject({ id: "p-greet", latestVersion: 2, versions: [{}, {}] });
  });
  it("setDefaultPreset: a caller without read gets the unknown-id 404 byte for byte, and no preset content", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("POST", "/studio/v1/entries/greet/presets/default", "blind", { presetId: "p-greet" });
    const unknown = await call("POST", "/studio/v1/entries/greet/presets/default", "blind", { presetId: "no-such-preset" });
    expect([blind.status, blind.text]).toEqual([unknown.status, unknown.text]);
    expect(blind.status).toBe(404);
    noContent(blind.text);
  });
  it("setDefaultPreset control: assistants:read allowed returns entryId, presetId and version", { timeout: 60_000 }, async () => {
    const call = await fixture();
    expect((await call("POST", "/studio/v1/entries/greet/presets/default", "reader", { presetId: "p-greet" })).json).toEqual({ entryId: "greet", presetId: "p-greet", version: 1 });
  });
  it("createPreset on a taken id (do_nothing): any preset in the answer is reduced", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("POST", "/studio/v1/entries/greet/presets", "blind", { id: "p-greet", ifExists: "do_nothing", config: CONFIG });
    expect([200, 409]).toContain(blind.status);
    noContent(blind.text);
    if (blind.status === 200) expect(blind.json).toEqual(REDUCED("p-greet", "greet", "Greet preset"));
    const taken = await call("POST", "/studio/v1/entries/greet/presets", "blind", { id: "p-greet", config: CONFIG });
    expect(taken.status).toBe(409);
    noContent(taken.text);
  });
  it("createPreset on a new id: the reply to a creator without read is the reduced view", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("POST", "/studio/v1/entries/greet/presets", "blind", { id: "p-new", name: "New one", config: { metadata: { owner: "blind" } } });
    expect(blind.status).toBe(201);
    expect(blind.json).toEqual(REDUCED("p-new", "greet", "New one"));
  });
  it("createPreset control: assistants:read allowed returns the full body", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const full = await call("POST", "/studio/v1/entries/greet/presets", "reader", { id: "p-new", name: "New one", config: { metadata: { owner: "reader" } } });
    expect(full.status).toBe(201);
    expect(full.json).toMatchObject({ id: "p-new", versions: [{ version: 1 }], activeVersion: 1 });
  });
  it("deletePreset: its answer carries no preset content", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const blind = await call("DELETE", "/studio/v1/presets/p-greet", "blind");
    expect(blind.status).toBe(200);
    noContent(blind.text);
  });
  it("deletePreset control: assistants:read allowed gets the deletion answer", { timeout: 60_000 }, async () => {
    const call = await fixture();
    expect((await call("DELETE", "/studio/v1/presets/p-greet", "reader")).json).toEqual({ presetId: "p-greet", entryId: "greet", deletedVersions: 1, wasDefault: false });
  });
  it("the by-id read stays refused for a caller without read", { timeout: 60_000 }, async () => {
    const call = await fixture();
    expect((await call("GET", "/studio/v1/presets/p-greet", "blind")).status).toBe(403);
  });
});

describe("with no authorization handlers the replies are unchanged", () => {
  it("list, search and update answer the full preset", { timeout: 60_000 }, async () => {
    const call = await fixture(undefined);
    expect((await call("GET", "/studio/v1/entries/greet/presets", "x")).json.presets[0]).toMatchObject({ id: "p-greet", description: "A description", versions: [{}] });
    expect((await call("POST", "/studio/v1/presets/search", "x", {})).json.presets[0]).toMatchObject({ versions: [{}] });
    expect((await call("PATCH", "/studio/v1/presets/p-greet", "x", { name: "N" })).json).toMatchObject({ name: "N", versions: [{}] });
  });
});

describe("the LangGraph mount: POST /assistants/search", () => {
  const search = async (call: Awaited<ReturnType<typeof fixture>>, user: string) => (await call("POST", "/assistants/search", user, { limit: 100 })).json as Array<Record<string, any>>;
  it("an assistant built from a preset carries no description, config, context, metadata or version beyond id, graph and name", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const items = await search(call, "blind");
    const preset = items.find((item) => item.assistant_id === "p-greet")!;
    expect(preset).toEqual({ assistant_id: "p-greet", graph_id: "greet", name: "Greet preset" });
    for (const item of items) if (item.assistant_id === "p-wait") expect(Object.keys(item).sort()).toEqual(["assistant_id", "graph_id", "name"]);
  });
  it("control: assistants:read allowed returns the full assistant", { timeout: 60_000 }, async () => {
    const call = await fixture();
    const preset = (await search(call, "reader")).find((item) => item.assistant_id === "p-greet")!;
    expect(preset).toMatchObject({ assistant_id: "p-greet", graph_id: "greet", name: "Greet preset", description: "A description", version: 1, config: { configurable: {} } });
  });
});
