// Live subgraph status (omega-bridge/1 `taskStatus`): the `task` frames a Python LangGraph process sends become
// `studio.subgraph` events under stable `name[k]` namespaces, root step events and a saved tree. Against the test process
// (test/fake-bridge.mjs) that sends scripted frames: a deterministic stand-in, not LangGraph proof; the real-SDK proof is
// the Python suite (test_langgraph_task_status.py) and subgraph-status.live.test.ts, whose recorded frames feed the fixture.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowStreamEvent, JsonObject, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeEntryKind, startBridge, type BridgeSource, type BridgeStart } from "./kind.js";
import { BridgeProtocolError, parseDescription, parseFrame } from "./protocol.js";
import { drawnGroupIds } from "./subgraph-status.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GRAPH = { nodes: [{ id: "review", label: "review" }, { id: "plan", label: "plan" }], edges: [],
  groups: [{ id: "review", nodes: [{ id: "review:draft", label: "draft" }, { id: "review:ask", label: "ask" }], edges: [],
    groups: [{ id: "review:draft", nodes: [{ id: "review:draft:plan", label: "plan" }], edges: [] }] }] };
const ENTRY = { id: "graph", framework: "langgraph", state: "native", interrupts: true, pauseMarker: "marked-pause-v1", taskStatus: "task-status-v1", graph: GRAPH };
const SOURCE = "langgraph-task-status";

type Raw = Record<string, unknown>;
const start = (ns: string[], id: string, name: string, step = 0, index = 0): Raw => ({ ns, phase: "start", id, name, step, index });
const result = (ns: string[], id: string, name: string, status: string, step = 0, extra: Raw = {}): Raw =>
  ({ ns, phase: "result", id, name, step, status, wrote: status !== "waiting" && status !== "failed" && status !== "cancelled", ...extra });

async function boot(entries: readonly object[] = [ENTRY], secrets: Record<string, string> = {}): Promise<{ dataRoot: string; started: BridgeStart }> {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-task-status-"));
  roots.push(root);
  const dataRoot = path.join(root, ".omega", "bridge");
  const source: BridgeSource = { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify(entries)], cwd: root, env: Object.keys(secrets) };
  const started = await startBridge({ source, root, dataRoot, timeoutMs: 20_000, output: () => undefined, environment: { PATH: process.env.PATH ?? "/usr/bin", ...secrets } });
  if (started.ok) stops.push(() => started.process.stop());
  return { dataRoot, started };
}

function appOf(started: BridgeStart, id = "graph") {
  if (!started.ok) throw new Error("the bridge did not start");
  const body = bridgeEntryKind.load(started.values.find((item) => item.entry.id === id)!);
  return { body, app: body.fixture.app };
}

async function run(frames: readonly unknown[], options: { entry?: string; extra?: JsonObject; lane?: boolean; session?: string; app?: ReturnType<typeof appOf> } = {}) {
  const { started } = options.app === undefined ? await boot() : { started: undefined };
  const { app, body } = options.app ?? appOf(started!, options.entry);
  const events: AgentWorkflowStreamEvent[] = [];
  const output = await app.runWorkflow(body.workflow, { taskFrames: frames, ...options.extra } as never,
    { sessionId: options.session ?? "t", onEvent: (event) => { events.push(event); }, ...(options.lane === false ? { studioContentLane: false } : {}) } as never);
  return { output, events, app, body };
}

const nestedOf = (events: readonly AgentWorkflowStreamEvent[]) => events.filter((event) => (event.kind as string) === "studio.subgraph")
  .map((event) => event.metadata as { ns: string[]; event: Record<string, unknown>; source: string; langgraph: { checkpointNs: string; taskId: string } });
// What the status adds: its nested events and the root node steps (never the run's own `agent` step, which echoes its input).
const studioEvents = (events: readonly AgentWorkflowStreamEvent[]) => events.filter((event) => (event.kind as string) === "studio.subgraph"
  || ((event.kind as string).startsWith("workflow.step.") && event.nodeId !== "agent"));
