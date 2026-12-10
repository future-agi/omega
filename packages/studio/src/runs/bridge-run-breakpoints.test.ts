// Per-run breakpoints on a LangGraph bridge run (LangGraph `interrupt_before` / `interrupt_after` per run): Studio's run
// request `breakpoints` is checked against the entry's described native graph (unknown node: 400 before the agent's
// process is asked) and forwarded to the omega-bridge/1 run request as `interruptBefore` / `interruptAfter`.
// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run: the simulated child records the
// run requests it receives and answers with the static-breakpoint interrupt shape the shipped adapter emits
// (sdks/python/omega_bridge/adapters/langgraph.py `_static_breakpoint`: {"breakpoint": when, "node": name}).
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient, studioAuthorization } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { StudioLiveBreakpoints } from "../breakpoints/live-breakpoints.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const topology = {
  schema: "langgraph-root/1",
  nodes: ["__start__", "first", "second", "last", "__end__"].map((id) => ({ id, label: id })),
  edges: [["__start__", "first"], ["first", "second"], ["second", "last"], ["last", "__end__"]]
    .map(([source, target]) => ({ source, target, conditional: false, label: null }))
};
const graph: BridgeDescribedEntry = { id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: ["update"], interrupts: true, requiredEnv: [], graph: topology };
const opaque: BridgeDescribedEntry = { id: "opaque", label: "No declared graph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [] };

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/bridge-run-breakpoints", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    const before = (request as { interruptBefore?: unknown }).interruptBefore;
    const [event, data] = Array.isArray(before) && request.resume === null
      ? ["interrupt", { value: { breakpoint: "before", node: before[0] } }]
      : ["final", { output: { total: 5 } }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const entry = (described: BridgeDescribedEntry) => ({
    id: described.id, kind: "bridge", label: described.label, source: { module: "./omega.studio.json#bridge", export: described.id },
    body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: described, client: bridge, threads: new BridgeThreadStore(dataRoot, described.id), hidden: [], lastLine: () => "" })
  });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: {
    root, name: "bridge-run-breakpoints-simulation", source: "manifest", secretValues: [], entries: [entry(graph), entry(opaque)]
  } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = async (entryId: string, body: unknown, threadId?: string) => {
    const thread = threadId === undefined ? await client.createThread({ entryId }) : { id: threadId };
    const response = await fetch(`${server.url}/studio/v1/threads/${thread.id}/runs`, {
      method: "POST", headers: { authorization: studioAuthorization(server.token), "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as Record<string, unknown>, threadId: thread.id };
  };
  return { client, post, requests, server, devStore };
}

const fields = (request: BridgeRunRequest) => Object.fromEntries(Object.entries(request).filter(([key]) => key === "interruptBefore" || key === "interruptAfter"));

it("forwards a bridge run's breakpoints as interruptBefore / interruptAfter for that run only", async () => {
  const { client, post, requests, server } = await serve();
  const paused = await post("graph", { input: { total: 2 }, breakpoints: { before: ["second"], after: ["first", "last"] } });
  expect(paused.status).toBe(200);
  expect(paused.body).toMatchObject({ status: "waiting" });
  expect(fields(requests[0]!)).toEqual({ interruptBefore: ["second"], interruptAfter: ["first", "last"] });
  // Live breakpoints on the waiting run name native nodes too, not the one-node envelope.
  const put = (breakpoints: unknown) => fetch(`${server.url}/studio/v1/runs/${String(paused.body.id)}/breakpoints`, {
    method: "PUT", headers: { authorization: studioAuthorization(server.token), "content-type": "application/json" }, body: JSON.stringify(breakpoints)
  });
  expect((await put({ before: ["last"] })).status).toBe(200);
  const envelope = await put({ before: ["agent"] });
  expect(envelope.status).toBe(422);
  expect(await envelope.json()).toMatchObject({ error: { code: "breakpoint_unknown_node", details: { reason: "breakpoint_unknown_node", nodeId: "agent" } } });
  expect((await put({ before: [] })).status).toBe(200);
  // The pause resumes through the existing path and completes.
  const waiting = await client.getRun(String(paused.body.id));
  const resumed = await client.resume(waiting.id, { checkpointId: waiting.checkpoints.at(-1)!.id });
  expect(resumed.status).toBe("succeeded");
  expect(requests[1]!.resume).not.toBeNull();
  const star = await post("graph", { input: { total: 2 }, breakpoints: { before: ["*"] } });
  expect(star.status).toBe(200);
  expect(fields(requests.at(-1)!)).toEqual({ interruptBefore: "*" });
  // A run without breakpoints on the same thread sends neither field: nothing is sticky.
  const plain = await post("graph", { input: { total: 2 } }, star.threadId);
  expect(plain.body).toMatchObject({ status: "succeeded" });
  expect(fields(requests.at(-1)!)).toEqual({});
}, 30_000);

it("refuses an unknown or reserved native node with 422 breakpoint_unknown_node before it is stored or the process is asked", async () => {
  const { post, requests, devStore } = await serve();
  for (const [breakpoints, nodeId] of [
    [{ before: ["missing"] }, "missing"], [{ after: ["__start__"] }, "__start__"], [{ before: ["__end__"] }, "__end__"],
    [{ before: ["*", "first"] }, "*"], [{ after: ["agent"] }, "agent"]
  ] as const) {
    const refused = await post("graph", { input: { total: 2 }, breakpoints });
    expect(refused.status, JSON.stringify(breakpoints)).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: "breakpoint_unknown_node", details: { reason: "breakpoint_unknown_node", nodeId } } });
  }
  expect(devStore.index.list()).toEqual([]);
  expect(requests).toEqual([]);
}, 30_000);

