// The R6 fixture (src/__fixtures__/subgraph-status-r6.json): one recorded run of a real Python LangGraph SDK graph, a Send
// fan-out of three instances (finishing in reverse of their Send index) over a nested subgraph, one instance pausing, and
// the resume. The recording is subgraph-status.live.test.ts with OMEGA_WRITE_SUBGRAPH_FIXTURE=1; omega-studio's UI tests read
// the same file. Here the recorded PROCESS frames are replayed through the host (test process, no Python) and the events
// and saved trees must equal what the real run produced.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowStreamEvent, JsonObject, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import { BridgeThreadStore } from "./thread-state.js";

const FAKE = fileURLToPath(new URL("../test/fake-bridge.mjs", import.meta.url));
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("./__fixtures__/subgraph-status-r6.json", import.meta.url)), "utf8")) as {
  schema: string; graph: JsonObject;
  turns: { label: string; frames: Array<Record<string, unknown> & { kind: "task"; id: string; ns: string[] }>; events: AgentWorkflowStreamEvent[]; saved: { runs: { ns: string[]; status: string; runId: string }[] } }[];
};
const interruptFrame = { pause: "interrupt", value: [{ id: "i-1", value: { question: "Ship instance 1?" } }] };
const sse = (kind: string, value: unknown) => `event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`;
const roots: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function replayBoth() {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-r6-"));
  roots.push(root);
  const entry = { id: "graph", framework: "langgraph", state: "native", interrupts: true, pauseMarker: "marked-pause-v1", taskStatus: "task-status-v1", graph: fixture.graph };
  const started: BridgeStart = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, FAKE, "--mode", "serve", "--entries", JSON.stringify([entry])], cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega", "bridge"), timeoutMs: 20_000, output: () => undefined, environment: { PATH: process.env.PATH ?? "/usr/bin" }
  });
  if (!started.ok) throw new Error("the bridge did not start");
  stops.push(() => started.process.stop());
  const body = bridgeEntryKind.load(started.values[0]!);
  const [turn1, turn2] = fixture.turns;
  const first: AgentWorkflowStreamEvent[] = [];
  const paused = await body.fixture.app.runWorkflow(body.workflow, { taskFrames: turn1!.frames, interruptFrame } as never,
    { sessionId: "t", onEvent: (event: AgentWorkflowStreamEvent) => { first.push(event); } } as never);
  const second: AgentWorkflowStreamEvent[] = [];
  const from = { checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints, sessionId: "t" } as OmegaWorkflowResumeOptions;
  const done = await body.fixture.app.resumeWorkflow(body.workflow, { taskFrames: turn2!.frames } as never,
    { ...from, onEvent: (event: AgentWorkflowStreamEvent) => { second.push(event); } } as never);
  return { first, second, paused, done };
}

