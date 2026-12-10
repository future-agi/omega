// Re-attaching to a LangGraph bridge run's event stream (LangGraph `runs.join_stream`): a Studio client that drops
// mid-run reconnects with Last-Event-ID and gets the missed frames, then the live tail, with no gap or duplicate.
// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run: the child's SSE frames are the
// shapes the shipped adapter emits (sdks/python/omega_bridge/adapters/langgraph.py:1728 `update` frames, parsed by
// packages/studio-adapter-bridge/src/protocol.ts:499-519; `final` per events.ts:8), over real Studio HTTP routes.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, studioAuthorization, type StudioSseFrame } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const graph: BridgeDescribedEntry = { id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [] };
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/bridge-run-stream-join", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const gate = barrier();
  // Two node updates, then the child holds the run open until the test releases it, then one more update and final.
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(frame("update", { node: "plan", data: { event: "graph_update" } })));
        controller.enqueue(encoder.encode(frame("update", { node: "search", data: { event: "graph_update" } })));
        if (request.input === "held") await gate.promise;
        controller.enqueue(encoder.encode(frame("update", { node: "answer", data: { event: "graph_update" } })));
        controller.enqueue(encoder.encode(frame("final", { output: "done" })));
        controller.close();
      }
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge, threads: new BridgeThreadStore(dataRoot, graph.id), hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: {
    root, name: "bridge-run-stream-join-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body },
      { id: echo.id, kind: "workflow", label: echo.name, source: { module: "./echo.ts", export: "workflow" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } } }
    ]
  } });
  cleanups.push(async () => { gate.release(); await server.close(); devStore.close(); });
  return { gate, server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}

const idsOf = (frames: readonly StudioSseFrame[]) => frames.filter((item) => item.id !== undefined).map((item) => Number(item.id));
async function until(check: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it("a client that drops mid bridge run re-attaches with Last-Event-ID: missed frames, then the live tail, no gap or duplicate", async () => {
  const { client, gate } = await serve();
  const thread = await client.createThread({ entryId: "graph" });
  const run = await client.runOnThread(thread.id, { input: "held" }, { background: true });
  const first: StudioSseFrame[] = [];
  const controller = new AbortController();
  const dropped = client.streamRun(run.id, { lastEventId: "0", signal: controller.signal, onFrame: (item) => first.push(item) });
  // The second node update has been delivered while the child still holds the run open.
  await until(() => first.some((item) => item.id !== undefined && JSON.parse(item.data).nodeId === "search"));
  controller.abort();
  await dropped.done.catch(() => undefined);
  expect((await client.getRun(run.id)).status).toBe("running");
  const seen = idsOf(first);
  // Re-attach from an earlier id than the last one seen, as a client that missed frames would.
  const resumeAfter = seen[0]!;
  const second: StudioSseFrame[] = [];
  const joined = client.streamRun(run.id, { lastEventId: String(resumeAfter), onFrame: (item) => second.push(item) });
  await until(() => second.some((item) => item.event === "studio.replayed"));
  gate.release();
  await joined.done;
  const tail = idsOf(second);
  expect(tail[0]).toBe(resumeAfter + 1);
  expect(tail).toEqual(tail.map((_id, index) => resumeAfter + 1 + index));
  expect(tail.slice(0, seen.length - 1)).toEqual(seen.slice(1));
  expect(second.findIndex((item) => item.event === "studio.replayed")).toBeLessThan(second.findIndex((item) => item.id !== undefined && JSON.parse(item.data).nodeId === "answer"));
  expect(second.at(-1)).toMatchObject({ event: "studio.end" });
  expect(JSON.parse(second.at(-1)!.data)).toMatchObject({ runId: run.id, status: "succeeded" });
  // The whole stream, read after completion, is the same ids in order with the terminal frame.
  const full: StudioSseFrame[] = [];
  await client.streamRun(run.id, { lastEventId: "0", onFrame: (item) => full.push(item) }).done;
  expect(idsOf(full)).toEqual(idsOf(full).map((_id, index) => index + 1));
  expect(idsOf(full).slice(resumeAfter)).toEqual(tail);
  expect(full.map((item) => item.id === undefined ? undefined : JSON.parse(item.data).nodeId).filter((node) => ["plan", "search", "answer"].includes(node)))
    .toEqual(expect.arrayContaining(["plan", "search", "answer"]));
}, 30_000);

it("joining a finished bridge run returns its full recorded stream and terminal frame; an unknown run is 404", async () => {
  const { client, server } = await serve();
  const thread = await client.createThread({ entryId: "graph" });
  const run = await client.runOnThread(thread.id, { input: "now" });
  expect(run.status).toBe("succeeded");
  const frames: StudioSseFrame[] = [];
  await client.streamRun(run.id, { lastEventId: "0", onFrame: (item) => frames.push(item) }).done;
  const ids = idsOf(frames);
  expect(ids.length).toBeGreaterThan(2);
  expect(ids).toEqual(ids.map((_id, index) => index + 1));
  expect(frames.at(-1)).toMatchObject({ event: "studio.end" });
  expect(JSON.parse(frames.at(-1)!.data)).toMatchObject({ runId: run.id, status: "succeeded" });
  const unknown = await fetch(`${server.url}/studio/v1/runs/no-such-run/stream`, { headers: { authorization: studioAuthorization(server.token) } });
  expect(unknown.status).toBe(404);
  await unknown.body?.cancel();
}, 30_000);

it("control: an Omega workflow run's stream resumes the same way", async () => {
  const { client } = await serve();
  const run = await client.runOnThread((await client.createThread({ entryId: "echo" })).id, { input: "a" });
  const read = async (lastEventId: string) => {
    const frames: StudioSseFrame[] = [];
    await client.streamRun(run.id, { lastEventId, onFrame: (item) => frames.push(item) }).done;
    return idsOf(frames);
  };
  const full = await read("0");
  expect(full).toEqual(full.map((_id, index) => index + 1));
  expect(await read("1")).toEqual(full.slice(1));
}, 30_000);
