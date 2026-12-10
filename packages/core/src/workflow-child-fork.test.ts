// Deterministic, real nested runner; no live models. Output edits keep the parent's JSON Pointer semantics.
import { describe, expect, it, vi } from "vitest";
import { approvalStep, createOmega, decisionStep, defineWorkflow, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep, workflowEdge } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { WorkflowStateUpdateError } from "./workflow-command.js";
import { planWorkflowFork, WorkflowForkError, type WorkflowForkRequest } from "./workflow-fork.js";
import { AgentWorkflowRunner, agentWorkflowStreamEventToJson, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowChildRun, type AgentWorkflowRunOutput, type AgentWorkflowStreamEvent } from "./workflow.js";
import type { JsonObject, JsonValue } from "./types.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
type ChildAddress = { readonly nodeId: string; readonly itemIndex?: number };
// Intersections keep the tests-only commit type-correct against the old public contracts.
const childPlan = (request: WorkflowForkRequest & { readonly child: ChildAddress }) => planWorkflowFork(request);
const checkpointsOf = (run: AgentWorkflowChildRun) =>
  (run as AgentWorkflowChildRun & { readonly checkpoints?: readonly AgentWorkflowCheckpoint[] }).checkpoints ?? [];

function fixture(mapped = false, cached = false) {
  const calls: string[] = [];
  let interrupt = false;
  const work = (name: string, inputFrom?: string) => toolStep(name, tool({
    name, description: `Deterministic ${name}.`, inputSchema: { type: "object" },
    execute(input) {
      calls.push(`${name}:${String(input.value)}`);
      if (name === "c3" && interrupt) { interrupt = false; throw new Error("one interruption"); }
      return { value: `${String(input.value)}:${name}` };
    }
  }), { ...(inputFrom === undefined ? {} : { inputFrom }), failOnError: true });
  const child = defineWorkflow({ id: "C", name: "Child", steps: [
    work("c1"), work("c2", "nodes.c1.content"), work("c3", "nodes.c2.content"), outputStep("done", { inputFrom: "nodes.c3.content" })
  ] });
  const options = cached ? { cache: {} } : {};
  const workflow = defineWorkflow({ id: "P", name: "Parent", steps: [
    inputStep("input"), mapped ? mapStep("W", child, options) : subworkflowStep("W", child, options), outputStep("final")
  ] });
  const input = mapped ? [{ value: "a" }, { value: "b" }, { value: "c" }] : { value: "a" };
  const app = createOmega({ trace: new InMemoryTraceSink() });
  const source = (run: AgentWorkflowRunOutput) => ({ workflow: workflow.workflow, input: { input }, steps: run.steps, checkpoints: run.checkpoints });
  const address = (run: AgentWorkflowRunOutput, itemIndex?: number) => {
    const childRun = run.steps.find((step) => step.nodeId === "W")!.childRuns!.find((item) => item.index === itemIndex)!;
    // defineWorkflow auto-inserts an input node at superstep 0; c1 finishes at superstep 1 (display step 2).
    const at = checkpointsOf(childRun).find((cp) => cp.phase === "after_superstep" && cp.superstep === 1);
    expect(at, "the completed child keeps its checkpoint after c1").toBeDefined();
    expect(at!.completedNodeIds).toEqual(["input", "c1"]);
    expect(at!.nextNodeIds).toEqual(["c2"]);
    return { childRun, at: at! };
  };
  const fork = (run: AgentWorkflowRunOutput, itemIndex?: number) => childPlan({
    source: source(run), workflow: workflow.workflow, checkpointId: address(run, itemIndex).at.id,
    child: { nodeId: "W", ...(itemIndex === undefined ? {} : { itemIndex }) },
    // c2's edge input comes from c1's output. c1 itself must NOT execute again.
    patch: [{ nodeId: "c1", op: "replace", path: "/content/value", value: "edited" }]
  });
  return { app, workflow, input, source, address, fork, calls, interrupt: () => { interrupt = true; } };
}

async function execute(f: ReturnType<typeof fixture>, plan: ReturnType<typeof planWorkflowFork>) {
  return f.app.resumeWorkflow(f.workflow, plan.input.input, {
    ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }),
    checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
  });
}

function cachedFixture(mapped: boolean) {
  const f = fixture(mapped, true);
  const entries = new Map<string, JsonValue>();
  const nodeCache = {
    get: vi.fn(async (key: string) => entries.get(key)),
    set: vi.fn(async (key: string, value: JsonValue) => { entries.set(key, clone(value)); })
  };
  const app = createOmega({ tools: f.workflow.tools, trace: new InMemoryTraceSink() });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, nodeCache });
  return {
    ...f, entries, nodeCache,
    editedOutput: mapped
      ? [{ value: "a:c1:c2:c3" }, { value: "edited:c2:c3" }, { value: "c:c1:c2:c3" }]
      : { value: "edited:c2:c3" },
    run: () => runner.run(f.workflow.workflow, { input: f.input }),
    resumeFork(original: AgentWorkflowRunOutput) {
      const plan = f.fork(original, mapped ? 1 : undefined);
      return runner.resume(f.workflow.workflow, plan.input, {
        checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
      });
    }
  };
}

