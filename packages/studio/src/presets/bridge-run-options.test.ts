// A LangGraph bridge run's `durability` and `streamModes` reach the agent's process: from the run's own `durability`
// (the run policy), from `metadata`, and from a preset's config. Real HTTP, store and resolver; the bridge response is
// scripted (no child process), so these cases record what Studio sends, and the Python side is
// sdks/python/omega_bridge/test_langgraph_durability_streams.py and test_langgraph_replay_options.py.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient, parseStudioPresetConfig } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(framework: "langgraph" | "pydantic-ai" = "langgraph") {
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-run-options-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "run-options-fixture" }, async (_url, init) => {
    requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(`event: final\ndata: ${JSON.stringify({ output: { ok: true } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const graph: BridgeDescribedEntry = { id: "graph", label: "Graph", framework, state: "native", streams: ["update"], interrupts: true, requiredEnv: [] };
  const server = await startStudioServer({ devStore, project: { root, name: "Bridge", source: "manifest", secretValues: [], entries: [
    { id: "graph", kind: "bridge", label: "Graph", framework, state: "native", source: { module: "bridge", export: null },
      body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client, threads: new BridgeThreadStore(path.join(root, "bridge"), "graph"), hidden: [], lastLine: () => "" }) }
  ] } });
  cleanups.push(() => server.close());
  return { requests, api: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

it("forwards a run's own durability to the LangGraph process, and sends none when the run has none", async () => {
  const { api, requests } = await serve();
  expect((await api.run({ entry: "graph", input: { a: 1 }, durability: "exit" })).status).toBe("succeeded");
  expect(requests[0]).toHaveProperty("durability", "exit");
  expect((await api.run({ entry: "graph", input: { a: 2 } })).status).toBe("succeeded");
  expect(requests[1]).not.toHaveProperty("durability");
  expect(requests[1]).not.toHaveProperty("streamModes");
});

it("forwards a run's durability async to the LangGraph process, and keeps sync and exit as they are", async () => {
  const { api, requests } = await serve();
  for (const durability of ["async", "sync", "exit"] as const) {
    expect((await api.run({ entry: "graph", input: { d: durability }, durability })).status, durability).toBe("succeeded");
  }
  expect(requests.map(request => request.durability)).toEqual(["async", "sync", "exit"]);
  await expect(api.run({ entry: "graph", input: {}, durability: "sometimes" as never })).rejects.toMatchObject({ status: 400, code: "invalid_run" });
});

it("forwards metadata.durability and metadata.streamModes, and the metadata wins over the run's durability", async () => {
  const { api, requests } = await serve();
  await api.run({ entry: "graph", input: {}, durability: "exit", metadata: { durability: "async", streamModes: ["debug", "tasks"] } });
  expect(requests[0]).toMatchObject({ durability: "async", streamModes: ["debug", "tasks"] });
});

it("a preset's durability and streamModes reach the process; the request's own metadata wins", async () => {
  const { api, requests } = await serve();
  const preset = await api.createPreset("graph", { name: "Fast", config: { durability: "exit", streamModes: ["events"] } });
  await api.run({ entry: "graph", input: {}, preset: { id: preset.id } });
  expect(requests[0]).toMatchObject({ durability: "exit", streamModes: ["events"] });
  await api.run({ entry: "graph", input: {}, preset: { id: preset.id }, metadata: { durability: "sync" } });
  expect(requests[1]).toMatchObject({ durability: "sync", streamModes: ["events"] });
});

it("refuses a bad durability or stream mode in metadata or a preset, in plain words, before anything runs", async () => {
  const { api, requests } = await serve();
  for (const metadata of [{ durability: "later" }, { durability: null }, { streamModes: ["values"] }, { streamModes: "debug" }, { streamModes: ["debug", "debug"] }]) {
    await expect(api.run({ entry: "graph", input: {}, metadata })).rejects.toMatchObject({ status: 422, code: "invalid_run" });
  }
  for (const config of [{ durability: "later" }, { streamModes: ["values"] }, { streamModes: "debug" }]) {
    await expect(api.createPreset("graph", { name: "Bad", config: config as never })).rejects.toMatchObject({ status: 422 });
  }
  expect(requests).toEqual([]);
  expect(() => parseStudioPresetConfig({ durability: "exit", streamModes: ["debug"] })).not.toThrow();
});

it("a bridge entry of another framework refuses durability and streamModes", async () => {
  const { api, requests } = await serve("pydantic-ai");
  await expect(api.run({ entry: "graph", input: {}, metadata: { durability: "exit" } })).rejects.toMatchObject({ status: 409 });
  await expect(api.run({ entry: "graph", input: {}, metadata: { streamModes: ["debug"] } })).rejects.toMatchObject({ status: 409 });
  expect(requests).toEqual([]);
});