const kinds = (events: readonly AgentWorkflowStreamEvent[]) => nestedOf(events).map((item) => `${item.ns.join("/")} ${item.event.kind as string}${item.event.nodeId === undefined ? "" : ` ${item.event.nodeId as string}`}`);
const savedOf = (output: { checkpoints: readonly { state: { bridge?: unknown } }[] }) =>
  (output.checkpoints.at(-1)!.state.bridge as { subgraphStatus?: { runs: Record<string, unknown>[]; truncated: boolean; schema: string } }).subgraphStatus;

describe("parsing a task frame", () => {
  it("a valid start and result parse; the index defaults to 0 and a cached or failed result keeps its fields", () => {
    expect(parseFrame("task", start(["review:t1"], "t2", "plan", 3, 2))).toEqual({ kind: "task", phase: "start", ns: ["review:t1"], id: "t2", name: "plan", step: 3, index: 2 });
    expect(parseFrame("task", { ns: [], phase: "start", id: "t1", name: "review", step: 0 })).toMatchObject({ index: 0 });
    expect(parseFrame("task", result([], "t1", "review", "succeeded", 0, { cached: true }))).toEqual({
      kind: "task", phase: "result", ns: [], id: "t1", name: "review", step: 0, status: "succeeded", wrote: true, cached: true });
    expect(parseFrame("task", result(["a:1"], "t1", "x", "failed", 1, { error: "boom" }))).toMatchObject({ status: "failed", error: "boom" });
  });

  it("every invalid field gives undefined (ignored), never a BridgeProtocolError", () => {
    const good = start(["review:t1"], "t2", "plan");
    const bad: Raw[] = [
      { ...good, ns: "review:t1" }, { ...good, ns: ["review"] }, { ...good, ns: ["a|b:c"] }, { ...good, ns: Array.from({ length: 9 }, (_, i) => `n${i}:t${i}`) },
      { ...good, phase: "middle" }, { ...good, id: "" }, { ...good, id: "x".repeat(129) }, { ...good, id: "a\nb" },
      { ...good, name: "a:b" }, { ...good, name: "a|b" }, { ...good, name: "" }, { ...good, name: "x".repeat(129) },
      { ...good, step: -1 }, { ...good, step: 1.5 }, { ...good, step: "0" }, { ...good, index: -1 }, { ...good, index: "0" },
      result([], "t1", "x", "done"), { ...result([], "t1", "x", "succeeded"), wrote: 1 }, result([], "t1", "x", "succeeded", 0, { cached: false }),
      result([], "t1", "x", "succeeded", 0, { error: "x" }), result([], "t1", "x", "failed", 0, { error: "x".repeat(241) })
    ];
    for (const body of bad) expect(parseFrame("task", body), JSON.stringify(body)).toBeUndefined();
    expect(parseFrame("task", "nope")).toBeUndefined();
    expect(() => parseFrame("task", null)).not.toThrow(BridgeProtocolError);
  });

  it("a bad frame in a run is dropped and the run goes on", async () => {
    const { output } = await run([{ ns: "x" }, start([], "t1", "review"), { phase: "start" }, result([], "t1", "review", "succeeded")]);
    expect(output.status).toBe("succeeded");
  });
});

describe("the described taskStatus capability", () => {
  const describe1 = (extra: object) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: null },
    entries: [{ id: "graph", framework: "langgraph", state: "native", interrupts: true, ...extra }] }).entries[0]!;
  it("keeps exactly task-status-v1, leaves it absent when not described and refuses any other value", () => {
    expect(describe1({ taskStatus: "task-status-v1" }).taskStatus).toBe("task-status-v1");
    expect(Object.hasOwn(describe1({}), "taskStatus")).toBe(false);
    for (const value of [true, "task-status-v2", null, 1]) expect(() => describe1({ taskStatus: value }), JSON.stringify(value)).toThrow(BridgeProtocolError);
  });
  it("lists the drawn group ids at every depth", () => {
    expect([...drawnGroupIds(GRAPH)].sort()).toEqual(["review", "review:draft"]);
    expect(drawnGroupIds(undefined).size).toBe(0);
  });
});