describe("child fork Send regressions", () => {
  it.each([false, true])("respects the declared loop boundary for a Send child (interrupted=%s)", async (interrupted) => {
    let fail = interrupted;
    const app = createOmega({ trace: new InMemoryTraceSink(), tools: [tool({ name: "decide", description: "Deterministic loop decision.",
      inputSchema: { type: "object" }, execute() {
        if (fail) { fail = false; throw new Error("interrupt before deciding"); }
        return { done: false };
      } })] });
    const child: AgentWorkflow = { id: "loop-child", name: "Loop child", outputNodeId: "done", nodes: [
      { id: "c1", kind: "input" }, { id: "decide", kind: "tool", config: { tool: "decide", arguments: {}, failOnError: true } },
      { id: "done", kind: "output", config: { inputFrom: "nodes.decide.content" } }
    ], edges: [workflowEdge("c1", "decide"), workflowEdge("decide", "done")] };
    const workflow: AgentWorkflow = { id: "loop-parent", name: "Loop parent", entryNodeIds: ["router"], nodes: [
      { id: "router", kind: "decision", config: { input: { omegaCommand: { send: [{ node: "W", input: {} }] } } } },
      { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject } }
    ], edges: [workflowEdge("router", "W"),
      { id: "repeat", source: "W", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 2 } }] };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe(interrupted ? "failed" : "succeeded");
    const selected = original.steps.find((step) => step.nodeId.startsWith("send:"))!;
    expect(selected.loopPasses).toMatchObject([{ edgeId: "repeat", pass: 1 }]);
    const at = checkpointsOf(selected.childRuns![0]!).find((cp) => cp.nextNodeIds.includes("decide"))!;
    const request = { source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: selected.nodeId } };
    if (!interrupted) {
      expect(refusal(() => childPlan(request)).code).toBe("checkpoint_not_forkable");
      return;
    }
    const plan = clone(childPlan(request));
    expect(plan.frontier).toEqual([selected.nodeId]);
    // Sol lens #3003 (MINOR): the exact set, not a superset with unrelated extras or duplicates.
    expect([...plan.willRun].sort()).toEqual([selected.nodeId, "router", "W"].sort());
    const forked = await runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint });
    expect(forked.status).toBe("succeeded");
    expect(forked.steps.filter((step) => step.nodeId === "router").map((step) => step.loopPasses?.[0]?.pass)).toEqual([1, 2]);
    expect(forked.steps.filter((step) => step.nodeId.startsWith("send:") && step.status === "succeeded")
      .map((step) => step.loopPasses?.[0]?.pass)).toEqual([1, 2]);
  });

  // Sol lens #3003 (P2): a Send child that ended the declared loop early (pass 1 of 2) can take the back edge once a fork
  // replaces its exit-producing output, so the preview must still list the loop body.
  it("previews the loop body when a Send child fork replaces the output that ended the loop early", async () => {
    const decisions = [true, false, true];
    const app = createOmega({ trace: new InMemoryTraceSink(), tools: [tool({ name: "decide", description: "Deterministic loop decision.",
      inputSchema: { type: "object" }, execute() { return { done: decisions.shift() ?? true }; } })] });
    const child: AgentWorkflow = { id: "loop-child", name: "Loop child", outputNodeId: "done", nodes: [
      { id: "c1", kind: "input" }, { id: "decide", kind: "tool", config: { tool: "decide", arguments: {}, failOnError: true } },
      { id: "done", kind: "output", config: { inputFrom: "nodes.decide.content" } }
    ], edges: [workflowEdge("c1", "decide"), workflowEdge("decide", "done")] };
    const workflow: AgentWorkflow = { id: "loop-parent", name: "Loop parent", entryNodeIds: ["router"], nodes: [
      { id: "router", kind: "decision", config: { input: { omegaCommand: { send: [{ node: "W", input: {} }] } } } },
      { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject } }
    ], edges: [workflowEdge("router", "W"),
      { id: "repeat", source: "W", target: "router", loop: { until: { path: "output.done", equals: true }, maxPasses: 2 } }] };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe("succeeded");
    expect(original.steps.filter((step) => step.nodeId === "router")).toHaveLength(1);
    const selected = original.steps.find((step) => step.nodeId.startsWith("send:"))!;
    const at = checkpointsOf(selected.childRuns![0]!).find((cp) => cp.nextNodeIds.includes("decide"))!;
    const plan = clone(childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: selected.nodeId } }));
    expect([...plan.willRun].sort()).toEqual([selected.nodeId, "router", "W"].sort());
    const forked = await runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint });
    expect(forked.status).toBe("succeeded");
    expect(forked.steps.filter((step) => step.nodeId === "router").map((step) => step.loopPasses?.[0]?.pass)).toEqual([1, 2]);
  });

  // Sol lens #3003 (P2): at a waiting boundary the old frontier holds the waiting sibling, not the producer's pending Send.
  // Discarding that reservation still makes it unreachable.
  it("lists a discarded Send reservation as unreachable when a sibling waits at the parent boundary", async () => {
    const command = (value: string): JsonObject => ({ omegaCommand: { send: [{ node: "worker", input: { value } }] } });
    const child: AgentWorkflow = { id: "sending-child", name: "Sending child", outputNodeId: "done",
      nodes: [{ id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }],
      edges: [workflowEdge("c1", "done")] };
    const app = createOmega({ tools: [tool({ name: "work", description: "Record a deterministic side effect.",
      inputSchema: { type: "object" }, execute(input) { return { value: input.value! }; } })], trace: new InMemoryTraceSink() });
    const workflow: AgentWorkflow = { id: "waiting-parent", name: "Waiting parent", entryNodeIds: ["W", "gate"], outputNodeId: "final",
      nodes: [
        { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject, input: { result: command("old") }, outputFrom: "output.result" } },
        { id: "gate", kind: "approval", config: { approvalId: "hold" } },
        { id: "worker", kind: "tool", config: { tool: "work" } }, { id: "final", kind: "output" }
      ], edges: [workflowEdge("W", "worker"), workflowEdge("gate", "final"), workflowEdge("worker", "final")] };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, maxConcurrency: 1 });
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe("waiting");
    const parent = original.checkpoints.at(-1)!;
    const obsolete = Object.entries(parent.state.sendInstances as JsonObject).find(([, value]) => (value as JsonObject).source === "W")![0];
    expect(parent.completedNodeIds).not.toContain(obsolete);
    const at = checkpointsOf(original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!).find((cp) => cp.nextNodeIds.includes("done"))!;
    const plan = clone(childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: "W" } }));
    expect(plan.checkpoint.state.sendInstances).toEqual({});
    expect(plan.willRun).not.toContain(obsolete);
    expect(plan.nowUnreachable).toContain(obsolete);
  });

  it.each(["replay", "edit", "remove"] as const)("%s discards superseded child Send reservations without discarding unrelated siblings", async (mode) => {
    const command = (value: string): JsonObject => ({ omegaCommand: { send: [{ node: "worker", input: { value } }] } });
    const child: AgentWorkflow = { id: "sending-child", name: "Sending child", outputNodeId: "done",
      nodes: [{ id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }],
      edges: [workflowEdge("c1", "done")] };
    const sent: JsonValue[] = [];
    const app = createOmega({ tools: [tool({ name: "work", description: "Record a deterministic side effect.",
      inputSchema: { type: "object" }, execute(input) { sent.push({ value: input.value! }); return { value: input.value! }; } })], trace: new InMemoryTraceSink() });
    const workflow: AgentWorkflow = { id: "sending-parent", name: "Sending parent", entryNodeIds: ["W", "S"], outputNodeId: "final",
      nodes: [
        { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject,
          input: { result: command("old") }, outputFrom: "output.result" } },
        { id: "S", kind: "decision", config: { input: command("sibling") } },
        { id: "worker", kind: "tool", config: { tool: "work" } }, { id: "final", kind: "output" }
      ], edges: [workflowEdge("W", "worker"), workflowEdge("S", "worker"), workflowEdge("worker", "final")] };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, maxConcurrency: 1 });
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe("succeeded");
    expect(sent).toEqual([{ value: "old" }, { value: "sibling" }]);
    const before = JSON.stringify(original);
    const at = checkpointsOf(original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!)
      .find((cp) => cp.nextNodeIds.includes("done"))!;
    const parent = original.checkpoints.find((cp) => cp.phase === "after_superstep" && cp.superstep === 0)!;
    const entries = Object.entries(parent.state.sendInstances as JsonObject);
    const obsolete = entries.find(([, value]) => (value as JsonObject).source === "W")![0];
    const sibling = entries.find(([, value]) => (value as JsonObject).source === "S")!;
    const plan = clone(childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: "W" }, ...(mode === "replay" ? {} : {
        patch: [{ nodeId: "c1", op: "replace" as const, path: "/result", value: mode === "edit" ? command("new") : { omegaCommand: { send: [] } } }]
      }) }));
    expect(plan.checkpoint.state.sendInstances).toEqual(Object.fromEntries([sibling]));
    expect(plan.checkpoint.scheduledNodeIds).not.toContain(obsolete);
    expect(plan.nowUnreachable).toContain(obsolete);
    expect(plan.frontier).toEqual(["W", sibling[0]]);
    expect(plan.checkpoint.matchedEdgeIds.every((id) => !id.includes(obsolete))).toBe(true);
    sent.length = 0;
    const forked = await runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint });
    expect(forked.status).toBe("succeeded");
    expect(sent).toEqual(mode === "remove" ? [{ value: "sibling" }]
      : [{ value: "sibling" }, { value: mode === "edit" ? "new" : "old" }]);
    expect(JSON.stringify(original)).toBe(before);
  });

  it.each(["workflow", "map"] as const)("selects a Send-started %s child by execution id and preserves its session and siblings", async (kind) => {
    const child: AgentWorkflow = { id: "sent-child", name: "Sent child", outputNodeId: "done",
      nodes: [{ id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }],
      edges: [workflowEdge("c1", "done")] };
    const workflow: AgentWorkflow = { id: "sent-parent", name: "Sent parent", entryNodeIds: ["router"], outputNodeId: "final",
      nodes: [
        { id: "router", kind: "decision", config: { input: { omegaCommand: { send: ["a", "b"].map((value) => ({
          node: "W", input: kind === "map" ? [value, `${value}-sibling`] : value
        })) } } } },
        { id: "W", kind, config: { workflow: child as unknown as JsonObject, childSession: "isolated" } },
        { id: "final", kind: "output" }
      ], edges: [workflowEdge("router", "W"), workflowEdge("W", "final")] };
    const executed: string[] = [];
    const runner = new AgentWorkflowRunner({ subgraphs: true, onEvent(event) {
      if (event.kind === "workflow.step.finished") executed.push(`${event.workflowId}/${event.nodeId}`);
    } });
    const input = { input: null, sessionId: "parent" };
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe("succeeded");
    const selected = original.steps.find((step) => step.nodeId.startsWith("send:"))!;
    const sibling = original.steps.find((step) => step.nodeId.startsWith("send:") && step.nodeId !== selected.nodeId)!;
    const run = selected.childRuns![0]!;
    const at = checkpointsOf(run).find((cp) => cp.nextNodeIds.includes("done"))!;
    const scope = `${selected.nodeId}${kind === "map" ? "[0]" : ""}`;
    const plan = clone(childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: selected.nodeId, ...(kind === "map" ? { itemIndex: 0 } : {}) },
      patch: [{ nodeId: "c1", op: "replace", path: "", value: "edited" }] }));
    expect(plan.child?.nodeId).toBe(selected.nodeId);
    expect(plan.input.metadata?.workflowChildFork).toMatchObject({ nodeId: selected.nodeId });
    expect(plan.editedNodeIds).toEqual([`${scope}/c1`]);
    expect(plan.frontier).toEqual([selected.nodeId]);
    expect(plan.checkpoint.state.sendInstances).toEqual(original.checkpoints.at(-1)!.state.sendInstances);
    executed.length = 0;
    const forked = await runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint });
    expect(forked.status).toBe("succeeded");
    const after = forked.steps.filter((step) => step.nodeId === selected.nodeId).at(-1)!;
    expect(after.output).toEqual(kind === "map" ? ["edited", "a-sibling"] : "edited");
    expect(after.childRuns![0]!.sessionId).toBe(run.sessionId);
    expect(run.sessionId).toMatch(/^workflow_child_session_/);
    if (kind === "map") expect(after.childRuns![1]).toEqual(selected.childRuns![1]);
    expect(forked.steps.find((step) => step.nodeId === sibling.nodeId)).toEqual(sibling);
    expect(executed).toEqual(["sent-child/done", `sent-parent/${selected.nodeId}`, "sent-parent/final"]);
    const drifted = { ...workflow, nodes: workflow.nodes.map((node) => node.id === "W"
      ? { ...node, config: { ...node.config, workflow: { ...child, id: "changed" } as unknown as JsonObject } } : node) };
    expect(refusal(() => childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
      workflow: drifted, checkpointId: at.id, child: { nodeId: selected.nodeId, ...(kind === "map" ? { itemIndex: 0 } : {}) } })).code)
      .toBe("checkpoint_not_forkable");
  });
});

