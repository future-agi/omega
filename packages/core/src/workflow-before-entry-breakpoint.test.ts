// Deterministic tools only: entry breakpoints must precede every side effect.
import { describe, expect, it } from "vitest";
import { createOmega, decisionStep, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep, waitStep } from "./framework.js";
import { InMemoryWorkflowNodeCache } from "./workflow-node-cache.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflowCheckpoint, type AgentWorkflowStreamEvent } from "./workflow.js";
import { workflowRunBreakpointPause } from "./workflow-breakpoints.js";
import { claimWaitingWorkflowRun, saveClaimedWorkflowRun } from "./workflow-run-claim.js";
import { continueWorkflowRunRecord } from "./workflow-run-lineage.js";
import { InMemoryWorkflowRunStore, workflowApprovalQueue, workflowRunCheckpoint, workflowRunExpiresAt } from "./workflow-runs.js";

function fixture() {
  const calls: string[] = [];
  const entry = tool({
    name: "entry_effect", description: "Record the deterministic entry input.", inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => { calls.push(value); return { value }; }
  });
  const workflow = defineWorkflow({
    id: "entry-breakpoint", name: "Entry breakpoint",
    steps: [toolStep("entry", entry, { arguments: { value: "{{input.value}}" } }), outputStep("final")],
    edges: [{ id: "entry-final", source: "entry", target: "final" }]
  });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ trace });
  runtime.tools.register(entry);
  return { calls, workflow, trace, runtime, input: { input: { value: "original" } } };
}

function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

const breakpoints = { before: ["entry"] };

