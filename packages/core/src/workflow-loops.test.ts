// Bounded loops: the sample "draft, review, revise until approved, max 3" (functionModel, deterministic: each reply
// is a function of the request), its stop reasons, pass numbers on steps and events, the counters in checkpoints,
// resume from the middle of a loop, fork plans, nested and self loops, and validation of every loop rule.
import { describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry, EchoModelProvider } from "./models.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject } from "./types.js";
import {
  AgentWorkflowRunner, agentWorkflowStreamEventToJson, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent
} from "./workflow.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { workflowLoopCeiling } from "./workflow-loop-graph.js";
import { APPROVED, BRIEF, loopModels, revisionLoop } from "./workflow-loops.fixture.js";

function sampleApp(approveAt: number | null) {
  const models = loopModels({ approveAt });
  return { ...models, app: createOmega({ providers: [models.writer, models.reviewer] }) };
}

const passesOf = (run: AgentWorkflowRunOutput, nodeId: string) =>
  run.steps.filter((step) => step.nodeId === nodeId).map((step) => step.loopPasses?.map((item) => `${item.edgeId}:${item.pass}/${item.maxPasses}`).join(","));

const content = (run: AgentWorkflowRunOutput, nodeId: string) =>
  run.steps.filter((step) => step.nodeId === nodeId).map((step) => (step.output as JsonObject).content);