describe("the namespaces and ids", () => {
  const nested = [
    start([], "T1", "review"), start(["review:T1"], "T2", "draft"), start(["review:T1", "draft:T2"], "T3", "plan"),
    result(["review:T1", "draft:T2"], "T3", "plan", "succeeded"), result(["review:T1"], "T2", "draft", "succeeded"), result([], "T1", "review", "succeeded")
  ];

  it("T2 maps raw namespaces to name[k] and the group; the child run id is stable in a run and differs across runs", async () => {
    const first = await run(nested);
    const items = nestedOf(first.events);
    expect(items.every((item) => item.source === SOURCE)).toBe(true);
    const deep = items.find((item) => item.event.kind === "workflow.step.started" && item.event.nodeId === "plan")!;
    expect(deep.ns).toEqual(["review[0]", "draft[0]"]);
    expect(deep.langgraph).toEqual({ checkpointNs: "review:T1|draft:T2", taskId: "T3" });
    const ids = (events: readonly AgentWorkflowStreamEvent[]) => nestedOf(events).filter((item) => item.ns.join() === "review[0],draft[0]").map((item) => item.event.workflowRunId);
    expect(new Set(ids(first.events)).size).toBe(1);
    const second = await run(nested);
    expect(ids(second.events)[0]).not.toEqual(ids(first.events)[0]);
    const started = nestedOf(first.events).find((item) => item.event.kind === "workflow.started" && item.ns.length === 2)!;
    expect(started.event).toMatchObject({ parentNodeId: "draft", itemIndex: 0, parentWorkflowRunId: nestedOf(first.events)[0]!.event.workflowRunId });
    const saved = savedOf(first.output)!;
    expect(saved.schema).toBe("langgraph-subgraph-status/1");
    expect(saved.runs.map((row) => [row.ns, row.group, row.checkpointNs, row.status])).toEqual([
      [["review[0]"], "review", "review:T1", "succeeded"], [["review[0]", "draft[0]"], "review:draft", "review:T1|draft:T2", "succeeded"]]);
  });

  it("frames outside the drawn groups are dropped", async () => {
    const { events, output } = await run([start([], "T1", "plan"), start(["plan:T1"], "T2", "x"), result(["plan:T1"], "T2", "x", "succeeded"),
      start(["review:T1", "ghost:T9"], "T3", "y"), result([], "T1", "plan", "succeeded")]);
    expect(nestedOf(events)).toEqual([]);
    expect(savedOf(output)).toBeUndefined();
  });
});

