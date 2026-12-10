// Under a changed graph every fork plan, commitWorkflowStateUpdate and updateWorkflowState refuse unless the caller
// passes allowGraphChange: true. Deterministic fixtures: tool steps with counters, an approval gate and an in-memory
// store; no model, no network.
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  InMemoryWorkflowChildCheckpointStore,
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  ToolRegistry,
  approvalStep,
  commitWorkflowStateUpdate,
  createOmega,
  defineTool,
  defineWorkflow,
  inputStep,
  mapStep,
  outputStep,
  planWorkflowFork,
  planWorkflowForkAsync,
  subworkflowStep,
  tool,
  toolStep,
  updateWorkflowState,
  workflowEdge,
  workflowGraphFingerprint,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type WorkflowForkRequest
} from "./index.js";

const APPROVE = { workflowApprovals: { release: { approved: true } } };
const CHANGED = "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.";
const UNFINGERPRINTED = "This workflow checkpoint has no graph fingerprint. Resume with allowUnfingerprintedCheckpoint: true to accept it unchecked.";
const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed; changes to the graph since it was written are not checked.";
const GRAPH_CHANGE_WARNING = "A workflow checkpoint was used under a changed graph because allowGraphChange is true; finished steps keep the outputs of the graph they ran under.";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const fingerprintOf = (checkpoint: unknown) => (checkpoint as { readonly graphFingerprint?: string }).graphFingerprint;
/** Adds fields the request types of the tests-only commit do not declare yet. */
const withFields = <T extends object>(base: T, extra: Record<string, unknown>) => ({ ...base, ...extra }) as never;
type Refusal = Error & { readonly code?: string; readonly checkpointId?: string };

async function caught(promise: Promise<unknown>): Promise<Refusal> {
  return promise.then(() => { throw new Error("Expected a graph change refusal"); }, (error: unknown) => error as Refusal);
}

function thrown(run: () => unknown): Refusal {
  try {
    run();
  } catch (error) {
    return error as Refusal;
  }
  throw new Error("Expected a graph change refusal");
}

/** Runs `body` with console.warn captured; returns how many calls carried exactly `text`. */
async function warnings(text: string, body: () => unknown): Promise<number> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await body();
    return warn.mock.calls.filter((call) => call[0] === text).length;
  } finally {
    warn.mockRestore();
  }
}

function harness() {
  const counts = { review: 0, ship: 0 };
  const reviewTool = tool({
    name: "review_tool", description: "Review a topic.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { counts.review += 1; return { topic }; }
  });
  const shipTool = tool({
    name: "ship_tool", description: "Ship a topic.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { counts.ship += 1; return { shipped: topic }; }
  });
  const runtime = new OmegaRuntime();
  for (const item of [reviewTool, shipTool]) runtime.tools.register(item);
  const runner = new AgentWorkflowRunner({ runtime });

  // input -> review (tool) -> gate (approval "release") -> ship (tool) -> final, with fixed edge ids.
  function flow(variant: "v1" | "config" = "v1") {
    return defineWorkflow({
      id: "release-flow",
      name: "Release flow",
      steps: [
        inputStep(),
        toolStep("review", reviewTool, { arguments: { topic: variant === "config" ? "b" : "a" } }),
        approvalStep("gate", { approvalId: "release", reason: "Approve the release." }),
        toolStep("ship", shipTool, { arguments: { topic: "a" } }),
        outputStep("final")
      ],
      outputNodeId: "final",
      edges: [
        workflowEdge("input", "review", { id: "e1" }),
        workflowEdge("review", "gate", { id: "e2" }),
        workflowEdge("gate", "ship", { id: "e3" }),
        workflowEdge("ship", "final", { id: "e4" })
      ]
    });
  }

  async function parked() {
    const run = await runner.run(flow().workflow, { input: "go" });
    expect(run.status).toBe("waiting");
    const afterReview = run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("review"))!;
    expect(afterReview).toBeDefined();
    const source = { workflow: flow().workflow, input: { input: "go" }, steps: run.steps, checkpoints: run.checkpoints };
    return { run, source, afterReview, first: run.checkpoints.find((item) => item.phase === "after_superstep")! };
  }
  const resume = (workflow: AgentWorkflow, plan: ReturnType<typeof planWorkflowFork>) => runner.resume(workflow, { ...plan.input, metadata: APPROVE }, {
    checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
  });
  return { counts, flow, parked, resume };
}

