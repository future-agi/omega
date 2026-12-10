// Deterministic omega-bridge/1 transport simulation, NOT an actual Python/LangGraph run. Real Studio HTTP routes, the
// bridge adapter and the SQLite dev store carry the simulated frames, which follow the Python adapter: several pending
// interrupts are sent as [{id, value}], the last one pending as its bare value, a compiled breakpoint as {breakpoint, node};
// a resume of several carries {__omega_command__: {resume_map}} keyed by interrupt id.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflow } from "@omega/core";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioProtocolError } from "@omega/studio-protocol";
import { StudioClient, getInterrupt, listInterrupts, resolveInterrupt, resolveInterrupts } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const graph: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: []
};
// A native workflow whose wait happens to use a resume key that starts with "langgraph:".
const lookalike: AgentWorkflow = {
  id: "lookalike", name: "Native wait keyed like a LangGraph pause", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "review", kind: "wait", config: { resumeKey: "langgraph:review" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "review" }, { id: "b", source: "review", target: "final" }]
};
const QUESTIONS: Record<string, unknown> = { a: { question: "first?" }, b: { question: "second?" }, c: { question: "third?" } };
const ENVELOPE = "__omega_command__";

async function serve() {
  const fixtures = fileURLToPath(new URL("../../../../.omega/langgraph-interrupts-fu", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const entered = barrier(), finish = barrier();
  // The interrupt ids the simulated graph still waits on (one thread per test).
  let pending: string[] = [];
  const pausing = (): string => {
    if (pending.length === 0) return frame("final", { output: { done: true } });
    if (pending.length === 1) return frame("interrupt", { value: QUESTIONS[pending[0]!] });
    return frame("interrupt", { value: pending.map((id) => ({ id, value: QUESTIONS[id] })) });
  };
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    const request = JSON.parse(String(init.body)) as BridgeRunRequest;
    requests.push(request);
    if (request.input === "hold") { entered.release(); await finish.promise; return sse(frame("final", { output: null })); }
    if (request.resume === null) {
      if (request.input === "three") { pending = ["a", "b", "c"]; return sse(pausing()); }
      if (request.input === "breakpoint") return sse(frame("interrupt", { value: { breakpoint: "before", node: "tools" } }));
      return sse(frame("final", { output: null }));
    }
    const command = isObject(request.resume) ? request.resume[ENVELOPE] : undefined;
    const map = isObject(command) && isObject(command.resume_map) ? command.resume_map : undefined;
    if (map === undefined) { pending = []; return sse(frame("final", { output: { resumedWith: request.resume } })); }
    if (Object.values(map).includes("held")) { entered.release(); await finish.promise; }
    pending = pending.filter((id) => !Object.hasOwn(map, id));
    return sse(pausing());
  });
  const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry: graph, client: bridge, threads: new BridgeThreadStore(dataRoot, graph.id),
    hidden: [], lastLine: () => "" });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: {
    root, name: "langgraph-interrupts-fu-simulation", source: "manifest", secretValues: [], entries: [
      { id: graph.id, kind: "bridge", label: graph.label, source: { module: "./omega.studio.json#bridge", export: graph.id }, body },
      { id: lookalike.id, kind: "workflow", label: lookalike.name, source: { module: "./lookalike.ts", export: "workflow" },
        body: { workflow: lookalike, agents: [], tools: [], fixture: { workflow: lookalike } } }
    ]
  } });
  cleanups.push(async () => { finish.release(); await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const waitingRun = async (input: string, entryId = graph.id) => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    return { thread, run, rows: (await listInterrupts(client, { runId: run.id })).interrupts };
  };
  return { client, server, devStore, requests, waitingRun, entered, finish };
}

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sse = (body: string) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// The deployment stops between a decision's first check and its admission: every later check refuses.
function stopAfterFirstCheck(server: { readonly deploymentStop: { assertRunning(admitted?: boolean): void } }) {
  const real = server.deploymentStop.assertRunning.bind(server.deploymentStop);
  let checks = 0;
  vi.spyOn(server.deploymentStop, "assertRunning").mockImplementation((...args: [boolean?]) => {
    // A request's own admission lease (assertRunning(false)) is not one of the decision's checks.
    if (args.length === 0 && ++checks > 1) {
      throw new StudioProtocolError("deployment_stopped", "This deployment is stopped; new work is refused until it is resumed", 503);
    }
    real(...args);
  });
}