describe("a Send fan-out", () => {
  const fan = [
    start([], "A", "review", 0, 0), start([], "B", "review", 0, 1), start([], "C", "review", 0, 2),
    start(["review:A"], "a1", "ask"), start(["review:B"], "b1", "ask"), start(["review:C"], "c1", "ask"),
    result(["review:C"], "c1", "ask", "succeeded"), result([], "C", "review", "succeeded"),
    result(["review:B"], "b1", "ask", "succeeded"), result([], "B", "review", "succeeded"),
    result(["review:A"], "a1", "ask", "succeeded"), result([], "A", "review", "succeeded")
  ];

  // The rules of studio-ui live-subgraph.ts (a copy): a root step start clears that node's rows, a child start adds one.
  const fold = (events: readonly AgentWorkflowStreamEvent[]): string[] => {
    let rows: string[][] = [];
    for (const event of events) {
      if ((event.kind as string) === "workflow.step.started" && event.nodeId !== undefined) {
        rows = rows.filter((ns) => !(ns[0] === event.nodeId || ns[0]!.startsWith(`${event.nodeId}[`)));
      } else if ((event.kind as string) === "studio.subgraph") {
        const { ns, event: inner } = event.metadata as { ns: string[]; event: { kind: string } };
        if (inner.kind === "workflow.started" && !rows.some((row) => row.join() === ns.join())) rows.push(ns);
      }
    }
    return rows.map((row) => row.join("/")).sort();
  };

  it("T3 gives one root step start and three workflow.started [0..2] by Send index, even finishing in reverse; no row is cleared", async () => {
    const { events, output } = await run(fan);
    expect(events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "review")).toHaveLength(1);
    expect(nestedOf(events).filter((item) => item.event.kind === "workflow.started").map((item) => [item.ns, item.event.itemIndex]))
      .toEqual([[["review[0]"], 0], [["review[1]"], 1], [["review[2]"], 2]]);
    expect(fold(events)).toEqual(["review[0]", "review[1]", "review[2]"]);
    expect(savedOf(output)!.runs.map((row) => row.ns)).toEqual([["review[0]"], ["review[1]"], ["review[2]"]]);
    expect(events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "review")[0]!.metadata).toEqual({ langgraphTask: { id: "A", step: 0 } });
  });

  it("T10 a new tick of the node drops the saved rows of the older tick's instances", async () => {
    const { output, events } = await run([...fan, start([], "D", "review", 1, 0), start(["review:D"], "d1", "ask"),
      result(["review:D"], "d1", "ask", "succeeded", 0), result([], "D", "review", "succeeded", 1)]);
    expect(savedOf(output)!.runs.map((row) => row.ns)).toEqual([["review[0]"]]);
    expect(savedOf(output)!.runs[0]!.checkpointNs).toBe("review:D");
    expect(events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "review")).toHaveLength(2);
  });
});

describe("pause, resume and the saved tree", () => {
  const pausing = [
    start([], "T1", "review"), start(["review:T1"], "T2", "plan"), result(["review:T1"], "T2", "plan", "succeeded"),
    start(["review:T1"], "T3", "ask"), result(["review:T1"], "T3", "ask", "waiting"), result([], "T1", "review", "waiting")
  ];
  const interruptFrame = { pause: "interrupt", value: [{ id: "i-1", value: { q: 1 } }] };

  it("T4 a waiting run keeps the tree: the paused node waiting, earlier nodes succeeded, the pause checkpoint id", async () => {
    const { events, output } = await run(pausing, { extra: { interruptFrame } });
    expect(output.status).toBe("waiting");
    expect(kinds(events)).toEqual(["review[0] workflow.started", "review[0] workflow.step.started plan", "review[0] workflow.step.finished plan",
      "review[0] workflow.step.started ask", "review[0] workflow.step.waiting ask", "review[0] workflow.checkpointed"]);
    expect(events.filter((event) => event.kind === "workflow.step.waiting" && event.nodeId === "review").map((event) => event.metadata)).toEqual([{ langgraphTask: { id: "T1", step: 0 } }]);
    const [row] = savedOf(output)!.runs;
    expect(row).toMatchObject({ ns: ["review[0]"], status: "waiting", steps: [{ nodeId: "plan", status: "succeeded", superstep: 0 }, { nodeId: "ask", status: "waiting", superstep: 0 }] });
    const checkpointed = nestedOf(events).find((item) => item.event.kind === "workflow.checkpointed")!.event;
    expect(checkpointed).toMatchObject({ checkpointId: `${row!.runId as string}@pause`, completedNodeIds: ["plan"] });
    expect(row!.pauseCheckpointId).toBe(checkpointed.checkpointId);
  });

  it("T5 a resume starts the child under the resumed run's id (same hash) and says which checkpoint it resumes", async () => {
    const first = await run(pausing, { extra: { interruptFrame } });
    const before = savedOf(first.output)!.runs[0]!;
    const from = { checkpoint: first.output.checkpoints.at(-1)!, previousSteps: first.output.steps, previousCheckpoints: first.output.checkpoints, sessionId: "t" } as OmegaWorkflowResumeOptions;
    const events: AgentWorkflowStreamEvent[] = [];
    const resumed = await first.app.resumeWorkflow(first.body.workflow, { taskFrames: [
      start([], "T1", "review"), start(["review:T1"], "T3", "ask"), result(["review:T1"], "T3", "ask", "succeeded"), result([], "T1", "review", "succeeded")] } as never,
      { ...from, onEvent: (event: AgentWorkflowStreamEvent) => { events.push(event); } } as never);
    expect(resumed.status).toBe("succeeded");
    const begun = nestedOf(events).find((item) => item.event.kind === "workflow.started")!;
    // The child id is keyed by the run that emits it: same hash, the resumed run's prefix (#9266).
    const rekey = (id: unknown) => `${(begun.event.workflowRunId as string).split(":lg:")[0]}:lg:${(id as string).split(":lg:")[1]!.replace("@pause", "")}`;
    expect(begun.event.workflowRunId).toBe(rekey(before.runId));
    expect(begun.event.resumedFromCheckpointId).toBe(`${begun.event.workflowRunId as string}@pause`);
    expect(begun.ns).toEqual(["review[0]"]);
    const [row] = savedOf(resumed)!.runs;
    expect(row).toMatchObject({ runId: begun.event.workflowRunId, status: "succeeded" });
    expect((row!.steps as { nodeId: string }[]).map((step) => step.nodeId)).toEqual(["plan", "ask", "ask"]);
    expect(Object.hasOwn(row!, "pauseCheckpointId")).toBe(false);
  });
});

