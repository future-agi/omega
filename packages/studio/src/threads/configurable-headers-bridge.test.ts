// langgraph.json http.configurable_headers through the real Studio HTTP route to a scripted bridge child (not a real SDK deployment):
// the copied header values reach the child as its configurable and appear in no run record or response.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, JsonValue } from "@omega/core";
import { BridgeClient, BridgeThreadStore, type BridgeDescribedEntry } from "@omega/studio-adapter-bridge";
import { afterEach, expect, it, vi } from "vitest";
import { createProtectedProjectLoader } from "../boundary/protected-project-loader.js";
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
async function serve(configurableHeaders?: { includes?: string[]; excludes?: string[] }, maxConcurrentRuns?: number) {
  const f = await fixture();
  const server = await startStudioServer({ project: f.project, devStore: f.devStore, ...(configurableHeaders === undefined ? {} : { configurableHeaders }),
    ...(maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns }) });
  cleanups.push(async () => { f.release(); await server.close(); });
  return { ...f, server };
}


async function post(server: { url: string; token: string }, headers: Record<string, string>): Promise<{ id: string; text: string }> {
  const response = await fetch(`${server.url}/studio/v1/runs`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ entry: "graph", input: { untouched: true } })
  });
  const text = await response.text();
  expect(response.status).toBe(200);
  return { id: (JSON.parse(text) as { id: string }).id, text };
}

it("copies a matching request header into the run's configurable, and never authorization", async () => {
  const { server, requests, devStore } = await serve({ includes: ["x-user-*", "authorization"] });
  const { id, text } = await post(server, { "x-user-tier": "synthetic-gold-tier", "x-other": "synthetic-other" });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toHaveProperty("configurable", { "x-user-tier": "synthetic-gold-tier" });
  expect(JSON.stringify(requests[0])).not.toContain(server.token);
  // The value is the child's alone: the response and the stored run keep it out.
  expect(text).not.toContain("synthetic-gold-tier");
  expect(JSON.stringify(await devStore.runs.get(id))).not.toContain("synthetic-gold-tier");
  expect(JSON.stringify(await devStore.events.list(id))).not.toContain("synthetic-gold-tier");
});
it("copies nothing when no configurable_headers is configured", async () => {
  const { server, requests } = await serve();
  await post(server, { "x-user-tier": "synthetic-gold-tier" });
  expect(requests[0]).not.toHaveProperty("configurable");
});

it("gives a queued or delayed run its own request's headers, never those of the request that held the slot", async () => {
  const { server, requests, release } = await serve({ includes: ["x-user-*"] }, 1);
  const start = async (input: JsonObject, headers: Record<string, string>, extra: JsonObject = {}) => {
    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async", ...headers },
      body: JSON.stringify({ entry: "graph", input, ...extra })
    });
    expect(response.status).toBe(202);
    return (await response.json() as { id: string; status: string });
  };
  const held = await start({ hold: true, name: "A" }, { "x-user-tier": "synthetic-tier-a" });
  await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10_000 });
  // The slot is taken: these wait in the queue, each from its own request.
  // D, delayed and without headers, is queued first: the pump timer B's request arms must not hand it B's headers.
  expect((await start({ name: "D" }, {}, { afterSeconds: 1 })).status).toBe("queued");
  expect((await start({ name: "B" }, { "x-user-tier": "synthetic-tier-b" })).status).toBe("queued");
  expect((await start({ name: "C" }, {})).status).toBe("queued");
  release();
  await vi.waitFor(() => expect(requests).toHaveLength(4), { timeout: 15_000 });
  const byName = new Map(requests.map((request) => [(request.input as { name: string }).name, request]));
  expect(byName.get("A")).toHaveProperty("configurable", { "x-user-tier": "synthetic-tier-a" });
  expect(byName.get("B")).toHaveProperty("configurable", { "x-user-tier": "synthetic-tier-b" });
  expect(byName.get("C")).not.toHaveProperty("configurable");
  expect(byName.get("D")).not.toHaveProperty("configurable");
  for (const name of ["B", "C", "D"]) expect(JSON.stringify(byName.get(name))).not.toContain("synthetic-tier-a");
  for (const name of ["C", "D"]) expect(JSON.stringify(byName.get(name))).not.toContain("synthetic-tier-b");
  void held;
}, 30_000);

it("never hands a delayed run the headers of a later request whose enqueue re-armed the queue timer", async () => {
  const { server, requests } = await serve({ includes: ["x-user-*"] });
  const start = async (input: JsonObject, headers: Record<string, string>, extra: JsonObject) => {
    const response = await fetch(`${server.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", prefer: "respond-async", ...headers },
      body: JSON.stringify({ entry: "graph", input, ...extra })
    });
    expect(response.status).toBe(202);
    return (await response.json() as { id: string; status: string });
  };
  expect((await start({ name: "D" }, {}, { afterSeconds: 1 })).status).toBe("queued");
  // E waits far longer; its enqueue pumps the queue (and re-arms its timer) inside E's request.
  expect((await start({ name: "E" }, { "x-user-tier": "synthetic-tier-e" }, { afterSeconds: 60 })).status).toBe("queued");
  await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 10_000 });
  expect((requests[0]!.input as { name: string }).name).toBe("D");
  expect(requests[0]).not.toHaveProperty("configurable");
}, 30_000);
