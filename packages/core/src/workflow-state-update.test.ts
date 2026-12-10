// Deterministic local workflow with tool nodes and an in-memory store; no providers or network.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject } from "./types.js";
import { WorkflowForkError, WorkflowForkStateError } from "./workflow-fork.js";
import { InMemoryWorkflowRunStore } from "./workflow-runs.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint } from "./workflow.js";

// Import inside each case: the tests-only commit fails every case by name, rather
// than stopping at collection because the new module does not exist yet.
const modulePath = "./workflow-state-update.js";
const api = () => import(/* @vite-ignore */ modulePath);
const historyPath = "./workflow-state-history.js";

const workflow: AgentWorkflow = {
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

async function fixture() {
  const calls: string[] = [];
  const tools = new ToolRegistry();
  for (const id of ["a", "b", "c", "d"]) {
    tools.register(defineTool({ returnsCommand: true,
      name: id,
      description: "Record the call and write to both channels.",
      inputSchema: { type: "object" },
      execute() { calls.push(id); return { omegaCommand: { update: { items: [id], count: 1 } } }; }
    }));
  }
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
  const input = { input: { topic: "update" } };
  const run = await runner.run(workflow, input);
  const store = new InMemoryWorkflowRunStore();
  const record = await store.save({ workflow, input, run });
  const after = run.checkpoints.filter((checkpoint) => checkpoint.phase === "after_superstep");
  const at = (superstep: number) => after.find((checkpoint) => checkpoint.superstep === superstep)!;
  return { calls, runner, store, run, record, S0: at(0), S1: at(1), S2: at(2) };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("Expected refusal"); }, (error: unknown) => error);
}

function lastCheckpoint(result: { readonly checkpoint: AgentWorkflowCheckpoint }): AgentWorkflowCheckpoint {
  return result.checkpoint;
}

