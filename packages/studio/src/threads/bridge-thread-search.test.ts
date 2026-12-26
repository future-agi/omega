// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run.
// Real Studio HTTP routes, bridge adapter and SQLite dev store persist the simulated frames.
// Evidence controls clone those adapter-produced records; the busy-precedence control seeds a queued index row.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";
import {
  BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest
} from "@omega/studio-adapter-bridge";
import { StudioClient, studioShownThread, type StudioThread } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const parking: AgentWorkflow = {
  id: "parking", name: "Native workflow wait", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "wait", config: { resumeKey: "answer" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const graph: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native",
  streams: [], interrupts: true, requiredEnv: []
};
const ids = (threads: readonly StudioThread[]) => threads.map(thread => thread.id);
const ordered = { sort: "name", order: "asc" };

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function serve(options: Pick<StudioServerOptions, "identity"> = {}) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/bridge-thread-search", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const entered = barrier(), finish = barrier();
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    if (request.input === "busy") { entered.release(); await finish.promise; }
    const [event, data] = request.input === "interrupt" && request.resume === null
      ? ["interrupt", { value: { question: "Approve?" } }]
      : request.input === "error"
        ? ["error", { message: "deterministic bridge failure" }]
        : ["final", { output: "done" }];
    return new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const body = bridgeEntryKind.load({
    omegaBridgeEntry: true, entry: graph, client: bridge,
    threads: new BridgeThreadStore(dataRoot, graph.id), hidden: [], lastLine: () => ""
  });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ ...options, devStore, project: {
    root, name: "bridge-thread-search-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body },
      { id: parking.id, kind: "workflow", label: parking.name, source: { module: "./parking.ts", export: "workflow" },
        body: { workflow: parking, agents: [], tools: [], fixture: { workflow: parking } } }
    ]
  } });
  cleanups.push(async () => { finish.release(); await server.close(); devStore.close(); });
  return { devStore, body, entered, url: server.url, token: server.token,
    client: new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch }) };
}

async function fourThreads() {
  const fixture = await serve();
  const { client } = fixture;
  const idle = await client.createThread({ entryId: graph.id, name: "01 idle", metadata: { team: "red", priority: 1 } });
  const interrupted = await client.createThread({ entryId: graph.id, name: "02 interrupted", metadata: { team: "blue", priority: 1 } });
  const busy = await client.createThread({ entryId: graph.id, name: "03 busy", metadata: { team: "blue", priority: 2 } });
  const error = await client.createThread({ entryId: graph.id, name: "04 error", metadata: { team: "red", priority: 2 } });
  const idleRun = await client.runOnThread(idle.id, { input: "idle" });
  const interruptedRun = await client.runOnThread(interrupted.id, { input: "interrupt" });
  const errorRun = await client.runOnThread(error.id, { input: "error" });
  const busyRun = await client.runOnThread(busy.id, { input: "busy" }, { background: true });
  await fixture.entered.promise;
  expect([idleRun.status, interruptedRun.status, errorRun.status]).toEqual(["succeeded", "waiting", "failed"]);
  return { ...fixture, idle, interrupted, busy, error, idleRun, interruptedRun, errorRun, busyRun };
}