describe("failure and cancel", () => {
  const open = [start([], "T1", "review"), start(["review:T1"], "T2", "plan"), start(["review:T1"], "T3", "ask")];

  it("T6 a cancelled run closes every open child run: its open nodes failed as cancelled, then the run failed", async () => {
    const { events, output } = await run(open, { extra: { cancel: true } });
    expect(output.status).toBe("failed");
    const tail = nestedOf(events).slice(-3).map((item) => [item.event.kind, item.event.nodeId ?? null, item.event.error ?? null]);
    expect(tail).toEqual([["workflow.step.failed", "plan", "The run was cancelled."], ["workflow.step.failed", "ask", "The run was cancelled."], ["workflow.failed", null, "The run was cancelled."]]);
    expect(savedOf(output)!.runs[0]).toMatchObject({ status: "cancelled" });
  });

  it("an error closes them as failed with the run's message on the content lane only", async () => {
    const lane = await run(open, { extra: { fail: true } });
    expect(nestedOf(lane.events).at(-1)!.event).toMatchObject({ kind: "workflow.failed", error: "ValueError: the agent refused" });
    expect(savedOf(lane.output)!.runs[0]).toMatchObject({ status: "failed" });
    const off = await run(open, { extra: { fail: true }, lane: false });
    expect(nestedOf(off.events).at(-1)!.event).toMatchObject({ kind: "workflow.failed", error: "The node failed." });
    expect(JSON.stringify(studioEvents(off.events))).not.toContain("the agent refused");
  });

  it("a failed task carries its bounded error on the content lane only", async () => {
    const frames = [start([], "T1", "review"), start(["review:T1"], "T2", "plan"), result(["review:T1"], "T2", "plan", "failed", 0, { error: "boom: secret" }),
      result([], "T1", "review", "failed", 0, { error: "boom: secret" })];
    const lane = await run(frames);
    expect(nestedOf(lane.events).find((item) => item.event.kind === "workflow.step.failed")!.event.error).toBe("boom: secret");
    expect(lane.events.find((event) => event.kind === "workflow.step.failed" && event.nodeId === "review")!.step!.error).toBe("boom: secret");
    const off = await run(frames, { lane: false });
    expect(JSON.stringify(studioEvents(off.events))).not.toContain("secret");
    expect(nestedOf(off.events).find((item) => item.event.kind === "workflow.step.failed")!.event.error).toBe("The node failed.");
  });
});

