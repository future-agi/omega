import { expect, it, vi } from "vitest";
import { approvalStep, defineWorkflow, mapStep, toolStep } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool } from "./tools.js";
import type { JsonObject } from "./types.js";
import { workflowApprovalRequest, workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowRunOutput } from "./workflow.js";

function fixture(shape: "one" | "two" | "loop" | "map", expiresAfterMs?: number) {
  const effect = vi.fn(() => "recorded");
  const events = vi.fn();
  const publish = defineTool({ name: "record-review", description: "Record the reviewed result", inputSchema: { type: "object" }, execute: effect });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
  runtime.tools.register(publish);
  let time = 1_000;
  const runner = new AgentWorkflowRunner({ runtime, onEvent: events, now: () => time });
  const review = (id: string) => approvalStep(id, { approvalId: "release", inputFrom: "input", ...(expiresAfterMs === undefined ? {} : { expiresAfterMs }) });
  const effectStep = () => toolStep("record", publish);
  const item = defineWorkflow({ name: "Review item", steps: [review("gate"), effectStep()] });
  const workflow: AgentWorkflow = shape === "loop" ? {
    id: "repeat-review", name: "Repeat review", entryNodeIds: ["packet"], outputNodeId: "result",
    nodes: [{ id: "packet", kind: "workflow", config: { workflow: item.workflow as unknown as JsonObject } }, { id: "result", kind: "output" }],
    edges: [{ id: "repeat", source: "packet", target: "packet", loop: { maxPasses: 2, until: { path: "output.stop", equals: true } } },
      { id: "exit", source: "packet", target: "result", kind: "fallback" }]
  } : defineWorkflow({ name: `Review ${shape}`, steps: shape === "map" ? [mapStep("items", item)]
    : shape === "one" ? [review("gate"), effectStep()]
      : [review("first"), review("second"), effectStep()] }).workflow;
  const input: AgentWorkflowRunInput = { input: shape === "map" ? [{ amount: 21 }, { amount: 34 }] : { amount: 21 } };
  const start = async () => {
    const run = await runner.run(workflow, input);
    expect(run.status).toBe("waiting");
    return run;
  };
  const record = (run: AgentWorkflowRunOutput) => workflowRunRecord({ workflow, input, run });
  const pending = (run: AgentWorkflowRunOutput) => workflowRunApprovalRequests(record(run));
  const lookup = (run: AgentWorkflowRunOutput, id: string) => workflowApprovalRequest([record(run)], run.id, id);
  const resume = (run: AgentWorkflowRunOutput, id: string, checkpoint = run.checkpoints.at(-1)!, overrides: Partial<AgentWorkflowRunInput> = {}) =>
    runner.resume(workflow, { ...input, metadata: { workflowApprovals: { [id]: true } }, ...overrides }, { checkpoint, runId: run.id, previousCheckpoints: run.checkpoints });
  const refuse = async (run: AgentWorkflowRunOutput, id: string, checkpoint?: AgentWorkflowCheckpoint, overrides?: Partial<AgentWorkflowRunInput>) => {
    const count = effect.mock.calls.length;
    events.mockClear();
    const result = await resume(run, id, checkpoint, overrides).then(value => ({ status: value.status }), error => ({ error }));
    expect.soft(result).toEqual({ error: expect.objectContaining({ name: "WorkflowApprovalBindingError", message: expect.stringMatching(/approval|checkpoint/i) }) });
    expect.soft(events.mock.calls.length).toBe(0);
    expect(effect).toHaveBeenCalledTimes(count);
  };
  return { workflow, input, runner, effect, start, pending, lookup, resume, refuse, advanceClock: (ms: number) => { time += ms; } };
}

it.each(["two", "loop"] as const)("refuses the first bound ID on a later %s gate", async shape => {
  const f = fixture(shape);
  const first = await f.start(), listed = f.pending(first)[0]!;
  expect(f.lookup(first, listed.id)).toMatchObject({ id: listed.id, checkpointId: listed.checkpointId, input: listed.input });
  const next = await f.resume(first, listed.id);
  expect(next.status).toBe("waiting");
  const later = { ...next, id: first.id };
  expect(f.pending(later)[0]?.id).not.toBe(listed.id);
  expect(f.lookup(later, listed.id)).toBeUndefined();
  await f.refuse(later, listed.id);
});

it("refuses an ID on another run of the same workflow", async () => {
  const f = fixture("one"), a = await f.start(), b = await f.start();
  const id = f.pending(a)[0]!.id;
  expect(f.lookup(b, id)).toBeUndefined();
  await f.refuse(b, id);
});

it("refuses a bound ID on the completed checkpoint after the decision", async () => {
  const f = fixture("one"), run = await f.start(), approved = f.pending(run)[0]!;
  const result = await f.resume(run, approved.id);
  expect(result.status).toBe("succeeded");
  expect(f.lookup(result, approved.id)).toBeUndefined();
  expect(f.effect).toHaveBeenCalledTimes(1);
  // The caller supplies the completed state. Studio separately tests the durable claim on the old snapshot.
  await f.refuse({ ...result, id: run.id }, approved.id);
});