const topicPatch = [{ nodeId: "review", op: "replace" as const, path: "/content/topic", value: "patched" }];

describe("fork plans under a changed graph", () => {
  it("a replay under a changed graph is refused before any step runs", async () => {
    const h = harness();
    const { source, first } = await h.parked();
    const changed = h.flow("config").workflow;
    expect(workflowGraphFingerprint(changed)).not.toBe(workflowGraphFingerprint(h.flow().workflow));
    const before = { ...h.counts };
    const error = thrown(() => planWorkflowFork({ source, workflow: changed, checkpointId: first.id }));
    expect(error).toMatchObject({ name: "WorkflowGraphChangedError", code: "workflow_graph_changed", checkpointId: first.id });
    expect(error.message).toBe(CHANGED);
    expect(h.counts).toEqual(before);
  });

  it("a replay with allowGraphChange: true carries the new fingerprint, resumes with no other switch and warns once", async () => {
    const h = harness();
    const { source, first } = await h.parked();
    const changed = h.flow("config").workflow;
    let plan: ReturnType<typeof planWorkflowFork> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, () => {
      plan = planWorkflowFork(withFields({ source, workflow: changed, checkpointId: first.id }, { allowGraphChange: true }));
    });
    expect(count).toBe(1);
    expect(fingerprintOf(plan!.checkpoint)).toBe(workflowGraphFingerprint(changed));
    expect(fingerprintOf(first)).toBe(workflowGraphFingerprint(h.flow().workflow));
    const done = await h.resume(changed, plan!);
    expect(done.status).toBe("succeeded");
    expect(h.counts.ship).toBe(1);
  });

  it("a replay under the unchanged graph keeps the stamp and resumes with no warning", async () => {
    const h = harness();
    const { source, first } = await h.parked();
    const same = h.flow().workflow;
    let plan: ReturnType<typeof planWorkflowFork> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, () => { plan = planWorkflowFork({ source, workflow: same, checkpointId: first.id }); });
    expect(count).toBe(0);
    expect(fingerprintOf(plan!.checkpoint)).toBe(fingerprintOf(first));
    const done = await h.resume(same, plan!);
    expect(done.status).toBe("succeeded");
  });

  it("a patched fork under a changed graph is refused without allowGraphChange, and with it carries the new fingerprint, resumes and warns once", async () => {
    const h = harness();
    const { source, afterReview } = await h.parked();
    const changed = h.flow("config").workflow;
    const refusal = thrown(() => planWorkflowFork({ source, workflow: changed, checkpointId: afterReview.id, patch: topicPatch }));
    expect(refusal).toMatchObject({ code: "workflow_graph_changed", checkpointId: afterReview.id });
    expect(refusal.message).toBe(CHANGED);

    let plan: ReturnType<typeof planWorkflowFork> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, () => {
      plan = planWorkflowFork(withFields({ source, workflow: changed, checkpointId: afterReview.id, patch: topicPatch }, { allowGraphChange: true }));
    });
    expect(count).toBe(1);
    expect(plan!.checkpoint.id).not.toBe(afterReview.id);
    expect(fingerprintOf(plan!.checkpoint)).toBe(workflowGraphFingerprint(changed));
    const done = await h.resume(changed, plan!);
    expect(done.status).toBe("succeeded");
  });

  it("a patched fork under the unchanged graph keeps the stamp and resumes with no switch and no warning", async () => {
    const h = harness();
    const { source, afterReview } = await h.parked();
    const same = h.flow().workflow;
    let plan: ReturnType<typeof planWorkflowFork> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, () => {
      plan = planWorkflowFork({ source, workflow: same, checkpointId: afterReview.id, patch: topicPatch });
    });
    expect(count).toBe(0);
    expect(fingerprintOf(plan!.checkpoint)).toBe(fingerprintOf(afterReview));
    const done = await h.resume(same, plan!);
    expect(done.status).toBe("succeeded");
  });
});

