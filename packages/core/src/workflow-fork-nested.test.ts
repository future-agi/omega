// A fork inside a child of a child: the address names each level, the deepest level's checkpoint comes from the child
// checkpoint store, and the levels between are seeded so the run continues from that point. Deterministic, real nested runner.
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import { createOmega, defineWorkflow, inputStep, outputStep, subworkflowStep, tool, toolStep } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { WorkflowForkError, planWorkflowFork, type WorkflowForkRequest } from "./workflow-fork.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";
import type { JsonObject } from "./types.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type Address = { readonly nodeId: string; readonly itemIndex?: number; readonly parentCheckpointId: string; readonly child?: Address };
type ChildStore = { childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]> };
/** Resolved when a test runs, so a missing export fails that test alone. */
const planAsync = (request: WorkflowForkRequest & { readonly child: Address; readonly childCheckpoints: ChildStore }) =>
  (core as unknown as { planWorkflowForkAsync: (request: unknown) => Promise<ReturnType<typeof planWorkflowFork>> }).planWorkflowForkAsync(request);
const newStore = () => new (core as unknown as { InMemoryWorkflowChildCheckpointStore: new () => ChildStore }).InMemoryWorkflowChildCheckpointStore();

/** `depth` workflow levels between the top and the leaf: top > W1 > ... > leaf C (c1, c2, c3 tools). */
function fixture(depth: number) {
  const calls: string[] = [];
  const work = (name: string, inputFrom?: string) => toolStep(name, tool({
    name, description: `Deterministic ${name}.`, inputSchema: { type: "object" },
    execute(input) { calls.push(`${name}:${String(input.value)}`); return { value: `${String(input.value)}:${name}` }; }
  }), { ...(inputFrom === undefined ? {} : { inputFrom }), failOnError: true });
  let inner = defineWorkflow({ id: "C", name: "Leaf", steps: [
    work("c1"), work("c2", "nodes.c1.content"), work("c3", "nodes.c2.content"), outputStep("done", { inputFrom: "nodes.c3.content" })
  ] });
  const names: string[] = [];
  for (let level = depth; level >= 1; level -= 1) {
    const node = `N${level}`;
    names.unshift(node);
    inner = defineWorkflow({ id: `L${level}`, name: `Level ${level}`, steps: [inputStep("input"), subworkflowStep(node, inner), outputStep("done", { inputFrom: `nodes.${node}` })] });
  }
  // `inner` is now the top graph; its single child node is N1 (names[0]).
  const top = inner;
  const app = createOmega({ tools: top.tools, trace: new InMemoryTraceSink() });
  const store = newStore();
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0]);
  const input = { value: "a" };
  const stepChild = (checkpoint: AgentWorkflowCheckpoint, nodeId: string) => {
    const steps = (checkpoint.state.steps ?? []) as unknown as Array<{ nodeId?: string; childRuns?: Array<{ runId: string }> }>;
    return steps.filter((step) => step.nodeId === nodeId).flatMap((step) => step.childRuns ?? []).at(-1);
  };
  /** The full address down to the leaf's parent chain, with each level's parent checkpoint (its last), and the leaf's c1 boundary. */
  async function address(run: AgentWorkflowRunOutput) {
    let checkpoints: readonly AgentWorkflowCheckpoint[] = run.checkpoints;
    const levels: Array<{ nodeId: string; parentCheckpointId: string }> = [];
    let leafHistory: AgentWorkflowCheckpoint[] = [];
    for (const nodeId of names.concat([])) {
      const parent = checkpoints.at(-1)!;
      levels.push({ nodeId, parentCheckpointId: parent.id });
      const child = stepChild(parent, nodeId)!;
      leafHistory = await store.childCheckpoints(child.runId);
      checkpoints = leafHistory;
    }
    const at = leafHistory.find((checkpoint) => checkpoint.phase === "after_superstep" && checkpoint.completedNodeIds.includes("c1") && !checkpoint.completedNodeIds.includes("c2"));
    // The deepest named node holds the leaf as its child; its history is the last list read.
    const chain = levels.reduceRight<Address | undefined>((inner, level) => ({ ...level, ...(inner === undefined ? {} : { child: inner }) }), undefined)!;
    return { chain, at, leafHistory };
  }
  const request = (run: AgentWorkflowRunOutput, chain: Address, checkpointId: string, patch = true) => ({
    source: { workflow: top.workflow, input: { input }, steps: run.steps, checkpoints: run.checkpoints },
    workflow: top.workflow, checkpointId, child: chain, childCheckpoints: store,
    ...(patch ? { patch: [{ nodeId: "c1", op: "replace" as const, path: "/content/value", value: "edited" }] } : {})
  });
  return { app, top, store, runner, input, calls, names, address, request };
}

