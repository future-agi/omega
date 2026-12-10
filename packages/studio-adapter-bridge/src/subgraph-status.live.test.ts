// Live subgraph status through the installed native Python child and the real SDK, no model/network service. Cloud-only
// integration: LANGGRAPH_STATELESS_VENV names the prepared LangGraph venv; absence is NOT_RUN, never a skipped pass.
// It also records the R6 fixture (src/__fixtures__/subgraph-status-r6.json) when OMEGA_WRITE_SUBGRAPH_FIXTURE=1: one real
// run of a Send fan-out (three instances, finishing in reverse of their Send index) over a nested subgraph with a pause
// in one instance, then its resume. subgraph-status-fixture.test.ts replays the recorded process frames deterministically.
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentWorkflowStreamEvent, JsonObject, OmegaWorkflowResumeOptions } from "@omega/core";
import { afterEach, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import type { BridgeFrame } from "./protocol.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LAUNCHER = path.join(ROOT, "packages/studio-adapter-bridge/dist/runtimes.js");
const FIXTURE = fileURLToPath(new URL("./__fixtures__/subgraph-status-r6.json", import.meta.url));
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) { child.process.stop(); await child.process.exited; }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

export const COMPOSITE_SOURCE = `import asyncio
import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import Send, interrupt

class Item(TypedDict):
    n: int
    log: Annotated[list[str], operator.add]

class State(TypedDict):
    n: Annotated[int, lambda left, right: max(left, right)]
    log: Annotated[list[str], operator.add]

def check(state):
    return {"log": ["check"]}

inner = StateGraph(Item)
inner.add_node("check", check)
inner.add_edge(START, "check")
inner.add_edge("check", END)

async def slow(state):
    await asyncio.sleep(0.9 - 0.3 * state["n"])
    return {"log": ["slow"]}

def gate(state):
    if state["n"] == 1:
        interrupt({"question": "Ship instance 1?"})
    return {"log": ["gate"]}

review = StateGraph(Item)
review.add_node("slow", slow)
review.add_node("deep", inner.compile())
review.add_node("gate", gate)
review.add_edge(START, "slow")
review.add_edge("slow", "deep")
review.add_edge("deep", "gate")
review.add_edge("gate", END)

def fan(state):
    return {"log": ["fan"]}

root = StateGraph(State)
root.add_node("fan", fan)
root.add_node("review", review.compile())
root.add_edge(START, "fan")
root.add_conditional_edges("fan", lambda state: [Send("review", {"n": n, "log": []}) for n in range(3)], ["review"])
root.add_edge("review", END)
agent = root.compile()
`;