describe("child forks alongside Send instances", () => {
  it.each(["pending", "completed"] as const)("forks an ordinary child while preserving %s Send siblings", async (phase) => {
    const f = fixture();
    let routerCalls = 0;
    const sent: string[] = [];
    const app = createOmega({ tools: [...f.workflow.tools, tool({ returnsCommand: true,
      name: "send-siblings", description: "Send two deterministic sibling invocations.", inputSchema: { type: "object" },
      execute() {
        routerCalls += 1;
        return { omegaCommand: { send: ["a", "b"].map((item) => ({ node: "worker", input: { item } })),
          ...(phase === "completed" ? { goto: "W", payload: { W: f.input } } : {}) } };
      }
    })], trace: new InMemoryTraceSink() });
    const workflow: AgentWorkflow = {
      id: "child-fork-send-parent", name: "Child fork Send parent",
      entryNodeIds: phase === "pending" ? ["W", "router"] : ["router"], outputNodeId: "final",
      nodes: [f.workflow.workflow.nodes.find((node) => node.id === "W")!,
        { id: "router", kind: "tool", config: { tool: "send-siblings", arguments: {} } },
        { id: "worker", kind: "decision" }, { id: "final", kind: "output", config: { inputFrom: "nodes.W" } }],
      edges: [workflowEdge("router", "worker"), workflowEdge("worker", "final"), workflowEdge("W", "final"),
        ...(phase === "completed" ? [workflowEdge("router", "W")] : [])]
    };
    const runner = () => new AgentWorkflowRunner({ runtime: app.runtime, onEvent(event) {
      if (event.kind === "workflow.step.finished" && event.nodeId?.startsWith("send:")) sent.push(event.nodeId);
    } });
    const original = clone(await runner().run(workflow, { input: f.input }));
    expect(original.status).toBe("succeeded");
    const source = { workflow, input: { input: f.input }, steps: original.steps, checkpoints: original.checkpoints };
    const before = JSON.stringify(source);
    const parentStep = original.steps.find((step) => step.nodeId === "W")!;
    const parent = original.checkpoints.find((point) => point.phase === "after_superstep" && point.superstep === parentStep.superstep)!;
    const instances = Object.keys(parent.state.sendInstances as JsonObject);
    expect(instances).toHaveLength(2);
    expect(instances.every((id) => parent.completedNodeIds.includes(id))).toBe(phase === "completed");
    expect(sent).toEqual(instances);
    const plan = clone(childPlan({ source, workflow, checkpointId: f.address(original).at.id, child: { nodeId: "W" },
      patch: [{ nodeId: "c1", op: "replace", path: "/content/value", value: "edited" }] }));
    expect(plan.kind).toBe("fork");
    expect(plan.changedNodeIds).toEqual([]);
    expect(plan.checkpoint.state.sendInstances).toEqual(parent.state.sendInstances);
    expect(plan.willRun).toEqual(expect.arrayContaining(["W", "final", ...(phase === "pending" ? instances : [])]));
    if (phase === "completed") {
      expect(plan.inheritedNodeIds).toEqual(expect.arrayContaining(instances));
      expect(plan.checkpoint.matchedEdgeIds).toEqual(parent.matchedEdgeIds.filter((id) => id !== workflow.edges.find((edge) => edge.source === "W")!.id));
    } else {
      expect(plan.frontier).toEqual(expect.arrayContaining(instances));
    }
    f.calls.length = 0;
    sent.length = 0;
    const forked = await runner().resume(workflow, plan.input, plan);
    expect(forked).toMatchObject({ status: "succeeded", output: { value: "edited:c2:c3" } });
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(sent).toEqual(phase === "pending" ? instances : []);
    expect(routerCalls).toBe(1);
    expect(forked.steps.filter((step) => step.nodeId.startsWith("send:")).map((step) => step.output)).toEqual([{ item: "a" }, { item: "b" }]);
    for (const id of [...instances, "final"]) expect(forked.steps.filter((step) => step.nodeId === id)).toHaveLength(1);
    expect(JSON.stringify(source)).toBe(before);
  });
});

describe.each(["workflow", "map"] as const)("%s child fork cache isolation", (kind) => {
  it("bypasses a warm parent cache and continues with the edited child output", async () => {
    const f = cachedFixture(kind === "map");
    const original = clone(await f.run());
    expect(original.status).toBe("succeeded");
    expect(f.nodeCache.get).toHaveBeenCalledTimes(1);
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
    expect(f.entries.size).toBe(1);
    f.calls.length = 0;
    f.nodeCache.get.mockClear();
    f.nodeCache.set.mockClear();

    const forked = await f.resumeFork(original);
    expect(forked.status).toBe("succeeded");
    expect(forked.output).toEqual(f.editedOutput);
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(forked.steps.filter((step) => step.nodeId === "W").at(-1)).not.toHaveProperty("cached");
    expect(forked.steps.at(-1)).toMatchObject({ nodeId: "final", output: f.editedOutput });
    expect(f.nodeCache.get).not.toHaveBeenCalled();
    expect(f.nodeCache.set).not.toHaveBeenCalled();

    f.calls.length = 0;
    const normal = await f.run();
    expect(normal).toMatchObject({ status: "succeeded", output: original.output });
    expect(normal.steps.find((step) => step.nodeId === "W")).toHaveProperty("cached", true);
    expect(f.calls).toEqual([]);
    expect(f.nodeCache.get).toHaveBeenCalledTimes(1);
    expect(f.nodeCache.set).not.toHaveBeenCalled();
  });

  it("does not populate a cold parent cache with the fork-specific result", async () => {
    const f = cachedFixture(kind === "map");
    const original = clone(await f.run());
    expect(original.status).toBe("succeeded");
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
    f.entries.clear();
    f.calls.length = 0;
    f.nodeCache.get.mockClear();
    f.nodeCache.set.mockClear();

    const forked = await f.resumeFork(original);
    expect(forked).toMatchObject({ status: "succeeded", output: f.editedOutput });
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(f.nodeCache.get).not.toHaveBeenCalled();
    expect(f.nodeCache.set).not.toHaveBeenCalled();
    expect(f.entries.size).toBe(0);

    f.calls.length = 0;
    const normal = await f.run();
    expect(normal).toMatchObject({ status: "succeeded", output: original.output });
    expect(normal.steps.find((step) => step.nodeId === "W")).not.toHaveProperty("cached");
    expect(f.calls).toHaveLength(kind === "map" ? 9 : 3);
    expect(f.nodeCache.get).toHaveBeenCalledTimes(1);
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
    f.calls.length = 0;
    const cached = await f.run();
    expect(cached).toMatchObject({ status: "succeeded", output: original.output });
    expect(cached.steps.find((step) => step.nodeId === "W")).toHaveProperty("cached", true);
    expect(f.calls).toEqual([]);
    expect(f.nodeCache.get).toHaveBeenCalledTimes(2);
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
  });
});

async function partiallyCompletedMapFork() {
  const f = fixture(true, true);
  const input = [{ value: "a" }, { value: "b" }];
  const originalOutput = [{ value: "a:c1:c2:c3" }, { value: "b:c1:c2:c3" }];
  const editedOutput = [{ value: "edited:c2:c3" }, { value: "b:c1:c2:c3" }];
  const entries = new Map<string, JsonValue>();
  const nodeCache = {
    get: vi.fn(async (key: string) => entries.get(key)),
    set: vi.fn(async (key: string, value: JsonValue) => { entries.set(key, clone(value)); })
  };
  let failSiblingAtStart = true;
  const app = createOmega({ tools: f.workflow.tools, trace: {
    record(event) {
      if (failSiblingAtStart && event.kind === "workflow.started"
        && event.data.parentNodeId === "W" && event.data.itemIndex === 1) {
        throw new Error("b failed before its first checkpoint");
      }
    }
  } });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, nodeCache, maxConcurrency: 1 });
  const run = () => runner.run(f.workflow.workflow, { input });
  const source = clone(await run());
  expect(source.status).toBe("failed");
  const sourceChildren = source.steps.find((step) => step.nodeId === "W")!.childRuns!;
  expect(sourceChildren).toHaveLength(2);
  expect(sourceChildren[0]).toMatchObject({ index: 0, status: "succeeded", output: originalOutput[0] });
  expect(sourceChildren[1]).toMatchObject({ index: 1, status: "failed", checkpoints: [] });
  expect(sourceChildren[1]).not.toHaveProperty("checkpoint");
  const plan = childPlan({
    source: { workflow: f.workflow.workflow, input: { input }, steps: source.steps, checkpoints: source.checkpoints },
    workflow: f.workflow.workflow, checkpointId: f.address(source, 0).at.id, child: { nodeId: "W", itemIndex: 0 },
    patch: [{ nodeId: "c1", op: "replace", path: "/content/value", value: "edited" }]
  });
  f.calls.length = 0;
  const forked = clone(await runner.resume(f.workflow.workflow, plan.input, {
    checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
  }));
  expect(forked.status).toBe("failed");
  expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
  const forkedChildren = forked.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns!;
  expect(forkedChildren).toHaveLength(2);
  expect(forkedChildren[0]).toMatchObject({ index: 0, status: "succeeded", output: editedOutput[0] });
  expect(forkedChildren[1]).toMatchObject({ index: 1, status: "failed", checkpoints: [] });
  // The edited item is now complete; neither item has a pending checkpoint to trigger the old bypass.
  for (const child of forkedChildren) expect(child).not.toHaveProperty("checkpoint");
  const checkpoint = forked.checkpoints.at(-1)!;
  expect(checkpoint.phase).toBe("failed");
  expect(nodeCache.set).not.toHaveBeenCalled();
  expect(entries.size).toBe(0);
  failSiblingAtStart = false;
  f.calls.length = 0;
  nodeCache.get.mockClear();
  nodeCache.set.mockClear();
  return {
    calls: f.calls, entries, nodeCache, originalOutput, editedOutput, run,
    // Restore only serialized checkpoint state, without retaining the fork's in-memory child records.
    resume: () => runner.resume(f.workflow.workflow, plan.input, { checkpoint: clone(checkpoint) })
  };
}

