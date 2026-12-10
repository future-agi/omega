// Breakpoints on workflow runs. Every model is scripted (deterministic).
import { describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  subworkflowStep,
  tool,
  toolStep
} from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflowStreamEvent } from "./workflow.js";
import { WorkflowBreakpointError, workflowRunBreakpointPause, type WorkflowBreakpoints } from "./workflow-breakpoints.js";
import { claimWaitingWorkflowRun, saveClaimedWorkflowRun } from "./workflow-run-claim.js";
import { continueWorkflowRunRecord } from "./workflow-run-lineage.js";
import {
  InMemoryWorkflowRunStore,
  workflowApprovalQueue,
  workflowRunApprovalRequests,
  workflowRunCheckpoint,
  workflowRunExpiresAt
} from "./workflow-runs.js";

const MODEL_ID = "breakpoints-scripted-deterministic";

/** input -> draft (scripted agent) -> lookup (carried tool) -> final, on a fresh app. */
function quick(turns = 1) {
  const model = scriptedModel({ id: MODEL_ID, turns: Array.from({ length: turns }, (_, index) => `Draft ${index + 1}.`) });
  const lookups: string[] = [];
  const lookup = tool({
    name: "quick_lookup",
    description: "Look up an order.",
    inputSchema: { orderId: "string" },
    execute: async ({ orderId }: { orderId: string }) => { lookups.push(orderId); return { orderId, status: "shipped" }; }
  });
  const drafter = agent({ id: "drafter", name: "Drafter", model: MODEL_ID, instructions: "Draft a reply.", memory: false });
  const workflow = defineWorkflow({
    id: "quick",
    name: "Quick",
    steps: [inputStep("input"), agentStep("draft", drafter), toolStep("lookup", lookup, { arguments: { orderId: "A-1" } }), outputStep("final")]
  });
  const trace = new InMemoryTraceSink();
  const app = createOmega({ providers: [model], trace });
  const events: AgentWorkflowStreamEvent[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => { events.push(event); };
  return { app, model, workflow, trace, events, onEvent, lookups };
}

async function refusal(promise: Promise<unknown>): Promise<WorkflowBreakpointError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(WorkflowBreakpointError);
  return error as WorkflowBreakpointError;
}