describe("the sample: draft, review, revise until approved, max 3", () => {
  it("ends when the reviewer approves at pass 2, and says so", async () => {
    const { app, writer, reviewer } = sampleApp(2);
    const run = await app.runWorkflow(revisionLoop(), BRIEF);
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft", "review", "publish"]);
    expect(passesOf(run, "draft")).toEqual(["revise:1/3", "revise:2/3"]);
    expect(passesOf(run, "review")).toEqual(["revise:1/3", "revise:2/3"]);
    expect(passesOf(run, "publish")).toEqual([undefined]);
    expect(content(run, "review")).toEqual(["REVISE: Draft v1 needs a sharper first line.", APPROVED]);
    expect(run.output).toEqual({ draft: `Draft v2: ${BRIEF}.`, verdict: APPROVED });
    expect([writer.calls, reviewer.calls]).toEqual([2, 2]);
    expect(run.stopReason).toEqual({
      kind: "finished",
      message: 'Finished: loop "revise" exit condition met at pass 2',
      loops: [{
        edgeId: "revise", source: "review", target: "draft", maxPasses: 3, pass: 2, status: "exited",
        exit: { reason: "until_met", pass: 2, superstep: 4 }, message: "exit condition met at pass 2"
      }]
    });
    // Pass 2's writer was given pass 1's feedback: a node's output is its latest pass's.
    expect(run.steps.filter((step) => step.nodeId === "draft")[1]!.input).toEqual({ brief: BRIEF, feedback: "REVISE: Draft v1 needs a sharper first line." });
  });

  it("ends at its ceiling when the reviewer never approves: hit 3 passes, then the fallback edge", async () => {
    const { app, writer } = sampleApp(null);
    const run = await app.runWorkflow(revisionLoop(), BRIEF);
    expect(run.status).toBe("succeeded");
    expect(passesOf(run, "draft")).toEqual(["revise:1/3", "revise:2/3", "revise:3/3"]);
    expect(writer.calls).toBe(3);
    expect(run.output).toEqual({ draft: `Draft v3: ${BRIEF}.`, verdict: "REVISE: Draft v3 needs a sharper first line." });
    expect(run.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');
    expect(run.stopReason?.loops[0]).toMatchObject({ status: "exited", pass: 3, exit: { reason: "max_passes", pass: 3 } });
  });

  it("maxPasses 1 runs the body once and never takes the loop edge", async () => {
    const { app, writer } = sampleApp(null);
    const run = await app.runWorkflow(revisionLoop(1), BRIEF);
    expect(writer.calls).toBe(1);
    expect(run.stopReason?.message).toBe('Finished: loop "revise" hit 1 pass');
  });

  it("stops at a step limit set for the run, keeps every finished step, and records the loop's pass", async () => {
    const { writer, reviewer } = loopModels({ approveAt: null });
    const app = createOmega({ providers: [writer, reviewer] });
    const run = await app.runWorkflow(revisionLoop(), BRIEF, { maxSupersteps: 4 });
    expect(run.status).toBe("failed");
    expect(run.output).toEqual({ error: "Workflow exceeded max supersteps: 4" });
    expect(run.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review", "draft"]);
    expect(run.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 4, message: 'Stopped at the step limit of 4 steps: loop "revise" in pass 2 of 3' });
  });

  it("a graph without loop edges gets a stop reason only when it reaches its step limit", async () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
    const chain: AgentWorkflow = {
      id: "chain", name: "chain", entryNodeIds: ["a"],
      nodes: [{ id: "a", kind: "input" }, { id: "b", kind: "decision" }, { id: "c", kind: "output" }],
      edges: [{ id: "ab", source: "a", target: "b" }, { id: "bc", source: "b", target: "c" }]
    };
    const done = await new AgentWorkflowRunner({ runtime }).run(chain, { input: "x" });
    expect(done.status).toBe("succeeded");
    expect("stopReason" in done).toBe(false);
    const cut = await new AgentWorkflowRunner({ runtime, maxSupersteps: 2 }).run(chain, { input: "x" });
    expect(cut.stopReason).toEqual({ kind: "step_limit", stepLimit: 2, message: "Stopped at the step limit of 2 steps", loops: [] });
  });

  it("puts each step's pass on its events, through the JSON the worker ships them as", async () => {
    const { app } = sampleApp(2);
    const events: AgentWorkflowStreamEvent[] = [];
    await app.runWorkflow(revisionLoop(), BRIEF, { onEvent: (event) => { events.push(event); } });
    const started = events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "draft").map(agentWorkflowStreamEventToJson);
    expect(started.map((event) => event.loopPasses)).toEqual([[{ edgeId: "revise", pass: 1, maxPasses: 3 }], [{ edgeId: "revise", pass: 2, maxPasses: 3 }]]);
    const finished = events.filter((event) => event.kind === "workflow.step.finished" && event.nodeId === "review").map(agentWorkflowStreamEventToJson);
    expect(finished.map((event) => (event.step as JsonObject).loopPasses)).toEqual([[{ edgeId: "revise", pass: 1, maxPasses: 3 }], [{ edgeId: "revise", pass: 2, maxPasses: 3 }]]);
    expect(events.find((event) => event.kind === "workflow.step.started" && event.nodeId === "brief")?.loopPasses).toBeUndefined();
  });

  it("carries the pass counter in each checkpoint, and the loop-back resets only the loop's body", async () => {
    const { app } = sampleApp(2);
    const run = await app.runWorkflow(revisionLoop(), BRIEF);
    const back = run.checkpoints.find((checkpoint) => checkpoint.superstep === 2)!;
    expect(back).toMatchObject({ phase: "after_superstep", nextNodeIds: ["draft"], completedNodeIds: ["brief"], scheduledNodeIds: ["brief"] });
    expect(back.matchedEdgeIds).toEqual(["brief-draft", "revise"]);
    expect(back.state.loops).toEqual({
      revise: {
        pass: 2, maxPasses: 3, status: "running",
        entered: { superstep: 2, completed: ["draft", "review"], scheduled: ["draft", "review"], matchedEdgeIds: ["draft-review"], inner: {} }
      }
    });
    // Once the loop ends the loop edge is no longer matched: what is matched says what the last pass decided.
    const last = run.checkpoints.find((checkpoint) => checkpoint.superstep === 4)!;
    expect(last.matchedEdgeIds).toEqual(["brief-draft", "draft-review", "review-publish"]);
    expect(last.state.loops).toEqual({ revise: { pass: 2, maxPasses: 3, status: "exited", exit: { reason: "until_met", pass: 2, superstep: 4 } } });
  });

  it("resumes from the middle of the loop at the pass it was in", async () => {
    const first = sampleApp(null);
    const parent = await first.app.runWorkflow(revisionLoop(), BRIEF);
    // After pass 2's review: the loop goes round to pass 3.
    const checkpoint = parent.checkpoints.find((item) => item.superstep === 4)!;
    expect(checkpoint.state.loops).toMatchObject({ revise: { pass: 3, status: "running" } });
    const fresh = sampleApp(null);
    const steps = parent.steps.filter((step) => step.superstep <= checkpoint.superstep);
    const resumed = await fresh.app.resumeWorkflow(revisionLoop(), BRIEF, { checkpoint, previousSteps: steps, previousCheckpoints: [checkpoint] });
    expect(resumed.status).toBe("succeeded");
    expect(fresh.writer.calls).toBe(1);
    expect(passesOf(resumed, "draft")).toEqual(["revise:1/3", "revise:2/3", "revise:3/3"]);
    expect(resumed.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');
  });

  it("resumed against a graph whose maxPasses was lowered, a loop past it finishes the pass in flight and ends there", async () => {
    const first = sampleApp(null);
    const parent = await first.app.runWorkflow(revisionLoop(5), BRIEF);
    const checkpoint = parent.checkpoints.find((item) => item.superstep === 4)!;
    expect(checkpoint.state.loops).toMatchObject({ revise: { pass: 3, status: "running" } });
    expect(checkpoint.nextNodeIds).toEqual(["draft"]);
    // The fork plan of that checkpoint on the lowered graph and the resumed run agree: one more pass, the one in flight.
    const source = { workflow: revisionLoop(5).workflow, input: { input: BRIEF }, steps: parent.steps, checkpoints: parent.checkpoints };
    expect(planWorkflowFork({ source, workflow: revisionLoop(2).workflow, checkpointId: checkpoint.id }).loops).toEqual([{
      edgeId: "revise", source: "review", target: "draft", maxPasses: 2, pass: 2, status: "running", remainingPasses: 1,
      message: "in pass 2 of 2: runs at most 1 more pass (this one included)"
    }]);
    const fresh = sampleApp(null);
    const steps = parent.steps.filter((step) => step.superstep <= checkpoint.superstep);
    const resumed = await fresh.app.resumeWorkflow(revisionLoop(2), BRIEF, { checkpoint, previousSteps: steps, previousCheckpoints: [checkpoint] });
    expect(resumed.status).toBe("succeeded");
    expect(fresh.writer.calls).toBe(1);
    expect(passesOf(resumed, "draft")).toEqual(["revise:1/5", "revise:2/5", "revise:2/2"]);
    expect(resumed.stopReason?.message).toBe('Finished: loop "revise" hit 2 passes');
    // A loop that already ended keeps the pass it ended at: "hit 5 passes" under the ceiling it ran with.
    const ended = parent.checkpoints.find((item) => item.superstep === 10)!;
    expect(ended.nextNodeIds).toEqual(["publish"]);
    expect(ended.state.loops).toMatchObject({ revise: { pass: 5, status: "exited", exit: { reason: "max_passes", pass: 5 } } });
    expect(planWorkflowFork({ source, workflow: revisionLoop(2).workflow, checkpointId: ended.id }).loops![0])
      .toMatchObject({ pass: 5, status: "exited", remainingPasses: 0, message: "ended: hit 5 passes" });
  });
});

