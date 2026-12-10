// Time travel planned (workflow-fork.ts) and executed by the real runner. Every model is scripted (deterministic).
//
// Fake-detector (W8): FORK-A edits `route`'s output at step 2 to {"route":"slow"} and the fork executes `slow, final`,
// where a plain replay from the very same checkpoint executes `fast, final`; and a replay of an APPROVED run from its
// waiting checkpoint pauses at the approval again (copying the stored input would silently re-apply the decision).
import { describe, expect, it } from "vitest";
import { agent, agentStep, approvalStep, createOmega, decisionStep, defineWorkflow, inputStep, outputStep, subworkflowStep } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentWorkflowRunOutput } from "./workflow.js";
import { planWorkflowFork, WorkflowForkError, type WorkflowForkPlan, type WorkflowForkRequest } from "./workflow-fork.js";
import { applyWorkflowOutputPatch, rebuildWorkflowForkInput } from "./workflow-fork-patch.js";
import { workflowEdge } from "./framework.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const TO_SLOW = [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }];
const MODEL_ID = "fork-scripted-deterministic";

function router() {
  const model = scriptedModel({ id: MODEL_ID, turns: [FAST, FAST, FAST] });
  const route = agent({ id: "route-agent", name: "Route", model: MODEL_ID, instructions: "Route.", memory: false });
  const workflow = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep("fast"), decisionStep("slow"), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge("fast", "final"),
      workflowEdge("slow", "final")
    ]
  });
  return { app: createOmega({ providers: [model], trace: new InMemoryTraceSink() }), workflow };
}

function approvals() {
  const workflow = defineWorkflow({
    id: "approval-pair", name: "Approval pair",
    steps: [inputStep("input"), approvalStep("refund", { approvalId: "refund" }), approvalStep("discount", { approvalId: "discount" }), outputStep("final")],
    edges: [workflowEdge("input", "refund"), workflowEdge("input", "discount"), workflowEdge("refund", "final"), workflowEdge("discount", "final")]
  });
  return { app: createOmega({ trace: new InMemoryTraceSink() }), workflow };
}

const ran = (run: AgentWorkflowRunOutput, after: number) => run.steps.filter((step) => step.superstep > after).map((step) => step.nodeId);
const afterRoute = (run: AgentWorkflowRunOutput) =>
  run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;

function refused(request: WorkflowForkRequest): WorkflowForkError {
  try { planWorkflowFork(request); } catch (error) { if (error instanceof WorkflowForkError) return error; throw error; }
  throw new Error("expected the plan to be refused");
}

async function resume(app: ReturnType<typeof router>["app"], workflow: ReturnType<typeof router>["workflow"], plan: WorkflowForkPlan) {
  return app.resumeWorkflow(workflow, plan.input.input, {
    ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }),
    checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
  });
}