describe("commitWorkflowStateUpdate", () => {
  it("values on append and sum channels go through the declared reducers, not replacement", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0 } = await fixture();
    expect(S0.state.state).toEqual({ items: ["seed"], count: 10 });
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { items: ["human"], count: 5 }, checkpointId: S0.id });
    expect(lastCheckpoint(result).state.state).toEqual({ items: ["seed", "human"], count: 15 });
  });

  it("without asNodeId the one node that finished at the checkpoint is the writer and the next nodes stay", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0 } = await fixture();
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, checkpointId: S0.id });
    expect(result.asNodeId).toBe("start");
    expect(result.parentCheckpointId).toBe(S0.id);
    expect(result.nextNodeIds).toEqual(S0.nextNodeIds);
    expect(result.checkpoint.nextNodeIds).toEqual(S0.nextNodeIds);
    expect(result.checkpoint.superstep).toBe(S0.superstep);
    expect(result.checkpoint.completedNodeIds).toEqual(S0.completedNodeIds);
  });

  it("asNodeId naming a node the checkpoint runs next takes it as run and schedules its successors", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0 } = await fixture();
    const values = { items: ["human"] };
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values, asNodeId: "a", checkpointId: S0.id });
    const checkpoint = lastCheckpoint(result);
    expect(result.asNodeId).toBe("a");
    expect(checkpoint.nextNodeIds).toEqual(["b", "c"]);
    expect(result.nextNodeIds).toEqual(["b", "c"]);
    expect(checkpoint.completedNodeIds).toContain("a");
    expect(checkpoint.superstep).toBe(1);
    expect((checkpoint.state.nodes as JsonObject).a).toEqual(values);
    const steps = checkpoint.state.steps as JsonObject[];
    expect((steps.at(-1)!.metadata as JsonObject).stateUpdate).toBe(true);
    expect(steps.at(-1)).toMatchObject({ nodeId: "a", kind: "tool", status: "succeeded", superstep: 1, input: null, output: values });
  });

  it("the update is saved as a new waiting run that pauses at the new checkpoint like a breakpoint, and the source run is unchanged", async () => {
    const mod = await api();
    expect(typeof mod.commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0, calls } = await fixture();
    const before = JSON.stringify(await store.get(run.id));
    const callsBefore = [...calls];
    const result = await mod.commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { items: ["human"] }, asNodeId: "a", checkpointId: S0.id });
    expect(result.record.id).not.toBe(run.id);
    expect(result.record.status).toBe("waiting");
    expect(result.record.run.output.waiting).toEqual({
      kind: "breakpoint", checkpointId: result.checkpoint.id, before: ["b", "c"], after: [], nextNodeIds: ["b", "c"], reason: "Paused before b, c."
    });
    expect(result.record.metadata).toEqual({
      [mod.WORKFLOW_STATE_UPDATE_METADATA_KEY]: { fromRunId: run.id, parentCheckpointId: S0.id, checkpointId: result.checkpoint.id, asNodeId: "a" }
    });
    expect(mod.WORKFLOW_STATE_UPDATE_METADATA_KEY).toBe("workflowStateUpdate");
    expect(calls).toEqual(callsBefore);
    expect(await store.list()).toHaveLength(2);
    expect(JSON.stringify(await store.get(run.id))).toBe(before);
    expect(await store.get(result.record.id)).toEqual(result.record);
  });

  it("workflowStateHistory shows the update first with source update and parentCheckpointId", async () => {
    const { commitWorkflowStateUpdate } = await api();
    const { workflowStateHistory } = await import(/* @vite-ignore */ historyPath);
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0, S1 } = await fixture();
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { items: ["human"] }, asNodeId: "c", checkpointId: S1.id });
    const history = await workflowStateHistory(store, result.record.id);
    expect(history[0]).toMatchObject({ checkpointId: result.checkpoint.id, source: "update", parentCheckpointId: S1.id });
    const earlier = history.find((snapshot: { checkpointId: string }) => snapshot.checkpointId === S0.id)!;
    expect(earlier).toBeDefined();
    expect(Object.hasOwn(earlier, "source")).toBe(false);
    expect(Object.hasOwn(earlier, "parentCheckpointId")).toBe(false);
  });

  it("resuming the saved run runs the next nodes without rerunning finished steps or the as-node", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0, calls } = await fixture();
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { items: ["human"] }, asNodeId: "a", checkpointId: S0.id });
    calls.length = 0;
    const resumed = await runner.resume(result.record.workflow, result.record.input, {
      checkpoint: result.checkpoint, previousSteps: result.record.run.steps, previousCheckpoints: result.record.run.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect([...calls].sort()).toEqual(["b", "c", "d"]);
    expect(resumed.steps.filter((step) => step.nodeId === "start")).toHaveLength(1);
    expect(resumed.steps.filter((step) => step.nodeId === "a")).toHaveLength(1);
    expect((resumed.output as { output?: JsonObject }).output ?? resumed.output).toBeDefined();
    const final = resumed.steps.find((step) => step.nodeId === "out")!;
    expect((final.output as JsonObject).items).toEqual(["seed", "human", "b", "c", "d"]);
  });

  it("an undeclared channel, an unknown node or a node outside the checkpoint throws before anything is saved", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0 } = await fixture();
    const save = vi.spyOn(store, "save");
    const undeclared = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { secretChannel: 1 }, checkpointId: S0.id }));
    const unknown = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, asNodeId: "ghostNode", checkpointId: S0.id }));
    const outside = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, asNodeId: "d", checkpointId: S0.id }));
    expect(undeclared).toBeInstanceOf(WorkflowForkStateError);
    expect(undeclared).toMatchObject({ code: "patch_out_of_scope", stateCode: "state_channel_undeclared" });
    expect(unknown).toBeInstanceOf(WorkflowForkError);
    expect(unknown).toMatchObject({ code: "patch_unknown_node" });
    expect(outside).toMatchObject({ code: "patch_out_of_scope" });
    for (const error of [undeclared, unknown, outside]) {
      const message = (error as Error).message;
      for (const bad of ["secretChannel", "ghostNode", "\"d\"", "`d`"]) expect(message).not.toContain(bad);
    }
    expect(save).not.toHaveBeenCalled();
  });

  it("asNodeId is required unless exactly one node finished at the checkpoint", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S1 } = await fixture();
    const error = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, checkpointId: S1.id }));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("asNodeId is required unless exactly one node finished at the checkpoint.");
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, asNodeId: "c", checkpointId: S1.id });
    expect(result.nextNodeIds).toEqual(S1.nextNodeIds);
  });

  it("an omitted checkpointId picks the newest checkpoint after a step with a next step; a finished checkpoint is refused", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S2 } = await fixture();
    const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, asNodeId: "b" });
    expect(result.parentCheckpointId).toBe(S2.id);
    const finished = run.checkpoints.find((checkpoint) => checkpoint.phase === "finished")!;
    const refusal = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, asNodeId: "b", checkpointId: finished.id }));
    expect(refusal).toMatchObject({ code: "patch_requires_after_step_checkpoint" });
  });

  it("only own option properties are read and values must be a non-empty JSON object", async () => {
    const { commitWorkflowStateUpdate } = await api();
    expect(typeof commitWorkflowStateUpdate).toBe("function");
    const { runner, store, run, S0 } = await fixture();
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.asNodeId = "a";
    try {
      const result = await commitWorkflowStateUpdate(store, runner, workflow, run.id, { values: { count: 1 }, checkpointId: S0.id });
      expect(result.asNodeId).toBe("start");
    } finally {
      delete proto.asNodeId;
    }
    const inherited = Object.create({ count: 1 }) as JsonObject;
    for (const values of [inherited, [1], {}, null]) {
      const error = await caught(commitWorkflowStateUpdate(store, runner, workflow, run.id, { values, checkpointId: S0.id }));
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe("A state update needs an own values object with at least one channel.");
    }
  });
});