describe("partially completed map fork cache isolation", () => {
  it("keeps a cold cache uncontaminated after resuming without pending child checkpoints", async () => {
    const f = await partiallyCompletedMapFork();
    const resumed = await f.resume();
    expect(resumed).toMatchObject({ status: "succeeded", output: f.editedOutput });
    expect(f.calls).toEqual(["c1:b", "c2:b:c1", "c3:b:c1:c2"]);
    expect(resumed.steps.filter((step) => step.nodeId === "W").at(-1)).not.toHaveProperty("cached");

    f.calls.length = 0;
    const normal = await f.run();
    expect(normal).toMatchObject({ status: "succeeded", output: f.originalOutput });
    expect(normal.steps.find((step) => step.nodeId === "W")).not.toHaveProperty("cached");
    expect(f.calls).toEqual(["c1:a", "c2:a:c1", "c3:a:c1:c2", "c1:b", "c2:b:c1", "c3:b:c1:c2"]);
    // Only the fresh run may read or populate the input-only cache.
    expect(f.nodeCache.get).toHaveBeenCalledTimes(1);
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
    expect([...f.entries.values()]).toEqual([f.originalOutput]);
  });

  it("preserves the edit despite a warm cache when resuming without pending child checkpoints", async () => {
    const f = await partiallyCompletedMapFork();
    const normal = await f.run();
    expect(normal).toMatchObject({ status: "succeeded", output: f.originalOutput });
    expect(f.nodeCache.set).toHaveBeenCalledTimes(1);
    f.calls.length = 0;
    f.nodeCache.get.mockClear();
    f.nodeCache.set.mockClear();

    const resumed = await f.resume();
    expect(resumed).toMatchObject({ status: "succeeded", output: f.editedOutput });
    expect(f.calls).toEqual(["c1:b", "c2:b:c1", "c3:b:c1:c2"]);
    expect(resumed.steps.filter((step) => step.nodeId === "W").at(-1)).not.toHaveProperty("cached");
    expect(f.nodeCache.get).not.toHaveBeenCalled();
    expect(f.nodeCache.set).not.toHaveBeenCalled();
    expect([...f.entries.values()]).toEqual([f.originalOutput]);

    f.calls.length = 0;
    const cached = await f.run();
    expect(cached).toMatchObject({ status: "succeeded", output: f.originalOutput });
    expect(cached.steps.find((step) => step.nodeId === "W")).toHaveProperty("cached", true);
    expect(f.calls).toEqual([]);
    expect(f.nodeCache.get).toHaveBeenCalledTimes(1);
    expect(f.nodeCache.set).not.toHaveBeenCalled();
  });
});

describe("child fork archive serialization", () => {
  it("keeps earlier child checkpoints in durable event snapshots while the client projection stays compact", async () => {
    const f = fixture();
    const events: AgentWorkflowStreamEvent[] = [];
    const original = await f.app.runWorkflow(f.workflow, f.input, { onEvent: (event) => { events.push(event); } });
    const at = f.address(original).at;
    const checkpointEvent = events.find((event) => event.kind === "workflow.checkpointed"
      && event.checkpoint?.completedNodeIds.includes("W") && event.checkpoint.nextNodeIds.includes("final"))!;
    const stepEvent = events.find((event) => event.step?.nodeId === "W" && event.step.status === "succeeded")!;
    // The optional durable mode is introduced by the fix; the RED commit still compiles without it.
    const serialize = agentWorkflowStreamEventToJson as (event: AgentWorkflowStreamEvent, includeForkHistory?: boolean) => JsonObject;
    const compact = clone(serialize(checkpointEvent));
    const durable = clone(serialize(checkpointEvent, true));
    const checkpoint = durable.checkpoint as unknown as AgentWorkflowCheckpoint;
    const step = clone(serialize(stepEvent, true)).step as unknown as AgentWorkflowRunOutput["steps"][number];
    expect(checkpointsOf(step.childRuns![0]!).map((cp) => cp.id)).toContain(at.id);
    expect(JSON.stringify(compact)).not.toContain(at.id);
    expect(JSON.stringify(serialize(stepEvent))).not.toContain(at.id);
    expect(JSON.stringify(checkpoint.state)).toContain(at.id);
    const fresh = createOmega({ trace: new InMemoryTraceSink() });
    const restored = clone(await fresh.resumeWorkflow(f.workflow, f.input, { checkpoint }));
    expect(restored.status).toBe("succeeded");
    const plan = childPlan({ source: f.source(restored), workflow: f.workflow.workflow,
      checkpointId: at.id, child: { nodeId: "W" } });
    expect(await execute(f, plan)).toMatchObject({ status: "succeeded", output: original.output });
  });
});