describe("root nodes", () => {
  it("T7 a root node that wrote nothing gets a marked step.finished; one that wrote gets none beyond its updates", async () => {
    const { events } = await run([start([], "T1", "plan"), result([], "T1", "plan", "succeeded", 0, { wrote: false }),
      start([], "T2", "other"), result([], "T2", "other", "succeeded", 0, { wrote: true })]);
    const finished = events.filter((event) => event.kind === "workflow.step.finished" && event.nodeId !== "agent");
    expect(finished.map((event) => [event.nodeId, event.metadata])).toEqual([["plan", { langgraphNative: true, langgraphTask: { id: "T1", step: 0 } }]]);
    expect(events.filter((event) => event.kind === "workflow.step.started").map((event) => event.nodeId)).toEqual(["agent", "plan", "other"]);
  });
});

describe("the caps", () => {
  it("T8 more than 64 runs or 200 steps sets truncated and keeps the shallowest rows", async () => {
    const many: Raw[] = [];
    for (let k = 0; k < 65; k += 1) many.push(start([], `S${k}`, "review", 0, k));
    const runs = await run(many);
    const saved = savedOf(runs.output)!;
    expect(saved.truncated).toBe(true);
    expect(saved.runs).toHaveLength(64);
    const steps: Raw[] = [start([], "T1", "review"), start(["review:T1"], "T2", "draft"), start(["review:T1", "draft:T2"], "T3", "plan")];
    for (let n = 0; n < 201; n += 1) steps.push(result(["review:T1", "draft:T2"], `P${n}`, "plan", "succeeded", n));
    const deep = savedOf((await run(steps)).output)!;
    expect(deep.truncated).toBe(true);
    expect(deep.runs.map((row) => row.ns)).toEqual([["review[0]"]]);
    const exact = savedOf((await run(many.slice(0, 64))).output)!;
    expect(exact.truncated).toBe(false);
    expect(exact.runs).toHaveLength(64);
  });
});

describe("without the capability", () => {
  const silent = { id: "silent", framework: "langgraph", state: "native", interrupts: true, graph: GRAPH };
  it("T9 an entry that does not describe taskStatus is never asked and a stray task frame changes no event", async () => {
    const { started, dataRoot } = await boot([ENTRY, silent]);
    const withFrames = await run([start([], "T1", "review"), start(["review:T1"], "T2", "plan"), result([], "T1", "review", "succeeded")], { entry: "silent", app: appOf(started, "silent") });
    const without = await run([], { entry: "silent", app: appOf(started, "silent"), session: "u" });
    const shape = (events: readonly AgentWorkflowStreamEvent[]) => events.map((event) => [event.kind, event.nodeId ?? null]);
    expect(shape(withFrames.events)).toEqual(shape(without.events));
    expect(savedOf(withFrames.output)).toBeUndefined();
    const file = path.join(dataRoot, "process", "task-status.json");
    expect(existsSync(file) ? readFileSync(file, "utf8") : "").toBe("");
    await run([], { app: appOf(started, "graph"), session: "v" });
    expect(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([{ entryId: "graph", taskStatus: true }]);
  });

  it("an entry that is not LangGraph is never asked either, and a replay of a capable entry is asked", async () => {
    const { started, dataRoot } = await boot([{ ...ENTRY, checkpointReplay: "idle-root-sdk-v1" }]);
    const { app, body } = appOf(started);
    const first = await app.runWorkflow(body.workflow, "go", { sessionId: "r" });
    const checkpoint = first.checkpoints.find((item) => item.phase === "after_superstep")!;
    const from = { checkpoint, previousSteps: first.steps, previousCheckpoints: first.checkpoints, sessionId: "r" } as OmegaWorkflowResumeOptions;
    const replayed = await app.resumeWorkflow(body.workflow, null as never, from);
    expect(replayed.status, JSON.stringify(replayed.output)).toBe("succeeded");
    const bodies = readFileSync(path.join(dataRoot, "process", "replay.json"), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { body: Raw }).body);
    expect(bodies.map((item) => item.taskStatus)).toEqual([true]);
  });
});