it("refuses a bound ID from the preceding checkpoint of the same run", async () => {
  const f = fixture("two"), run = await f.start(), displayed = f.pending(run)[0]!;
  const later = await f.resume(run, displayed.id);
  const checkpoint = later.checkpoints.at(-1)!;
  expect(checkpoint.id).not.toBe(displayed.checkpointId);
  expect(f.effect).not.toHaveBeenCalled();
  await f.refuse(run, displayed.id, checkpoint);
});

it("refuses a bound ID on a fresh attempt of the same gate with the same input", async () => {
  const f = fixture("one"), run = await f.start(), displayed = f.pending(run)[0]!;
  const retried = await f.runner.resume(f.workflow, f.input, { checkpoint: run.checkpoints.at(-1)!, runId: run.id });
  const later = { ...retried, id: run.id };
  expect(f.pending(later)[0]).toMatchObject({ approvalId: displayed.approvalId, nodeId: displayed.nodeId, input: displayed.input });
  expect(f.pending(later)[0]!.id).not.toBe(displayed.id);
  expect(f.lookup(later, displayed.id)).toBeUndefined();
  await f.refuse(later, displayed.id);
});

it("refuses review input that differs from displayed arguments", async () => {
  const f = fixture("one"), run = await f.start(), displayed = f.pending(run)[0]!;
  const checkpoint = structuredClone(run.checkpoints.at(-1)!);
  const steps = checkpoint.state.steps as JsonObject[];
  (steps.find(step => step.nodeId === "gate")!.waiting as JsonObject).input = { amount: 999 };
  const changed = { ...run, checkpoints: [...run.checkpoints.slice(0, -1), checkpoint] };
  expect(f.pending(changed)[0]).toMatchObject({ checkpointId: displayed.checkpointId, input: { amount: 999 } });
  expect(f.pending(changed)[0]!.id).not.toBe(displayed.id);
  expect(f.lookup(changed, displayed.id)).toBeUndefined();
  await f.refuse(changed, displayed.id);
});

it("refuses a decision at the expiry boundary", async () => {
  const f = fixture("one", 200), run = await f.start(), displayed = f.pending(run)[0]!;
  expect(displayed.expiresAt).toBe("1970-01-01T00:00:01.200Z");
  f.advanceClock(200);
  await f.refuse(run, displayed.id);
});

it("refuses a native alias retained from a different gate in the same run", async () => {
  const f = fixture("two"), run = await f.start(), displayed = f.pending(run)[0]!;
  const next = await f.resume(run, displayed.id);
  const later = { ...next, id: run.id };
  expect(later.status).toBe("waiting");
  expect(f.lookup(later, displayed.approvalId)).toBeUndefined();
  await f.refuse(later, displayed.approvalId);
});

it("refuses changed arguments even when the decision uses the native alias", async () => {
  const f = fixture("one"), run = await f.start(), displayed = f.pending(run)[0]!;
  expect(f.lookup(run, displayed.approvalId)?.id).toBe(displayed.id);
  await f.refuse(run, displayed.approvalId, undefined, { input: { amount: 999 } });
});

it("refuses an alias when restored arguments disagree with the checkpoint review", async () => {
  const f = fixture("one"), run = await f.start(), displayed = f.pending(run)[0]!;
  const checkpoint = structuredClone(run.checkpoints.at(-1)!);
  const steps = checkpoint.state.steps as JsonObject[];
  (steps.find(step => step.nodeId === "gate")!.waiting as JsonObject).input = { amount: 999 };
  await f.refuse(run, displayed.approvalId, checkpoint);
});

it("refuses a native alias after another checkpoint reviewed different arguments at the same node", async () => {
  const f = fixture("one"), run = await f.start(), displayed = f.pending(run)[0]!;
  const checkpoint = structuredClone(run.checkpoints.at(-1)!);
  const input = { amount: 999 };
  checkpoint.state.input = input;
  const steps = checkpoint.state.steps as JsonObject[];
  (steps.find(step => step.nodeId === "gate")!.waiting as JsonObject).input = input;
  const later = { ...run, checkpoints: [...run.checkpoints, { ...checkpoint, id: "later-review" }] };
  expect(f.lookup(later, displayed.approvalId)).toBeUndefined();
  await f.refuse(later, displayed.approvalId, undefined, { input });
});

it("refuses a node alias for two waiting map items", async () => {
  const f = fixture("map"), run = await f.start(), pending = f.pending(run);
  expect(pending.map(item => item.nodeId)).toEqual(["items", "items"]);
  expect(f.lookup(run, "items")).toBeUndefined();
  await f.refuse(run, "items");
});

it("applies the second map item's binding only to that item", async () => {
  const f = fixture("map"), run = await f.start(), [first, second] = f.pending(run);
  expect(first!.input).toEqual({ amount: 21 });
  expect(second!.input).toEqual({ amount: 34 });
  const next = await f.resume(run, second!.id);
  expect(next.status).toBe("waiting");
  expect(f.pending(next)).toMatchObject([{ approvalId: first!.approvalId, input: first!.input }]);
  expect(f.effect).toHaveBeenCalledTimes(1);
  await f.refuse({ ...next, id: run.id }, second!.id);
});