describe.each([2, 3])("a fork %s levels down", (depth) => {
  it("lands the edit at the deepest level's checkpoint and continues through every level", async () => {
    const f = fixture(depth);
    const original = clone(await f.runner.run(f.top.workflow, { input: f.input }));
    expect(original.status).toBe("succeeded");
    const { chain, at } = await f.address(original);
    expect(at, "the deepest child keeps its checkpoint after c1 in the store").toBeDefined();
    f.calls.length = 0;
    const plan = clone(await planAsync(f.request(original, chain, at!.id)));
    const forked = await f.app.resumeWorkflow(f.top, plan.input.input, {
      ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }),
      checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
    });
    expect(forked.status).toBe("succeeded");
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(forked.output).toEqual({ value: "edited:c2:c3" });
    // Each level's scope qualifies the edit: N1/N2/.../c1.
    expect(plan.editedNodeIds).toEqual([`${f.names.slice(0, depth).join("/")}/c1`]);
    expect(plan.child).toMatchObject({ nodeId: f.names[0], child: expect.anything() });
  });
});

describe("a deep fork's refusals", () => {
  it("refuses a target at a waiting or finished checkpoint, as a one-level fork does", async () => {
    const f = fixture(2);
    const original = clone(await f.runner.run(f.top.workflow, { input: f.input }));
    const { chain, leafHistory } = await f.address(original);
    const finished = leafHistory.at(-1)!;
    expect(finished.phase).toBe("finished");
    await expect(planAsync(f.request(original, chain, finished.id))).rejects.toMatchObject({ code: "patch_requires_after_step_checkpoint" });
  });

  it("answers not found for an unknown checkpoint, and refuses a child that is not a workflow node", async () => {
    const f = fixture(2);
    const original = clone(await f.runner.run(f.top.workflow, { input: f.input }));
    const { chain } = await f.address(original);
    await expect(planAsync(f.request(original, chain, "no-such-checkpoint"))).rejects.toMatchObject({ code: "checkpoint_not_found" });
    const wrong = { ...chain, child: { ...chain.child!, nodeId: "c1" } };
    await expect(planAsync(f.request(original, wrong, "no-such-checkpoint"))).rejects.toBeInstanceOf(WorkflowForkError);
  });

  it("checks the child workflow identity at every level", async () => {
    const f = fixture(2);
    const original = clone(await f.runner.run(f.top.workflow, { input: f.input }));
    const { chain, at } = await f.address(original);
    const drifted = clone(f.top.workflow) as AgentWorkflow;
    const mid = (drifted.nodes.find((node) => node.id === "N1")!.config as { workflow: AgentWorkflow }).workflow;
    (mid.nodes.find((node) => node.id === "N2")!.config as { workflow: JsonObject }).workflow = { ...(mid.nodes.find((node) => node.id === "N2")!.config as { workflow: JsonObject }).workflow, id: "other" };
    await expect(planAsync({ ...f.request(original, chain, at!.id), workflow: drifted, allowGraphChange: true })).rejects.toMatchObject({ code: "checkpoint_not_forkable" });
  });

  it("keeps the synchronous planner one level deep: a deeper address needs the store", async () => {
    const f = fixture(2);
    const original = clone(await f.runner.run(f.top.workflow, { input: f.input }));
    const { chain, at } = await f.address(original);
    const { childCheckpoints: _store, ...withoutStore } = f.request(original, chain, at!.id);
    expect(() => planWorkflowFork(withoutStore as unknown as WorkflowForkRequest)).toThrow(expect.objectContaining({ code: "fork_child_level" }));
  });
});