/** The deepest `workflow` config in a graph (a copy), edited so its fingerprint differs. */
function changeDeepest(workflow: AgentWorkflow, nodeId: string): AgentWorkflow {
  const copy = clone(workflow);
  let level: AgentWorkflow = copy;
  for (;;) {
    const holder = level.nodes.find((node) => typeof (node.config as { workflow?: unknown } | undefined)?.workflow === "object");
    if (holder === undefined) break;
    level = (holder.config as { workflow: AgentWorkflow }).workflow;
  }
  const node = level.nodes.find((item) => item.id === nodeId)!;
  node.config = { ...(node.config as JsonObject), failOnError: false };
  return copy;
}

describe("async and child fork plans under a changed graph", () => {
  it("planWorkflowForkAsync with or without a patch under a changed graph is refused, and plans with one warning under allowGraphChange: true", async () => {
    const h = harness();
    const { source, afterReview } = await h.parked();
    const changed = h.flow("config").workflow;
    // No child address: the async planner delegates to the synchronous one.
    for (const patch of [undefined, topicPatch]) {
      const request = { source, workflow: changed, checkpointId: afterReview.id, ...(patch === undefined ? {} : { patch }) };
      const error = await caught(planWorkflowForkAsync(request));
      expect(error).toMatchObject({ code: "workflow_graph_changed", checkpointId: afterReview.id });
      expect(error.message).toBe(CHANGED);
      let plan: Awaited<ReturnType<typeof planWorkflowForkAsync>> | undefined;
      const count = await warnings(GRAPH_CHANGE_WARNING, async () => { plan = await planWorkflowForkAsync(withFields(request, { allowGraphChange: true })); });
      expect(count).toBe(1);
      expect(fingerprintOf(plan!.checkpoint)).toBe(workflowGraphFingerprint(changed));
    }

    // A deeper child: three levels, the deepest level's graph changed.
    const calls: string[] = [];
    const work = (name: string, inputFrom?: string) => toolStep(name, tool({
      name, description: `Deterministic ${name}.`, inputSchema: { type: "object" },
      execute(input) { calls.push(name); return { value: `${String(input.value)}:${name}` }; }
    }), { ...(inputFrom === undefined ? {} : { inputFrom }), failOnError: true });
    const leaf = defineWorkflow({ id: "C", name: "Leaf", steps: [work("c1"), work("c2", "nodes.c1.content"), outputStep("done", { inputFrom: "nodes.c2.content" })] });
    const mid = defineWorkflow({ id: "L2", name: "Level 2", steps: [inputStep("input"), subworkflowStep("N2", leaf), outputStep("done", { inputFrom: "nodes.N2" })] });
    const top = defineWorkflow({ id: "L1", name: "Level 1", steps: [inputStep("input"), subworkflowStep("N1", mid), outputStep("done", { inputFrom: "nodes.N1" })] });
    const app = createOmega({ tools: top.tools });
    const store = new InMemoryWorkflowChildCheckpointStore();
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0]);
    const original = clone(await runner.run(top.workflow, { input: { value: "a" } }));
    expect(original.status).toBe("succeeded");
    const stepChild = (checkpoint: AgentWorkflowCheckpoint, nodeId: string) => (checkpoint.state.steps as unknown as Array<{ nodeId?: string; childRuns?: Array<{ runId: string }> }>)
      .filter((step) => step.nodeId === nodeId).flatMap((step) => step.childRuns ?? []).at(-1)!;
    const topLast = original.checkpoints.at(-1)!;
    const midHistory = await store.childCheckpoints(stepChild(topLast, "N1").runId);
    const leafHistory = await store.childCheckpoints(stepChild(midHistory.at(-1)!, "N2").runId);
    const at = leafHistory.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("c1") && !item.completedNodeIds.includes("c2"))!;
    expect(at).toBeDefined();
    const deepChanged = changeDeepest(top.workflow, "c2");
    expect(workflowGraphFingerprint(deepChanged)).not.toBe(workflowGraphFingerprint(top.workflow));
    const deep = (patch: boolean) => ({
      source: { workflow: top.workflow, input: { input: { value: "a" } }, steps: original.steps, checkpoints: original.checkpoints },
      workflow: deepChanged, checkpointId: at.id, childCheckpoints: store,
      child: { nodeId: "N1", parentCheckpointId: topLast.id, child: { nodeId: "N2", parentCheckpointId: midHistory.at(-1)!.id } },
      ...(patch ? { patch: [{ nodeId: "c1", op: "replace" as const, path: "/content/value", value: "edited" }] } : {})
    });
    for (const patch of [false, true]) {
      const error = await caught(planWorkflowForkAsync(deep(patch) as unknown as WorkflowForkRequest));
      expect(error).toMatchObject({ code: "workflow_graph_changed" });
      expect(error.message).toBe(CHANGED);
      let plan: Awaited<ReturnType<typeof planWorkflowForkAsync>> | undefined;
      const count = await warnings(GRAPH_CHANGE_WARNING, async () => { plan = await planWorkflowForkAsync(withFields(deep(patch), { allowGraphChange: true })); });
      expect(count).toBe(1);
      expect(fingerprintOf(plan!.checkpoint)).toBe(workflowGraphFingerprint(deepChanged));
    }
  });

  it("a child fork with or without a patch under a changed child graph is refused, and plans with one warning and restamped levels under allowGraphChange: true", async () => {
    const calls: string[] = [];
    const work = (name: string, inputFrom?: string) => toolStep(name, tool({
      name, description: `Deterministic ${name}.`, inputSchema: { type: "object" },
      execute(input) { calls.push(name); return { value: `${String(input.value)}:${name}` }; }
    }), { ...(inputFrom === undefined ? {} : { inputFrom }), failOnError: true });
    const child = defineWorkflow({ id: "C", name: "Child", steps: [
      work("c1"), work("c2", "nodes.c1.content"), work("c3", "nodes.c2.content"), outputStep("done", { inputFrom: "nodes.c3.content" })
    ] });
    for (const mapped of [false, true]) {
      const workflow = defineWorkflow({ id: "P", name: "Parent", steps: [
        inputStep("input"), mapped ? mapStep("W", child) : subworkflowStep("W", child), outputStep("final")
      ] });
      const input = mapped ? [{ value: "a" }, { value: "b" }] : { value: "a" };
      const app = createOmega({ tools: workflow.tools });
      const run: AgentWorkflowRunOutput = await app.runWorkflow(workflow, input);
      expect(run.status).toBe("succeeded");
      const itemIndex = mapped ? 1 : undefined;
      const childRun = run.steps.find((step) => step.nodeId === "W")!.childRuns!.find((item) => item.index === itemIndex)!;
      const at = (childRun as typeof childRun & { checkpoints: readonly AgentWorkflowCheckpoint[] }).checkpoints
        .find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("c1") && !item.completedNodeIds.includes("c2"))!;
      expect(at).toBeDefined();
      const changed = changeDeepest(workflow.workflow, "c3");
      expect(workflowGraphFingerprint(changed)).not.toBe(workflowGraphFingerprint(workflow.workflow));
      const childChanged = (changed.nodes.find((node) => node.id === "W")!.config as { workflow: AgentWorkflow }).workflow;
      for (const patch of [false, true]) {
        const request = {
          source: { workflow: workflow.workflow, input: { input }, steps: run.steps, checkpoints: run.checkpoints },
          workflow: changed, checkpointId: at.id, child: { nodeId: "W", ...(itemIndex === undefined ? {} : { itemIndex }) },
          ...(patch ? { patch: [{ nodeId: "c1", op: "replace" as const, path: "/content/value", value: "edited" }] } : {})
        };
        const before = calls.length;
        const error = thrown(() => planWorkflowFork(request as WorkflowForkRequest));
        expect(error).toMatchObject({ code: "workflow_graph_changed" });
        expect(error.message).toBe(CHANGED);
        expect(calls.length).toBe(before);
        let plan: ReturnType<typeof planWorkflowFork> | undefined;
        const count = await warnings(GRAPH_CHANGE_WARNING, () => { plan = planWorkflowFork(withFields(request, { allowGraphChange: true })); });
        expect(count).toBe(1);
        expect(fingerprintOf(plan!.checkpoint)).toBe(workflowGraphFingerprint(changed));
        const seeded = (plan!.checkpoint.state.steps as unknown as Array<{ nodeId?: string; childRuns?: Array<{ index?: number; checkpoint?: unknown }> }>)
          .filter((step) => step.nodeId === "W").flatMap((step) => step.childRuns ?? []).find((item) => item.index === itemIndex)!;
        expect(fingerprintOf(seeded.checkpoint)).toBe(workflowGraphFingerprint(childChanged));
      }
    }
  });
});

