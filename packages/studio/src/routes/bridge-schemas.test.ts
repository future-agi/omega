// GET /studio/v1/entries/{entryId}/schemas for a LangGraph bridge entry serves the graph's own schemas (input, output,
// state, config and context) as the bridge described them, with source "langgraph"; Omega entries are unchanged.
// Real protected bridge projection -> worker description -> remote reconstruction, then real HTTP. Bootstrap authority and
// bridge process start are controlled seams; the described entry is scripted, NOT a real SDK deployment.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineWorkflow, inputStep, outputStep, workflowEdge, type JsonObject } from "@omega/core";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createProtectedProjectLoader } from "../boundary/protected-project-loader.js";
import { createProtectedWorkerEntries } from "../worker/protected-entries.js";
import { remoteProject } from "../worker/remote-project.js";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const seam = vi.hoisted(() => ({ source: undefined as unknown, started: undefined as unknown }));
vi.mock("../boundary/private-runtime-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../boundary/private-runtime-bridge.js")>(),
  lifecycleFor: () => ({ assertLive: () => undefined, afterAwait: (_t: unknown, _s: unknown, pending: Promise<unknown>) => pending,
    view: () => ({ generationId: "2" }), commitLoaded: (_t: unknown, candidate: unknown) => candidate }),
  protectedImportsFor: () => ({ callProject: (_t: unknown, action: () => unknown) => action() })
}));
vi.mock("../project/manifest.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../project/manifest.js")>(), discoverStudioProject: () => seam.source
}));
vi.mock("@omega/studio-adapter-bridge", async (importOriginal) => ({
  ...await importOriginal<typeof import("@omega/studio-adapter-bridge")>(), startBridge: async () => seam.started
}));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

const input: JsonObject = { type: "object", title: "Start", properties: { total: { type: "integer" } }, required: ["total"] };
const output: JsonObject = { type: "object", title: "Finish", properties: { notes: { type: "array", items: { type: "string" } } } };
const state: JsonObject = { type: "object", title: "LangGraphState", properties: { total: { type: "integer", default: null } } };
const config: JsonObject = { type: "object", title: "LangGraphConfig", properties: {} };
const context: JsonObject = { type: "object", title: "Settings", properties: { tone: { type: "string" } }, required: ["tone"] };

/** The protected bridge projection, carried through a worker description and its remote reconstruction. */
async function loaded(described: Record<string, unknown>) {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "studio-bridge-schemas-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const client = new BridgeClient({ port: 1, token: "fixture-only" }, async () => { throw new Error("no process in this fixture"); });
  const entry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true,
    requiredEnv: [], inputSchema: { type: "object" }, ...described } as BridgeDescribedEntry;
  const value = { omegaBridgeEntry: true as const, entry, client, threads: new BridgeThreadStore(root, "graph"), hidden: [], lastLine: () => "" };
  seam.source = { name: "Schemas", root, source: "manifest", declarations: [], bridges: [
    { id: "bridge", module: "./omega.studio.json#bridge", cwd: root, argv: ["controlled-bridge"], env: [] }
  ] };
  seam.started = { ok: true, values: [value], description: { protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [entry] },
    process: { stop: () => undefined, exited: Promise.resolve() } };
  await createProtectedProjectLoader({} as never).load({} as never, seam.source as never, { beforeImport: async () => undefined });
  const worker = createProtectedWorkerEntries({} as never, async () => undefined);
  const description = (await worker.loadWorkerProject({} as never, { kind: "project", path: root }, undefined as never)).description;
  const project = remoteProject(JSON.parse(JSON.stringify(description)), 1, async () => { throw new Error("not executed"); });
  return { root, entry: project.entries[0]! };
}

async function serve(described: Record<string, unknown>, declarations?: StudioProjectEntry["presetDeclarations"]) {
  const { root, entry } = await loaded(described);
  const workflow = defineWorkflow({ id: "omega", name: "Omega", steps: [inputStep("input"), outputStep("output")],
    edges: [workflowEdge("input", "output")] }).workflow;
  const omega: StudioProjectEntry = { id: "omega", kind: "workflow", label: "Omega", source: { module: "omega", export: "workflow" },
    inputSchema: { type: "object" }, ...(declarations === undefined ? {} : { presetDeclarations: declarations }), body: { workflow, agents: [], tools: [], fixture: { workflow } } };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ project: { name: "bridge-schemas-fixture", root, source: "manifest", secretValues: [],
    entries: [entry, omega] }, devStore });
  cleanups.push(() => server.close());
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

it("serves a LangGraph bridge entry's own input, output, state, config and context schemas", async () => {
  const client = await serve({ schemas: { input, output, state, config }, contextSchema: context });
  expect(await client.entrySchemas("graph")).toEqual({
    protocol: "studio-schemas/1", entryId: "graph",
    input: { source: "langgraph", schema: input }, output: { source: "langgraph", schema: output },
    state: { source: "langgraph", schema: state }, config: { source: "langgraph", schema: config },
    context: { source: "langgraph", schema: context }, tools: []
  });
});

it("serves null for each schema the bridge did not describe, and the declared input otherwise", async () => {
  const client = await serve({ schemas: { output } });
  expect(await client.entrySchemas("graph")).toEqual({
    protocol: "studio-schemas/1", entryId: "graph",
    input: { source: "manifest", schema: { type: "object" } }, output: { source: "langgraph", schema: output },
    state: null, config: null, context: null, tools: []
  });
});

it("keeps the schemas off the run envelope, so they never change a run's workflow identity", async () => {
  const [{ entry: described }, { entry: plain }] = [await loaded({ schemas: { input, output, state, config } }), await loaded({})];
  expect(described.body?.workflow).toEqual(plain.body?.workflow);
  expect(JSON.stringify(described.body?.workflow)).not.toContain("LangGraphState");
});

it("serves the context schema and the settings that omega.studio.json declares for an Omega entry", async () => {
  const client = await serve({ schemas: {} }, { contextSchema: context, configurable: { temperature: { type: "number", maximum: 1 } } });
  expect(await client.entrySchemas("omega")).toMatchObject({
    context: { source: "manifest", schema: context },
    config: { source: "manifest", schema: { type: "object", properties: { temperature: { type: "number", maximum: 1 } } } }
  });
  const contextOnly = await (await serve({ schemas: {} }, { contextSchema: context })).entrySchemas("omega");
  expect(contextOnly).toHaveProperty("context");
  expect(contextOnly).not.toHaveProperty("config");
});

it("leaves an Omega workflow entry's schemas exactly as before", async () => {
  const client = await serve({ schemas: { input, output, state, config }, contextSchema: context });
  expect(await client.entrySchemas("omega")).toEqual({
    protocol: "studio-schemas/1", entryId: "omega", input: { source: "manifest", schema: { type: "object" } }, output: null, state: null, tools: []
  });
});