it("keeps refusing a bridge entry without a described graph with 422 before admission", async () => {
  const { post, requests, devStore } = await serve();
  const refused = await post("opaque", { input: { total: 2 }, breakpoints: { before: ["first"] } });
  expect(refused.status).toBe(422);
  expect(refused.body).toEqual({ error: { code: "breakpoint_unknown_node",
    message: "This agent run has no step where Studio can pause at first.", details: { reason: "breakpoint_unknown_node", nodeId: "first" } } });
  expect(devStore.index.list()).toEqual([]);
  expect(requests).toEqual([]);
}, 30_000);

it("refuses more names, or a longer name, than the agent's process accepts, with 400 before the process is asked", async () => {
  const { post, requests } = await serve();
  for (const breakpoints of [{ before: Array.from({ length: 257 }, (_, index) => `node${index}`) }, { after: ["n".repeat(121)] }]) {
    const refused = await post("graph", { input: { total: 2 }, breakpoints });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "invalid_breakpoint" } });
  }
  expect(requests).toEqual([]);
}, 30_000);

it("accepts every step of the described graph Studio shows, on both sides", async () => {
  const { client, post, requests } = await serve();
  const document = await client.entryGraph("graph");
  const steps = document.nodes.filter((node) => node.kind === "node").map((node) => node.id);
  expect(steps).toEqual(["first", "second", "last"]);
  const run = await post("graph", { input: { total: 2 }, breakpoints: { before: steps, after: steps } });
  expect(run.status).toBe(200);
  expect(fields(requests.at(-1)!)).toEqual({ interruptBefore: steps, interruptAfter: steps });
}, 30_000);

it("keeps a bridge run's breakpoints across Continue", async () => {
  const { client, post, requests, devStore } = await serve();
  const paused = await post("graph", { input: { total: 2 }, breakpoints: { before: ["second"], after: ["last"] } });
  expect(paused.body).toMatchObject({ status: "waiting" });
  // As if Studio restarted while the run was waiting: the index holds it as interrupted, with its breakpoints.
  const runId = String(paused.body.id);
  const entry = devStore.index.get(runId)!;
  expect(entry.breakpoints).toEqual({ before: ["second"], after: ["last"] });
  devStore.index.start({ ...entry, executionId: entry.executionId!, status: "interrupted" }, undefined);
  const continued = await client.continueRun(runId);
  expect(continued).toMatchObject({ id: runId, status: "succeeded" });
  expect(requests).toHaveLength(2);
  expect(fields(requests[1]!)).toEqual({ interruptBefore: ["second"], interruptAfter: ["last"] });
}, 30_000);

it("refuses a request over the caps with 400 whichever side breaks them", async () => {
  const { post, requests } = await serve();
  const many = Array.from({ length: 257 }, (_, index) => `node${index}`);
  for (const breakpoints of [{ before: ["missing"], after: many }, { before: many, after: ["missing"] }]) {
    const refused = await post("graph", { input: { total: 2 }, breakpoints });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ error: { code: "invalid_breakpoint" } });
  }
  expect(requests).toEqual([]);
}, 30_000);

it.each(["Continue", "Resume"] as const)("%s drops stored breakpoints the described graph cannot pause at, before claiming, and runs", async (operation) => {
  const { client, post, requests, devStore } = await serve();
  const paused = await post("graph", { input: { total: 2 }, breakpoints: { before: ["second"] } });
  expect(paused.body).toMatchObject({ status: "waiting" });
  const runId = String(paused.body.id);
  // Stored by an older server before names were checked: the envelope's node, not a native one.
  const entry = devStore.index.get(runId)!;
  devStore.index.start({ ...entry, executionId: entry.executionId!, status: operation === "Continue" ? "interrupted" : "waiting",
    breakpoints: { after: ["agent"] } }, undefined);
  new StudioLiveBreakpoints(devStore.sqlite).set(runId, { before: ["envelope"] }, devStore.clock().toISOString());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const done = operation === "Continue" ? await client.continueRun(runId)
      : await client.resume(runId, { checkpointId: (await client.getRun(runId)).checkpoints.at(-1)!.id });
    expect(done).toMatchObject({ id: runId, status: "succeeded" });
    expect(warn.mock.calls.filter(([kind]) => kind === "studio_breakpoints_dropped")).toHaveLength(1);
  } finally { warn.mockRestore(); }
  expect(requests).toHaveLength(2);
  expect(fields(requests[1]!)).toEqual({});
  expect(new StudioLiveBreakpoints(devStore.sqlite).get(runId)).toBeUndefined();
}, 30_000);