it("a real Send fan-out over a nested subgraph with a pause: stable namespaces, a saved tree, a resume", async () => {
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "cloud prerequisite LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv; absence is NOT_RUN, never a skipped pass").toBe(true);
  const prepared = path.resolve(raw!);
  expect(existsSync(path.join(prepared, "bin/python"))).toBe(true);
  expect(existsSync(LAUNCHER), "installed bridge launcher exists").toBe(true);
  const scratch = path.join(ROOT, ".omega/subgraph-status");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "live-")); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), COMPOSITE_SOURCE);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs: { chosen: "./selected.py:agent" } }));
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER], cwd: root, env: [] },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 30_000, environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error("native child did not start");
  children.push(started);
  expect(started.values[0]!.entry.taskStatus).toBe("task-status-v1");
  const body = bridgeEntryKind.load(started.values[0]!);

  // Tee the process frames the host reads.
  const taskFrames: BridgeFrame[] = [];
  const original = BridgeClient.prototype.run;
  BridgeClient.prototype.run = async function* (this: BridgeClient, request, signal) {
    for await (const frame of original.call(this, request, signal)) { if (frame.kind === "task") taskFrames.push(frame); yield frame; }
  };
  try {
    const first: AgentWorkflowStreamEvent[] = [];
    const paused = await body.fixture.app.runWorkflow(body.workflow, { n: 0, log: [] } as never, { sessionId: "t", onEvent: (event: AgentWorkflowStreamEvent) => { first.push(event); } } as never);
    expect(paused.status).toBe("waiting");
    const firstFrames = taskFrames.splice(0);
    const second: AgentWorkflowStreamEvent[] = [];
    const answer = JSON.parse(JSON.stringify(paused.checkpoints.at(-1)!.state.bridge)) as JsonObject;
    const pause = answer.pause as { interrupts: { id: string }[] };
    const from = { checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints, sessionId: "t" } as OmegaWorkflowResumeOptions;
    const done = await body.fixture.app.resumeWorkflow(body.workflow, { __omega_command__: { resume_map: { [pause.interrupts[0]!.id]: "ship" } } } as never,
      { ...from, onEvent: (event: AgentWorkflowStreamEvent) => { second.push(event); } } as never);
    expect(done.status, JSON.stringify(done.output)).toBe("succeeded");
    const secondFrames = taskFrames.splice(0);

    // The Send index decides the namespace, not the order the instances finish in.
    const rootStarts = firstFrames.filter((frame) => frame.kind === "task" && frame.phase === "start" && frame.ns.length === 0 && frame.name === "review");
    expect(rootStarts.map((frame) => frame.kind === "task" && frame.phase === "start" ? frame.index : -1)).toEqual([0, 1, 2]);
    const finishOrder = firstFrames.filter((frame) => frame.kind === "task" && frame.phase === "result" && frame.ns.length === 0 && frame.name === "review").map((frame) => frame.kind === "task" ? frame.id : "");
    expect(finishOrder.length).toBeGreaterThan(0);
    const subgraphs = (events: AgentWorkflowStreamEvent[]) => events.filter((event) => (event.kind as string) === "studio.subgraph")
      .map((event) => event.metadata as { ns: string[]; event: { kind: string; workflowRunId: string } });
    expect(subgraphs(first).filter((item) => item.event.kind === "workflow.started" && item.ns.length === 1).map((item) => item.ns[0])).toEqual(["review[0]", "review[1]", "review[2]"]);
    expect(subgraphs(first).some((item) => item.ns.join("/") === "review[1]/deep[0]")).toBe(true);
    const savedFirst = (paused.checkpoints.at(-1)!.state.bridge as { subgraphStatus: { runs: { ns: string[]; status: string }[] } }).subgraphStatus;
    expect(savedFirst.runs.find((row) => row.ns.join() === "review[1]")!.status).toBe("waiting");
    // After the resume the same namespaces carry the same rows.
    const savedSecond = (done.checkpoints.at(-1)!.state.bridge as { subgraphStatus: { runs: { ns: string[]; status: string; runId: string }[] } }).subgraphStatus;
    expect(savedSecond.runs.filter((row) => row.ns.length === 1).map((row) => row.ns[0])).toEqual(["review[0]", "review[1]", "review[2]"]);
    expect(savedSecond.runs.every((row) => row.status === "succeeded")).toBe(true);
    const resumedStart = subgraphs(second).find((item) => item.event.kind === "workflow.started" && item.ns.join() === "review[1]")!;
    // R6-A: the resumed run has its own id and every child id of it is keyed by that run, same hash as before.
    const rootId = (events: AgentWorkflowStreamEvent[]) => (events.find((event) => event.kind === "workflow.started" && event.metadata?.bridgeEntry !== undefined) as unknown as { workflowRunId: string }).workflowRunId;
    const hashOf = (id: string) => id.split(":lg:")[1];
    const before = savedFirst.runs.find((row) => row.ns.join() === "review[1]") as unknown as { runId: string; pauseCheckpointId: string };
    expect(rootId(second)).not.toBe(rootId(first));
    expect(resumedStart.event.workflowRunId).toBe(`${rootId(second)}:lg:${hashOf(before.runId)}`);
    for (const row of savedSecond.runs) expect(row.runId.startsWith(`${rootId(second)}:lg:`)).toBe(true);
    expect(JSON.stringify(savedSecond)).not.toContain(rootId(first));
    // R6-B: every call LangGraph restarted says which checkpoint it resumes and shows its step running.
    const begun = subgraphs(second).filter((item) => item.event.kind === "workflow.started" && item.ns.length === 1);
    expect(begun).toHaveLength(3);
    for (const item of begun) expect(typeof (item.event as { resumedFromCheckpointId?: string }).resumedFromCheckpointId).toBe("string");
    for (const item of begun) {
      const mine = subgraphs(second).filter((other) => other.ns[0] === item.ns[0] && other.ns.length === 1).map((other) => other.event.kind);
      expect(mine).toContain("workflow.step.started");
    }

    if (process.env.OMEGA_WRITE_SUBGRAPH_FIXTURE === "1") {
      const entry = started.values[0]!.entry;
      // The events the status adds or orders against: the run's lifecycle, its steps and the nested events (no checkpoint bodies).
      const lean = (events: AgentWorkflowStreamEvent[]) => events.filter((event) => ["workflow.started", "workflow.waiting", "workflow.finished", "workflow.failed",
        "studio.subgraph"].includes(event.kind as string) || (event.kind as string).startsWith("workflow.step."))
        .map((event) => ({ ...event, ...(event.step === undefined ? {} : { step: { ...event.step, input: null } }) }));
      writeFileSync(FIXTURE, JSON.stringify({
        schema: "omega-subgraph-status-fixture/1",
        evidence: "recorded: real Python LangGraph SDK, installed bridge child, host mapping; no model, no network",
        graph: entry.graph, source: COMPOSITE_SOURCE,
        turns: [
          { label: "run: three Send instances finishing in reverse, instance 1 pauses", frames: firstFrames, events: lean(first), saved: savedFirst },
          { label: "resume: instance 1 answered", frames: secondFrames, events: lean(second), saved: savedSecond }
        ]
      }, null, 1) + "\n");
    }
  } finally {
    BridgeClient.prototype.run = original;
  }
}, 120_000);