describe("fork plans of a loop", () => {
  async function parentRun(approveAt: number | null) {
    const { app } = sampleApp(approveAt);
    const sample = revisionLoop();
    const run = await app.runWorkflow(sample, BRIEF);
    return { sample, run, source: { workflow: sample.workflow, input: { input: BRIEF }, steps: run.steps, checkpoints: run.checkpoints } };
  }

  it("a replay mid-loop says how many more passes may run", async () => {
    const { sample, run, source } = await parentRun(2);
    const plan = planWorkflowFork({ source, workflow: sample.workflow, checkpointId: run.checkpoints.find((item) => item.superstep === 2)!.id });
    expect(plan.kind).toBe("replay");
    expect(plan.loops).toEqual([{
      edgeId: "revise", source: "review", target: "draft", maxPasses: 3, pass: 2, status: "running", remainingPasses: 2,
      message: "in pass 2 of 3: runs at most 2 more passes (this one included)"
    }]);
    expect(plan.willRun).toEqual(["draft", "review", "publish"]);
    const before = planWorkflowFork({ source, workflow: sample.workflow, checkpointId: run.checkpoints[0]!.id });
    expect(before.loops![0]).toMatchObject({ status: "pending", remainingPasses: 3, message: "not reached yet: runs at most 3 passes" });
    const ended = planWorkflowFork({ source, workflow: sample.workflow, checkpointId: run.checkpoints.find((item) => item.superstep === 4)!.id });
    expect(ended.loops![0]).toMatchObject({ status: "exited", remainingPasses: 0, message: "ended: exit condition met at pass 2" });
  });

  it("editing the reviewer's pass-1 output to APPROVED ends the loop in the fork, and the fork publishes draft v1", async () => {
    const { sample, run, source } = await parentRun(2);
    const at = run.checkpoints.find((item) => item.superstep === 2)!;
    const plan = planWorkflowFork({
      source, workflow: sample.workflow, checkpointId: at.id, patch: [{ nodeId: "review", op: "replace", path: "/content", value: APPROVED }]
    });
    expect(plan.kind).toBe("fork");
    expect(plan.frontier).toEqual(["publish"]);
    expect(plan.wasFrontier).toEqual(["draft"]);
    expect(plan.reroute).toEqual({ removedEdgeIds: ["revise"], addedEdgeIds: ["draft-review", "review-publish"] });
    expect(plan.checkpoint.completedNodeIds).toEqual(["brief", "draft", "review"]);
    expect(plan.loops![0]).toMatchObject({ status: "exited", pass: 1, remainingPasses: 0, message: "ended: exit condition met at pass 1" });
    const forked = sampleApp(2);
    const resumed = await forked.app.resumeWorkflow(revisionLoop(), plan.input.input, {
      checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(forked.writer.calls).toBe(0);
    expect(resumed.output).toEqual({ draft: `Draft v1: ${BRIEF}.`, verdict: APPROVED });
    expect(resumed.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 1');
  });

  it("editing the approving review to REVISE sends the fork round for pass 3", async () => {
    const { sample, run, source } = await parentRun(2);
    const at = run.checkpoints.find((item) => item.superstep === 4)!;
    const plan = planWorkflowFork({
      source, workflow: sample.workflow, checkpointId: at.id,
      patch: [{ nodeId: "review", op: "replace", path: "/content", value: "REVISE: Draft v2 needs one more pass." }]
    });
    expect(plan.frontier).toEqual(["draft"]);
    expect(plan.checkpoint.completedNodeIds).toEqual(["brief"]);
    expect(plan.loops![0]).toMatchObject({ status: "running", pass: 3, remainingPasses: 1 });
    expect(plan.willRun).toEqual(["draft", "review", "publish"]);
    const forked = sampleApp(2);
    const resumed = await forked.app.resumeWorkflow(revisionLoop(), plan.input.input, {
      checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(forked.writer.calls).toBe(1);
    expect(resumed.output).toEqual({ draft: `Draft v3: ${BRIEF}.`, verdict: APPROVED });
    expect(resumed.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 3');
  });
});

/** A runtime whose `step` tool records each call and answers `{ stop }` from a script per node (default false). */
function stepRuntime(stops: Record<string, readonly boolean[]> = {}) {
  const calls: string[] = [];
  const seen = new Map<string, number>();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record the call.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) {
        const id = String(input.id);
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        calls.push(id);
        return { id, stop: stops[id]?.[n] ?? false };
      }
    }))
  });
  return { calls, runtime };
}