const stateWorkflow: AgentWorkflow = {
  id: "state-update", name: "State update", entryNodeIds: ["start"], outputNodeId: "out",
  state: { channels: { items: { reducer: "append", default: ["seed"] }, count: { reducer: "sum", default: 10 } } },
  nodes: [
    { id: "start", kind: "input" },
    ...["a", "b", "c", "d"].map((id) => ({ id, kind: "tool" as const, config: { tool: id } })),
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [
    { id: "start-a", source: "start", target: "a" },
    { id: "start-c", source: "start", target: "c" },
    { id: "a-b", source: "a", target: "b" },
    { id: "c-d", source: "c", target: "d" },
    { id: "b-out", source: "b", target: "out" },
    { id: "d-out", source: "d", target: "out" }
  ]
};
const stateChanged: AgentWorkflow = {
  ...stateWorkflow,
  state: { channels: { items: { reducer: "append", default: ["seed"] }, count: { reducer: "sum", default: 11 } } }
};

async function stateFixture(unfingerprinted = false) {
  const calls: string[] = [];
  const tools = new ToolRegistry();
  for (const id of ["a", "b", "c", "d"]) {
    tools.register(defineTool({ returnsCommand: true,
      name: id, description: "Record the call and write to both channels.", inputSchema: { type: "object" },
      execute() { calls.push(id); return { omegaCommand: { update: { items: [id], count: 1 } } }; }
    }));
  }
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
  const input = { input: { topic: "update" } };
  const original = await runner.run(stateWorkflow, input);
  const run: AgentWorkflowRunOutput = unfingerprinted
    ? { ...original, checkpoints: original.checkpoints.map(({ graphFingerprint: _stamp, ...rest }: AgentWorkflowCheckpoint & { graphFingerprint?: string }) => rest) }
    : original;
  const store = new InMemoryWorkflowRunStore();
  await store.save({ workflow: stateWorkflow, input, run });
  const saved = vi.spyOn(store, "save");
  const S0 = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
  const S1 = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 1)!;
  expect(fingerprintOf(S0) === undefined).toBe(unfingerprinted);
  const runId = (await store.list?.())?.[0]?.id ?? run.id;
  return { calls, runner, store, saved, run, runId, S0, S1 };
}