describe("R36 bridge thread search (scripted simulation, real HTTP and SQLite)", () => {
  it("R36-BRIDGE-STATUS-FILTERS returns exact idle, interrupted, busy and error sets", async () => {
    const { client, idle, interrupted, busy, error } = await fourThreads();
    for (const [status, expected] of [
      ["idle", [idle.id]], ["interrupted", [interrupted.id]], ["busy", [busy.id]], ["error", [error.id]], ["waiting", []]
    ] as const) {
      const listed = await client.listThreads({ ...ordered, status });
      expect(ids(listed.threads), status).toEqual(expected);
      expect(listed.total, status).toBe(expected.length);
      expect(listed.nextOffset, status).toBeNull();
      for (const thread of listed.threads) {
        expect(thread.status).toBe(status);
        expect(studioShownThread(thread.runs).status).toBe(status);
        expect(await client.getThread(thread.id)).toEqual(thread);
      }
    }
  });

  it("R36-BRIDGE-METADATA-PAGING keeps exact metadata sets, stable pages and unfiltered IDs/order", async () => {
    const { client, idle, interrupted, busy, error } = await fourThreads();
    const expected = [idle.id, interrupted.id, busy.id, error.id];
    const unfiltered = await client.listThreads();
    expect([...ids(unfiltered.threads)].sort()).toEqual([...expected].sort());
    expect(unfiltered.total).toBe(4);
    expect(unfiltered.nextOffset).toBeNull();
    expect(ids((await client.listThreads(ordered)).threads)).toEqual(expected);
    expect(ids((await client.listThreads({ ...ordered, order: "desc" })).threads)).toEqual([...expected].reverse());
    for (const [team, matching] of [["red", [idle.id, error.id]], ["blue", [interrupted.id, busy.id]]] as const) {
      const query = { ...ordered, metadata: JSON.stringify({ team }) };
      const all = await client.listThreads(query);
      expect(ids(all.threads)).toEqual(matching);
      expect(all.total).toBe(2);
      expect(all.nextOffset).toBeNull();
      const first = await client.listThreads({ ...query, limit: "1", offset: "0" });
      const second = await client.listThreads({ ...query, limit: "1", offset: String(first.nextOffset) });
      expect(ids(first.threads)).toEqual([matching[0]]);
      expect(ids(second.threads)).toEqual([matching[1]]);
      expect([first.total, second.total, first.nextOffset, second.nextOffset]).toEqual([2, 2, 1, null]);
      expect(await client.listThreads({ ...query, limit: "1", offset: "0" })).toEqual(first);
      expect(await client.listThreads({ ...query, limit: "1", offset: "2" })).toEqual({ threads: [], total: 2, nextOffset: null });
    }
    expect(ids((await client.listThreads({ ...ordered, metadata: JSON.stringify({ team: "blue", priority: 1 }) })).threads)).toEqual([interrupted.id]);
    expect(await client.listThreads({ metadata: JSON.stringify({ team: "absent" }) })).toEqual({ threads: [], total: 0, nextOffset: null });
    // Search is read-only: neither filtered reads nor paging can drop/reorder the default unfiltered result.
    expect(ids((await client.listThreads()).threads)).toEqual(ids(unfiltered.threads));
  });

  it("R36-BRIDGE-COMBINED-FILTER applies metadata and interrupted status before paging", async () => {
    const { client, interrupted } = await fourThreads();
    const query = { ...ordered, metadata: JSON.stringify({ team: "blue" }), status: "interrupted", limit: "1" };
    const first = await client.listThreads({ ...query, offset: "0" });
    expect(ids(first.threads)).toEqual([interrupted.id]);
    expect([first.total, first.nextOffset]).toEqual([1, null]);
    expect(await client.listThreads({ ...query, offset: "1" })).toEqual({ threads: [], total: 1, nextOffset: null });
    expect(await client.listThreads({ ...query, metadata: JSON.stringify({ team: "red" }) })).toEqual({ threads: [], total: 0, nextOffset: null });
  });

  it("R36-BRIDGE-DETAIL-PROJECTION exposes the native interrupt without changing the waiting run", async () => {
    const { client, devStore, interrupted, interruptedRun } = await fourThreads();
    const indexed = devStore.index.get(interruptedRun.id)!;
    const record = (await devStore.runs.get(interruptedRun.id))!;
    expect(indexed.status).toBe("waiting");
    expect(record.status).toBe("waiting");
    expect(indexed.workflow.metadata).toMatchObject({ studioAdapter: "bridge", bridgeFramework: "langgraph", bridgeState: "native" });
    expect(indexed.checkpoints.at(-1)).toMatchObject({ phase: "waiting", nextNodeIds: ["agent"], state: {
      bridge: { entryId: graph.id, state: "native" },
      steps: [expect.objectContaining({ status: "waiting", waiting: { kind: "interrupt", value: { question: "Approve?" } } })]
    } });
    expect(record.run.checkpoints).toEqual(indexed.checkpoints);
    const runBefore = await client.getRun(interruptedRun.id);
    const detail = await client.getThread(interrupted.id);
    expect(detail).toMatchObject({ status: "interrupted", lastRunId: interruptedRun.id, lastRunStatus: "waiting", runCount: 1,
      runs: [{ id: interruptedRun.id, status: "waiting", nativeInterrupt: true, toolCallWaiting: false }] });
    expect(studioShownThread(detail.runs).status).toBe("interrupted");
    expect((await client.listThreads()).threads.find(thread => thread.id === interrupted.id)).toEqual(detail);
    expect((await client.threadRuns(interrupted.id)).runs).toMatchObject([{ id: interruptedRun.id, status: "waiting" }]);
    expect((await client.threadState(interrupted.id)).state?.status).toBe("waiting");
    expect(runBefore.status).toBe("waiting");
    expect(await client.getRun(interruptedRun.id)).toEqual(runBefore);
    expect(devStore.index.get(interruptedRun.id)).toEqual(indexed);
    expect(await devStore.runs.get(interruptedRun.id)).toEqual(record);
  });

  it("R36-CORE-ONLY includes linked native interrupts without a Studio index row", async () => {
    const { client, devStore } = await serve();
    const source = await client.createThread({ entryId: graph.id });
    const waiting = await client.runOnThread(source.id, { input: "interrupt" });
    const record = (await devStore.runs.get(waiting.id))!;
    const thread = await client.createThread({ entryId: graph.id, metadata: { coreOnly: true } });
    const id = randomUUID();
    await devStore.runs.save({ workflow: record.workflow, input: { ...record.input, sessionId: thread.id }, run: { ...record.run, id } });
    devStore.threads.link({ runId: id, threadId: thread.id, entryId: graph.id, createdAt: record.createdAt });
    expect(devStore.index.get(id)).toBeUndefined();
    expect(await client.getThread(thread.id)).toMatchObject({ status: "interrupted", runs: [{ id, status: "waiting", nativeInterrupt: true }] });
    expect(ids((await client.listThreads({ status: "interrupted", metadata: JSON.stringify({ coreOnly: true }) })).threads)).toEqual([thread.id]);
  });

  it("R36-NATIVE-WORKFLOW-WAIT stays waiting rather than becoming a bridge interrupt", async () => {
    const { client } = await serve();
    const thread = await client.createThread({ entryId: parking.id, metadata: { team: "control" } });
    const run = await client.runOnThread(thread.id, { input: "wait for answer" });
    expect(run.status).toBe("waiting");
    const detail = await client.getThread(thread.id);
    expect(detail.status).toBe("waiting");
    expect(detail.runs[0]).not.toMatchObject({ nativeInterrupt: true });
    expect(studioShownThread(detail.runs).status).toBe("waiting");
    expect(ids((await client.listThreads({ status: "waiting" })).threads)).toEqual([thread.id]);
    expect(await client.listThreads({ status: "interrupted" })).toEqual({ threads: [], total: 0, nextOffset: null });
  });

  it.each(["native workflow", "bridge"] as const)("R36-MALFORMED-HISTORY isolates unrelated %s evidence across scopes", async kind => {
    const { client, devStore, url, token } = await serve({ identity: { mode: "serve" } });
    const healthy = await client.createThread({ entryId: graph.id });
    await client.runOnThread(healthy.id, { input: "idle" });
    const unrelated = await client.createThread({ entryId: kind === "bridge" ? graph.id : parking.id });
    const waiting = await client.runOnThread(unrelated.id, { input: "interrupt" });
    const record = (await devStore.runs.get(waiting.id))!;
    const current = record.run.checkpoints.at(-1)!;
    await devStore.runs.save({ workflow: record.workflow, input: record.input,
      run: { ...record.run, checkpoints: [{ ...current, id: "malformed-history", superstep: -1 }, ...record.run.checkpoints] } });
    for (const [id, tenant] of [[healthy.id, "healthy"], [unrelated.id, "unrelated"]] as const) {
      devStore.threads.update(id, { metadata: { tenant, "omega:stamped": ["tenant"] } }, new Date().toISOString());
    }
    const headers = { authorization: `Bearer ${token}`, "x-omega-thread-scope": JSON.stringify({ tenant: "healthy" }) };
    const listed = await decidedFetch(`${url}/studio/v1/threads?status=idle`, { headers });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({ threads: [{ id: healthy.id, status: "idle" }], total: 1 });
    const detail = await decidedFetch(`${url}/studio/v1/threads/${healthy.id}`, { headers });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ id: healthy.id, status: "idle" });
    // Historical corruption cannot invalidate the current bridge checkpoint either.
    expect((await client.getThread(unrelated.id)).status).toBe(kind === "bridge" ? "interrupted" : "waiting");
  });

  it("R36-SINGLE-LIST-PASS reuses waiting records without per-run reads", async () => {
    const { client, devStore, interrupted, interruptedRun } = await fourThreads();
    const list = vi.spyOn(devStore.runs, "list");
    const get = vi.spyOn(devStore.runs, "get");
    // One thread reads its own runs, each once, and no list of all of them.
    expect((await client.getThread(interrupted.id)).status).toBe("interrupted");
    expect(list).not.toHaveBeenCalled();
    expect(get.mock.calls.map(([id]) => id)).toEqual([interruptedRun.id]);
    get.mockClear();
    // A list reads a bridge run's record once, for its newest checkpoint, and the next list none.
    const interruptedThreads = async () => ids((await client.listThreads({ status: "interrupted" })).threads);
    expect(await interruptedThreads()).toEqual([interrupted.id]);
    const read = get.mock.calls.map(([id]) => id);
    expect(read).toContain(interruptedRun.id);
    expect(new Set(read).size).toBe(read.length);
    get.mockClear();
    expect(await interruptedThreads()).toEqual([interrupted.id]);
    expect(get).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("R36-BUSY-WINS takes precedence over an older pending native interrupt through the newer turn's completion", async () => {
    const { client, devStore, interrupted, interruptedRun, idleRun, busy } = await fourThreads();
    // Deterministic admission fixture: queued runs have only an index row until execution starts.
    const prior = devStore.index.get(interruptedRun.id)!;
    const id = randomUUID(), at = new Date().toISOString();
    devStore.index.start({ id, workflowId: prior.workflowId, workflow: prior.workflow, input: prior.input,
      traceId: randomUUID(), executionId: randomUUID(), createdAt: at, startedAt: at,
      status: "queued", steps: [], checkpoints: [] }, undefined);
    devStore.threads.link({ runId: id, threadId: interrupted.id, entryId: graph.id, createdAt: at });
    const detail = await client.getThread(interrupted.id);
    expect(detail.status).toBe("busy");
    expect(detail.lastRunStatus).toBe("queued");
    expect(studioShownThread(detail.runs).status).toBe("busy");
    expect(ids((await client.listThreads({ ...ordered, status: "busy" })).threads)).toEqual([interrupted.id, busy.id]);
    expect(await client.listThreads({ status: "interrupted" })).toEqual({ threads: [], total: 0, nextOffset: null });
    expect((await client.getRun(interruptedRun.id)).status).toBe("waiting");
    // Simulate the admitted turn completing with an adapter-produced final checkpoint.
    const completed = (await devStore.runs.get(idleRun.id))!;
    await devStore.runs.save({ workflow: completed.workflow, input: { ...completed.input, sessionId: interrupted.id },
      run: { ...completed.run, id, startedAt: at, endedAt: at,
        checkpoints: completed.run.checkpoints.map((checkpoint, index) => ({ ...checkpoint, id: `${id}-checkpoint-${index}`, createdAt: at })) },
      createdAt: at });
    const settled = await client.getThread(interrupted.id);
    expect(settled).toMatchObject({ status: "idle", lastRunId: id, lastRunStatus: "succeeded" });
    expect(studioShownThread(settled.runs).status).toBe("idle");
    expect(await client.listThreads({ status: "interrupted" })).toEqual({ threads: [], total: 0, nextOffset: null });
    expect((await client.getRun(interruptedRun.id)).status).toBe("waiting");
  });

  it("R36-RESUME-EARLIER-HTTP clears a later run's historical native wait after the earlier run completes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const { client, devStore } = await serve();
    const thread = await client.createThread({ entryId: graph.id, metadata: { team: "resumed" } });
    const a = await client.runOnThread(thread.id, { input: "interrupt" });
    // A server whose clock is behind started the later run; by the clocks the earlier one is the newest, so it may still go on.
    // Threads that hold such a pair from before that rule are read the same way.
    vi.setSystemTime(new Date("2026-01-01T00:00:00.500Z"));
    const b = await client.runOnThread(thread.id, { input: "interrupt" });
    expect([a.status, b.status]).toEqual(["waiting", "waiting"]);
    expect((await client.getThread(thread.id)).status).toBe("interrupted");
    vi.setSystemTime(new Date("2026-01-01T00:00:03.000Z"));
    const resumed = await client.resume(a.id, { checkpointId: a.checkpoints.at(-1)!.id, command: { resume: "yes" } });
    expect(resumed).toMatchObject({ id: a.id, status: "succeeded" });
    const detail = await client.getThread(thread.id);
    expect(detail).toMatchObject({ status: "idle", lastRunId: b.id, lastRunStatus: "waiting", runs: [
      { id: a.id, status: "succeeded", nativeInterrupt: false, bridgeCheckpointAt: "2026-01-01T00:00:03.000Z" },
      { id: b.id, status: "waiting", nativeInterrupt: true, bridgeCheckpointAt: "2026-01-01T00:00:00.500Z" }
    ] });
    expect(studioShownThread(detail.runs)).toEqual({ status: "idle", run: { id: a.id, status: "succeeded" } });
    const metadata = JSON.stringify({ team: "resumed" });
    expect(ids((await client.listThreads({ metadata, status: "idle" })).threads)).toEqual([thread.id]);
    expect(await client.listThreads({ metadata, status: "interrupted" })).toEqual({ threads: [], total: 0, nextOffset: null });
    // Supersession is a read projection, not cancellation or mutation of the historical run.
    expect((await client.getRun(b.id)).status).toBe("waiting");
    expect(devStore.index.get(b.id)?.status).toBe("waiting");
    expect((await devStore.runs.get(b.id))?.status).toBe("waiting");
  });

  it.each(["no checkpoint", "non-interrupt checkpoint", "other framework"] as const)(
    "R36-PENDING-EVIDENCE requires more than a waiting bridge run: %s", async variant => {
      const { client, devStore } = await serve();
      const source = await client.createThread({ entryId: graph.id });
      const waiting = await client.runOnThread(source.id, { input: "interrupt" });
      const record = (await devStore.runs.get(waiting.id))!;
      const indexed = devStore.index.get(waiting.id)!;
      const control = await client.createThread({ entryId: graph.id, metadata: { evidence: variant } });
      const id = randomUUID();
      const workflow = variant === "other framework"
        ? { ...record.workflow, metadata: { ...record.workflow.metadata, bridgeFramework: "simulation-other" } }
        : record.workflow;
      const checkpoints: readonly AgentWorkflowCheckpoint[] = variant === "no checkpoint" ? []
        : variant === "non-interrupt checkpoint" ? record.run.checkpoints.map(checkpoint => ({ ...checkpoint,
          state: { ...checkpoint.state, steps: [{ nodeId: "agent", status: "waiting", waiting: { kind: "wait", resumeKey: "answer" } }] }
        })) : record.run.checkpoints;
      // Keep the original output/step interrupt text deliberately: only pending checkpoint evidence qualifies.
      await devStore.runs.save({ workflow, input: { ...record.input, sessionId: control.id }, run: { ...record.run, id, checkpoints } });
      devStore.index.start({ id, workflowId: workflow.id, workflow, input: { ...indexed.input, sessionId: control.id },
        traceId: record.traceId, executionId: randomUUID(), createdAt: record.createdAt, startedAt: record.startedAt,
        status: "waiting", steps: indexed.steps, checkpoints }, undefined);
      devStore.threads.link({ runId: id, threadId: control.id, entryId: graph.id, createdAt: record.createdAt });
      const detail = await client.getThread(control.id);
      expect(detail.status).toBe("waiting");
      expect(detail.runs[0]).not.toMatchObject({ nativeInterrupt: true });
      expect(studioShownThread(detail.runs).status).toBe("waiting");
      expect(ids((await client.listThreads({ metadata: JSON.stringify({ evidence: variant }), status: "waiting" })).threads)).toEqual([control.id]);
      expect(await client.listThreads({ metadata: JSON.stringify({ evidence: variant }), status: "interrupted" })).toEqual({ threads: [], total: 0, nextOffset: null });
      expect((await client.getRun(id)).status).toBe("waiting");
    }
  );
});