const step = (id: string) => ({ id, kind: "tool" as const, config: { tool: "step", arguments: { id } } });
const until = { path: "output.content.stop", equals: true };

describe("loop shapes", () => {
  it("nested loops: the inner counter starts again on each outer pass, within the ceiling", async () => {
    const workflow: AgentWorkflow = {
      id: "nested", name: "nested", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, step("a"), step("b"), step("c"), { id: "out", kind: "output" }],
      edges: [
        { id: "in-a", source: "in", target: "a" }, { id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" },
        { id: "inner", source: "b", target: "b", loop: { until, maxPasses: 2 } },
        { id: "outer", source: "c", target: "a", loop: { until, maxPasses: 3 } },
        { id: "c-out", source: "c", target: "out", kind: "fallback" }
      ]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    expect(workflowLoopCeiling(workflow).nodeRuns).toEqual({ in: 1, a: 3, b: 6, c: 3, out: 1 });
    const { calls, runtime } = stepRuntime();
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["a", "b", "b", "c", "a", "b", "b", "c", "a", "b", "b", "c"]);
    expect(run.steps.filter((item) => item.nodeId === "b").map((item) => item.loopPasses!.map((p) => `${p.edgeId}${p.pass}`).join(" ")))
      .toEqual(["outer1 inner1", "outer1 inner2", "outer2 inner1", "outer2 inner2", "outer3 inner1", "outer3 inner2"]);
    expect(run.stopReason?.message).toBe('Finished: loop "inner" hit 2 passes; loop "outer" hit 3 passes');

    const checkpoint = run.checkpoints.find((item) => item.superstep === 2)!;
    const source = { workflow, input: { input: "go" }, steps: run.steps, checkpoints: run.checkpoints };
    const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id });
    expect(plan.loops).toEqual([
      {
        edgeId: "inner", source: "b", target: "b", maxPasses: 2, pass: 2, status: "running", remainingPasses: 5,
        message: "in pass 2 of 2: runs at most 5 more passes (this one included)"
      },
      {
        edgeId: "outer", source: "c", target: "a", maxPasses: 3, pass: 1, status: "running", remainingPasses: 3,
        message: "in pass 1 of 3: runs at most 3 more passes (this one included)"
      }
    ]);
    const replay = stepRuntime();
    const resumed = await new AgentWorkflowRunner({ runtime: replay.runtime }).resume(workflow, { input: "go" }, {
      checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(replay.calls.filter((id) => id === "b")).toHaveLength(5);
  });

  it("a self loop on an entry node with no entryNodeIds ends when its own output says stop", async () => {
    const workflow: AgentWorkflow = {
      id: "self", name: "self",
      nodes: [step("poll"), { id: "done", kind: "output" }],
      edges: [{ id: "again", source: "poll", target: "poll", loop: { until, maxPasses: 5 } }, { id: "poll-done", source: "poll", target: "done", kind: "fallback" }]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    const { calls, runtime } = stepRuntime({ poll: [false, false, true] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(calls).toEqual(["poll", "poll", "poll"]);
    expect(run.stopReason?.message).toBe('Finished: loop "again" exit condition met at pass 3');
  });

  it("a map step inside a loop runs its items again on every pass", async () => {
    const child: AgentWorkflow = { id: "item", name: "item", entryNodeIds: ["x"], nodes: [step("x")], edges: [] };
    const workflow: AgentWorkflow = {
      id: "mapped", name: "mapped", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "each", kind: "map", config: { workflow: child as unknown as JsonObject, items: ["1", "2"] } }, step("check")],
      edges: [
        { id: "in-each", source: "in", target: "each" }, { id: "each-check", source: "each", target: "check" },
        { id: "again", source: "check", target: "each", loop: { until, maxPasses: 2 } }
      ]
    };
    const { calls, runtime } = stepRuntime();
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: ["1", "2"] });
    expect(run.status, JSON.stringify(run.output)).toBe("succeeded");
    expect(calls.filter((id) => id === "x")).toHaveLength(4);
    expect(calls.filter((id) => id === "check")).toHaveLength(2);
    // The loop edge carries no input: the map step got the same list on both passes.
    expect(run.steps.filter((item) => item.nodeId === "each").map((item) => item.input)).toEqual([["1", "2"], ["1", "2"]]);
  });

  it("a loop inside a child workflow runs in the child run, and a fresh parent run starts it again at pass 1", async () => {
    const child: AgentWorkflow = {
      id: "poller", name: "poller", entryNodeIds: ["poll"], outputNodeId: "poll", nodes: [step("poll")],
      edges: [{ id: "again", source: "poll", target: "poll", loop: { until, maxPasses: 3 } }]
    };
    const workflow: AgentWorkflow = {
      id: "parent", name: "parent", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, { id: "out", kind: "output" }],
      edges: [{ id: "in-sub", source: "in", target: "sub" }, { id: "sub-out", source: "sub", target: "out" }]
    };
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    const { calls, runtime } = stepRuntime({ poll: [false, true, false, false, false] });
    const first = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(first.status).toBe("succeeded");
    expect(calls).toEqual(["poll", "poll"]);
    expect(first.steps.find((item) => item.nodeId === "sub")?.childRuns?.[0]).toMatchObject({ status: "succeeded" });
    // The parent has no loop edge: it records no stop reason; the child's loop is the child run's own.
    expect(first.stopReason).toBeUndefined();
    const second = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(second.status).toBe("succeeded");
    expect(calls).toEqual(["poll", "poll", "poll", "poll", "poll"]);
    // A child graph with an unbounded cycle is refused through the parent, naming the child.
    const unbounded = { ...child, edges: [{ id: "again", source: "poll", target: "poll" }] };
    const parentOfUnbounded = { ...workflow, nodes: workflow.nodes.map((node) => node.id === "sub" ? { ...node, config: { workflow: unbounded as unknown as JsonObject } } : node) };
    expect(validateAgentWorkflow(parentOfUnbounded).filter((issue) => issue.severity === "error").map((issue) => issue.message))
      .toEqual(['In child workflow "poller": Workflow graph must be acyclic; cycle includes "poll".']);
  });

  it("a branch that leaves the loop body runs once, on the first pass that reaches it", async () => {
    const workflow: AgentWorkflow = {
      id: "side", name: "side", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, step("a"), step("log"), step("b"), { id: "out", kind: "output" }],
      edges: [
        { id: "in-a", source: "in", target: "a" }, { id: "a-log", source: "a", target: "log" }, { id: "a-b", source: "a", target: "b" },
        { id: "again", source: "b", target: "a", loop: { until, maxPasses: 3 } }, { id: "b-out", source: "b", target: "out", kind: "fallback" }
      ]
    };
    const { calls, runtime } = stepRuntime();
    await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(calls.filter((id) => id === "log")).toEqual(["log"]);
    expect(calls.filter((id) => id === "a")).toHaveLength(3);
  });

  it("uses the same truthy-not semantics for a deciding edge and its loop until condition", async () => {
    const workflow: AgentWorkflow = {
      id: "not", name: "not", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, step("w"), step("r"), step("x"), { id: "out", kind: "output" }],
      edges: [
        { id: "in-w", source: "in", target: "w" }, { id: "w-r", source: "w", target: "r" },
        { id: "r-x", source: "r", target: "x", kind: "branch", condition: { path: "output.content.stop", equals: false, not: true } },
        { id: "again", source: "r", target: "w", loop: { until: { path: "output.content.stop", equals: false, not: true }, maxPasses: 3 } },
        { id: "x-out", source: "x", target: "out" }, { id: "r-out", source: "r", target: "out", kind: "fallback" }
      ]
    };
    const { calls, runtime } = stepRuntime({ r: [true] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["w", "r", "x"]);
  });
});