describe("child replay across a parent state boundary", () => {
  it.each(["replay", "edit"] as const)("%s enumerates the recorded map items after a sibling empties the items channel", async (mode) => {
    const child: AgentWorkflow = {
      id: "map-input-child", name: "Map input child", nodes: [
        { id: "c1", kind: "input" }, { id: "c2", kind: "output", config: { inputFrom: "nodes.c1" } }
      ], edges: [workflowEdge("c1", "c2")], outputNodeId: "c2"
    };
    const sibling = vi.fn(() => ({ omegaCommand: { update: { items: [] } } }));
    const app = createOmega({ tools: [tool({ returnsCommand: true, name: "clear-items", description: "Empty the mapped channel.",
      inputSchema: { type: "object" }, execute: sibling })], trace: new InMemoryTraceSink() });
    const workflow: AgentWorkflow = {
      id: "map-input-parent", name: "Map input parent", entryNodeIds: ["W", "S"], outputNodeId: "final",
      state: { channels: { items: { reducer: "last", default: ["a", "b"] } } },
      nodes: [
        { id: "W", kind: "map", config: { workflow: child as unknown as JsonObject, inputFrom: "state.items", childSession: "isolated" } },
        { id: "S", kind: "tool", config: { tool: "clear-items", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.W" } }
      ], edges: [workflowEdge("W", "final"), workflowEdge("S", "final")]
    };
    const remaining: JsonValue[] = [];
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, maxConcurrency: 1, subgraphs: true, onEvent(event) {
      if (event.workflowId === child.id && event.step?.nodeId === "c2" && event.step.status === "succeeded") {
        remaining.push(event.step.output as JsonValue);
      }
    } });
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original).toMatchObject({ status: "succeeded", output: ["a", "b"], state: { items: [] } });
    const saved = JSON.stringify(original);
    const children = original.steps.find((step) => step.nodeId === "W")!.childRuns!;
    const at = checkpointsOf(children[0]!).find((cp) => cp.completedNodeIds.includes("c1") && cp.nextNodeIds.includes("c2"))!;
    const plan = childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
      workflow, checkpointId: at.id, child: { nodeId: "W", itemIndex: 0 },
      ...(mode === "replay" ? {} : { patch: [{ nodeId: "c1", op: "replace" as const, path: "", value: "edited" }] }) });
    remaining.length = 0;
    // No live child records or previousSteps: enumeration must survive checkpoint-only restoration.
    const forked = await runner.resume(workflow, plan.input, { checkpoint: clone(plan.checkpoint) });
    const first = mode === "replay" ? "a" : "edited";
    expect(forked).toMatchObject({ status: "succeeded", output: [first, "b"], state: { items: [] } });
    expect(remaining).toEqual([first]);
    expect(sibling).toHaveBeenCalledTimes(1);
    const step = forked.steps.filter((step) => step.nodeId === "W").at(-1)!;
    expect(step.input).toEqual(["a", "b"]);
    expect(step.childRuns).toHaveLength(2);
    expect(step.childRuns![1]).toEqual(children[1]);
    expect(step.childRuns![0]!.sessionId).toBe(children[0]!.sessionId);
    expect(checkpointsOf(step.childRuns![0]!).at(-1)!.state.input).toBe("a");
    expect(JSON.stringify(original)).toBe(saved);
  });

  describe.each(["W-before-S", "W-after-S"] as const)("replacement reducer order %s", (order) => {
    describe.each(["named", "callback"] as const)("%s join", (join) => {
      it.each(["replay", "edit"] as const)("%s folds append, last and overlapping merge writes in original node order", async (mode) => {
        const child: AgentWorkflow = {
          id: "ordered-child", name: "Ordered child", nodes: [
            { id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }
          ], edges: [workflowEdge("c1", "done")], outputNodeId: "done"
        };
        const contribution = (label: string): JsonObject => ({ items: [label], winner: label, merged: { overlap: label, [label]: true } });
        const sibling = vi.fn(() => ({ omegaCommand: { update: contribution("sibling") } }));
        const app = createOmega({ tools: [tool({ returnsCommand: true, name: "sibling-write", description: "Record one sibling side effect.",
          inputSchema: { type: "object" }, execute: sibling })], trace: new InMemoryTraceSink() });
        const callback = vi.fn((values: readonly JsonValue[]): JsonValue => values.flat());
        const W: AgentWorkflow["nodes"][number] = { id: "W", kind: "workflow", config: {
          workflow: child as unknown as JsonObject, outputFrom: "output.result",
          input: { result: { omegaCommand: { update: contribution("child") } } }
        } };
        const S: AgentWorkflow["nodes"][number] = { id: "S", kind: "tool", config: { tool: "sibling-write", arguments: {} } };
        const ordered = order === "W-before-S" ? [W, S] : [S, W];
        const workflow: AgentWorkflow = {
          id: "ordered-parent", name: "Ordered parent", entryNodeIds: ["start"], outputNodeId: "final",
          state: { channels: {
            items: { reducer: "append", default: ["seed"] }, winner: { reducer: "last", default: "seed" },
            merged: { reducer: "merge", default: { seed: true, overlap: "seed" } }
          } },
          nodes: [
            { id: "start", kind: "decision", config: { input: { omegaCommand: { update: contribution("prior") } } } },
            ...ordered,
            join === "named" ? { id: "final", kind: "output", config: { inputFrom: "state" } }
              : { id: "final", kind: "output", reduce: { items: callback, winner: "last", merged: "merge" } }
          ], edges: [workflowEdge("start", "W"), workflowEdge("start", "S"), ...ordered.map((node) => workflowEdge(node.id, "final"))]
        };
        const expected = (label: string) => {
          const labels = order === "W-before-S" ? [label, "sibling"] : ["sibling", label];
          return { items: ["seed", "prior", ...labels], winner: labels[1],
            merged: { seed: true, prior: true, [label]: true, sibling: true, overlap: labels[1] } };
        };
        const runner = new AgentWorkflowRunner({ runtime: app.runtime });
        const input = { input: null };
        const original = clone(await runner.run(workflow, input));
        expect(original).toMatchObject({ status: "succeeded", state: expected("child") });
        const saved = JSON.stringify(original);
        const run = original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
        const at = checkpointsOf(run).find((cp) => cp.completedNodeIds.includes("c1") && cp.nextNodeIds.includes("done"))!;
        const plan = childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
          workflow, checkpointId: at.id, child: { nodeId: "W" },
          ...(mode === "replay" ? {} : { patch: [{ nodeId: "c1", op: "replace" as const,
            path: "/result/omegaCommand/update", value: contribution("replacement") }] }) });
        const forked = await runner.resume(workflow, plan.input, { checkpoint: clone(plan.checkpoint) });
        const label = mode === "replay" ? "child" : "replacement";
        expect(forked).toMatchObject({ status: "succeeded", state: expected(label) });
        if (mode === "replay") expect(forked.output).toEqual(original.output);
        if (join === "named") expect(forked.output).toEqual(expected(label));
        else {
          const labels = order === "W-before-S" ? [label, "sibling"] : ["sibling", label];
          expect(forked.output).toEqual({ items: labels, winner: labels[1], merged: { [label]: true, sibling: true, overlap: labels[1] } });
          expect(callback).toHaveBeenCalledTimes(2);
          expect(callback.mock.calls[0]![0]).toEqual(order === "W-before-S" ? [["child"], ["sibling"]] : [["sibling"], ["child"]]);
          expect(callback.mock.calls[1]![0]).toEqual(labels.map((value) => [value]));
          expect(workflow.nodes.at(-1)!.reduce!.items).toBe(callback);
        }
        expect(sibling).toHaveBeenCalledTimes(1);
        expect(forked.steps.filter((step) => step.nodeId === "start")).toHaveLength(1);
        expect(forked.steps.filter((step) => step.nodeId === "S")).toHaveLength(1);
        expect(JSON.stringify(original)).toBe(saved);
      });
    });
  });

  it.each(["W-before-S", "W-after-S"] as const)("keeps %s replacement order through an interrupted callback child and a second fork", async (order) => {
    let interrupt = false;
    const callback = vi.fn((values: readonly JsonValue[]): JsonValue => {
      if (interrupt) { interrupt = false; throw new Error("one interrupted child join"); }
      return values.at(-1) ?? null;
    });
    const child: AgentWorkflow = {
      id: "resumable-order-child", name: "Resumable order child", nodes: [
        { id: "c1", kind: "input" }, { id: "done", kind: "output", reduce: { result: callback } }
      ], edges: [workflowEdge("c1", "done")], outputNodeId: "done"
    };
    const sibling = vi.fn(() => ({ omegaCommand: { update: { items: ["sibling"] } } }));
    const app = createOmega({ tools: [tool({ returnsCommand: true, name: "retained-sibling", description: "Write once, even across child retries.",
      inputSchema: { type: "object" }, execute: sibling })], trace: new InMemoryTraceSink() });
    const W: AgentWorkflow["nodes"][number] = { id: "W", kind: "workflow", config: {
      workflow: child as unknown as JsonObject, input: { result: { omegaCommand: { update: { items: ["child"] } } } }, outputFrom: "output.result"
    } };
    const S: AgentWorkflow["nodes"][number] = { id: "S", kind: "tool", config: { tool: "retained-sibling", arguments: {} } };
    const workflow: AgentWorkflow = {
      id: "resumable-order-parent", name: "Resumable order parent", entryNodeIds: ["W", "S"], outputNodeId: "final",
      state: { channels: { items: { reducer: "append", default: ["seed"] } } },
      nodes: [...(order === "W-before-S" ? [W, S] : [S, W]), { id: "final", kind: "output", config: { inputFrom: "state" } }],
      edges: [workflowEdge("W", "final"), workflowEdge("S", "final")]
    };
    const input = { input: null };
    const runner = new AgentWorkflowRunner({ runtime: app.runtime });
    const original = clone(await runner.run(workflow, input));
    expect(original.status).toBe("succeeded");
    const run = original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
    const at = checkpointsOf(run).find((cp) => cp.completedNodeIds.includes("c1") && cp.nextNodeIds.includes("done"))!;
    const source = (output: AgentWorkflowRunOutput) => ({ workflow, input, steps: output.steps, checkpoints: output.checkpoints });
    const plan = childPlan({ source: source(original), workflow, checkpointId: at.id, child: { nodeId: "W" } });
    interrupt = true;
    const stopped = clone(await runner.resume(workflow, plan.input, { checkpoint: clone(plan.checkpoint) }));
    expect(stopped.status).toBe("failed");
    // A pending replacement exposes the last committed aggregate, never a speculative siblings-only fold.
    expect(stopped.state).toEqual(original.state);
    const fresh = new AgentWorkflowRunner({ runtime: app.runtime });
    const resumed = clone(await fresh.resume(workflow, plan.input, { checkpoint: stopped.checkpoints.at(-1)! }));
    expect(resumed).toMatchObject({ status: "succeeded", state: original.state, output: original.output });
    const edited = childPlan({ source: source(resumed), workflow, checkpointId: at.id, child: { nodeId: "W" },
      patch: [{ nodeId: "c1", op: "replace", path: "/result/omegaCommand/update/items", value: ["replacement"] }] });
    const forked = await fresh.resume(workflow, edited.input, { checkpoint: clone(edited.checkpoint) });
    const expected = { items: ["seed", ...(order === "W-before-S" ? ["replacement", "sibling"] : ["sibling", "replacement"])] };
    expect(forked).toMatchObject({ status: "succeeded", state: expected, output: expected });
    expect(sibling).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledTimes(4);
    expect(child.nodes[1]!.reduce!.result).toBe(callback);
  });

  it("replays the checkpointed child input instead of resolving inputFrom against a sibling's new state", async () => {
    const child: AgentWorkflow = {
      id: "input-child", name: "Input child", nodes: [
        { id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "input" } }
      ], edges: [{ id: "c1-done", source: "c1", target: "done" }], outputNodeId: "done"
    };
    const workflow: AgentWorkflow = {
      id: "input-parent", name: "Input parent", state: { channels: { count: { reducer: "sum", default: 0 } } },
      entryNodeIds: ["W", "S"], outputNodeId: "final", nodes: [
        { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject, inputFrom: "state.count", childSession: "isolated" } },
        { id: "S", kind: "decision", config: { input: { omegaCommand: { update: { count: 1 } } } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.W" } }
      ], edges: [workflowEdge("W", "final"), workflowEdge("S", "final")]
    };
    const runner = new AgentWorkflowRunner();
    const input = { input: null };
    const original = clone(await runner.run(workflow, input));
    expect(original).toMatchObject({ status: "succeeded", output: 0, state: { count: 1 } });
    const saved = JSON.stringify(original);
    const run = original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
    const at = checkpointsOf(run).find((cp) => cp.completedNodeIds.includes("c1") && cp.nextNodeIds.includes("done"))!;
    expect(at.state.input).toBe(0);
    const plan = childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
      workflow, checkpointId: at.id, child: { nodeId: "W" } });
    const replayed = await runner.resume(workflow, plan.input, {
      checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
    });
    expect(replayed).toMatchObject({ status: "succeeded", output: 0, state: { count: 1 } });
    const resumed = replayed.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns![0]!;
    expect(resumed.sessionId).toBe(run.sessionId);
    expect(checkpointsOf(resumed).at(-1)!.state.input).toBe(0);
    expect(replayed.steps.filter((step) => step.nodeId === "S")).toHaveLength(1);
    expect(JSON.stringify(original)).toBe(saved);
  });

  describe.each([false, true])("replacement channels with completed siblings = %s", (withSiblings) => {
    it.each(["replay", "edit", "replace-update"] as const)("%s replaces sum and append contributions instead of applying the child twice", async (mode) => {
      const child: AgentWorkflow = {
        id: "command-child", name: "Command child", nodes: [
          { id: "c1", kind: "input" }, { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }
        ], edges: [{ id: "c1-done", source: "c1", target: "done" }], outputNodeId: "done"
      };
      const workflow: AgentWorkflow = {
        id: "command-parent", name: "Command parent", entryNodeIds: ["start"], outputNodeId: "final",
        state: { channels: {
          count: { reducer: "sum", default: withSiblings ? 2 : 0 },
          items: { reducer: "append", default: withSiblings ? ["seed"] : [] }
        } },
        nodes: [
          withSiblings
            ? { id: "start", kind: "decision", config: { input: { omegaCommand: { update: { count: 10, items: ["prior"] } } } } }
            : { id: "start", kind: "input" },
          ...(withSiblings ? [{ id: "S", kind: "decision" as const, config: { input: { omegaCommand: { update: { count: 7, items: ["sibling"] } } } } }] : []),
          { id: "W", kind: "workflow", config: {
            workflow: child as unknown as JsonObject, outputFrom: "output.result",
            input: { label: "original", result: { omegaCommand: { update: { count: 1, items: ["child"] } } } }
          } },
          { id: "final", kind: "output", config: { inputFrom: "state" } }
        ], edges: [workflowEdge("start", "W"), workflowEdge("W", "final"),
          ...(withSiblings ? [workflowEdge("start", "S"), workflowEdge("S", "final")] : [])]
      };
      const runner = new AgentWorkflowRunner();
      const input = { input: null };
      const original = clone(await runner.run(workflow, input));
      const prefix = withSiblings ? ["seed", "prior", "sibling"] : [];
      const beforeChild = withSiblings ? 19 : 0;
      expect(original).toMatchObject({ status: "succeeded", state: { count: beforeChild + 1, items: [...prefix, "child"] } });
      const saved = JSON.stringify(original);
      const childRun = original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
      const at = checkpointsOf(childRun).find((cp) => cp.completedNodeIds.includes("c1") && cp.nextNodeIds.includes("done"))!;
      const plan = childPlan({ source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints },
        workflow, checkpointId: at.id, child: { nodeId: "W" },
        ...(mode === "replay" ? {} : { patch: [{ nodeId: "c1", op: "replace" as const,
          path: mode === "edit" ? "/label" : "/result/omegaCommand/update",
          value: mode === "edit" ? "edited" : { count: 2, items: ["replacement"] } }] })
      });
      // Reopening a barrier does not publish a partial reduction before the replacement settles.
      expect(plan.checkpoint.state.state).toEqual(original.state);
      const forked = await runner.resume(workflow, plan.input, {
        checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
      });
      const expected = { count: beforeChild + (mode === "replace-update" ? 2 : 1),
        items: [...prefix, mode === "replace-update" ? "replacement" : "child"] };
      expect(forked).toMatchObject({ status: "succeeded", state: expected, output: expected });
      expect(forked.steps.filter((step) => step.nodeId === "start")).toHaveLength(1);
      if (withSiblings) expect(forked.steps.filter((step) => step.nodeId === "S")).toHaveLength(1);
      expect(JSON.stringify(original)).toBe(saved);
    });
  });
});

