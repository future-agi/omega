// Under omega serve a run start carries the front's read decision on the one preset it uses (`x-omega-preset-decision`). Studio
// refuses a start without it, or with a malformed one, before anything starts; refuses a start whose preset is not the decided
// one; answers a preset the caller may not read as an unknown id; and an experiment applies the same decision. Outside omega serve
// nothing is decided. Over the real HTTP routes on the Studio fixture project's `router` (a scripted, deterministic function model).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, withStudioToken } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_preset_decision_test_token_000000000";
const HEADER = "x-omega-preset-decision";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(serve: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-preset-decision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  for (const id of ["preset_a", "preset_b"]) {
    store.presets.create({ id, entryId: "router", name: `Assistant ${id}`, description: null, config: { metadata: { team: id } }, note: null, makeDefault: false, at });
  }
  const server = await startStudioServer({ project, devStore: store, token: TOKEN,
    ...(serve ? { identity: { mode: "serve" as const, deployment: null, authHandlers: true } } : {}) });
  cleanups.push(() => store.close(), () => server.close());
  const call = async (method: string, pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + pathname, withStudioToken(TOKEN, {
      method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    }));
    return { status: response.status, text: await response.text() };
  };
  const runs = async () => ((await (await fetch(server.url + "/studio/v1/runs", withStudioToken(TOKEN, {}))).json()) as { runs: unknown[] }).runs.length;
  return { call, runs, api: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}

const decided = (...items: Array<{ id: string | null; readable?: boolean }>) => ({ [HEADER]: JSON.stringify(items.map(item => ({ id: item.id, readable: item.readable ?? true }))) });
const run = (preset: unknown) => ({ entry: "router", input: { question: "Is it busy?" }, ...(preset === undefined ? {} : { preset }) });

describe("the front's preset decision on a run start under omega serve", () => {
  it("fail-closed: a run start without the decision, or with a malformed one, is refused and starts nothing", async () => {
    const { call, runs } = await start(true);
    for (const headers of [{}, { [HEADER]: "not json" }, { [HEADER]: JSON.stringify({ id: null, readable: true }) }, { [HEADER]: JSON.stringify([{ id: 7, readable: true }]) }]) {
      const refused = await call("POST", "/studio/v1/runs", run(null), headers);
      expect([refused.status, refused.text.includes("nothing was started")]).toEqual([403, true]);
    }
    expect(await runs()).toBe(0);
  });

  it("mismatch: a decision for preset A on a request that resolves preset B is refused and starts nothing", async () => {
    const { call, runs } = await start(true);
    const refused = await call("POST", "/studio/v1/runs", run({ id: "preset_b" }), decided({ id: "preset_a" }));
    expect([refused.status, refused.text.includes("nothing was started")]).toEqual([403, true]);
    const none = await call("POST", "/studio/v1/runs", run(null), decided({ id: "preset_a" }));
    expect(none.status).toBe(403);
    expect(await runs()).toBe(0);
  });

  it("a preset the decision says the caller may not read is refused exactly as an unknown id is", async () => {
    const { call, runs } = await start(true);
    const hidden = await call("POST", "/studio/v1/runs", run({ id: "preset_a" }), decided({ id: "preset_a", readable: false }));
    const unknown = await call("POST", "/studio/v1/runs", run({ id: "preset_x" }), decided({ id: "preset_x" }));
    expect([hidden.status, hidden.text]).toEqual([unknown.status, unknown.text.replaceAll("preset_x", "preset_a")]);
    expect(hidden.status).toBe(404);
    expect(await runs()).toBe(0);
    const readable = await call("POST", "/studio/v1/runs", run({ id: "preset_a" }), decided({ id: "preset_a" }));
    expect([readable.status, readable.text.includes("preset_a")]).toEqual([200, true]);
  });

  it("startExperiment: a preset the decision hides is refused as an unknown id, and a decided one starts", async () => {
    const { call, api } = await start(true);
    await api.addDatasetRow("lanes", { input: { question: "Is it busy?" } });
    const experiment = (preset: string) => ({ dataset: "lanes", entry: "router", preset: { id: preset } });
    const hidden = await call("POST", "/studio/v1/experiments", experiment("preset_a"), decided({ id: "preset_a", readable: false }));
    const unknown = await call("POST", "/studio/v1/experiments", experiment("preset_x"), decided({ id: "preset_x" }));
    expect([hidden.status, hidden.text]).toEqual([unknown.status, unknown.text.replaceAll("preset_x", "preset_a")]);
    expect(hidden.status).toBe(404);
    const missing = await call("POST", "/studio/v1/experiments", experiment("preset_a"));
    expect(missing.status).toBe(403);
    const started = await call("POST", "/studio/v1/experiments", experiment("preset_a"), decided({ id: "preset_a" }));
    expect(started.status).toBeLessThan(300);
  });

  it("outside omega serve nothing is decided and a run starts without the header", async () => {
    const { call } = await start(false);
    expect((await call("POST", "/studio/v1/runs", run({ id: "preset_a" }))).status).toBe(200);
  });
});