describe("validation of loops", () => {
  const base = (edges: AgentWorkflow["edges"], nodes: AgentWorkflow["nodes"] = [{ id: "in", kind: "input" }, step("a"), step("b"), step("c")]): AgentWorkflow =>
    ({ id: "v", name: "v", entryNodeIds: ["in"], nodes, edges });
  const errors = (workflow: AgentWorkflow) => validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error").map((issue) => issue.message);
  const chain = [{ id: "in-a", source: "in", target: "a" }, { id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" }];

  it("a graph without loop edges keeps the acyclic message word for word", () => {
    expect(errors(base([...chain, { id: "c-a", source: "c", target: "a" }]))).toEqual(['Workflow graph must be acyclic; cycle includes "a".']);
  });

  it("names a cycle no loop edge closes, in a graph that has loop edges", () => {
    expect(errors(base([...chain, { id: "c-a", source: "c", target: "a" }, { id: "back", source: "b", target: "b", loop: { until, maxPasses: 2 } }]))).toEqual([
      'Workflow graph must be acyclic except through loop edges; the cycle a → b → c → a has no loop edge. Mark the edge that goes back ("c-a") with loop: { until, maxPasses }.'
    ]);
  });

  it("names the cycle a loop edge without until or maxPasses closes", () => {
    const missingUntil = { id: "back", source: "c", target: "a", loop: { maxPasses: 3 } } as unknown as AgentWorkflow["edges"][number];
    expect(errors(base([...chain, missingUntil]))).toEqual([
      'Loop edge "back" closes the cycle a → b → c → a but has no exit condition: set loop.until, a condition on "c"\'s output such as { path: "output.approved", equals: true }.'
    ]);
    const missingMax = { id: "back", source: "c", target: "a", loop: { until } } as unknown as AgentWorkflow["edges"][number];
    expect(errors(base([...chain, missingMax]))).toEqual([
      'Loop edge "back" closes the cycle a → b → c → a but has no ceiling: set loop.maxPasses, the most passes, a whole number from 1 to 1000.'
    ]);
    for (const bad of [0, 1.5, 1001, "3"]) {
      expect(errors(base([...chain, { id: "back", source: "c", target: "a", loop: { until, maxPasses: bad as number } }]))[0])
        .toBe(`Loop edge "back" closes the cycle a → b → c → a but has loop.maxPasses ${JSON.stringify(bad)}: set loop.maxPasses, the most passes, a whole number from 1 to 1000.`);
    }
  });

  it("rejects a non-boolean not flag instead of accepting a protocol-incompatible condition", () => {
    const workflow = base([
      ...chain,
      { id: "back", source: "c", target: "a", loop: { until: { path: "output.content.stop", equals: true, not: 1 } as never, maxPasses: 2 } }
    ]);
    expect(errors(workflow)).toEqual(["Condition not must be a boolean."]);
  });

  it("refuses a loop edge that does not go back, a fallback loop edge and a loop edge with a condition", () => {
    expect(errors(base([...chain, { id: "fwd", source: "a", target: "c", loop: { until, maxPasses: 2 } }]))).toEqual([
      'Loop edge "fwd" (a → c) does not go back to an earlier node: "c" cannot reach "a" along the other edges. Use a plain edge, or point the loop at a node before "a".'
    ]);
    expect(errors(base([...chain, { id: "back", source: "c", target: "a", kind: "fallback", loop: { until, maxPasses: 2 } }]))).toEqual([
      'Loop edge "back" can\'t be a fallback edge: it is taken while loop.until does not hold.'
    ]);
    expect(errors(base([...chain, { id: "back", source: "c", target: "a", condition: until, loop: { until, maxPasses: 2 } }]))).toEqual([
      'Loop edge "back" takes loop.until, not condition: it goes round while until does not hold.'
    ]);
  });

  it("refuses two loop edges from one node and overlapping loops, and accepts an approval step inside a single loop", () => {
    expect(errors(base([...chain, { id: "x", source: "c", target: "a", loop: { until, maxPasses: 2 } }, { id: "y", source: "c", target: "b", loop: { until, maxPasses: 2 } }])))
      .toEqual(['Node "c" is the source of 2 loop edges ("x", "y"); a node closes one loop. Give each loop its own deciding step.']);
    const four = [{ id: "in", kind: "input" as const }, step("a"), step("b"), step("c"), step("d")];
    expect(errors(base([...chain, { id: "c-d", source: "c", target: "d" }, { id: "x", source: "c", target: "a", loop: { until, maxPasses: 2 } },
      { id: "y", source: "d", target: "b", loop: { until, maxPasses: 2 } }], four)))
      .toEqual(['Loops "x" (c → a) and "y" (d → b) overlap without one holding the other: "b", "c" are in both. Loops may sit side by side or one inside another.']);
    const gated = [{ id: "in", kind: "input" as const }, step("a"), { id: "b", kind: "approval" as const }, step("c")];
    // Its decision is read per pass ("b#pass1", "b#pass2"), so a single loop accepts it.
    expect(errors(base([...chain, { id: "x", source: "c", target: "a", loop: { until, maxPasses: 2 } }], gated))).toEqual([]);
  });

  it("warns that an unconditional edge out of a loop's deciding node is taken only when the loop ends, which the run does", async () => {
    const five = [{ id: "in", kind: "input" as const }, step("a"), step("b"), step("c"), step("d"), { id: "done", kind: "output" as const }];
    const loop = { id: "x", source: "c", target: "a", loop: { until, maxPasses: 2 } };
    const exit = [...chain, loop, { id: "c-d", source: "c", target: "d" }, { id: "d-done", source: "d", target: "done" }];
    const issues = validateAgentWorkflow(base(exit, five));
    expect(issues.filter((issue) => issue.severity === "error")).toEqual([]);
    expect(issues.filter((issue) => issue.severity === "warning").map((issue) => issue.message)).toEqual([
      'Edge "c-d" leaves "c", which decides the loop "x", with no condition: it is taken only when the loop ends, because a pass that goes round ' +
        'clears it before "d" runs. Make it a fallback edge to say so.'
    ]);
    // What the warning says is what the run does: "d" runs once, after the last pass.
    const { calls, runtime } = stepRuntime();
    const run = await new AgentWorkflowRunner({ runtime }).run(base(exit, five), { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(calls).toEqual(["a", "b", "c", "a", "b", "c", "d"]);
    // With a fallback edge out of "c" as well, the warning says that edge is never taken, and the run never takes it.
    const masked = [...exit, { id: "c-done", source: "c", target: "done", kind: "fallback" as const }];
    expect(validateAgentWorkflow(base(masked, five)).map((issue) => issue.message)).toEqual([
      'Edge "c-d" leaves "c", which decides the loop "x", with no condition: it is taken only when the loop ends, because a pass that goes round ' +
        'clears it before "d" runs. Because it always matches, the fallback edge "c-done" is never taken. Make it a fallback edge to say so.'
    ]);
    const maskedRun = await new AgentWorkflowRunner({ runtime }).run(base(masked, five), { input: "go" });
    expect(maskedRun.steps.filter((item) => item.superstep > 0).map((item) => item.nodeId)).toEqual(["a", "b", "c", "a", "b", "c", "d", "done"]);
    expect(maskedRun.steps.filter((item) => item.nodeId === "done").map((item) => item.input)).toEqual([maskedRun.steps.find((item) => item.nodeId === "d")!.output]);
    const fallback = validateAgentWorkflow(base([...chain, loop, { id: "c-d", source: "c", target: "d", kind: "fallback" }, { id: "d-done", source: "d", target: "done" }], five));
    expect(fallback).toEqual([]);
  });

  it("warns when a conditional edge from the deciding node can be dropped on a looping pass", async () => {
    const four = [{ id: "in", kind: "input" as const }, step("a"), step("b"), step("c"), step("side"), { id: "done", kind: "output" as const }];
    const workflow = base([
      ...chain,
      { id: "x", source: "c", target: "a", loop: { until, maxPasses: 3 } },
      { id: "c-side", source: "c", target: "side", kind: "branch", condition: { path: "output.content.stop", equals: false } },
      { id: "c-done", source: "c", target: "done", kind: "fallback" },
      { id: "side-done", source: "side", target: "done" }
    ], four);
    expect(errors(workflow)).toEqual([]);
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "warning").map((issue) => issue.message)).toEqual([
      'Edge "c-side" leaves "c", which decides the loop "x", with a condition: a match on a pass that goes round is cleared before "side" runs, so its target runs only when this edge matches after the loop ends. ' +
        "Keep this branch outside the loop if it must run on an earlier pass."
    ]);
    const { calls, runtime } = stepRuntime({ c: [false, false, true] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(calls.filter((id) => id === "side")).toEqual([]);
  });

  it("the run refuses an invalid loop before any step", async () => {
    const { calls, runtime } = stepRuntime();
    const missing = { id: "back", source: "c", target: "a", loop: { until } } as unknown as AgentWorkflow["edges"][number];
    await expect(new AgentWorkflowRunner({ runtime }).run(base([...chain, missing]), { input: "x" })).rejects.toThrow(/has no ceiling/);
    expect(calls).toEqual([]);
  });

  it("the sample's ceiling is known before it runs", () => {
    expect(workflowLoopCeiling(revisionLoop().workflow)).toMatchObject({ nodeRuns: { brief: 1, draft: 3, review: 3, publish: 1 }, maxStepRuns: 8 });
  });
});