describe("task error text is scrubbed of hidden values before it is emitted or saved", () => {
  const SECRET = `sk-live-${"Z9".repeat(150)}`; // 308 characters: longer than the 240-character cut
  const failing = (error: string) => [start([], "T1", "review"), start(["review:T1"], "T2", "plan"), result(["review:T1"], "T2", "plan", "failed", 0, { error }),
    result([], "T1", "review", "failed", 0, { error })];
  // What the status adds: its events and root step results, and its saved tree (never the run's own input, which carries the test frames).
  const everything = (run1: Awaited<ReturnType<typeof run>>) => JSON.stringify([studioEvents(run1.events), savedOf(run1.output)]);
  const secretApp = async () => appOf((await boot([ENTRY], { SEEDED_SECRET: SECRET })).started);

  it("R8977-SCRUB: a secret in the exception message is absent from events and saved state; the rest of the message survives", async () => {
    const result1 = await run(failing(`ValueError: bad token ${SECRET.slice(0, 40)}`), { app: await secretApp() });
    expect(everything(result1)).not.toContain("sk-live");
    const result2 = await run(failing(`ValueError: ${SECRET}`.slice(0, 240)), { app: await secretApp() });
    expect(everything(result2)).not.toContain("sk-live");
    const whole = await run(failing("ValueError: bad token SHORTSECRET9 end"), { app: await (async () => appOf((await boot([ENTRY], { SEEDED_SECRET: "SHORTSECRET9" })).started))() });
    expect(nestedOf(whole.events).find((item) => item.event.kind === "workflow.step.failed")!.event.error).toBe("ValueError: bad token [hidden] end");
  });

  it("R8977-STRADDLE: a secret longer than the 240-character cut that straddles it leaves neither the secret nor a visible prefix", async () => {
    const filler = "x".repeat(200);
    const straddling = `${filler}${SECRET}`.slice(0, 240); // 40 characters of the secret are visible at the cut
    const result1 = await run(failing(straddling), { app: await secretApp() });
    const text = everything(result1);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("sk-l");
    expect(text).toContain("x".repeat(100));
  });

  it("R8977-METADATA-LANE: the metadata-only lane carries no error text at all", async () => {
    const result1 = await run(failing(`ValueError: ${SECRET.slice(0, 60)}`), { app: await secretApp(), lane: false });
    expect(everything(result1)).not.toContain("sk-l");
    expect(everything(result1)).not.toContain("ValueError");
  });

  it("R8977-OLD-ROW: a subgraphStatus saved before the fix is re-read through the known fields only, so a secret in it is not saved again", async () => {
    const app = await secretApp();
    const pausing = [start([], "T1", "review"), start(["review:T1"], "T2", "plan"), result(["review:T1"], "T2", "plan", "succeeded"),
      start(["review:T1"], "T3", "ask"), result(["review:T1"], "T3", "ask", "waiting"), result([], "T1", "review", "waiting")];
    const first = await run(pausing, { app, extra: { interruptFrame: { pause: "interrupt", value: [{ id: "i-1", value: { q: 1 } }] } } });
    const checkpoint = structuredClone(first.output.checkpoints.at(-1)!) as { state: { bridge: { subgraphStatus: { runs: Record<string, unknown>[] } } } };
    const old = checkpoint.state.bridge.subgraphStatus.runs[0]!;
    old.error = `old ${SECRET}`;
    (old.steps as Record<string, unknown>[])[0]!.error = `old ${SECRET}`;
    const from = { checkpoint, previousSteps: first.output.steps, previousCheckpoints: first.output.checkpoints, sessionId: "t" } as unknown as OmegaWorkflowResumeOptions;
    const resumed = await first.app.resumeWorkflow(first.body.workflow, { taskFrames: [start([], "T1", "review"), start(["review:T1"], "T3", "ask"),
      result(["review:T1"], "T3", "ask", "succeeded"), result([], "T1", "review", "succeeded")] } as never, from as never);
    expect(JSON.stringify(savedOf(resumed))).not.toContain("sk-live");
  });
});
