// Real protected bridge projection -> worker description -> remote reconstruction, then real HTTP/store/resolver.
// Bootstrap authority and bridge process start are controlled seams; the bridge response is scripted, NOT a real SDK deployment.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, JsonValue } from "@omega/core";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { StudioClient, type StudioEntryRunRequest } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createProtectedProjectLoader } from "../boundary/protected-project-loader.js";
import { createProtectedWorkerEntries } from "../worker/protected-entries.js";
import { remoteProject } from "../worker/remote-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProjectEntry } from "../project/types.js";
import type { StudioServerState } from "../routes/route.js";
import { studioTraceDirectory } from "../calls/local-trace.js";
import { withStudioPreset } from "./resolve.js";
import { studioPresetOptions } from "./options.js";
import { studioPresetPlan } from "./plan.js";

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

const schema: JsonObject = { type: "object", properties: {
  label: { $ref: "#/$defs/Label" }, optional: { type: "string" }, thread_id: { type: "string" }
}, required: ["label"], additionalProperties: false, $defs: { Label: { type: "string", enum: ["A", "B"] } } };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllEnvs(); });

async function fixture(capable = true, framework = "langgraph") {
  vi.stubEnv("OMEGA_DEPLOY_NAME", "");
  const root = await mkdtemp(path.join(tmpdir(), "bridge-context-presets-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const requests: Record<string, unknown>[] = [];
  const client = new BridgeClient({ port: 1, token: "scripted-context-token" }, async (_url, init) => {
    const request = JSON.parse(String(init.body)) as Record<string, unknown>; requests.push(request);
    if ((request.input as { hold?: boolean })?.hold) await held;
    return new Response(`event: final\ndata: ${JSON.stringify({ output: request.context ?? null })}\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  });
  // This is the described-entry boundary, not a forged presetDeclarations projection.
  const entry: BridgeDescribedEntry = { id: "graph", label: "Graph", framework, state: "native",
    interrupts: false, streams: [], requiredEnv: [], ...(capable ? { contextSchema: schema } : {}) };
  const value = { omegaBridgeEntry: true as const, entry, client, threads: new BridgeThreadStore(root, "graph"), hidden: [], lastLine: () => "" };
  seam.source = { name: "Context", root, source: "manifest", declarations: [], bridges: [
    { id: "bridge", module: "./omega.studio.json#bridge", cwd: root, argv: ["controlled-bridge"], env: [] }
  ] };
  seam.started = { ok: true, values: [value], description: { protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" }, entries: [entry] },
    process: { stop: () => undefined, exited: Promise.resolve() } };
  const loaded = await createProtectedProjectLoader({} as never).load({} as never, seam.source as never, { beforeImport: async () => undefined });
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  // Release before server shutdown even if an assertion fails while the first request is held.
  return { root, project: loaded.project, devStore, requests, release, held };
}
async function serve(capable = true, framework = "langgraph") {
  const f = await fixture(capable, framework);
  const server = await startStudioServer({ project: f.project, devStore: f.devStore });
  cleanups.push(async () => { f.release(); await server.close(); });
  return { ...f, api: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

async function createContextPreset(api: StudioClient, request: Parameters<StudioClient["createPreset"]>[1]) {
  const result = await api.createPreset("graph", request).then(
    (value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error })
  );
  // BASE must fail an assertion about the missing capability, not a missing export or setup exception.
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) throw new Error("Context preset creation unexpectedly failed");
  return result.value;
}

it("parity16 protected bridge projection and worker roundtrip populate preset declarations", async () => {
  const f = await fixture();
  expect(f.project.entries[0]?.loadError).toBeUndefined();
  expect(f.project.entries[0]?.presetDeclarations).toEqual({ contextSchema: schema });
  const worker = createProtectedWorkerEntries({} as never, async () => undefined);
  const loaded = await worker.loadWorkerProject({} as never, { kind: "project", path: f.root }, undefined as never);
  expect(loaded.description.entries[0]?.presetDeclarations).toEqual({ contextSchema: schema });
  const reconstructed = remoteProject(JSON.parse(JSON.stringify(loaded.description)), 1, async () => { throw new Error("not executed"); });
  const entry = reconstructed.entries[0]!;
  expect(entry.presetDeclarations).toEqual({ contextSchema: schema });
  expect(studioPresetOptions(entry, entry.body!)).toMatchObject({ contextSchema: schema, bridgeConfigurable: true });
});
it("parity16 settings-free protected bridge projection remains declaration-free", async () => {
  const f = await fixture(false);
  expect(f.project.entries[0]?.body).toBeDefined(); expect(f.project.entries[0]).not.toHaveProperty("presetDeclarations");
});
it("parity16 bridge presets select default active pinned replacement and rollback versions", async () => {
  const { api, devStore, requests } = await serve();
  const v1 = { label: "A", optional: "old", thread_id: "business" };
  const p = await createContextPreset(api, { name: "Context", default: true, config: { context: v1 } });
  const run = (preset?: { id: string; version?: number } | null) => api.run({ entry: "graph", input: { untouched: true }, ...(preset === undefined ? {} : { preset }) });
  const first = await run(); expect(first.output).toEqual(v1); expect(first.preset).toMatchObject({ id: p.id, version: 1 });
  expect((await run({ id: p.id })).output).toEqual(v1);
  const v2 = await api.createPresetVersion(p.id, { config: { context: { label: "B" } } });
  expect([v2.activeVersion, v2.latestVersion]).toEqual([2, 2]); expect(v2.versions[0]!.config).toEqual({ context: v1 });
  const promoted = await run(); expect(promoted.output).toEqual({ label: "B" }); expect(promoted.preset?.version).toBe(2);
  expect((await run({ id: p.id, version: 1 })).output).toEqual(v1);
  expect((await api.activatePresetVersion(p.id, 1)).activeVersion).toBe(1);
  expect((await run()).output).toEqual(v1); expect((await run({ id: p.id, version: 2 })).output).toEqual({ label: "B" });
  const bypass = await run(null); expect(bypass.preset).toBeUndefined(); expect(bypass.output).toBeNull();
  expect(requests.at(-1)).not.toHaveProperty("context");
  expect((await devStore.runs.get(first.id))!.input.metadata?.studioPreset).toMatchObject({ id: p.id, version: 1, agents: {} });
});
it("parity16 bridge request context replaces preset context as a whole", async () => {
  const { api } = await serve();
  const p = await createContextPreset(api, { name: "Context", config: { context: { label: "A", optional: "old" } } });
  const result = await api.run({ entry: "graph", input: {}, preset: { id: p.id }, metadata: { context: { label: "B" } } });
  expect(result.output).toEqual({ label: "B" }); expect(result.preset?.version).toBe(1);
});
it("parity16 accepted and queued bridge runs retain resolved snapshots after promotion", async () => {
  const { api, devStore, release, requests } = await serve();
  const p = await createContextPreset(api, { name: "Context", default: true, config: { context: { label: "A" } } });
  const thread = await api.createThread({ entryId: "graph" });
  const accepted = await api.runOnThread(thread.id, { input: { hold: true } }, { background: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const queued = await api.runOnThread(thread.id, { input: {}, multitaskStrategy: "enqueue" }, { background: true });
  expect(queued.status).toBe("queued");
  await api.createPresetVersion(p.id, { config: { context: { label: "B" } } });
  release();
  for (const id of [accepted.id, queued.id]) {
    const done = await api.join(id); expect(done.output).toEqual({ label: "A" }); expect(done.preset?.version).toBe(1);
    expect((await devStore.runs.get(id))!.input.metadata?.context).toEqual({ label: "A" });
  }
  expect((await api.runOnThread(thread.id, { input: {} })).output).toEqual({ label: "B" });
}, 30_000);
it("parity16 invalid bridge context is rejected before queue admission", async () => {
  const { api, requests, release } = await serve();
  const thread = await api.createThread({ entryId: "graph" });
  const busy = await api.runOnThread(thread.id, { input: { hold: true } }, { background: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  for (const context of [null, {}, { label: 1 }, { label: "C" }, { label: "A", extra: true }] as JsonValue[]) {
    await expect(api.runOnThread(thread.id, { input: {}, metadata: { context }, multitaskStrategy: "enqueue" }, { background: true }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context" });
  }
  expect((await api.getRun(busy.id)).status).toBe("running");
  expect((await api.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([busy.id]);
  expect(requests).toHaveLength(1); release(); await api.join(busy.id);
}, 30_000);
it("parity16 LangGraph bridge configurable is forwarded rather than silently discarded", async () => {
  const { api, devStore, requests } = await serve();
  const configurable = { user_id: "fixture-user", model: "fixture-model", temperature: 0.25 };
  const run = await api.run({ entry: "graph", input: {}, metadata: { configurable } });
  expect(run.status).toBe("succeeded"); expect(run.preset).toBeUndefined();
  expect(requests).toHaveLength(1); expect(requests[0]?.configurable).toEqual(configurable);
  expect(requests[0]).not.toHaveProperty("context");
  expect((await devStore.runs.get(run.id))!.input.metadata?.configurable).toEqual(configurable);
});
it("row33 non-LangGraph bridges still refuse direct configurable", async () => {
  const { api, requests } = await serve(false, "other");
  const thread = await api.createThread({ entryId: "graph" });
  await expect(api.runOnThread(thread.id, { input: {}, metadata: { configurable: { user_id: "fixture-user" } } }))
    .rejects.toMatchObject({ status: 409 });
  expect(requests).toEqual([]); expect((await api.threadRuns(thread.id)).runs).toEqual([]);
});

it("recursion-forward a Studio run's metadata.recursionLimit and a preset's config.recursionLimit reach the bridge request", async () => {
  const { api, devStore, requests } = await serve();
  const direct = await api.run({ entry: "graph", input: {}, metadata: { recursionLimit: 7 } });
  expect(direct.status).toBe("succeeded"); expect(requests.at(-1)).toHaveProperty("recursionLimit", 7);
  expect((await devStore.runs.get(direct.id))!.input.metadata?.recursionLimit).toBe(7);
  const p = await createContextPreset(api, { name: "Limit", default: true, config: { recursionLimit: 11 } as never });
  await api.run({ entry: "graph", input: {} }); expect(requests.at(-1)).toHaveProperty("recursionLimit", 11);
  await api.run({ entry: "graph", input: {}, preset: { id: p.id }, metadata: { recursionLimit: 5 } });
  expect(requests.at(-1)).toHaveProperty("recursionLimit", 5);
  await api.run({ entry: "graph", input: {}, preset: null }); expect(requests.at(-1)).not.toHaveProperty("recursionLimit");
});
it("recursion-forward invalid limits are refused before queue admission and non-LangGraph entries refuse them", async () => {
  const { api, requests, release } = await serve();
  const thread = await api.createThread({ entryId: "graph" });
  const busy = await api.runOnThread(thread.id, { input: { hold: true } }, { background: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  for (const recursionLimit of [0, 2147483648, 1.5, true, "7"] as JsonValue[]) {
    await expect(api.runOnThread(thread.id, { input: {}, metadata: { recursionLimit }, multitaskStrategy: "enqueue" }, { background: true }))
      .rejects.toMatchObject({ status: 422, code: "invalid_run" });
  }
  expect((await api.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([busy.id]);
  expect(requests).toHaveLength(1); release(); await api.join(busy.id);
  const other = await serve(false, "other");
  await expect(other.api.run({ entry: "graph", input: {}, metadata: { recursionLimit: 7 } })).rejects.toMatchObject({ status: 409 });
  expect(other.requests).toEqual([]);
}, 30_000);
it("recursion-forward a preset limit is refused on a non-LangGraph entry", () => {
  const options = { agents: [], nodes: [], contextSchema: null } as never;
  expect(() => studioPresetPlan({ recursionLimit: 7 } as never, options, {} as never)).toThrow(/requires a LangGraph bridge entry/);
  expect(studioPresetPlan({ recursionLimit: 7 } as never, { ...(options as object), bridgeConfigurable: true } as never, {} as never))
    .toMatchObject({ recursionLimit: 7 });
});

// Structural request helper keeps these contract tests compilable before StudioPresetConfig grows
// configurable. It does not forge capabilities: every request still crosses real HTTP validation.
function bridgeConfig(configurable: JsonObject, context?: JsonObject) {
  return { configurable, ...(context === undefined ? {} : { context }) };
}
const reservedConfigurableKeys = ["thread_id", "checkpoint_id", "checkpoint_ns", "checkpoint_map", "__internal", "__", "__proto__"];
const unpairedSurrogateConfigurable: JsonObject[] = [
  { value: "\ud800" }, { value: "\udc00" },
  { ["\ud800"]: "value" }, { ["\udc00"]: "value" },
  { nested: [{ value: "prefix\ud800suffix" }] }, { nested: [{ value: "prefix\udc00suffix" }] },
  { nested: [{ ["\ud800"]: "value" }] }, { nested: [{ ["\udc00"]: "value" }] },
  { nested: ["\ud800𐀀"] }, { nested: ["𐀀\udc00"] }
];
function sizedConfigurable(bytes: number) {
  const contentBytes = bytes - Buffer.byteLength(JSON.stringify({ value: "" }), "utf8");
  return { value: "雪".repeat(Math.floor(contentBytes / 3)) + "x".repeat(contentBytes % 3) };
}

it("row33 flat bridge configurable and context versions list select pin and rollback with stored provenance", async () => {
  const { api, devStore, requests } = await serve();
  const v1 = bridgeConfig({ user_id: "fixture-user", model: "small", temperature: 0.2, old: true }, { label: "A", optional: "old" });
  const v2 = bridgeConfig({ user_id: "fixture-user", model: "large", temperature: 0.8 }, { label: "B" });
  const p = await createContextPreset(api, { name: "Bridge settings", default: true, config: v1 });
  expect(p.versions[0]!.config).toEqual(v1);
  const run = async (config: typeof v1, version: number, preset?: { id: string; version?: number }) => {
    const result = await api.run({ entry: "graph", input: { untouched: true }, ...(preset === undefined ? {} : { preset }) });
    const provenance = { id: p.id, name: p.name, version, agents: {} };
    expect(result.status).toBe("succeeded"); expect(result.preset).toEqual({ id: p.id, name: p.name, version });
    // Scripted bridge output proves only transport/store behavior, not a LangGraph SDK execution.
    expect(result.output).toEqual(config.context);
    expect(requests.at(-1)).toMatchObject({ input: { untouched: true }, context: config.context, configurable: config.configurable });
    expect(requests.at(-1)?.configurable).toEqual(config.configurable);
    expect(requests.at(-1)?.context).toEqual(config.context);
    expect((await devStore.runs.get(result.id))!.input.metadata).toMatchObject({
      context: config.context, configurable: config.configurable, studioPreset: provenance
    });
    return result;
  };
  const first = await run(v1, 1);
  const updated = await api.createPresetVersion(p.id, { config: v2, note: "Second settings" });
  expect([updated.activeVersion, updated.latestVersion]).toEqual([2, 2]);
  expect(updated.versions.map((version) => version.config)).toEqual([v1, v2]);
  const catalog = await api.presets("graph");
  expect(catalog.options).toMatchObject({ bridgeConfigurable: true, contextSchema: schema, agents: [], nodes: [] });
  expect(catalog.defaultPresetId).toBe(p.id);
  expect(catalog.presets).toEqual([updated]);
  await run(v2, 2, { id: p.id });
  await run(v1, 1, { id: p.id, version: 1 });
  await run(v2, 2, { id: p.id, version: 2 });
  const rolledBack = await api.activatePresetVersion(p.id, 1);
  expect([rolledBack.activeVersion, rolledBack.latestVersion]).toEqual([1, 2]);
  expect(rolledBack.versions.map((version) => version.config)).toEqual([v1, v2]);
  await run(v1, 1);
  await run(v2, 2, { id: p.id, version: 2 });
  expect((await api.presets("graph")).presets[0]?.activeVersion).toBe(1);
  expect((await devStore.runs.get(first.id))!.input.metadata).toMatchObject({
    context: v1.context, configurable: v1.configurable, studioPreset: { id: p.id, version: 1 }
  });
  const bypass = await api.run({ entry: "graph", input: {}, preset: null });
  expect(bypass.preset).toBeUndefined();
  expect(requests.at(-1)).not.toHaveProperty("configurable"); expect(requests.at(-1)).not.toHaveProperty("context");
});
it("row33 configurable-only LangGraph presets work without a context schema", async () => {
  const { api, devStore, requests } = await serve(false);
  expect((await api.presets("graph")).options).toMatchObject({ bridgeConfigurable: true, contextSchema: null, agents: [], nodes: [] });
  const configurable = { user_id: "fixture-user", enabled: true, retries: 3, labels: ["A", null] };
  const p = await createContextPreset(api, { name: "Settings only", default: true, config: bridgeConfig(configurable) });
  const run = await api.run({ entry: "graph", input: {} });
  expect(run.status).toBe("succeeded"); expect(run.preset).toMatchObject({ id: p.id, version: 1 });
  expect(requests).toHaveLength(1); expect(requests[0]?.configurable).toEqual(configurable);
  expect(requests[0]).not.toHaveProperty("context");
  const stored = (await devStore.runs.get(run.id))!.input.metadata;
  expect(stored).toMatchObject({ configurable, studioPreset: { id: p.id, version: 1, agents: {} } });
  expect(stored).not.toHaveProperty("context");
});
it("row33 direct configurable replaces the whole preset value including an empty override", async () => {
  const { api, devStore, requests } = await serve();
  const config = bridgeConfig({ model: "old", old: true, options: { keep: true } }, { label: "A" });
  const p = await createContextPreset(api, { name: "Overrides", config });
  for (const configurable of [{ model: "new" }, {}] as JsonObject[]) {
    const run = await api.run({ entry: "graph", input: {}, preset: { id: p.id }, metadata: { configurable } });
    expect(run.status).toBe("succeeded"); expect(run.preset).toMatchObject({ id: p.id, version: 1 });
    expect(requests.at(-1)?.configurable).toEqual(configurable);
    expect(requests.at(-1)?.context).toEqual({ label: "A" });
    const stored = (await devStore.runs.get(run.id))!.input.metadata;
    expect(stored?.configurable).toEqual(configurable);
    expect(stored?.studioPreset).toMatchObject({ id: p.id, version: 1, agents: {} });
  }
  expect(devStore.presets.get(p.id)!.versions[0]!.config).toEqual(config);
});
it.each(reservedConfigurableKeys)("row33 reserved configurable key %s is refused at preset create and version", async (key) => {
  const { api, devStore, requests } = await serve();
  const initial = { context: { label: "A" } };
  const p = await createContextPreset(api, { name: "Valid", config: initial });
  const config = bridgeConfig({ [key]: "foreign-control" });
  await expect(api.createPreset("graph", { name: "Invalid", config })).rejects.toMatchObject({ status: 422 });
  await expect(api.createPresetVersion(p.id, { config })).rejects.toMatchObject({ status: 422 });
  expect((await api.presets("graph")).presets).toEqual([p]);
  expect(devStore.presets.get(p.id)!.versions.map((version) => version.config)).toEqual([initial]);
  expect(requests).toEqual([]);
});
it("row33 unpaired surrogates in configurable values and keys are refused at preset create and version", async () => {
  const { api, devStore, requests } = await serve(false);
  const p = await createContextPreset(api, { name: "Valid Unicode", config: {} });
  for (const configurable of unpairedSurrogateConfigurable) {
    const config = bridgeConfig(configurable);
    await expect(api.createPreset("graph", { name: "Invalid Unicode", config }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.configurable" } });
    await expect(api.createPresetVersion(p.id, { config }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.configurable" } });
  }
  expect((await api.presets("graph")).presets).toEqual([p]);
  expect(devStore.presets.get(p.id)!.versions).toHaveLength(1); expect(requests).toEqual([]);
});
it("row33 unpaired configurable surrogates are refused before direct run and queue admission", async () => {
  const { api, requests, release } = await serve(false);
  const idle = await api.createThread({ entryId: "graph" });
  const busyThread = await api.createThread({ entryId: "graph" });
  const busy = await api.runOnThread(busyThread.id, { input: { hold: true } }, { background: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  for (const configurable of unpairedSurrogateConfigurable) {
    const metadata = { configurable };
    await expect(api.runOnThread(idle.id, { input: {}, metadata }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.metadata.configurable" } });
    await expect(api.runOnThread(busyThread.id, { input: {}, metadata, multitaskStrategy: "enqueue" }, { background: true }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.metadata.configurable" } });
  }
  expect((await api.threadRuns(idle.id)).runs).toEqual([]);
  expect((await api.threadRuns(busyThread.id)).runs.map((run) => run.id)).toEqual([busy.id]);
  expect(requests).toHaveLength(1); release(); await api.join(busy.id);
}, 30_000);
it("row33 paired surrogates remain valid in nested configurable values and keys", async () => {
  const { api, requests } = await serve(false);
  const configurable = { ["🚀"]: { rows: ["prefix🚀suffix", { ["𐀀"]: "􏿿" }] } };
  const p = await createContextPreset(api, { name: "Unicode pairs", config: bridgeConfig({ ...configurable, revision: 1 }) });
  const version = await api.createPresetVersion(p.id, { config: bridgeConfig(configurable) });
  expect(version.versions).toHaveLength(2);
  for (const request of [{ preset: { id: p.id, version: 2 } }, { metadata: { configurable } }]) {
    const run = await api.run({ entry: "graph", input: {}, ...request });
    expect(run.status).toBe("succeeded"); expect(requests.at(-1)?.configurable).toEqual(configurable);
  }
});
it("row33 configurable exceeding 65536 UTF8 bytes is refused at preset create and version", async () => {
  const { api, requests } = await serve();
  const p = await createContextPreset(api, { name: "Valid", config: { context: { label: "A" } } });
  const configurable = sizedConfigurable(65537);
  expect(Buffer.byteLength(JSON.stringify(configurable), "utf8")).toBe(65537);
  expect(JSON.stringify(configurable).length).toBeLessThan(65536);
  const config = bridgeConfig(configurable);
  await expect(api.createPreset("graph", { name: "Too large", config })).rejects.toMatchObject({ status: 422 });
  await expect(api.createPresetVersion(p.id, { config })).rejects.toMatchObject({ status: 422 });
  expect((await api.presets("graph")).presets).toEqual([p]); expect(requests).toEqual([]);
});
it("row33 reserved and oversized direct configurable is refused before run and queue admission", async () => {
  const { api, requests, release } = await serve(false);
  const idle = await api.createThread({ entryId: "graph" });
  const busyThread = await api.createThread({ entryId: "graph" });
  const busy = await api.runOnThread(busyThread.id, { input: { hold: true } }, { background: true });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const invalid = [...reservedConfigurableKeys.map((key) => ({ [key]: "foreign-control" })), sizedConfigurable(65537)];
  for (const configurable of invalid) {
    await expect(api.runOnThread(idle.id, { input: {}, metadata: { configurable } }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context" });
    await expect(api.runOnThread(busyThread.id, { input: {}, metadata: { configurable }, multitaskStrategy: "enqueue" }, { background: true }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context" });
  }
  expect((await api.threadRuns(idle.id)).runs).toEqual([]);
  expect((await api.threadRuns(busyThread.id)).runs.map((run) => run.id)).toEqual([busy.id]);
  expect((await api.getRun(busy.id)).status).toBe("running");
  expect(requests).toHaveLength(1); release(); await api.join(busy.id);
}, 30_000);
it("row33 nested reserved-looking business keys are allowed in presets versions and direct configurable", async () => {
  const { api, requests } = await serve(false);
  const business = Object.fromEntries(reservedConfigurableKeys.map((key) => [key, "business-data"]));
  const first = { options: business, rows: [business] };
  const second = { nested: { options: business }, enabled: true };
  const p = await createContextPreset(api, { name: "Nested business keys", config: bridgeConfig(first) });
  await api.createPresetVersion(p.id, { config: bridgeConfig(second) });
  for (const [version, configurable] of [[1, first], [2, second]] as const) {
    const run = await api.run({ entry: "graph", input: {}, preset: { id: p.id, version } });
    expect(run.status).toBe("succeeded"); expect(requests.at(-1)?.configurable).toEqual(configurable);
  }
  const direct = await api.run({ entry: "graph", input: {}, metadata: { configurable: first } });
  expect(direct.status).toBe("succeeded"); expect(requests.at(-1)?.configurable).toEqual(first);
});
it("row33 exactly 65536 UTF8 bytes of configurable is accepted at create version and direct run", async () => {
  const { api, requests } = await serve(false);
  const first = sizedConfigurable(65536);
  const second = { value: `${first.value.slice(0, -1)}y` };
  for (const configurable of [first, second]) expect(Buffer.byteLength(JSON.stringify(configurable), "utf8")).toBe(65536);
  const p = await createContextPreset(api, { name: "Exact limit", config: bridgeConfig(first) });
  const updated = await api.createPresetVersion(p.id, { config: bridgeConfig(second) });
  expect(updated.versions.map((version) => version.config)).toEqual([bridgeConfig(first), bridgeConfig(second)]);
  for (const [version, configurable] of [[1, first], [2, second]] as const) {
    const run = await api.run({ entry: "graph", input: {}, preset: { id: p.id, version } });
    expect(run.status).toBe("succeeded"); expect(requests.at(-1)?.configurable).toEqual(configurable);
  }
  const direct = await api.run({ entry: "graph", input: {}, metadata: { configurable: first } });
  expect(direct.status).toBe("succeeded"); expect(requests.at(-1)?.configurable).toEqual(first);
});
it("row33 native presets do not gain bridge-only flat configurable settings", async () => {
  const { devStore } = await fixture(false);
  // Native resolver control only; this does not claim a native loader or SDK deployment.
  const entry: StudioProjectEntry = { id: "native", kind: "workflow", label: "Native", source: { module: "./native.ts", export: "workflow" },
    body: { agents: [], tools: [] }, presetDeclarations: { contextSchema: schema } };
  expect(studioPresetOptions(entry, entry.body!)).not.toMatchObject({ bridgeConfigurable: true });
  const state = { entries: new Map([[entry.id, entry]]), devStore } as unknown as StudioServerState;
  const p = devStore.presets.create({ id: "native-bridge-settings", entryId: "native", name: "Not a bridge", description: null,
    config: bridgeConfig({ user_id: "fixture-user" }, { label: "A" }), note: null, makeDefault: false, at: "2026-01-01T00:00:00.000Z" });
  expect(() => withStudioPreset(state, "native", { input: {}, preset: { id: p.id } })).toThrow(/configurable/);
});
it("parity16 native resolver retains version snapshots defaults override and schema revalidation", async () => {
  const { devStore } = await fixture(false);
  // An explicitly declared native entry isolates the unchanged store/resolver control; NOT loader proof.
  const entry: StudioProjectEntry = { id: "native", kind: "workflow", label: "Native", source: { module: "./native.ts", export: "workflow" },
    body: { agents: [], tools: [] }, presetDeclarations: { contextSchema: schema } };
  const entries = new Map([[entry.id, entry]]);
  const state = { entries, devStore } as unknown as StudioServerState;
  const at = "2026-01-01T00:00:00.000Z";
  const p = devStore.presets.create({ id: "native-context", entryId: "native", name: "Native", description: null,
    config: { context: { label: "A", optional: "old" } }, note: null, makeDefault: true, at });
  const resolve = (request: StudioEntryRunRequest = { input: {} }) => withStudioPreset(state, "native", request);
  const accepted = resolve(); expect(accepted.metadata?.context).toEqual({ label: "A", optional: "old" });
  expect(resolve({ input: {}, preset: null }).metadata).toBeUndefined();
  devStore.presets.addVersion(p.id, { context: { label: "B" } }, null, at);
  expect(resolve().metadata?.context).toEqual({ label: "B" });
  expect(resolve({ input: {}, preset: { id: p.id, version: 1 } }).metadata?.context).toEqual({ label: "A", optional: "old" });
  expect(resolve({ input: {}, metadata: { context: { label: "A" } } }).metadata?.context).toEqual({ label: "A" });
  expect(devStore.presets.activate(p.id, 1, at)).toBe(true);
  expect(resolve().metadata?.context).toEqual(accepted.metadata?.context);
  expect(accepted.metadata?.studioPreset).toMatchObject({ version: 1 });
  expect(devStore.presets.get(p.id)!.versions[0]!.config.context).toEqual({ label: "A", optional: "old" });
  entries.set("native", { ...entry, presetDeclarations: { contextSchema: { ...schema, properties: { label: { enum: ["B"] } } } } });
  expect(() => resolve()).toThrow(/no longer fits/);
});
it("configurable-r1 a schema-free LangGraph entry saves configurable as a new setting and its next version, and the next run carries the active one", async () => {
  const { api, devStore, requests } = await serve(false);
  const p = await createContextPreset(api, { name: "Graph settings", config: bridgeConfig({ model: "small", user_id: "demo" }) });
  const next = await api.createPresetVersion(p.id, { config: bridgeConfig({ model: "large", user_id: "demo" }) });
  expect([next.activeVersion, next.latestVersion]).toEqual([2, 2]);
  const run = await api.run({ entry: "graph", input: {}, preset: { id: p.id } });
  expect(run.status).toBe("succeeded"); expect(run.preset).toMatchObject({ id: p.id, version: 2 });
  expect(requests.at(-1)?.configurable).toEqual({ model: "large", user_id: "demo" });
  expect(requests.at(-1)).not.toHaveProperty("context");
  expect((await devStore.runs.get(run.id))!.input.metadata?.configurable).toEqual({ model: "large", user_id: "demo" });
});
it("configurable-r1 a schema-free LangGraph entry refuses a bad configurable with invalid_context at create and version", async () => {
  const { api, devStore, requests } = await serve(false);
  const p = await createContextPreset(api, { name: "Valid", config: bridgeConfig({ model: "small" }) });
  for (const configurable of [{ thread_id: "foreign" }, { __internal: 1 }, sizedConfigurable(65537)] as JsonObject[]) {
    const config = bridgeConfig(configurable);
    await expect(api.createPreset("graph", { name: "Invalid", config }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.configurable" } });
    await expect(api.createPresetVersion(p.id, { config }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.configurable" } });
  }
  expect(devStore.presets.get(p.id)!.versions).toHaveLength(1); expect(requests).toEqual([]);
});
it("configurable-r1 a native entry's setting still refuses configurable (invalid_preset), schema or not", () => {
  for (const presetDeclarations of [undefined, { contextSchema: schema }]) {
    const entry: StudioProjectEntry = { id: "native", kind: "workflow", label: "Native", source: { module: "./native.ts", export: "workflow" },
      body: { agents: [], tools: [] }, ...(presetDeclarations === undefined ? {} : { presetDeclarations }) };
    const options = studioPresetOptions(entry, entry.body!);
    expect(options).not.toHaveProperty("bridgeConfigurable");
    expect(() => studioPresetPlan(bridgeConfig({ user_id: "demo" }), options, entry.body!))
      .toThrow(expect.objectContaining({ code: "invalid_preset", status: 422, details: { path: "$.config.configurable" } }));
  }
});
// BASE must fail an assertion (the refusal), not an uncaught client error.
async function accepted<T>(pending: Promise<T>): Promise<T> {
  const result = await pending.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: String(error) }));
  expect(result).toMatchObject({ ok: true });
  if (!result.ok) throw new Error("Run unexpectedly refused");
  return result.value;
}
// Ruling RSI-LANGGRAPH-CONTEXT-WITHOUT-SCHEMA: a LangGraph entry with no context schema takes context as given, under
// configurable's own limits (JSON object, 64 KiB, reserved keys); the run record keeps it as it keeps configurable.
it("context-passthrough a schema-free LangGraph entry forwards direct run context and the run record keeps it like configurable", async () => {
  const { api, devStore, requests } = await serve(false);
  const context = { api_token: "ctx-planted-7f3c9a", tenant: { id: 7, tags: ["a", null] } };
  const configurable = { user_id: "cfg-planted-1b2d" };
  const run = await accepted(api.run({ entry: "graph", input: {}, metadata: { context, configurable } }));
  expect(run.status).toBe("succeeded"); expect(run.output).toEqual(context);
  expect(requests).toHaveLength(1); expect(requests[0]?.context).toEqual(context); expect(requests[0]?.configurable).toEqual(configurable);
  const stored = (await devStore.runs.get(run.id))!.input.metadata;
  expect(stored).toMatchObject({ context, configurable });
});
it("context-passthrough a schema-free LangGraph preset saves context and its next run carries it", async () => {
  const { api, requests } = await serve(false);
  const p = await createContextPreset(api, { name: "Context only", default: true, config: { context: { region: "eu" } } });
  const run = await api.run({ entry: "graph", input: {} });
  expect(run.status).toBe("succeeded"); expect(run.preset).toMatchObject({ id: p.id, version: 1 });
  expect(requests.at(-1)?.context).toEqual({ region: "eu" });
});
it("context-passthrough schema-free context is refused like configurable: reserved keys, over 64 KiB and non-objects", async () => {
  const { api, requests } = await serve(false);
  const thread = await api.createThread({ entryId: "graph" });
  const ok = await accepted(api.runOnThread(thread.id, { input: {}, metadata: { context: sizedConfigurable(65536) } }));
  expect(ok.status).toBe("succeeded");
  const invalid = [...reservedConfigurableKeys.map((key) => ({ [key]: "foreign-control" })), sizedConfigurable(65537)];
  for (const context of invalid) {
    await expect(api.runOnThread(thread.id, { input: {}, metadata: { context } })).rejects.toMatchObject({
      status: 422, code: "invalid_context",
      message: "$.metadata.context must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys" });
    await expect(api.createPreset("graph", { name: "Invalid", config: { context } }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.context" } });
  }
  for (const context of [null, [], "text", 1] as JsonValue[]) {
    await expect(api.runOnThread(thread.id, { input: {}, metadata: { context } })).rejects.toMatchObject({ status: 422, code: "invalid_context" });
  }
  expect(requests).toHaveLength(1);
});
it("context-passthrough non-LangGraph bridges still refuse context with 409", async () => {
  const { api, requests } = await serve(false, "other");
  await expect(api.run({ entry: "graph", input: {}, metadata: { context: { region: "eu" } } })).rejects.toMatchObject({ status: 409 });
  expect(requests).toEqual([]);
});
it("context-passthrough planted context and configurable values stay out of the run trace, the public run view and server logs", async () => {
  const written: string[] = [];
  const capture = (chunk: unknown) => { written.push(String(chunk)); return true; };
  const spies = [vi.spyOn(process.stderr, "write").mockImplementation(capture), vi.spyOn(process.stdout, "write").mockImplementation(capture),
    ...(["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args) => { written.push(args.map(String).join(" ")); }))];
  cleanups.push(() => { for (const spy of spies) spy.mockRestore(); });
  const { api, root, devStore } = await serve(false);
  const planted = ["ctx-planted-5d1e8b0c", "cfg-planted-a94f27e3"];
  const run = await accepted(api.run({ entry: "graph", input: {}, metadata: { context: { api_token: planted[0] }, configurable: { user_token: planted[1] } } }));
  expect(run.status).toBe("succeeded"); expect(run.output).toEqual({ api_token: planted[0] });
  expect((await devStore.runs.get(run.id))!.input.metadata).toMatchObject({ context: { api_token: planted[0] }, configurable: { user_token: planted[1] } });
  const traces = studioTraceDirectory(path.join(root, "studio.sqlite"));
  const traceText = await vi.waitFor(async () => {
    const files = (await readdir(traces)).filter((name) => name.endsWith(".json"));
    const text = (await Promise.all(files.map((name) => readFile(path.join(traces, name), "utf8")))).join("\n");
    expect(text).toContain(run.id); expect(text).toContain("workflow.finished");
    return text;
  });
  // The scripted graph returns its context as output (the delivery proof above); the rest of the view must not carry it.
  const { output: _output, steps: _steps, checkpoints: _checkpoints, ...rest } = await api.getRun(run.id) as unknown as Record<string, unknown>;
  const view = JSON.stringify(rest);
  for (const value of planted) {
    expect(traceText).not.toContain(value); expect(view).not.toContain(value); expect(written.join("\n")).not.toContain(value);
  }
});
// Python's valid_configurable also refuses `langgraph_auth_*`; the TS admission of schema-free context matches it.
it("context-passthrough schema-free context refuses the langgraph_auth_ prefix on the run, preset create and preset version routes", async () => {
  const { api, requests } = await serve(false);
  const thread = await api.createThread({ entryId: "graph" });
  const base = await api.createPreset("graph", { name: "Base", config: { context: { region: "eu" } } });
  for (const context of [{ langgraph_auth_user: 1 }, { langgraph_auth_permissions: ["x"] }]) {
    await expect(api.runOnThread(thread.id, { input: {}, metadata: { context } })).rejects.toMatchObject({ status: 422, code: "invalid_context",
      details: { path: "$.metadata.context" } });
    await expect(api.run({ entry: "graph", input: {}, metadata: { context } })).rejects.toMatchObject({ status: 422, code: "invalid_context" });
    await expect(api.createPreset("graph", { name: "Auth prefix", config: { context } }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.context" } });
    await expect(api.createPresetVersion(base.id, { config: { context } }))
      .rejects.toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.context" } });
  }
  // A context without the prefix still runs.
  const ok = await accepted(api.run({ entry: "graph", input: {}, metadata: { context: { region: "eu" } } }));
  expect(ok.status).toBe("succeeded"); expect(requests).toHaveLength(1);
});