describe("workflow breakpoints, scripted (deterministic) model", () => {
  it.each([
    [{ after: ["nowhere"] }, "breakpoint_unknown_node", "nowhere"],
    [{ before: ["nowhere"] }, "breakpoint_unknown_node", "nowhere"],
    [{ after: "draft" } as unknown as WorkflowBreakpoints, "breakpoint_invalid", undefined]
  ] as const)("scripted (deterministic): %j is refused with %s before any step runs or any tool is registered", async (breakpoints, code, nodeId) => {
    const { app, model, workflow, trace, events, onEvent, lookups } = quick();
    const error = await refusal(app.runWorkflow(workflow, "Where is A-1?", { breakpoints, onEvent }));
    expect(error).toMatchObject({ code, nodeId, name: "WorkflowBreakpointError" });
    expect(events).toEqual([]);
    expect(trace.events.map((event) => event.kind)).not.toContain("workflow.started");
    expect(model.calls).toBe(0);
    expect(lookups).toEqual([]);
    expect(app.tools.get("quick_lookup")).toBeUndefined();
  });

  it.each([
    ["before", "input", -1, "input", 0], ["before", "lookup", 1, "lookup", 0], ["after", "lookup", 2, "final", 1]
  ] as const)("pauses %s the child step %s and continues the same durable run without replay", async (side, local, superstep, next, priorCalls) => {
    const { app, model, workflow: child, lookups } = quick();
    const flow = defineWorkflow({ name: "Orders", steps: [subworkflowStep("route", child), outputStep("done")] });
    const breakpoints = { [side]: [`route:${local}`] };
    const input = { input: "Where is A-1?" };
    const paused = await app.runWorkflow(flow, input.input, { breakpoints });
    const store = new InMemoryWorkflowRunStore();
    const saved = await store.save({ workflow: flow.workflow, input, run: paused });
    const checkpoint = workflowRunCheckpoint(saved, "latest");
    expect(workflowRunBreakpointPause(saved.run)).toMatchObject({ checkpointId: checkpoint.id, [side]: [`route:${local}`], nextNodeIds: [`route:${next}`] });
    expect(checkpoint).toMatchObject({ phase: "waiting", nextNodeIds: ["route"] });
    expect(paused.steps.at(-1)?.childRuns?.[0]?.checkpoint).toMatchObject({ phase: "after_superstep", superstep, nextNodeIds: [next] });
    expect(lookups).toHaveLength(priorCalls);
    const claim = await claimWaitingWorkflowRun(store, saved.id);
    const run = await app.resumeWorkflow(flow, input.input, { checkpoint, breakpoints });
    const finished = await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
      record: claim.record, workflow: flow.workflow, input, run, checkpointId: checkpoint.id, source: "test"
    }), claim.claimId);
    expect(finished).toMatchObject({ id: saved.id, status: "succeeded" });
    expect(lookups).toEqual(["A-1"]);
    expect(model.calls).toBe(1);
  });

  it("pauses every local map item and resumes each from its own child checkpoint", async () => {
    const { app, workflow: child, lookups, model } = quick(2);
    const flow = defineWorkflow({ name: "Orders", steps: [mapStep("orders", child)] });
    const input = ["first", "second"];
    const breakpoints = { before: ["orders:lookup"] };
    const run = await app.runWorkflow(flow, input, { breakpoints });
    expect(workflowRunBreakpointPause(run)).toMatchObject({ before: ["orders:lookup"], nextNodeIds: ["orders:lookup"] });
    expect(lookups).toHaveLength(0);
    const finished = await app.resumeWorkflow(flow, input, { breakpoints, checkpoint: run.checkpoints.at(-1)! });
    expect(finished.status).toBe("succeeded");
    expect(lookups).toHaveLength(2);
    expect(model.calls).toBe(2);
  });

  it("ignores a live child breakpoint that cannot identify one declared step", async () => {
    const { app } = quick();
    const first = defineWorkflow({ name: "First", steps: [inputStep("b:c")] });
    const second = defineWorkflow({ name: "Second", steps: [inputStep("c")] });
    const flow = defineWorkflow({ name: "Ambiguous", steps: [inputStep("start"), subworkflowStep("a", first), subworkflowStep("a:b", second)] });
    let points: WorkflowBreakpoints = {};
    expect(await refusal(app.runWorkflow(flow, "input", { breakpoints: { before: ["a:b:c"] } }))).toMatchObject({ code: "breakpoint_invalid", nodeId: "a:b:c" });
    const result = await app.runWorkflow(flow, "input", { breakpoints: () => points, onEvent(event) {
      if (event.kind === "workflow.step.finished" && event.nodeId === "start") points = { before: ["a:b:c"] };
    } });
    expect(result.status).toBe("succeeded");
  });

  it("refuses a breakpoint shared by a root and a qualified child", async () => {
    const { app, workflow: child, model } = quick();
    const flow = defineWorkflow({ name: "Orders", steps: [subworkflowStep("route", child), outputStep("route:lookup")] });
    await expect(app.runWorkflow(flow, "order", { breakpoints: { before: ["route:lookup"] } })).rejects.toMatchObject({
      code: "breakpoint_invalid", nodeId: "route:lookup"
    });
    expect(model.calls).toBe(0);
    // From one level up the literal child node and the grandchild still produce the same id: it stays ambiguous.
    const outer = defineWorkflow({ name: "Dispatch", steps: [subworkflowStep("orders", flow)] });
    await expect(app.runWorkflow(outer, "order", { breakpoints: { before: ["orders:route:lookup"] } })).rejects.toMatchObject({
      code: "breakpoint_invalid", nodeId: "orders:route:lookup"
    });
    expect(model.calls).toBe(0);
  });

  // Merge with MA14 (review #4482): a "stateless" child keeps no checkpoint and cannot pause, so a breakpoint inside
  // it is not projected. A startup id naming its child is unknown, and a live addition is ignored, so the run neither
  // fails after the child's work has run nor loses state.
  it("refuses a startup breakpoint inside a stateless child and ignores one added live", async () => {
    const { app, workflow: child, model } = quick();
    const flow = defineWorkflow({ name: "Orders", steps: [inputStep("start"), subworkflowStep("route", child, { persistence: "stateless" }), outputStep("done")] });
    await expect(app.runWorkflow(flow, "order", { breakpoints: { before: ["route:lookup"] } })).rejects.toMatchObject({
      code: "breakpoint_unknown_node", nodeId: "route:lookup"
    });
    expect(model.calls).toBe(0);
    let points: WorkflowBreakpoints = {};
    const run = await app.runWorkflow(flow, "order", { breakpoints: () => points, onEvent(event) {
      if (event.kind === "workflow.step.finished" && event.nodeId === "start") points = { before: ["route:lookup"] };
    } });
    expect(run.status).toBe("succeeded");
  });

  it("ignores a live breakpoint shared by a root and a qualified child", async () => {
    const { app, workflow: child } = quick();
    const flow = defineWorkflow({ name: "Orders", steps: [inputStep("start"), subworkflowStep("route", child), outputStep("route:lookup")] });
    let points: WorkflowBreakpoints = {};
    const run = await app.runWorkflow(flow, "order", { breakpoints: () => points, onEvent(event) {
      if (event.kind === "workflow.step.finished" && event.nodeId === "start") points = { before: ["route:lookup"] };
    } });
    expect(run.status).toBe("succeeded");
  });

  it("validates a breakpoint list declared by a getter before execution", async () => {
    const { app, workflow, model } = quick();
    class Points {
      get after() { return ["absent"]; }
    }
    await expect(app.runWorkflow(workflow, "order", { breakpoints: new Points() })).rejects.toMatchObject({
      code: "breakpoint_unknown_node", nodeId: "absent"
    });
    expect(model.calls).toBe(0);
  });

  it("projects a breakpoint list declared by a getter into its child", async () => {
    const { app, workflow: child, lookups } = quick();
    const flow = defineWorkflow({ name: "Orders", steps: [subworkflowStep("route", child)] });
    class Points {
      constructor(private readonly id: string) {}
      get before() { return [this.id]; }
    }
    const paused = await app.runWorkflow(flow, "order", { breakpoints: new Points("route:lookup") });
    expect(workflowRunBreakpointPause(paused)?.before).toEqual(["route:lookup"]);
    expect(lookups).toEqual([]);
  });

  it("ignores breakpoint lists from Object.prototype at live checkpoints", async () => {
    const { app, workflow } = quick();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "after");
    const run = await (async () => {
      Object.defineProperty(Object.prototype, "after", { configurable: true, value: ["draft"] });
      try {
        return await app.runWorkflow(workflow, "order", { breakpoints: {} });
      } finally {
        if (previous) Object.defineProperty(Object.prototype, "after", previous);
        else Reflect.deleteProperty(Object.prototype, "after");
      }
    })();
    expect(run.status).toBe("succeeded");
  });

  it("reports a completed sibling's after point when its barrier commits", async () => {
    const { app } = quick();
    const child = defineWorkflow({ name: "Child", steps: [inputStep("entry")] });
    const flow = defineWorkflow({ name: "Together", steps: [subworkflowStep("route", child), inputStep("audit"), outputStep("end")],
      entryNodeIds: ["route", "audit"], edges: [{ id: "finish", source: "audit", target: "end" }] });
    const breakpoints = { before: ["route:entry"], after: ["audit"] };
    const paused = await app.runWorkflow(flow, "x", { breakpoints });
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ before: ["route:entry"], after: [], nextNodeIds: ["route:entry"] });
    const committed = await app.resumeWorkflow(flow, "x", { checkpoint: paused.checkpoints.at(-1)!, breakpoints });
    expect(workflowRunBreakpointPause(committed)).toMatchObject({ before: [], after: ["audit"], nextNodeIds: ["end"] });
    const done = await app.resumeWorkflow(flow, "x", { checkpoint: committed.checkpoints.at(-1)!, previousSteps: committed.steps, breakpoints });
    expect(done.status).toBe("succeeded");
    expect(done.steps.filter(step => step.nodeId === "audit")).toHaveLength(1);
  });

  it("refuses missing child and grandchild breakpoint targets before execution", async () => {
    const { app, workflow, model } = quick();
    const child = defineWorkflow({ name: "Dispatch", steps: [subworkflowStep("nested", workflow), outputStep("end")] });
    const flow = defineWorkflow({ name: "Orders", steps: [subworkflowStep("route", child)] });
    for (const [nodeId, code] of [["route:missing", "breakpoint_unknown_node"], ["route:nested:missing", "breakpoint_unknown_node"]]) {
      expect(await refusal(app.runWorkflow(flow, "order", { breakpoints: { after: [nodeId!] } }))).toMatchObject({ code, nodeId });
    }
    expect(model.calls).toBe(0);
  });

  it("pauses after a child's terminal step and finishes on resume", async () => {
    const { app } = quick();
    const entries: string[] = [];
    const record = tool({
      name: "record_entry", description: "Record the order.", inputSchema: { order: "string" },
      execute: ({ order }: { order: string }) => { entries.push(order); return { order, recorded: entries.length }; }
    });
    const child = defineWorkflow({ name: "Child", outputNodeId: "entry", steps: [toolStep("entry", record, { arguments: { order: "{{input}}" } })] });
    const flow = defineWorkflow({ name: "Orders", steps: [subworkflowStep("route", child), outputStep("end")] });
    const baseline = await app.runWorkflow(flow, "x");
    expect(baseline.status).toBe("succeeded");
    entries.length = 0;
    const breakpoints = { after: ["route:entry"] };
    const paused = await app.runWorkflow(flow, "x", { breakpoints });
    expect(workflowRunBreakpointPause(paused)?.after).toEqual(["route:entry"]);
    expect(entries).toEqual(["x"]);
    const done = await app.resumeWorkflow(flow, "x", { checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, breakpoints });
    expect(done.status).toBe("succeeded");
    expect(entries).toEqual(["x"]);
    const content = (output: unknown) => (output as { content: unknown }).content;
    expect(content(done.output)).toEqual(content(baseline.output));
    expect(content(done.output)).toEqual({ order: "x", recorded: 1 });
  });

  it("scripted (deterministic): a bare runner refuses impossible breakpoints on run and on resume", async () => {
    const { app, workflow } = quick();
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, breakpoints: { after: ["absent"] } });
    expect((await refusal(runner.run(workflow.workflow, { input: "x" }))).code).toBe("breakpoint_unknown_node");
    const checkpoint = { id: "cp", phase: "after_superstep" as const, superstep: 0, createdAt: new Date().toISOString(),
      completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: [], nextNodeIds: ["draft"], state: {} };
    expect((await refusal(runner.resume(workflow.workflow, { input: "x" }, { checkpoint }))).code).toBe("breakpoint_unknown_node");
  });

  it("scripted (deterministic): before:['final'] pauses as a waiting breakpoint run that never emits or records workflow.failed", async () => {
    const { app, workflow, trace, events, onEvent, lookups } = quick();
    const run = await app.runWorkflow(workflow, "Where is A-1?", { breakpoints: { before: ["final"] }, onEvent });
    expect(run.status).toBe("waiting");
    const last = run.checkpoints.at(-1)!;
    expect(last).toMatchObject({ phase: "after_superstep", nextNodeIds: ["final"] });
    expect(run.output).toEqual({ waiting: { kind: "breakpoint", checkpointId: last.id, before: ["final"], after: [], nextNodeIds: ["final"],
      reason: "Paused before final." } });
    expect(workflowRunBreakpointPause(run)).toEqual((run.output as { waiting: unknown }).waiting);
    expect(run.steps.map((item) => item.nodeId)).toEqual(["input", "draft", "lookup"]);
    expect(lookups).toEqual(["A-1"]);
    expect(events.map((event) => event.kind)).not.toContain("workflow.failed");
    expect(events.at(-1)).toMatchObject({ kind: "workflow.waiting", workflowRunId: run.id, metadata: { breakpoint: { kind: "breakpoint" } } });
    expect(trace.events.map((event) => event.kind)).not.toContain("workflow.failed");
    expect(trace.events.at(-1)).toMatchObject({ kind: "workflow.waiting", data: { kind: "breakpoint", checkpointId: last.id } });
  });

  it("scripted (deterministic): after:['draft'] pauses once the draft finishes, and resumeWorkflow continues past it to succeeded", async () => {
    const { app, model, workflow, lookups } = quick();
    const breakpoints = { after: ["draft"] };
    const paused = await app.runWorkflow(workflow, "Where is A-1?", { breakpoints });
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ before: [], after: ["draft"], nextNodeIds: ["lookup"] });
    expect(lookups).toEqual([]);
    const resumed = await app.resumeWorkflow(workflow, "Where is A-1?", {
      breakpoints, checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(workflowRunBreakpointPause(resumed)).toBeUndefined();
    expect(lookups).toEqual(["A-1"]);
    expect(model.calls).toBe(1);
  });

  it("scripted (deterministic): a breakpoint function is read at every checkpoint, so it can change while the run is live", async () => {
    const { app, workflow } = quick();
    let current: WorkflowBreakpoints = {};
    const onEvent = (event: AgentWorkflowStreamEvent) => {
      if (event.kind === "workflow.step.finished" && event.nodeId === "draft") current = { before: ["final"] };
    };
    const run = await app.runWorkflow(workflow, "Where is A-1?", { breakpoints: () => current, onEvent });
    expect(workflowRunBreakpointPause(run)).toMatchObject({ before: ["final"] });
  });

  it("scripted (deterministic): a pause after an answered approval is neither a pending approval nor an expiring wait", async () => {
    const { app, model, workflow } = quick(1);
    const reviewed = defineWorkflow({
      id: "reviewed",
      name: "Reviewed",
      steps: [
        inputStep("input"),
        approvalStep("review", { approvalId: "release", expiresAfterMs: 60_000 }),
        ...workflow.workflow.nodes.slice(1).map((node) => ({ node }))
      ],
      edges: [
        { id: "e1", source: "input", target: "review" },
        { id: "e2", source: "review", target: "draft" },
        { id: "e3", source: "draft", target: "lookup" },
        { id: "e4", source: "lookup", target: "final" }
      ]
    });
    const graph = { ...reviewed, agents: workflow.agents, tools: workflow.tools };
    const store = new InMemoryWorkflowRunStore();
    const input = { input: "Where is A-1?" };
    const waiting = await app.runWorkflow(graph, input.input);
    const stored = await store.save({ workflow: graph.workflow, input, run: waiting });
    expect(workflowApprovalQueue([stored])).toHaveLength(1);
    expect(workflowRunExpiresAt(stored)).toBeDefined();

    const claim = await claimWaitingWorkflowRun(store, stored.id);
    const approved = { metadata: { workflowApprovals: { release: true } } };
    const checkpoint = workflowRunCheckpoint(claim.record, "latest");
    const paused = await app.resumeWorkflow(graph, input.input, {
      ...approved, breakpoints: { before: ["final"] }, checkpoint, previousSteps: stored.run.steps, previousCheckpoints: stored.run.checkpoints
    });
    const record = await saveClaimedWorkflowRun(store, continueWorkflowRunRecord({
      record: claim.record, workflow: graph.workflow, input: { ...input, ...approved }, run: paused, checkpointId: checkpoint.id, source: "test"
    }), claim.claimId);
    expect(record).toMatchObject({ id: stored.id, status: "waiting" });
    expect(workflowRunBreakpointPause(record.run)).toMatchObject({ before: ["final"] });
    // The older approval checkpoint is still in the run, answered: it must not come back as pending.
    expect(record.run.checkpoints.some((item) => item.phase === "waiting")).toBe(true);
    expect(workflowRunApprovalRequests(record)).toEqual([]);
    expect(workflowApprovalQueue([record])).toEqual([]);
    expect(workflowRunExpiresAt(record)).toBeUndefined();
    expect(model.calls).toBe(1);
  });

  it("scripted (deterministic): resumeWorkflow attaches the guardrail checks app preparation selects, not only the spec's own", async () => {
    const model = scriptedModel({ id: MODEL_ID, turns: ["Draft with a secret."] });
    const drafter = agent({
      id: "guarded-drafter", name: "Drafter", model: MODEL_ID, instructions: "Draft a reply.", memory: false,
      guardrails: [{ id: "policy", description: "Reply policy", severity: "warn", stages: ["output"],
        check: () => ({ action: "redact", text: "spec check ran", reason: "spec check" }) }]
    });
    // The workflow carries an explicit check for the same id; only app preparation selects it over the spec's.
    const selected = { ...drafter, guardrailChecks: [{ id: "policy", stages: ["output" as const],
      check: () => ({ action: "redact" as const, text: "selected check ran", reason: "selected check" }) }] };
    const workflow = defineWorkflow({ id: "selected", name: "Selected", steps: [inputStep("input"), agentStep("draft", selected), outputStep("final")] });
    const paused = await createOmega({ providers: [model] }).runWorkflow(workflow, "x", { breakpoints: { before: ["draft"] } });
    expect(workflowRunBreakpointPause(paused)).toMatchObject({ before: ["draft"] });
    expect(model.calls).toBe(0);
    const resumed = await createOmega({ providers: [model] }).resumeWorkflow(workflow, "x", {
      checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps, previousCheckpoints: paused.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    const draft = resumed.steps.find((item) => item.nodeId === "draft")!.output as { content: string; guardrails: unknown[] };
    expect(draft.content).toBe("selected check ran");
    expect(draft.guardrails[0]).toMatchObject({ guardrailId: "policy", action: "redacted", reason: "selected check" });
  });

  it("scripted (deterministic): an approval wait is not read as a breakpoint pause", async () => {
    const { app, workflow } = quick(1);
    const graph = defineWorkflow({ id: "gate", name: "Gate", steps: [inputStep("input"), approvalStep("review"), outputStep("final")] });
    const waiting = await app.runWorkflow(graph, "x");
    expect(waiting.status).toBe("waiting");
    expect(workflowRunBreakpointPause(waiting)).toBeUndefined();
    const done = await app.runWorkflow(workflow, "x");
    expect(done.status).toBe("succeeded");
    expect(workflowRunBreakpointPause(done)).toBeUndefined();
  });
});
