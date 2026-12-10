// Deterministic crash boundary: discard the attempt after its durable checkpoint, reopen SQLite,
// Continue from the index (no returned run was saved), then fork an earlier completed child.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentWorkflowRunner, planWorkflowFork, type AgentWorkflow, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { StudioDevStore } from "../store/dev-store.js";
import { executeWorkerAttempt } from "../worker/exec.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";
import { claimStudioContinuation, saveStudioContinuation } from "./continue.js";
import { runStudioAttempt } from "./executor.js";
import { recoverInterruptedRuns } from "./interrupted-recovery.js";

const stores: StudioDevStore[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function open(location?: string): Promise<StudioDevStore> {
  if (location === undefined) {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-child-fork-"));
    dirs.push(dir);
    location = path.join(dir, "studio.sqlite");
  }
  const store = await StudioDevStore.open({ location });
  stores.push(store);
  return store;
}

const child: AgentWorkflow = {
  id: "durable-child", name: "Durable child", outputNodeId: "c2",
  nodes: [{ id: "c1", kind: "input" }, { id: "c2", kind: "output", config: { inputFrom: "nodes.c1" } }],
  edges: [{ id: "c1-c2", source: "c1", target: "c2" }]
};
const workflow: AgentWorkflow = {
  id: "durable-parent", name: "Durable parent", outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "W", kind: "workflow", config: { workflow: child as unknown as JsonObject, childSession: "isolated" } },
    { id: "later", kind: "decision" },
    { id: "final", kind: "output", config: { inputFrom: "nodes.W" } }
  ],
  edges: [
    { id: "input-W", source: "input", target: "W" },
    { id: "W-later", source: "W", target: "later" },
    { id: "later-final", source: "later", target: "final" }
  ]
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe.each(["in-process", "studio-in-process", "worker"] as const)("%s child fork crash recovery", (transport) => {
  it("keeps full child archives in the durable snapshot through crash, Continue and an earlier child fork", async () => {
    const first = await open();
    const input = { input: { value: "original" } };
    const owner = { pid: process.pid, server: "closed-child-fork-server", attempt: `first-${transport}` };
    const recorder = new StudioRunRecorder(first.index, first.events, owner, { kind: "new", workflow, input });
    const client: JsonObject[] = [];
    const received: AgentWorkflowStreamEvent[] = [];
    const crash = new Error("simulated crash before the later node");
    let crashed = false;
    const record = (event: AgentWorkflowStreamEvent) => {
      received.push(clone(event)); // Observe even events that cannot be persisted after the crash.
      if (crashed) return; // No event or returned result after the crash can repair the durable snapshot.
      client.push(recorder.record(event).json);
      if (event.kind === "workflow.checkpointed" && event.checkpoint?.nextNodeIds.includes("later")) {
        crashed = true;
        throw crash;
      }
    };
    const attempt = transport === "in-process"
      ? new AgentWorkflowRunner({ onEvent: record, subgraphs: false }).run(workflow, input)
      : transport === "studio-in-process"
        ? runStudioAttempt({ workflow }, { input, onEvent: record })
        : executeWorkerAttempt({
          fixtures: new Map([["entry", { workflow }]]),
          sendEvent: async (message) => { record(clone(message.event) as unknown as AgentWorkflowStreamEvent); return {}; },
          askTool: async () => ({ approved: false, reason: "No tools in this fixture." })
        }, { entryId: "entry", attempt: owner.attempt, input: input.input, context: {}, liveBreakpoints: false });
    if (transport === "in-process") {
      // Bare Core returns a failed run because record ignores the terminal event after the crash.
      const abandoned = await attempt;
      expect(abandoned.status).toBe("failed");
      expect(abandoned.steps.some((step) => step.nodeId === "later")).toBe(false);
      expect(received.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "W")!.step!.childRuns![0])
        .toEqual(abandoned.steps.find((step) => step.nodeId === "W")!.childRuns![0]);
    } else {
      // Studio's gateway queue stays rejected after a sink failure, including Core's terminal event.
      // Neither Studio path returns a result to repair the snapshot; require this exact crash, not any error.
      await expect(attempt).rejects.toBe(crash);
      expect(received.at(-1)?.kind).toBe("workflow.checkpointed");
      expect(received.at(-1)?.checkpoint?.nextNodeIds).toEqual(["later"]);
    }
    expect(crashed).toBe(true);
    expect(received.some((event) => event.nodeId === "later")).toBe(false);
    const childRun = received.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "W")!.step!.childRuns![0]!;
    const at = childRun.checkpoints!.find((cp) => cp.nextNodeIds.includes("c2"))!;
    expect(at).toBeDefined();
    const runId = recorder.runId!;
    expect(await first.runs.get(runId)).toBeUndefined();
    expect(JSON.stringify(client)).not.toContain(at.id);
    expect(JSON.stringify(first.events.list(runId))).not.toContain(at.id);
    const location = first.location;
    first.close();
    stores.splice(stores.indexOf(first), 1);

    const store = await open(location);
    expect(await recoverInterruptedRuns(store.runStore.index)).toEqual([runId]);
    const snapshot = store.index.get(runId)!;
    expect(snapshot.status).toBe("interrupted");
    expect(snapshot.steps.some((step) => step.nodeId === "later")).toBe(false);
    expect(snapshot.checkpoints.at(-1)?.nextNodeIds).toEqual(["later"]);
    const savedChild = snapshot.steps.find((step) => step.nodeId === "W")!.childRuns![0]!;
    expect(savedChild).toEqual(childRun);
    expect(savedChild.checkpoints?.map((cp) => cp.id)).toContain(at.id);
    expect(JSON.stringify(snapshot.checkpoints.at(-1)!.state)).toContain(at.id);
    const ctx = { fixture: { workflow }, runs: store.runs, index: store.runStore.index, events: store.runStore.events };
    const nextOwner = { pid: process.pid, server: "continued-child-fork-server", attempt: `continue-${transport}` };
    const continuation = await claimStudioContinuation(ctx, runId, {}, nextOwner);
    const nextRecorder = new StudioRunRecorder(store.index, store.events, nextOwner, {
      kind: "continue", runId, steps: continuation.from.previousSteps, checkpoints: continuation.from.previousCheckpoints
    });
    const events: JsonObject[] = [];
    // As Studio's executor runs it: child runs reach Studio through their traces, not onEvent.
    const continued = await new AgentWorkflowRunner({ subgraphs: false, onEvent: (event) => { events.push(nextRecorder.record(event).json); } })
      .resume(workflow, continuation.input, continuation.from);
    expect(continued).toMatchObject({ status: "succeeded", output: { value: "original" } });
    const saved = await saveStudioContinuation(ctx, continuation, continued, events);
    nextRecorder.settle(continued);
    expect(store.index.get(runId)?.status).toBe("succeeded");
    const restored = clone((await store.runs.get(saved.id))!);
    const plan = planWorkflowFork({
      source: { workflow, input: restored.input, steps: restored.run.steps, checkpoints: restored.run.checkpoints },
      workflow, child: { nodeId: "W" }, checkpointId: at.id,
      patch: [{ nodeId: "c1", op: "replace", path: "/value", value: "edited" }]
    });
    const forked = await new AgentWorkflowRunner().resume(workflow, plan.input, {
      checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
    });
    expect(forked).toMatchObject({ status: "succeeded", output: { value: "edited" } });
    expect(forked.steps.filter((step) => step.nodeId === "W").at(-1)!.childRuns![0]!.sessionId).toBe(childRun.sessionId);
    expect((await store.runs.get(saved.id))!.run.output).toEqual({ value: "original" });
  });
});