// What a task frame produced: the nested events and the starts of root steps, with per-run ids and times removed.
const produced = (events: readonly AgentWorkflowStreamEvent[]) => events
  .filter((event) => (event.kind as string) === "studio.subgraph" || (event.kind === "workflow.step.started" && event.metadata?.langgraphTask !== undefined))
  .map((event) => JSON.parse(JSON.stringify({ kind: event.kind, nodeId: event.nodeId, metadata: event.metadata }).replace(/[0-9a-f]{8}-[0-9a-f-]{27}(?=:lg:)/g, "RUN")
    .replace(/"parentWorkflowRunId":"[0-9a-f-]{36}"/g, "\"parentWorkflowRunId\":\"RUN\"").replace(/"resumedFromCheckpointId":"[0-9a-f]{8}-[0-9a-f-]{27}"/g, "\"resumedFromCheckpointId\":\"CKPT\"").replace(/,?"timestamp":"[^"]*"/g, "")) as unknown);

describe("the recorded R6 run", () => {
  it("is the fixture omega-studio reads: schema, a real graph description and two turns", () => {
    expect(fixture.schema).toBe("omega-subgraph-status-fixture/1");
    expect(fixture.turns.map((turn) => turn.label.split(":")[0])).toEqual(["run", "resume"]);
    const starts = fixture.turns[0]!.frames.filter((frame) => frame.phase === "start" && (frame.ns as string[]).length === 0 && frame.name === "review");
    expect(starts.map((frame) => frame.index)).toEqual([0, 1, 2]);
    // The reverse-finish case: instance 2's task result comes before instance 1's, and instance 1's before instance 0's.
    const order = fixture.turns[0]!.frames.filter((frame) => frame.phase === "result" && (frame.ns as string[]).length === 0 && frame.name === "review").map((frame) => frame.id);
    expect(order).toEqual([starts[2]!.id, starts[1]!.id, starts[0]!.id]);
  });

  it("replaying the recorded frames gives the recorded events and saved trees, in the same namespaces", async () => {
    const { first, second, paused, done } = await replayBoth();
    expect(produced(first)).toEqual(produced(fixture.turns[0]!.events));
    expect(produced(second)).toEqual(produced(fixture.turns[1]!.events));
    const saved = (output: { checkpoints: readonly { state: { bridge?: unknown } }[] }) => (output.checkpoints.at(-1)!.state.bridge as { subgraphStatus: unknown }).subgraphStatus;
    const normal = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f-]{27}(?=:lg:)/g, "RUN")) as unknown;
    expect(normal(saved(paused))).toEqual(normal(fixture.turns[0]!.saved));
    expect(normal(saved(done))).toEqual(normal(fixture.turns[1]!.saved));
  });

  it("the fan-out reads as three rows review[0..2] in the UI's live-subgraph fold and none is cleared by a sibling", async () => {
    const { first } = await replayBoth();
    let rows: string[] = [];
    for (const event of first) {
      if ((event.kind as string) === "workflow.step.started" && event.nodeId !== undefined && event.nodeId !== "agent") {
        rows = rows.filter((ns) => !(ns === event.nodeId || ns.startsWith(`${event.nodeId}[`)));
      } else if ((event.kind as string) === "studio.subgraph") {
        const { ns, event: inner } = event.metadata as { ns: string[]; event: { kind: string } };
        if (inner.kind === "workflow.started" && ns.length === 1 && !rows.includes(ns[0]!)) rows.push(ns[0]!);
      }
    }
    expect(rows.sort()).toEqual(["review[0]", "review[1]", "review[2]"]);
  });

  it("after the resume the paused instance keeps its hash under the resumed run's id and says which pause it resumes", async () => {
    const { paused, second } = await replayBoth();
    const before = (paused.checkpoints.at(-1)!.state.bridge as { subgraphStatus: { runs: { ns: string[]; runId: string; pauseCheckpointId?: string; status: string }[] } }).subgraphStatus.runs;
    const waiting = before.filter((row) => row.status === "waiting");
    expect(waiting.map((row) => row.ns)).toEqual([["review[1]"]]);
    const begun = second.filter((event) => (event.kind as string) === "studio.subgraph")
      .map((event) => event.metadata as { ns: string[]; event: { kind: string; workflowRunId: string; resumedFromCheckpointId?: string } })
      .filter((item) => item.event.kind === "workflow.started" && item.ns.length === 1);
    expect(begun.map((item) => item.ns[0])).toEqual(["review[0]", "review[1]", "review[2]"]);
    const resumed = begun.find((item) => item.ns[0] === "review[1]")!;
    const rekeyed = (id: string) => `${resumed.event.workflowRunId.split(":lg:")[0]}:lg:${id.split(":lg:")[1]!}`;
    expect(resumed.event).toMatchObject({ workflowRunId: rekeyed(waiting[0]!.runId), resumedFromCheckpointId: rekeyed(waiting[0]!.pauseCheckpointId!) });
    // Every restarted call names its pause: the waiting one its own, the cached ones the resumed checkpoint (R6-B).
    expect(begun.filter((item) => item.event.resumedFromCheckpointId !== undefined)).toHaveLength(3);
  });
  // R6 finding (#9266): the resumed run has its own id; every child id it emits or saves is keyed by THAT run.
  const rootRunId = (events: readonly AgentWorkflowStreamEvent[]) => (events.find((event) => event.kind === "workflow.started" && event.metadata?.bridgeEntry !== undefined) as { workflowRunId: string }).workflowRunId;
  const savedRuns = (output: { checkpoints: readonly { state: { bridge?: unknown } }[] }) =>
    (output.checkpoints.at(-1)!.state.bridge as { subgraphStatus: { runs: { ns: string[]; runId: string; pauseCheckpointId?: string }[] } }).subgraphStatus.runs;

  it("R6-A after the resume every emitted and saved child id starts with the resumed run's id", async () => {
    const { first, second, paused, done } = await replayBoth();
    const originId = rootRunId(first), resumedId = rootRunId(second);
    expect(resumedId).not.toBe(originId);
    const emitted = second.filter((event) => (event.kind as string) === "studio.subgraph")
      .map((event) => (event.metadata as { event: { workflowRunId: string; parentWorkflowRunId?: string } }).event);
    expect(emitted.length).toBeGreaterThan(0);
    for (const event of emitted) expect(event.workflowRunId.startsWith(`${resumedId}:lg:`) || event.workflowRunId === resumedId).toBe(true);
    const rows = savedRuns(done);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.runId.startsWith(`${resumedId}:lg:`)).toBe(true);
      if (row.pauseCheckpointId !== undefined) expect(row.pauseCheckpointId.startsWith(`${resumedId}:lg:`)).toBe(true);
    }
    expect(JSON.stringify(rows)).not.toContain(originId);
    // The same children, only re-keyed: the namespaces and hashes are unchanged.
    expect(rows.map((row) => row.ns)).toEqual(savedRuns(paused).map((row) => row.ns));
    expect(rows.map((row) => row.runId.split(":lg:")[1])).toEqual(savedRuns(paused).map((row) => row.runId.split(":lg:")[1]));
  });

  it("B118 native replay keeps the recorded fan-out namespaces with new task and runtime ids", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bridge-r6-replay-"));
    roots.push(root);
    const entry = { id: "graph", framework: "langgraph", state: "native", interrupts: true,
      checkpointReplay: "idle-root-sdk-v1", pauseMarker: "marked-pause-v1", taskStatus: "task-status-v1", graph: fixture.graph };
    const turn = fixture.turns[0]!;
    const client = new BridgeClient({ port: 1, token: "fixture-token" }, async (url, init) => {
      expect(new URL(url).pathname).toBe("/omega-bridge/v1/threads/t/replay");
      expect(JSON.parse(String(init.body))).toMatchObject({ checkpointId: "sdk-1", taskStatus: true });
      const frames = turn.frames.map(frame => sse("task", { ...frame, id: `replay-${frame.id}`,
        ns: frame.ns.map(segment => segment.replace(":", ":replay-")) }));
      return new Response(frames.join("") + sse("interrupt", interruptFrame), { headers: { "content-type": "text/event-stream" } });
    });
    const { fixture: { app }, workflow } = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client,
      threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" });
    const checkpoint = { id: "studio-cp", phase: "after_superstep" as const, superstep: 0, createdAt: new Date(0).toISOString(),
      completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["fan"], state: { bridge: {
        state: "native", entryId: "graph", sdkCheckpoint: { threadId: "t", checkpointNs: "", checkpointId: "sdk-1" }
      } } };
    const events: AgentWorkflowStreamEvent[] = [];
    const replay = await app.resumeWorkflow(workflow, null, { checkpoint, previousSteps: [], previousCheckpoints: [checkpoint],
      sessionId: "t", onEvent: (event) => { events.push(event); } });
    expect(replay.status).toBe("waiting");
    const starts = (stream: readonly AgentWorkflowStreamEvent[]) => stream.filter(event => (event.kind as string) === "studio.subgraph")
      .map(event => event.metadata as { ns: string[]; event: { kind: string; workflowRunId: string }; langgraph: { taskId: string } })
      .filter(({ event }) => event.kind === "workflow.started");
    const before = starts(turn.events);
    const after = starts(events);
    expect(before).toHaveLength(6);
    expect(after.map(item => item.ns)).toEqual(before.map(item => item.ns));
    expect(after.map(item => item.langgraph.taskId)).toEqual(before.map(item => `replay-${item.langgraph.taskId}`));
    expect(rootRunId(events)).not.toBe(rootRunId(turn.events));
    expect(savedRuns(replay).map(row => row.ns)).toEqual(turn.saved.runs.map(row => row.ns));
  });

  it("R6-B calls LangGraph restarts on the resume start with resumedFromCheckpointId and a step.started, live", async () => {
    const { second, paused } = await replayBoth();
    const nested = second.filter((event) => (event.kind as string) === "studio.subgraph")
      .map((event) => event.metadata as { ns: string[]; event: { kind: string; resumedFromCheckpointId?: string; nodeId?: string } });
    const started = nested.filter((item) => item.event.kind === "workflow.started" && item.ns.length === 1);
    expect(started.map((item) => item.ns[0])).toEqual(["review[0]", "review[1]", "review[2]"]);
    for (const item of started) expect(typeof item.event.resumedFromCheckpointId).toBe("string");
    expect(started[0]!.event.resumedFromCheckpointId).toBe(paused.checkpoints.at(-1)!.id);
    for (const ns of ["review[0]", "review[2]"]) {
      const kinds = nested.filter((item) => item.ns.length === 1 && item.ns[0] === ns).map((item) => item.event.kind);
      expect(kinds.slice(0, 2)).toEqual(["workflow.started", "workflow.step.started"]);
      expect(kinds).toContain("workflow.step.finished");
    }
  });
});