describe("state updates under a changed graph", () => {
  it("commitWorkflowStateUpdate under a changed graph is refused, runs nothing and saves nothing", async () => {
    expect(workflowGraphFingerprint(stateChanged)).not.toBe(workflowGraphFingerprint(stateWorkflow));
    const { runner, store, saved, calls, run, S0 } = await stateFixture();
    const before = calls.length;
    const error = await caught(commitWorkflowStateUpdate(store, runner, stateChanged, run.id, { values: { count: 1 }, checkpointId: S0.id }));
    expect(error).toMatchObject({ name: "WorkflowGraphChangedError", code: "workflow_graph_changed", checkpointId: S0.id });
    expect(error.message).toBe(CHANGED);
    expect(calls.length).toBe(before);
    expect(saved).not.toHaveBeenCalled();
  });

  it("commitWorkflowStateUpdate with allowGraphChange: true saves the waiting run and warns once", async () => {
    const { runner, store, saved, run, S0 } = await stateFixture();
    let result: Awaited<ReturnType<typeof commitWorkflowStateUpdate>> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, async () => {
      result = await commitWorkflowStateUpdate(store, runner, stateChanged, run.id, withFields({ values: { count: 1 }, checkpointId: S0.id }, { allowGraphChange: true }));
    });
    expect(count).toBe(1);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(result!.record.run.status).toBe("waiting");
    expect(fingerprintOf(result!.checkpoint)).toBe(workflowGraphFingerprint(stateChanged));
  });

  it("commitWorkflowStateUpdate under the unchanged graph saves with no warning", async () => {
    const { runner, store, saved, run, S0 } = await stateFixture();
    let result: Awaited<ReturnType<typeof commitWorkflowStateUpdate>> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, async () => {
      result = await commitWorkflowStateUpdate(store, runner, stateWorkflow, run.id, { values: { count: 1 }, checkpointId: S0.id });
    });
    expect(count).toBe(0);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(result!.record.run.status).toBe("waiting");
    expect(fingerprintOf(result!.checkpoint)).toBe(workflowGraphFingerprint(stateWorkflow));
  });

  it("commitWorkflowStateUpdate on an unfingerprinted record is refused, and saves with one warning under allowUnfingerprintedCheckpoint: true", async () => {
    const { runner, store, saved, run, S0 } = await stateFixture(true);
    const error = await caught(commitWorkflowStateUpdate(store, runner, stateWorkflow, run.id, { values: { count: 1 }, checkpointId: S0.id }));
    expect(error).toMatchObject({ code: "workflow_graph_unfingerprinted" });
    expect(error.message).toBe(UNFINGERPRINTED);
    expect(saved).not.toHaveBeenCalled();
    let result: Awaited<ReturnType<typeof commitWorkflowStateUpdate>> | undefined;
    const count = await warnings(LEGACY_WARNING, async () => {
      result = await commitWorkflowStateUpdate(store, runner, stateWorkflow, run.id, withFields({ values: { count: 1 }, checkpointId: S0.id }, { allowUnfingerprintedCheckpoint: true }));
    });
    expect(count).toBe(1);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(result!.record.run.status).toBe("waiting");
  });

  it("updateWorkflowState under a changed graph is refused unless allowGraphChange: true, which warns once and restamps", async () => {
    const { store, run, S1 } = await stateFixture();
    const options = { checkpointId: S1.id, nodeId: "a", output: { note: "edited" } };
    const error = await caught(updateWorkflowState(store, stateChanged, run.id, options));
    expect(error).toMatchObject({ code: "workflow_graph_changed", checkpointId: S1.id });
    expect(error.message).toBe(CHANGED);
    let result: Awaited<ReturnType<typeof updateWorkflowState>> | undefined;
    const count = await warnings(GRAPH_CHANGE_WARNING, async () => { result = await updateWorkflowState(store, stateChanged, run.id, withFields(options, { allowGraphChange: true })); });
    expect(count).toBe(1);
    expect(fingerprintOf(result!.checkpoint)).toBe(workflowGraphFingerprint(stateChanged));
    expect(fingerprintOf(S1)).toBe(workflowGraphFingerprint(stateWorkflow));
    // The unchanged graph needs no switch and warns nothing.
    const quiet = await warnings(GRAPH_CHANGE_WARNING, () => updateWorkflowState(store, stateWorkflow, run.id, options));
    expect(quiet).toBe(0);
  });
});

