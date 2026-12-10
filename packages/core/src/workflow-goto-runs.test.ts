// `state.gotoRuns`: nodes the first resumed step runs as extra tasks (a thread command's goto targets). Such a node keeps the trigger it
// would run on, and the nodes its taken edges lead to run again, also when they already ran (LangGraph's Command goto). A checkpoint
// without the field schedules exactly as before. Deterministic nodes only; no model, no network.
import { describe, expect, it } from "vitest";
import { decisionStep, defineWorkflow, inputStep, outputStep, waitStep } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";

// input -> pre, input -> d; pre -> ask (waits) -> b, c; b, c and d join into post.
const workflow = defineWorkflow({
  id: "goto-runs", name: "goto runs",
  steps: [inputStep("input"), decisionStep("pre"), decisionStep("d"), waitStep("ask", { resumeKey: "ask" }), decisionStep("b"), decisionStep("c"), outputStep("post")],
  edges: [
    { id: "i-pre", source: "input", target: "pre" }, { id: "i-d", source: "input", target: "d" }, { id: "pre-ask", source: "pre", target: "ask" },
    { id: "ask-b", source: "ask", target: "b" }, { id: "ask-c", source: "ask", target: "c" },
    { id: "b-post", source: "b", target: "post" }, { id: "c-post", source: "c", target: "post" }, { id: "d-post", source: "d", target: "post" }
  ]
}).workflow;

const OMIT = Symbol("no gotoRuns field");
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const runner = () => new AgentWorkflowRunner({ runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }) });

async function waitingAtAsk(): Promise<{ readonly waiting: AgentWorkflowRunOutput; readonly before: AgentWorkflowCheckpoint }> {
  const waiting = await runner().run(workflow, { input: { question: "go?" } });
  expect(waiting.status).toBe("waiting");
  const before = waiting.checkpoints.find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.nextNodeIds.join() === "ask")!;
  expect(before, "the checkpoint before ask").toBeDefined();
  return { waiting, before: copy(before) };
}

/** The checkpoint a goto makes: the one before ask, with the extra nodes next and, when asked, `state.gotoRuns`. */
function withGoto(before: AgentWorkflowCheckpoint, targets: readonly string[], gotoRuns: unknown = targets): AgentWorkflowCheckpoint {
  return { ...before, id: `goto-${targets.join("-")}`, nextNodeIds: ["ask", ...targets], state: { ...before.state, ...(gotoRuns === OMIT ? {} : { gotoRuns: gotoRuns as string[] }) } };
}

async function resumeWith(checkpoint: AgentWorkflowCheckpoint, previous: readonly AgentWorkflowCheckpoint[]): Promise<AgentWorkflowRunOutput> {
  return runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: { ask: "yes" } } }, { checkpoint, previousCheckpoints: [...previous.slice(0, -1), checkpoint] });
}

/** The nodes that succeeded in each step from the step that resumed ask, each step's names sorted. */
function steps(run: AgentWorkflowRunOutput, from = 2): string[][] {
  const bySuperstep = new Map<number, string[]>();
  for (const step of run.steps.filter((item) => item.status === "succeeded" && item.superstep >= from)) bySuperstep.set(step.superstep, [...(bySuperstep.get(step.superstep) ?? []), step.nodeId]);
  return [...bySuperstep.entries()].sort((a, b) => a[0] - b[0]).map(([, names]) => names.sort());
}

describe("a resume with state.gotoRuns", () => {
  it.each<[string, readonly string[], string[][]]>([
    ["no extra node (control)", [], [["ask"], ["b", "c"], ["post"]]],
    ["d, which already ran: it keeps its place and the join runs once", ["d"], [["ask", "d"], ["b", "c"], ["post"]]],
    ["post: it runs beside ask, and again once b and c are in", ["post"], [["ask", "post"], ["b", "c"], ["post"]]],
    ["b: it runs beside ask, and again as ask's successor", ["b"], [["ask", "b"], ["b", "c"], ["post"]]],
    ["d and post", ["d", "post"], [["ask", "d", "post"], ["b", "c"], ["post"]]]
  ])("%s", async (_name, targets, expected) => {
    const { waiting, before } = await waitingAtAsk();
    const run = await resumeWith(withGoto(before, targets), waiting.checkpoints);
    expect(run.status).toBe("succeeded");
    expect(steps(run)).toEqual(expected);
  });

  it("pre: its taken edge runs ask again, which waits again; post does not run", async () => {
    const { waiting, before } = await waitingAtAsk();
    const run = await resumeWith(withGoto(before, ["pre"]), waiting.checkpoints);
    expect(run.status).toBe("waiting");
    expect(steps(run)).toEqual([["ask", "pre"], ["b", "c"]]);
    expect(run.steps.filter((step) => step.nodeId === "ask" && step.status === "waiting").map((step) => step.superstep)).toEqual([3]);
    expect(run.steps.some((step) => step.nodeId === "post")).toBe(false);
    const last = run.checkpoints.at(-1)!;
    expect(last).toMatchObject({ phase: "waiting", nextNodeIds: ["ask"] });
    expect(last.completedNodeIds).not.toContain("ask");
    expect(last.state).not.toHaveProperty("gotoRuns");
  });

  it("answers the waiting ask again when the re-run ask is resumed in turn", async () => {
    const { waiting, before } = await waitingAtAsk();
    const again = await resumeWith(withGoto(before, ["pre"]), waiting.checkpoints);
    const done = await runner().resume(workflow, { input: { question: "go?" }, metadata: { workflowResumes: { ask: "second" } } },
      { checkpoint: copy(again.checkpoints.at(-1)!), previousCheckpoints: again.checkpoints, previousSteps: again.steps });
    expect(done.status).toBe("succeeded");
    expect(done.steps.filter((step) => step.nodeId === "post" && step.status === "succeeded")).toHaveLength(1);
  });

  it("without the field, the extra node uses up its trigger as before: post runs once", async () => {
    const { waiting, before } = await waitingAtAsk();
    const run = await resumeWith(withGoto(before, ["post"], OMIT), waiting.checkpoints);
    expect(run.steps.filter((step) => step.nodeId === "post" && step.status === "succeeded")).toHaveLength(1);
  });

  it("ignores a name the checkpoint does not run next, and refuses a name the workflow does not have and a malformed list", async () => {
    const { waiting, before } = await waitingAtAsk();
    const ignored = await resumeWith({ ...withGoto(before, ["d"], ["b"]) }, waiting.checkpoints);
    expect(steps(ignored)).toEqual([["ask", "d"], ["b", "c"], ["post"]]);
    await expect(resumeWith(withGoto(before, ["d"], ["nowhere", "d"]), waiting.checkpoints)).rejects.toThrow('the workflow has no node "nowhere"');
    await expect(resumeWith(withGoto(before, ["d"], "d"), waiting.checkpoints)).rejects.toThrow("Invalid goto runs checkpoint.");
    await expect(resumeWith(withGoto(before, ["d"], [1]), waiting.checkpoints)).rejects.toThrow("Invalid goto runs checkpoint.");
  });
});