function barrierFixture(
  channels: NonNullable<AgentWorkflow["state"]>["channels"], childUpdate: JsonObject, siblingUpdate: JsonObject, waits = false
) {
  const child: AgentWorkflow = {
    id: "barrier-child", name: "Barrier child", outputNodeId: "done", nodes: [
      { id: "c1", kind: "input" }, ...(waits ? [{ id: "gate", kind: "approval" as const }] : []),
      { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }
    ], edges: waits ? [workflowEdge("c1", "gate"), workflowEdge("gate", "done")] : [workflowEdge("c1", "done")]
  };
  const sibling = vi.fn(() => ({ omegaCommand: { update: siblingUpdate } }));
  const app = createOmega({ tools: [tool({ returnsCommand: true, name: "barrier-sibling", description: "One retained channel write.",
    inputSchema: { type: "object" }, execute: sibling })], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = {
    id: "barrier-parent", name: "Barrier parent", state: { channels }, entryNodeIds: ["W", "S"], outputNodeId: "final",
    nodes: [
      { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject,
        input: { result: { omegaCommand: { update: childUpdate } } }, outputFrom: "output.result" } },
      { id: "S", kind: "tool", config: { tool: "barrier-sibling", arguments: {} } },
      { id: "final", kind: "output", config: { inputFrom: "state" } }
    ], edges: [workflowEdge("W", "final"), workflowEdge("S", "final")]
  };
  const input = { input: null, ...(waits ? { metadata: { workflowApprovals: { "W/gate": true } } } : {}) };
  const runner = () => new AgentWorkflowRunner({ runtime: app.runtime });
  const afterChild = (run: AgentWorkflowRunOutput) => run.checkpoints.find((cp) =>
    cp.phase === "after_superstep" && cp.nextNodeIds.includes("final"))!;
  const plan = (run: AgentWorkflowRunOutput, patch?: WorkflowForkRequest["patch"]) => {
    const saved = run.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns![0]!;
    const at = checkpointsOf(saved).find((cp) => cp.nextNodeIds.includes("done"))!;
    return childPlan({ source: { workflow, input, steps: run.steps, checkpoints: run.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: "W" }, ...(patch === undefined ? {} : { patch }) });
  };
  return { workflow, input, sibling, runner, afterChild, plan,
    resume: (fork: ReturnType<typeof planWorkflowFork>) => runner().resume(workflow, fork.input, { checkpoint: clone(fork.checkpoint) }) };
}

function waitingSiblingBarrierFixture(
  channels: NonNullable<AgentWorkflow["state"]>["channels"], childUpdate: JsonObject, siblingUpdate: JsonObject
) {
  const child = (waits: boolean): AgentWorkflow => ({
    id: waits ? "new-sibling-child" : "historical-child", name: "Barrier contribution child", outputNodeId: "done",
    nodes: [{ id: "c1", kind: "input" }, ...(waits ? [{ id: "gate", kind: "approval" as const }] : []),
      { id: "done", kind: "output", config: { inputFrom: "nodes.c1" } }],
    edges: waits ? [workflowEdge("c1", "gate"), workflowEdge("gate", "done")] : [workflowEdge("c1", "done")]
  });
  const workflow: AgentWorkflow = {
    id: "new-sibling-parent", name: "New sibling parent", state: { channels }, entryNodeIds: ["S", "W"], outputNodeId: "final",
    nodes: [
      { id: "S", kind: "workflow", config: { workflow: child(true) as unknown as JsonObject,
        input: { result: { omegaCommand: { update: siblingUpdate } } }, outputFrom: "output.result" } },
      { id: "W", kind: "workflow", config: { workflow: child(false) as unknown as JsonObject,
        input: { result: { omegaCommand: { update: childUpdate } } }, outputFrom: "output.result" } },
      { id: "final", kind: "output", config: { inputFrom: "state" } }
    ], edges: [workflowEdge("S", "final"), workflowEdge("W", "final")]
  };
  const input = { input: null };
  const approved = { ...input, metadata: { workflowApprovals: { "S/gate": true } } };
  const runner = () => new AgentWorkflowRunner();
  const afterChildren = (run: AgentWorkflowRunOutput) => run.checkpoints.find((cp) =>
    cp.phase === "after_superstep" && cp.nextNodeIds.includes("final"))!;
  const plan = (run: AgentWorkflowRunOutput, patch?: WorkflowForkRequest["patch"]) => {
    const saved = run.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns![0]!;
    const at = checkpointsOf(saved).find((cp) => cp.nextNodeIds.includes("done"))!;
    return childPlan({ source: { workflow, input, steps: run.steps, checkpoints: run.checkpoints }, workflow,
      checkpointId: at.id, child: { nodeId: "W" }, ...(patch === undefined ? {} : { patch }) });
  };
  const resume = (fork: ReturnType<typeof planWorkflowFork>, checkpointOnly: boolean) => runner().resume(workflow,
    { ...fork.input, metadata: { ...fork.input.metadata, ...approved.metadata } }, {
      checkpoint: clone(fork.checkpoint), ...(checkpointOnly ? {} : {
        previousSteps: clone(fork.previousSteps), previousCheckpoints: clone(fork.previousCheckpoints)
      })
    });
  return { workflow, input, approved, runner, afterChildren, plan, resume };
}

describe.each(["history", "checkpoint-only"] as const)("first-time sibling writes with %s resume", (history) => {
  it("appends an approved sibling after the replaced child and preserves that order through recovery and replay", async () => {
    const f = waitingSiblingBarrierFixture({ items: { reducer: "append", default: [] } },
      { items: ["child"] }, { items: ["sibling"] });
    const waiting = clone(await f.runner().run(f.workflow, f.input));
    expect(waiting).toMatchObject({ status: "waiting", state: { items: ["child"] } });
    const checkpoint = waiting.checkpoints.at(-1)!;
    expect(checkpoint.completedNodeIds).toContain("W");
    expect(checkpoint.completedNodeIds).not.toContain("S");
    const expected = { items: ["child", "sibling"] };
    const ordinary = await f.runner().resume(f.workflow, f.approved, { checkpoint: clone(checkpoint) });
    expect(ordinary).toMatchObject({ status: "succeeded", state: expected, output: expected });

    const plan = f.plan(waiting);
    expect(plan.fromCheckpointId).toBe(checkpoint.id);
    const forked = clone(await f.resume(plan, history === "checkpoint-only"));
    expect(forked).toMatchObject({ status: "succeeded", state: ordinary.state, output: ordinary.output });
    const recovered = clone(await f.runner().resume(f.workflow, f.approved, { checkpoint: clone(f.afterChildren(forked)) }));
    expect(recovered).toMatchObject({ status: "succeeded", state: expected, output: expected });
    const again = await f.resume(f.plan(recovered), true);
    expect(again).toMatchObject({ status: "succeeded", state: expected, output: expected });
    expect(waiting.state).toEqual({ items: ["child"] });
  });

  it("replaces the historical finite sum before adding a newly approved sibling and survives recovery and replay", async () => {
    const f = waitingSiblingBarrierFixture({ count: { reducer: "sum", default: 0 } }, { count: 1e308 }, { count: 1e308 });
    const waiting = clone(await f.runner().run(f.workflow, f.input));
    expect(waiting).toMatchObject({ status: "waiting", state: { count: 1e308 } });
    const plan = f.plan(waiting, [{ nodeId: "c1", op: "replace", path: "/result/omegaCommand/update/count", value: -1e308 }]);
    expect(plan.fromCheckpointId).toBe(waiting.checkpoints.at(-1)!.id);
    const expected = { count: 0 };
    const forked = clone(await f.resume(plan, history === "checkpoint-only"));
    expect(forked).toMatchObject({ status: "succeeded", state: expected, output: expected });
    const recovered = clone(await f.runner().resume(f.workflow, f.approved, { checkpoint: clone(f.afterChildren(forked)) }));
    expect(recovered).toMatchObject({ status: "succeeded", state: expected, output: expected });
    const again = await f.resume(f.plan(recovered), true);
    expect(again).toMatchObject({ status: "succeeded", state: expected, output: expected });
    expect(waiting.state).toEqual({ count: 1e308 });
  });
});

describe("persisted child fork barriers", () => {
  it("keeps append, last and overlapping merge order after completed-replay checkpoint-only recovery and a second replay", async () => {
    const update = (label: string): JsonObject => ({ items: [label], winner: label, merged: { overlap: label, [label]: true } });
    const f = barrierFixture({ items: { reducer: "append", default: ["seed"] }, winner: { reducer: "last", default: "seed" },
      merged: { reducer: "merge", default: { seed: true, overlap: "seed" } } }, update("child"), update("sibling"));
    const expected = { items: ["seed", "child", "sibling"], winner: "sibling",
      merged: { seed: true, child: true, sibling: true, overlap: "sibling" } };
    const original = clone(await f.runner().run(f.workflow, f.input));
    expect(original).toMatchObject({ status: "succeeded", state: expected });
    const replayed = clone(await f.resume(f.plan(original)));
    expect(replayed).toMatchObject({ status: "succeeded", state: expected });
    // Save only the completed W boundary, not its earlier active-replacement checkpoint.
    const checkpoint = clone(f.afterChild(replayed));
    expect(checkpoint.state).not.toHaveProperty("childForkState");
    const recovered = clone(await f.runner().resume(f.workflow, f.input, { checkpoint }));
    expect(recovered.checkpoints[0]!.id).toBe(checkpoint.id);
    const again = await f.resume(f.plan(recovered));
    expect(again).toMatchObject({ status: "succeeded", state: expected, output: expected });
    expect(f.sibling).toHaveBeenCalledTimes(1);
  });

  it("retains a tool sibling contribution across two checkpoint-only resumes before a waiting-child replay", async () => {
    const f = barrierFixture({ items: { reducer: "append", default: [] } }, { items: ["child"] }, { items: ["sibling"] }, true);
    const waiting = clone(await f.runner().run(f.workflow, { input: null }));
    expect(waiting).toMatchObject({ status: "waiting", state: { items: ["sibling"] } });
    const completed = clone(await f.runner().resume(f.workflow, f.input, { checkpoint: waiting.checkpoints.at(-1)! }));
    const expected = { items: ["sibling", "child"] };
    expect(completed).toMatchObject({ status: "succeeded", state: expected });
    const recovered = clone(await f.runner().resume(f.workflow, f.input, { checkpoint: clone(f.afterChild(completed)) }));
    expect(recovered).toMatchObject({ status: "succeeded", state: expected });
    const replayed = await f.resume(f.plan(recovered));
    expect(replayed).toMatchObject({ status: "succeeded", state: expected, output: expected });
    expect(f.sibling).toHaveBeenCalledTimes(1);
    expect(replayed.steps.filter((step) => step.nodeId === "S")).toHaveLength(1);
  });

  it("replays a cancellation-dependent finite sum atomically but rejects a genuinely overflowing replacement", async () => {
    const f = barrierFixture({ count: { reducer: "sum", default: 1e308 } }, { count: -1e308 }, { count: 1e308 });
    const original = clone(await f.runner().run(f.workflow, f.input));
    expect(original).toMatchObject({ status: "succeeded", state: { count: 1e308 } });
    // Removing W before its replacement is available would overflow, although this ordered replay is valid.
    const plan = f.plan(original);
    const replayed = await f.resume(plan);
    expect(replayed).toMatchObject({ status: "succeeded", state: { count: 1e308 }, output: { count: 1e308 } });
    const replacement = f.plan(original, [{ nodeId: "c1", op: "replace", path: "/result/omegaCommand/update/count", value: 0 }]);
    const failed = clone(await f.resume(replacement));
    const error = new WorkflowStateUpdateError("state_channel_type_mismatch");
    // Runner contract errors are checkpointed as typed failure codes, not thrown to the caller.
    expect(failed).toMatchObject({ status: "failed", state: { count: 1e308 } });
    expect(failed.steps.filter((step) => step.nodeId === "W").at(-1)).toMatchObject({
      status: "failed", error: error.message, metadata: { failure: error.code }
    });
    expect(failed.checkpoints.at(-1)!.completedNodeIds).toContain("S");
    expect(failed.checkpoints.at(-1)!.completedNodeIds).not.toContain("W");
    expect(f.sibling).toHaveBeenCalledTimes(1);
  });
});

function refusal(fn: () => unknown): WorkflowForkError {
  try { fn(); } catch (error) { if (error instanceof WorkflowForkError) return error; throw error; }
  throw new Error("expected a typed refusal");
}

describe("fork a child workflow's own checkpoint", () => {
  it("resumes after c1, edits c2's input, runs c2/c3 and the parent, preserves the original and records child lineage", async () => {
    const f = fixture();
    const original = clone(await f.app.runWorkflow(f.workflow, f.input));
    expect(original.status).toBe("succeeded");
    const before = JSON.stringify(original);
    const { at, childRun } = f.address(original);
    f.calls.length = 0;
    const plan = f.fork(original);
    const forked = await execute(f, plan);
    expect(forked.status).toBe("succeeded");
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(forked.output).toEqual({ value: "edited:c2:c3" });
    expect(forked.id).not.toBe(original.id);
    expect(forked.steps.at(-1)?.nodeId).toBe("final");
    expect(forked.metadata?.workflowChildFork).toMatchObject({ nodeId: "W", checkpointId: at.id, runId: childRun.runId });
    expect(JSON.stringify(original)).toBe(before);
  });

  it("forks one map item and reuses every other item's run and output", async () => {
    const f = fixture(true);
    const original = clone(await f.app.runWorkflow(f.workflow, f.input));
    const before = JSON.stringify(original);
    const children = original.steps.find((step) => step.nodeId === "W")!.childRuns!;
    f.calls.length = 0;
    const forked = await execute(f, f.fork(original, 1));
    expect(forked.status).toBe("succeeded");
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    expect(forked.output).toEqual([{ value: "a:c1:c2:c3" }, { value: "edited:c2:c3" }, { value: "c:c1:c2:c3" }]);
    const after = forked.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns!;
    expect(after[0]).toEqual(children[0]);
    expect(after[2]).toEqual(children[2]);
    expect(after[1]!.runId).not.toBe(children[1]!.runId);
    expect(forked.metadata?.workflowChildFork).toMatchObject({ nodeId: "W", itemIndex: 1 });
    expect(JSON.stringify(original)).toBe(before);
  });

  it("refuses an unknown child checkpoint and a checkpoint from another map item with a typed error", async () => {
    const f = fixture(true);
    const original = await f.app.runWorkflow(f.workflow, f.input);
    for (const checkpointId of ["workflow_checkpoint_missing", f.address(original, 0).at.id]) {
      const error = refusal(() => childPlan({ source: f.source(original), workflow: f.workflow.workflow,
        checkpointId, child: { nodeId: "W", itemIndex: 1 } }));
      expect(error.code).toBe("checkpoint_not_found");
      expect(error.details).toMatchObject({ nodeId: "W", itemIndex: 1, checkpointId });
    }
    const ambiguous = refusal(() => childPlan({ source: f.source(original), workflow: f.workflow.workflow,
      checkpointId: f.address(original, 0).at.id, child: { nodeId: "W" } }));
    expect(ambiguous.code).toBe("fork_child_level");
  });

  it("keeps a parent-level replay checkpoint and inherited history byte-identical", async () => {
    const f = fixture();
    const original = await f.app.runWorkflow(f.workflow, f.input);
    const at = original.checkpoints.find((cp) => cp.phase === "after_superstep" && cp.superstep === 0)!;
    const plan = planWorkflowFork({ source: f.source(original), workflow: f.workflow.workflow, checkpointId: at.id });
    expect(plan.kind).toBe("replay");
    expect(plan.checkpoint).toBe(at);
    expect(JSON.stringify(plan.checkpoint)).toBe(JSON.stringify(at));
    expect(JSON.stringify(plan.previousSteps)).toBe(JSON.stringify(original.steps.filter((step) => step.superstep <= at.superstep)));
    expect(plan.input).toEqual({ input: f.input });
    expect(await execute(f, plan)).toMatchObject({ status: "succeeded", output: original.output });
  });

  it("resumes a serialized interrupted fork on a fresh app without replaying c1 or c2", async () => {
    const f = fixture();
    const original = await f.app.runWorkflow(f.workflow, f.input);
    const plan = f.fork(original);
    f.calls.length = 0;
    f.interrupt();
    const interrupted = clone(await execute(f, plan));
    expect(interrupted.status).toBe("failed");
    expect(f.calls).toEqual(["c2:edited", "c3:edited:c2"]);
    const fresh = createOmega({ trace: new InMemoryTraceSink() });
    f.calls.length = 0;
    const resumed = await fresh.resumeWorkflow(f.workflow, plan.input.input, {
      ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }), checkpoint: interrupted.checkpoints.at(-1)!
    });
    expect(resumed.status).toBe("succeeded");
    expect(f.calls).toEqual(["c3:edited:c2"]);
    expect(resumed.output).toEqual({ value: "edited:c2:c3" });
    expect(resumed.metadata?.workflowChildFork).toEqual(plan.input.metadata?.workflowChildFork);
  });

  it("replays a child without edits and enforces the existing patch scope and pointer errors inside it", async () => {
    const f = fixture();
    const original = await f.app.runWorkflow(f.workflow, f.input);
    const at = f.address(original).at;
    const request = { source: f.source(original), workflow: f.workflow.workflow, checkpointId: at.id, child: { nodeId: "W" } };
    f.calls.length = 0;
    expect(await execute(f, childPlan(request))).toMatchObject({ status: "succeeded", output: original.output });
    expect(f.calls).toEqual(["c2:a:c1", "c3:a:c1:c2"]);
    expect(refusal(() => childPlan({ ...request, patch: [{ nodeId: "c2", op: "replace", path: "", value: {} }] })).code).toBe("patch_out_of_scope");
    expect(refusal(() => childPlan({ ...request, patch: [{ nodeId: "c1", op: "replace", path: "/missing", value: 1 }] })).code).toBe("patch_invalid_pointer");
  });

  it("keeps only child decisions made before the addressed checkpoint and asks later gates again", async () => {
    const child = defineWorkflow({ id: "gated-child", name: "Gated child", steps: [
      inputStep("c1"), approvalStep("prior"), decisionStep("c2"), approvalStep("later"), outputStep("c3")
    ] });
    const workflow = defineWorkflow({ id: "gated-parent", name: "Gated parent", steps: [
      inputStep("input"), subworkflowStep("W", child), outputStep("final")
    ] });
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const metadata = { keep: "yes", workflowApprovals: { "W/prior": true, "W/later": true } };
    const original = await app.runWorkflow(workflow, {}, { metadata });
    expect(original.status).toBe("succeeded");
    const childRun = original.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
    const at = checkpointsOf(childRun).find((cp) => cp.phase === "after_superstep" && cp.superstep === 2)!;
    expect(at).toBeDefined();
    const plan = childPlan({ source: { workflow: workflow.workflow, input: { input: {}, metadata }, steps: original.steps, checkpoints: original.checkpoints },
      workflow: workflow.workflow, checkpointId: at.id, child: { nodeId: "W" } });
    expect(plan.input.metadata?.workflowApprovals).toEqual({ "W/prior": true });
    expect(plan.droppedDecisions).toContainEqual({ nodeId: "W/later", bag: "workflowApprovals", key: "W/later" });
    const again = await app.resumeWorkflow(workflow, plan.input.input, {
      ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }), checkpoint: clone(plan.checkpoint)
    });
    expect(again.status).toBe("waiting");
    const waiting = again.steps.at(-1)!.childRuns![0]!.checkpoint!;
    expect(waiting.nextNodeIds).toEqual(["later"]);
    expect(waiting.completedNodeIds).toContain("prior");
  });

  it("finds an earlier interrupted child checkpoint in parent history after the original completes", async () => {
    const child = defineWorkflow({ id: "waiting-child", name: "Waiting child", steps: [inputStep("c1"), approvalStep("gate"), outputStep("c3")] });
    const workflow = defineWorkflow({ id: "waiting-parent", name: "Waiting parent", steps: [inputStep("input"), subworkflowStep("W", child), outputStep("final")] });
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const waiting = await app.runWorkflow(workflow, {});
    expect(waiting.status).toBe("waiting");
    const childCheckpoint = waiting.steps.at(-1)!.childRuns![0]!.checkpoint!;
    const metadata = { workflowApprovals: { "W/gate": true } };
    const completed = clone(await app.resumeWorkflow(workflow, {}, {
      metadata, checkpoint: waiting.checkpoints.at(-1)!, previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints
    }));
    expect(completed.status).toBe("succeeded");
    const plan = childPlan({ source: { workflow: workflow.workflow, input: { input: {}, metadata }, steps: completed.steps, checkpoints: completed.checkpoints },
      workflow: workflow.workflow, checkpointId: childCheckpoint.id, child: { nodeId: "W" } });
    const again = await app.resumeWorkflow(workflow, plan.input.input, {
      ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }), checkpoint: clone(plan.checkpoint)
    });
    expect(again.status).toBe("waiting");
    expect(again.steps.at(-1)!.childRuns![0]!.checkpoint!.nextNodeIds).toEqual(["gate"]);
    expect(plan).toMatchObject({ child: { nodeId: "W", checkpointId: childCheckpoint.id } });
  });

  it("keeps an unfinished sibling workflow's checkpoint when reopening an earlier parent snapshot", async () => {
    const child = defineWorkflow({ id: "sibling-child", name: "Sibling child", steps: [inputStep("c1"), approvalStep("gate"), outputStep("c3")] });
    const workflow = defineWorkflow({ id: "sibling-parent", name: "Sibling parent", steps: [
      inputStep("input"), subworkflowStep("W", child), subworkflowStep("X", child), outputStep("final")
    ], edges: [workflowEdge("input", "W"), workflowEdge("input", "X"), workflowEdge("W", "final"), workflowEdge("X", "final")] });
    const trace = new InMemoryTraceSink();
    const app = createOmega({ trace });
    const waiting = await app.runWorkflow(workflow, {});
    const middle = await app.resumeWorkflow(workflow, {}, {
      metadata: { workflowApprovals: { "W/gate": true } }, checkpoint: waiting.checkpoints.at(-1)!,
      previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints
    });
    expect(middle.status).toBe("waiting");
    const metadata = { workflowApprovals: { "W/gate": true, "X/gate": true } };
    const completed = clone(await app.resumeWorkflow(workflow, {}, {
      metadata, checkpoint: middle.checkpoints.at(-1)!, previousSteps: middle.steps, previousCheckpoints: middle.checkpoints
    }));
    expect(completed.status).toBe("succeeded");
    const selected = completed.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns![0]!;
    const at = checkpointsOf(selected).find((cp) => cp.superstep === 0)!;
    expect(at).toBeDefined();
    const plan = childPlan({ source: { workflow: workflow.workflow, input: { input: {}, metadata }, steps: completed.steps, checkpoints: completed.checkpoints },
      workflow: workflow.workflow, checkpointId: at.id, child: { nodeId: "W" } });
    const started = () => trace.events.filter((event) => event.kind === "workflow.step.started" && event.data.nodeId === "c1").length;
    const before = started();
    const forked = await app.resumeWorkflow(workflow, plan.input.input, {
      ...(plan.input.metadata === undefined ? {} : { metadata: plan.input.metadata }), checkpoint: clone(plan.checkpoint), previousSteps: plan.previousSteps
    });
    expect(forked.status).toBe("waiting");
    expect(started()).toBe(before);
    expect(forked.steps.filter((step) => step.superstep > plan.checkpoint.superstep).map((step) => step.nodeId)).toEqual(["W", "X"]);
  });

  it("refuses a deeper namespace explicitly rather than silently replaying the outer child", async () => {
    const f = fixture();
    const original = await f.app.runWorkflow(f.workflow, f.input);
    const error = refusal(() => childPlan({ source: f.source(original), workflow: f.workflow.workflow,
      checkpointId: "deeper-checkpoint", child: { nodeId: "W/c1" } }));
    expect(error.code).toBe("fork_child_level");
  });

  it("does not inherit a child selector supplied only by a proxy get trap", async () => {
    const f = fixture();
    const original = await f.app.runWorkflow(f.workflow, f.input);
    const at = original.checkpoints.find((cp) => cp.phase === "after_superstep" && cp.superstep === 0)!;
    const request = new Proxy({ source: f.source(original), workflow: f.workflow.workflow, checkpointId: at.id }, {
      get(target, key, receiver) { return key === "child" ? { nodeId: "missing" } : Reflect.get(target, key, receiver) as JsonValue; }
    });
    expect(planWorkflowFork(request).checkpoint).toBe(at);
  });
});