describe("before-entry workflow breakpoints", () => {
  it.each(["storeless", "sync", "async", "exit"] as const)("%s: checkpoints input before any step and resumes the entry exactly once", async (mode) => {
    const { calls, workflow, trace, runtime, input } = fixture();
    const persisted: AgentWorkflowCheckpoint[] = [];
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({
      runtime, breakpoints,
      ...(mode === "storeless" ? {} : { durability: mode, onCheckpoint: async (checkpoint: AgentWorkflowCheckpoint) => {
        await Promise.resolve();
        persisted.push(copy(checkpoint));
      } }),
      onEvent: (event) => {
        events.push(event);
        if (event.kind === "workflow.waiting" && mode !== "storeless") expect(persisted).toHaveLength(1);
      }
    });
    const pending = runner.run(workflow.workflow, input);
    await expect(pending).resolves.toMatchObject({ status: "waiting", supersteps: 0, steps: [] });
    const paused = await pending;
    expect(calls).toEqual([]);
    expect(paused.checkpoints).toHaveLength(1);
    const checkpoint = paused.checkpoints[0]!;
    expect(checkpoint).toMatchObject({
      phase: "after_superstep", superstep: -1, completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["entry"],
      state: { input: input.input, nodes: {}, steps: [] }
    });
    expect(workflowRunBreakpointPause(paused)).toEqual({
      kind: "breakpoint", checkpointId: checkpoint.id, before: ["entry"], after: [], nextNodeIds: ["entry"], reason: "Paused before entry."
    });
    expect(events.map((event) => event.kind)).toEqual(["workflow.started", "workflow.checkpointed", "workflow.waiting"]);
    expect(events.at(-1)).toMatchObject({ checkpoint, metadata: { breakpoint: workflowRunBreakpointPause(paused) } });
    expect(trace.events.at(-1)).toMatchObject({ kind: "workflow.waiting", data: { kind: "breakpoint", before: ["entry"] } });
    expect(trace.events.some((event) => event.kind === "workflow.failed")).toBe(false);
    expect(persisted).toEqual(mode === "storeless" ? [] : [checkpoint]);

    // A fresh runner and JSON checkpoint need no process-local "breakpoint consumed" flag.
    const resumed = await new AgentWorkflowRunner({ runtime, breakpoints, maxSupersteps: 2 }).resume(workflow.workflow, input, { checkpoint: copy(checkpoint) });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.map((step) => [step.nodeId, step.superstep])).toEqual([["entry", 0], ["final", 1]]);
    expect(calls).toEqual(["original"]);
    expect(workflowRunBreakpointPause(resumed)).toBeUndefined();
  });

  it("the app and in-memory run store expose the pause and continue the same durable run", async () => {
    const { calls, workflow, input } = fixture();
    const app = createOmega();
    const pending = app.runWorkflow(workflow, input.input, { breakpoints });
    await expect(pending).resolves.toMatchObject({ status: "waiting", steps: [] });
    const store = new InMemoryWorkflowRunStore();
    const stored = await store.save({ workflow: workflow.workflow, input, run: await pending });
    expect(workflowRunBreakpointPause((await store.get(stored.id))!.run)).toMatchObject({ before: ["entry"] });
    expect(workflowApprovalQueue([stored])).toEqual([]);
    expect(workflowRunExpiresAt(stored)).toBeUndefined();
    expect(calls).toEqual([]);
    const claim = await claimWaitingWorkflowRun(store, stored.id);
    const checkpoint = workflowRunCheckpoint(claim.record, "latest");
    const resumed = await createOmega().resumeWorkflow(workflow, input.input, {
      breakpoints, checkpoint: copy(checkpoint), previousSteps: stored.run.steps, previousCheckpoints: stored.run.checkpoints
    });
    const continued = await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
      record: claim.record, workflow: workflow.workflow, input, run: resumed, checkpointId: checkpoint.id, source: "test"
    }), claim.claimId);
    expect(continued).toMatchObject({ id: stored.id, status: "succeeded" });
    expect(await store.list()).toHaveLength(1);
    expect(calls).toEqual(["original"]);
    expect(workflowRunBreakpointPause(continued.run)).toBeUndefined();
  });

  it.each([false, true])("pauses the entire entry frontier, including siblings (explicit entries: %s)", async (explicit) => {
    const { runtime, input } = fixture();
    const workflow = {
      id: "siblings", name: "Sibling entries",
      nodes: [{ id: "left", kind: "input" as const }, { id: "right", kind: "input" as const }], edges: [],
      ...(explicit ? { entryNodeIds: ["left", "right"] } : {})
    };
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: () => ({ before: ["right"] }) });
    const pending = runner.run(workflow, input);
    await expect(pending).resolves.toMatchObject({ status: "waiting", steps: [] });
    const paused = await pending;
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ before: ["right"], nextNodeIds: ["left", "right"] });
    const resumed = await runner.resume(workflow, input, { checkpoint: copy(paused.checkpoints[0]!) });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["left", "right"]);
  });

  it.each(["before run", "workflow.started"])("cancellation at %s wins over the initial breakpoint", async (when) => {
    const { runtime, workflow, input, calls } = fixture();
    const controller = new AbortController();
    const events: AgentWorkflowStreamEvent[] = [];
    if (when === "before run") controller.abort("cancelled");
    const run = await new AgentWorkflowRunner({ runtime, breakpoints, onEvent: (event) => {
      events.push(event);
      if (when === "workflow.started" && event.kind === "workflow.started") controller.abort("cancelled");
    } }).run(workflow.workflow, { ...input, signal: controller.signal });
    expect(run.status).toBe("failed");
    expect(run.steps).toEqual([]);
    expect(calls).toEqual([]);
    expect(events.some((event) => event.kind === "workflow.waiting")).toBe(false);
    expect(events.at(-1)?.kind).toBe("workflow.failed");
    expect(workflowRunBreakpointPause(run)).toBeUndefined();
  });

  it("continues map items with the original parent input after a sibling produces a different value", async () => {
    const child = defineWorkflow({ name: "Item", steps: [inputStep("entry")] });
    const flow = defineWorkflow({ name: "Batch", steps: [mapStep("items", child), decisionStep("choice", { input: "chosen" })],
      entryNodeIds: ["items", "choice"], edges: [] });
    const input = { input: ["one", "two"] };
    const runner = new AgentWorkflowRunner({ breakpoints: { before: ["items:entry"] } });
    const baseline = await new AgentWorkflowRunner().run(flow.workflow, input);
    const paused = await runner.run(flow.workflow, input);
    expect(paused.status).toBe("waiting");
    const resumed = await runner.resume(flow.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!) });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.map(({ nodeId, superstep, input, output }) => ({ nodeId, superstep, input, output })))
      .toEqual(baseline.steps.map(({ nodeId, superstep, input, output }) => ({ nodeId, superstep, input, output })));
    expect(resumed.output).toEqual(baseline.output);
  });

  it("continues the checkpointed child even when another run has cached its enclosing step", async () => {
    const { calls, workflow: child, runtime, input } = fixture();
    const parent = defineWorkflow({ name: "Cached parent", steps: [subworkflowStep("nested", child, { cache: {} })], edges: [] });
    const nodeCache = new InMemoryWorkflowNodeCache();
    const runner = new AgentWorkflowRunner({ runtime, nodeCache, breakpoints: { before: ["nested:entry"] } });
    const paused = await runner.run(parent.workflow, input);
    expect(paused.status).toBe("waiting");
    expect((await new AgentWorkflowRunner({ runtime, nodeCache }).run(parent.workflow, input)).status).toBe("succeeded");
    const resumed = await runner.resume(parent.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!) });
    expect(calls).toEqual(["original", "original"]);
    expect(resumed.steps.at(-1)).toMatchObject({ status: "succeeded", childRuns: [{ status: "succeeded" }] });
  });

  it("finishes an interrupted parent superstep without spending another superstep", async () => {
    const child = defineWorkflow({ name: "Child", steps: [inputStep("entry")], edges: [] });
    const parent = defineWorkflow({ name: "Parent", steps: [subworkflowStep("nested", child)], edges: [] });
    const runner = new AgentWorkflowRunner({ maxSupersteps: 1, breakpoints: { before: ["nested:entry"] } });
    const input = { input: "original" };
    const paused = await runner.run(parent.workflow, input);
    expect(paused.status, JSON.stringify(paused.output)).toBe("waiting");
    const resumed = await runner.resume(parent.workflow, input, { checkpoint: copy(paused.checkpoints.at(-1)!) });
    expect(resumed).toMatchObject({ status: "succeeded", supersteps: 1, steps: [{ nodeId: "nested", superstep: 0, status: "succeeded" }] });
  });

  it("restores a settled tool sibling's command once across successive child pauses", async () => {
    let calls = 0;
    const choose = tool({ returnsCommand: true, name: "choose", description: "Route to the selected output.", inputSchema: {}, execute: () => {
      calls++;
      return { omegaCommand: { goto: "selected", payload: { selected: "chosen" } } };
    } });
    const child = defineWorkflow({ name: "Child", steps: [inputStep("first"), outputStep("last")] });
    const parent = defineWorkflow({ name: "Concurrent", steps: [subworkflowStep("nested", child), toolStep("choose", choose, { arguments: {} }),
      outputStep("selected"), outputStep("other")], entryNodeIds: ["nested", "choose"], edges: [
      { id: "selected-edge", source: "choose", target: "selected" }, { id: "other-edge", source: "choose", target: "other" }
    ] });
    const { runtime } = fixture();
    runtime.tools.register(choose);
    const runner = new AgentWorkflowRunner({ runtime, breakpoints: { before: ["nested:first", "nested:last"], after: ["choose"] } });
    const input = { input: "original" };
    const first = await runner.run(parent.workflow, input);
    expect(workflowRunBreakpointPause(first), JSON.stringify(first.output)).toMatchObject({ before: ["nested:first"], after: [] });
    const second = await runner.resume(parent.workflow, input, { checkpoint: copy(first.checkpoints.at(-1)!) });
    expect(workflowRunBreakpointPause(second)).toMatchObject({ before: ["nested:last"], after: [] });
    const committed = await runner.resume(parent.workflow, input, { checkpoint: copy(second.checkpoints.at(-1)!) });
    expect(workflowRunBreakpointPause(committed)).toMatchObject({ before: [], after: ["choose"], nextNodeIds: ["selected"] });
    const finished = await runner.resume(parent.workflow, input, {
      checkpoint: copy(committed.checkpoints.at(-1)!), previousSteps: committed.steps
    });
    expect(finished.status).toBe("succeeded");
    expect(finished.steps.map(step => [step.nodeId, step.superstep])).toEqual([["nested", 0], ["choose", 0], ["selected", 1]]);
    expect(finished.steps.at(-1)?.input).toBe("chosen");
    expect(calls).toBe(1);
  });

  it("keeps normal wait accounting when a parent sibling also requires a resume", async () => {
    const child = defineWorkflow({ name: "Child", steps: [inputStep("entry")], edges: [] });
    const parent = defineWorkflow({ name: "Mixed", steps: [subworkflowStep("nested", child), waitStep("answer")],
      entryNodeIds: ["nested", "answer"], edges: [] });
    const runner = new AgentWorkflowRunner({ breakpoints: { before: ["nested:entry"] } });
    const input = { input: "original" };
    const paused = await runner.run(parent.workflow, input);
    expect(workflowRunBreakpointPause(paused)).toBeUndefined();
    const resumed = await runner.resume(parent.workflow, { ...input, metadata: { workflowResumes: { answer: "yes" } } },
      { checkpoint: copy(paused.checkpoints.at(-1)!) });
    expect(resumed).toMatchObject({ status: "succeeded", supersteps: 2 });
    expect(resumed.steps.at(-1)).toMatchObject({ nodeId: "answer", superstep: 1, status: "succeeded" });
  });

  it("without a breakpoint runs normally without an initial checkpoint", async () => {
    const { runtime, workflow, input, calls } = fixture();
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, input);
    expect(run.status).toBe("succeeded");
    expect(run.steps.map((step) => [step.nodeId, step.superstep])).toEqual([["entry", 0], ["final", 1]]);
    expect(run.checkpoints.map((checkpoint) => [checkpoint.phase, checkpoint.superstep])).toEqual([
      ["after_superstep", 0], ["after_superstep", 1], ["finished", 1]
    ]);
    expect(calls).toEqual(["original"]);
  });

  it.each([
    [{ before: ["unknown"] }, "breakpoint_unknown_node"],
    [{ after: ["unknown"] }, "breakpoint_unknown_node"]
  ])("still refuses %j before executing anything", async (invalid, code) => {
    const { runtime, workflow, input, calls } = fixture();
    await expect(new AgentWorkflowRunner({ runtime, breakpoints: invalid }).run(workflow.workflow, input)).rejects.toMatchObject({ code });
    expect(calls).toEqual([]);
  });
});