describe("bridge thread values and extract (scripted simulation, real HTTP and SQLite)", () => {
  it("values matches a bridge thread's own state values, as getThreadState reads them; extract reads from the same values", async () => {
    const { client, idle, interrupted, busy, error } = await fourThreads();
    const state = await client.threadState(idle.id);
    const values = state.state?.values;
    expect(values).toBeTypeOf("object");
    const keys = Object.keys(values!);
    expect(keys.length).toBeGreaterThan(0);
    const matched = await client.listThreads({ ...ordered, values: JSON.stringify(values) });
    expect(ids(matched.threads)).toContain(idle.id);
    expect(matched.total).toBe(matched.threads.length);
    // The server's rule: every top-level key of the wanted values is a key of the thread's values with an equal value.
    const subset = (own: Record<string, unknown>) => Object.entries(values!).every(([key, value]) => Object.hasOwn(own, key) && isDeepStrictEqual(own[key], value));
    const expected = [idle.id];
    for (const thread of [interrupted, busy, error]) {
      const own = ((await client.threadState(thread.id)).state?.values ?? {}) as Record<string, unknown>;
      if (subset(own)) expected.push(thread.id);
    }
    expect(ids(matched.threads)).toEqual(expected);
    const extracted = await client.listThreads({ ...ordered, ids: idle.id, extract: JSON.stringify({ first: keys[0]! }) });
    expect(extracted.threads.map(thread => (thread as unknown as { extracted: unknown }).extracted)).toEqual([{ first: values![keys[0]!] }]);
    const counted = await client.send<{ count: number }>("POST", "/studio/v1/threads/count", { values });
    expect(counted.count).toBe(matched.total);
  });
});