describe("the graph change switch", () => {
  it("a non-boolean switch throws a TypeError naming the entry point without the value", async () => {
    const h = harness();
    const { source, afterReview } = await h.parked();
    const { runner, store, saved, run, S0, S1 } = await stateFixture();
    for (const value of ["SENTINEL-7", 1, null]) {
      const checks: Array<[string, string, () => unknown]> = [
        ["planWorkflowFork", "allowGraphChange", () => planWorkflowFork(withFields({ source, workflow: h.flow().workflow, checkpointId: afterReview.id }, { allowGraphChange: value }))],
        ["planWorkflowForkAsync", "allowGraphChange", () => planWorkflowForkAsync(withFields({ source, workflow: h.flow().workflow, checkpointId: afterReview.id }, { allowGraphChange: value }))],
        ["commitWorkflowStateUpdate", "allowGraphChange", () => commitWorkflowStateUpdate(store, runner, stateWorkflow, run.id, withFields({ values: { count: 1 }, checkpointId: S0.id }, { allowGraphChange: value }))],
        ["commitWorkflowStateUpdate", "allowUnfingerprintedCheckpoint", () => commitWorkflowStateUpdate(store, runner, stateWorkflow, run.id, withFields({ values: { count: 1 }, checkpointId: S0.id }, { allowUnfingerprintedCheckpoint: value }))],
        ["updateWorkflowState", "allowGraphChange", () => updateWorkflowState(store, stateWorkflow, run.id, withFields({ checkpointId: S1.id, nodeId: "a", output: { note: "x" } }, { allowGraphChange: value }))]
      ];
      for (const [caller, name, call] of checks) {
        let error: unknown;
        try {
          await call();
        } catch (caughtError) {
          error = caughtError;
        }
        expect(error, `${caller} ${name} ${String(value)}`).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(`${caller}: ${name} must be true or false.`);
        expect((error as Error).message).not.toContain("SENTINEL-7");
      }
    }
    expect(saved).not.toHaveBeenCalled();
  });
});