describe("several pending LangGraph interrupts keep their rows across the run's checkpoints (scripted bridge)", () => {
  it("keys each of several interrupts by its stable id, and a single one by its checkpoint", async () => {
    const { waitingRun } = await serve();
    const { rows } = await waitingRun("three");
    expect(rows.map((row) => row.key)).toEqual(["langgraph:id:a", "langgraph:id:b", "langgraph:id:c"]);
  });

  it("answers B against the first pause while A's resume is held, with a resume map of B alone, and B keeps its row", async () => {
    const { client, requests, waitingRun, entered, finish } = await serve();
    const { run, rows } = await waitingRun("three");
    const [a, b, c] = rows;
    const first = resolveInterrupt(client, a!.id, { decision: "answer", answer: "held" }, { background: true });
    await entered.promise;
    expect(requests.at(-1)!.resume).toEqual({ [ENVELOPE]: { resume_map: { a: "held" } } });
    const second = resolveInterrupt(client, b!.id, { decision: "answer", answer: "bee" });
    finish.release();
    await first;
    const decided = await second;
    expect(decided.interrupt).toMatchObject({ id: b!.id, status: "resolved", resolution: { decision: "answer", answer: "bee" } });
    expect(requests.at(-1)!.resume).toEqual({ [ENVELOPE]: { resume_map: { b: "bee" } } });
    expect(requests).toHaveLength(3);
    // A and B were decided on their own rows, never withdrawn and re-created.
    const all = (await listInterrupts(client, { runId: run.id, status: "all" })).interrupts;
    expect(all.filter((row) => row.status === "withdrawn").map((row) => row.key)).not.toContain("langgraph:id:b");
    expect(await getInterrupt(client, a!.id)).toMatchObject({ status: "resolved", resolution: { answer: "held" } });
    expect(await getInterrupt(client, b!.id)).toMatchObject({ status: "resolved", resolution: { answer: "bee" } });
    // Known limitation (adapter): the last pending interrupt is sent as a bare value without its id, so C is keyed by
    // the checkpoint it waits at now.
    expect((await client.getRun(run.id)).status).toBe("waiting");
    expect((await listInterrupts(client, { runId: run.id })).interrupts.map((row) => [row.input, row.key.startsWith("langgraph:id:")]))
      .toEqual([[{ question: "third?" }, false]]);
    expect(c!.key).toBe("langgraph:id:c");
  });

  it("a later decision never re-sends an earlier answer still in the run's bag", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("three");
    await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "one" });
    expect(requests.at(-1)!.resume).toEqual({ [ENVELOPE]: { resume_map: { a: "one" } } });
    // B and C still wait, under the keys and rows they had.
    const now = (await listInterrupts(client, { runId: run.id })).interrupts;
    expect(now.map((row) => row.id)).toEqual([rows[1]!.id, rows[2]!.id]);
    await resolveInterrupt(client, rows[2]!.id, { decision: "answer", answer: "three" });
    expect(requests.at(-1)!.resume).toEqual({ [ENVELOPE]: { resume_map: { c: "three" } } });
  });
});

describe("a LangGraph breakpoint continued through POST /runs/{id}/resume", () => {
  it("is recorded as continued, not withdrawn", async () => {
    const { client, waitingRun } = await serve();
    const { run, rows } = await waitingRun("breakpoint");
    expect(rows).toMatchObject([{ kind: "breakpoint" }]);
    await client.send("POST", `/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, { checkpointId: run.lastCheckpointId });
    expect((await client.getRun(run.id)).status).toBe("succeeded");
    expect(await getInterrupt(client, rows[0]!.id)).toMatchObject({ status: "resolved", resolution: { decision: "continue", answer: null } });
  });
});

describe("the null-answer refusal is a bridged LangGraph run's own", () => {
  it("lets a native wait whose resume key starts with langgraph: take null through a decision", async () => {
    const { client, devStore, waitingRun } = await serve();
    const { run, rows } = await waitingRun("question", lookalike.id);
    expect(rows).toMatchObject([{ kind: "wait", key: "langgraph:review" }]);
    const resolved = await resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: null });
    expect(resolved.interrupt).toMatchObject({ status: "resolved", resolution: { answer: null } });
    expect((await devStore.runs.get(run.id))!.input.metadata?.workflowResumes).toEqual({ "langgraph:review": null });
  });

  it("lets a native wait whose resume key starts with langgraph: take null through POST resume", async () => {
    const { client, devStore, waitingRun } = await serve();
    const { run } = await waitingRun("question", lookalike.id);
    await client.send("POST", `/studio/v1/runs/${encodeURIComponent(run.id)}/resume`,
      { checkpointId: run.lastCheckpointId, metadata: { workflowResumes: { "langgraph:review": null } } });
    expect((await devStore.runs.get(run.id))!.input.metadata?.workflowResumes).toEqual({ "langgraph:review": null });
  });

  it("still refuses null for a bridged LangGraph interrupt through POST resume", async () => {
    const { client, requests, waitingRun } = await serve();
    const { run, rows } = await waitingRun("three");
    await expect(client.send("POST", `/studio/v1/runs/${encodeURIComponent(run.id)}/resume`,
      { checkpointId: run.lastCheckpointId, metadata: { workflowResumes: { [rows[0]!.key]: null } } })).rejects.toMatchObject({ status: 409 });
    expect(requests).toHaveLength(1);
  });
});

describe("a deployment stop that lands after a decision's first check", () => {
  it("refuses a batch with deployment_stopped before admission, and both rows stay pending", async () => {
    const { client, server, waitingRun, entered, finish } = await serve();
    const { thread, run, rows } = await waitingRun("three");
    // Another run executes on the thread, so admission would refuse with thread_busy.
    const other = client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await entered.promise;
    stopAfterFirstCheck(server);
    await expect(resolveInterrupts(client, { resolutions: [
      { interruptId: rows[0]!.id, decision: "answer", answer: "one" }, { interruptId: rows[1]!.id, decision: "answer", answer: "two" }
    ] })).rejects.toMatchObject({ status: 503, code: "deployment_stopped" });
    vi.restoreAllMocks();
    expect((await listInterrupts(client, { runId: run.id })).interrupts.map((row) => [row.id, row.status]))
      .toEqual(rows.map((row) => [row.id, "pending"]));
    finish.release();
    await other;
  });

  it("refuses a single decision with deployment_stopped before admission, and the row stays pending", async () => {
    const { client, server, waitingRun, entered, finish } = await serve();
    const { thread, run, rows } = await waitingRun("three");
    const other = client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await entered.promise;
    stopAfterFirstCheck(server);
    await expect(resolveInterrupt(client, rows[0]!.id, { decision: "answer", answer: "one" }))
      .rejects.toMatchObject({ status: 503, code: "deployment_stopped" });
    vi.restoreAllMocks();
    expect((await listInterrupts(client, { runId: run.id })).interrupts.map((row) => row.status)).toEqual(["pending", "pending", "pending"]);
    finish.release();
    await other;
  });
});