describe("fork and replay of a stored run, scripted (deterministic) model", () => {
  it("fake-detector: FORK-A runs slow, final; a plain replay from the same checkpoint runs fast, final; the parent is untouched", async () => {
    const { app, workflow } = router();
    const parent = await app.runWorkflow(workflow, { question: "where?" });
    expect(parent.steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
    const before = JSON.stringify(parent);
    const source = { workflow: workflow.workflow, input: { input: { question: "where?" } }, steps: parent.steps, checkpoints: parent.checkpoints };
    const at = afterRoute(parent);
    const fork = planWorkflowFork({ source, workflow: workflow.workflow, checkpointId: at.id, patch: TO_SLOW });
    expect(fork).toMatchObject({
      kind: "fork", step: 2, frontier: ["slow"], wasFrontier: ["fast"], willRun: ["slow", "final"], nowUnreachable: ["fast"],
      editedNodeIds: ["route"], inheritedNodeIds: ["input", "route"], droppedDecisions: [], inheritedDecisions: []
    });
    expect(fork.checkpoint.id).not.toBe(at.id);
    expect(fork.previousCheckpoints.at(-1)).toBe(fork.checkpoint);
    expect(fork.reroute.removedEdgeIds).toHaveLength(1);
    expect(fork.reroute.addedEdgeIds).toHaveLength(1);
    const forked = await resume(app, workflow, fork);
    expect(forked.status).toBe("succeeded");
    expect(ran(forked, at.superstep)).toEqual(["slow", "final"]);
    expect((forked.steps.find((step) => step.nodeId === "route")!.output as { content: string }).content).toBe(SLOW);
    const replay = planWorkflowFork({ source, workflow: workflow.workflow, checkpointId: at.id });
    expect(replay).toMatchObject({ kind: "replay", frontier: ["fast"], wasFrontier: ["fast"], editedNodeIds: [], nowUnreachable: [] });
    expect(replay.checkpoint).toBe(at);
    expect(ran(await resume(app, workflow, replay), at.superstep)).toEqual(["fast", "final"]);
    expect(JSON.stringify(parent)).toBe(before);
  });

  it("fake-detector: a replay of an approved run from its waiting checkpoint pauses at the approvals again; a fork before them asks too", async () => {
    const { app, workflow } = approvals();
    const waiting = await app.runWorkflow(workflow, { amount: 140 });
    expect(waiting.status).toBe("waiting");
    const wait = waiting.checkpoints.at(-1)!;
    const decided = { workflowApprovals: { refund: true, discount: { approved: true, reason: "ok" } } };
    const approved = await app.resumeWorkflow(workflow, { amount: 140 }, {
      metadata: decided, checkpoint: wait, previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints
    });
    expect(approved.status).toBe("succeeded");
    // The stored record of the approved run: its input holds both decisions, as a Continue stores it.
    const source = { workflow: workflow.workflow, input: { input: { amount: 140 }, metadata: { team: "a", ...decided } }, steps: approved.steps,
      checkpoints: approved.checkpoints };
    const replay = planWorkflowFork({ source, workflow: workflow.workflow, checkpointId: wait.id });
    expect(replay.input).toEqual({ input: { amount: 140 }, metadata: { team: "a" } });
    expect(replay.droppedDecisions.map((item) => item.nodeId).sort()).toEqual(["discount", "refund"]);
    const again = await resume(app as never, workflow as never, replay);
    expect(again.status).toBe("waiting");
    expect([...again.checkpoints.at(-1)!.nextNodeIds].sort()).toEqual(["discount", "refund"]);
    // A fork from the step before them (after `input`) asks again too.
    const first = approved.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    const fork = planWorkflowFork({
      source, workflow: workflow.workflow, checkpointId: first.id, patch: [{ nodeId: "input", op: "replace", path: "/amount", value: 90 }]
    });
    expect((await resume(app as never, workflow as never, fork)).status).toBe("waiting");
  });

  it("refuses with the step to use: an earlier step, an approval, a waiting checkpoint, a bad pointer, a removed node, a child node", async () => {
    const { app, workflow } = router();
    const parent = await app.runWorkflow(workflow, { question: "where?" });
    const source = { workflow: workflow.workflow, input: { input: { question: "where?" } }, steps: parent.steps, checkpoints: parent.checkpoints };
    const at = afterRoute(parent);
    const later = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === at.superstep + 1)!;
    const early = refused({ source, workflow: workflow.workflow, checkpointId: later.id, patch: TO_SLOW });
    expect([early.code, early.details.step, early.details.useCheckpointId]).toEqual(["patch_out_of_scope", 2, at.id]);
    expect(early.message).toContain("edit `route` at step 2 instead");
    const pointer = refused({ source, workflow: workflow.workflow, checkpointId: at.id, patch: [{ nodeId: "route", op: "replace", path: "/nope", value: 1 }] });
    expect(pointer.code).toBe("patch_invalid_pointer");
    // `__proto__` would set the output's prototype (an edit JSON then drops, recorded as edited): refused wherever it is.
    for (const path of ["/__proto__", "/__proto__/route", "/usage/__proto__"]) {
      const patch = [{ nodeId: "route", op: "add" as const, path, value: { route: "slow" } }];
      const proto = refused({ source, workflow: workflow.workflow, checkpointId: at.id, patch });
      expect([proto.code, proto.details.reserved, proto.message])
        .toEqual(["patch_invalid_pointer", true, `\`__proto__\` can't be a field of \`route\`'s output: ${path}.`]);
    }
    const finished = parent.checkpoints.at(-1)!;
    expect(refused({ source, workflow: workflow.workflow, checkpointId: finished.id }).code).toBe("checkpoint_not_replayable");
    expect(refused({ source, workflow: workflow.workflow, checkpointId: finished.id, patch: [{ nodeId: "final", op: "replace", path: "", value: 1 }] }).code)
      .toBe("patch_requires_after_step_checkpoint");
    const renamed = { ...workflow.workflow, nodes: workflow.workflow.nodes.map((node) => node.id === "route" ? { ...node, id: "route2" } : node) };
    const blocked = refused({ source, workflow: renamed, checkpointId: at.id });
    expect([blocked.code, blocked.message]).toEqual(["checkpoint_not_forkable", "Can't fork: node `route` no longer exists"]);
    expect(refused({ source, workflow: workflow.workflow, checkpointId: "workflow_checkpoint_nope" }).code).toBe("checkpoint_not_found");

    const pair = approvals();
    const waiting = await pair.app.runWorkflow(pair.workflow, {});
    const pairSource = { workflow: pair.workflow.workflow, input: { input: {} }, steps: waiting.steps, checkpoints: waiting.checkpoints };
    const zero = waiting.checkpoints.find((item) => item.phase === "after_superstep")!;
    const decision = refused({ source: pairSource, workflow: pair.workflow.workflow, checkpointId: zero.id,
      patch: [{ nodeId: "refund", op: "replace", path: "", value: { approved: true } }] });
    expect([decision.code, decision.message])
      .toEqual(["patch_forbidden_node_kind", "Decisions can't be edited. Replay from the step before it to decide again."]);
    expect(refused({ source: pairSource, workflow: pair.workflow.workflow, checkpointId: waiting.checkpoints.at(-1)!.id,
      patch: [{ nodeId: "input", op: "replace", path: "", value: {} }] }).code).toBe("patch_requires_after_step_checkpoint");

    const deep = defineWorkflow({ id: "deep", name: "Deep", steps: [inputStep("input"), decisionStep("note"), outputStep("done")] });
    const nested = defineWorkflow({ id: "nested", name: "Nested", steps: [inputStep("input"), subworkflowStep("research", deep), outputStep("final")] });
    const nestedApp = createOmega({ trace: new InMemoryTraceSink() });
    const nestedRun = await nestedApp.runWorkflow(nested, { q: 1 });
    const nestedSource = { workflow: nested.workflow, input: { input: { q: 1 } }, steps: nestedRun.steps, checkpoints: nestedRun.checkpoints };
    const afterResearch = nestedRun.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("research"))!;
    const child = refused({ source: nestedSource, workflow: nested.workflow, checkpointId: afterResearch.id,
      patch: [{ nodeId: "note", op: "replace", path: "", value: "x" }] });
    expect([child.code, child.details.nodeId, child.details.step]).toEqual(["fork_child_level", "research", 2]);
    expect(child.message).toContain("Forks start at the parent level");
    // The parent level replays: from after `input`, the child runs again and the run finishes.
    const first = nestedRun.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    const replay = planWorkflowFork({ source: nestedSource, workflow: nested.workflow, checkpointId: first.id });
    const again = await nestedApp.resumeWorkflow(nested, { q: 1 }, { checkpoint: replay.checkpoint, previousSteps: replay.previousSteps,
      previousCheckpoints: replay.previousCheckpoints });
    expect([again.status, ran(again, 0)]).toEqual(["succeeded", ["research", "final"]]);
  });

  it("patches JSON Pointers inside one output and rebuilds the input with only the decisions made at or before the step", () => {
    const output = { content: "a", list: [1, 2], "a/b": { "~": 1 } };
    expect(applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "replace", path: "/list/1", value: 3 }])).toEqual({ value: { ...output, list: [1, 3] } });
    expect(applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "add", path: "/list/-", value: 4 }])).toEqual({ value: { ...output, list: [1, 2, 4] } });
    expect(applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "remove", path: "/a~1b/~0" }])).toEqual({ value: { ...output, "a/b": {} } });
    expect(applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "replace", path: "", value: "all" }])).toEqual({ value: "all" });
    expect("invalid" in applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "replace", path: "/missing", value: 1 }])).toBe(true);
    expect("invalid" in applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "add", path: "/__proto__", value: { content: "b" } }])).toBe(true);
    // Other names are plain fields: `constructor` is added as one (and kept by JSON); an inherited one is not "present".
    const added = applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "add", path: "/constructor", value: "c" }]);
    expect("value" in added && JSON.parse(JSON.stringify(added.value))).toEqual({ ...output, constructor: "c" });
    expect("invalid" in applyWorkflowOutputPatch(output, [{ nodeId: "n", op: "replace", path: "/constructor", value: "c" }])).toBe(true);
    expect(output.list).toEqual([1, 2]);
    const { workflow } = approvals();
    const rebuilt = rebuildWorkflowForkInput(workflow.workflow, {
      input: 1, sessionId: "s",
      metadata: {
        keep: true, workflowRunClaim: { id: "c" }, workflowApprovals: { refund: true, discount: false, "handoff:x": true }, workflowResumes: { other: "a" }
      }
    }, new Set(["input", "refund"]));
    expect(rebuilt.input).toEqual({ input: 1, sessionId: "s", metadata: { keep: true, workflowApprovals: { refund: true } } });
    expect(rebuilt.inherited).toEqual([{ nodeId: "refund", bag: "workflowApprovals", key: "refund" }]);
    expect(rebuilt.dropped).toEqual([
      { nodeId: "discount", bag: "workflowApprovals", key: "discount" }, { nodeId: null, bag: "workflowApprovals", key: "handoff:x" },
      { nodeId: null, bag: "workflowResumes", key: "other" }
    ]);
  });
});
