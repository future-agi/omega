// A worker process whose Studio store has no file (an in-memory store) cannot open the store the way it opens a store file, so it
// sends each child checkpoint store call to the parent, which owns the store and applies it. One concern: the call shape, the
// parent's side that applies a call, and the worker's side that is a child checkpoint store made of such calls.

import type { AgentWorkflowCheckpoint, WorkflowChildCheckpointEntry, WorkflowChildCheckpointLink, WorkflowChildCheckpointStore } from "@omega/core";

export type StudioChildStoreOp = "recordChild" | "appendChildCheckpoints" | "linkCheckpoints" | "childCheckpoints" | "childRunId" | "deleteRun" | "size";

/** One call a worker makes on the parent's child checkpoint store, for the attempt it belongs to. Everything crosses as JSON. */
export interface StudioWorkerChildStoreCall {
  readonly attempt: string;
  readonly op: StudioChildStoreOp;
  readonly args: readonly unknown[];
}

const OPS: ReadonlySet<string> = new Set<StudioChildStoreOp>(["recordChild", "appendChildCheckpoints", "linkCheckpoints", "childCheckpoints", "childRunId", "deleteRun", "size"]);

/** Applies a worker's call to the store, and returns the store's answer (undefined for a call that answers nothing). */
export async function applyStudioChildStoreCall(store: WorkflowChildCheckpointStore, call: StudioWorkerChildStoreCall): Promise<unknown> {
  if (!OPS.has(call.op) || !Array.isArray(call.args)) throw new Error(`The child checkpoint store has no operation ${JSON.stringify(call.op)}.`);
  const args = call.args as unknown[];
  switch (call.op) {
    case "recordChild": return store.recordChild(args[0] as WorkflowChildCheckpointEntry);
    case "appendChildCheckpoints":
      if (store.appendChildCheckpoints === undefined) {
        const [entry, checkpoints] = args as unknown as [Omit<WorkflowChildCheckpointEntry, "checkpoints">, AgentWorkflowCheckpoint[]];
        const earlier = await store.childCheckpoints(entry.childRunId);
        const held = new Set(earlier.map((item) => item.id));
        return store.recordChild({ ...entry, checkpoints: [...earlier, ...checkpoints.filter((item) => !held.has(item.id))] });
      }
      return store.appendChildCheckpoints(...(args as unknown as Parameters<NonNullable<WorkflowChildCheckpointStore["appendChildCheckpoints"]>>));
    case "linkCheckpoints": return store.linkCheckpoints(...(args as unknown as Parameters<WorkflowChildCheckpointStore["linkCheckpoints"]>));
    case "childCheckpoints": return store.childCheckpoints(args[0] as string);
    case "childRunId": return (await store.childRunId(...(args as unknown as Parameters<WorkflowChildCheckpointStore["childRunId"]>))) ?? null;
    case "deleteRun": return store.deleteRun(args[0] as string);
    case "size": return store.size();
  }
}

/** The worker's child checkpoint store: each method is one call on the parent's store, sent for this attempt. */
export class StudioWorkerChildStore implements WorkflowChildCheckpointStore {
  constructor(private readonly attempt: string, private readonly send: (call: StudioWorkerChildStoreCall) => Promise<unknown>) {}

  private call(op: StudioChildStoreOp, ...args: unknown[]): Promise<unknown> {
    return this.send({ attempt: this.attempt, op, args });
  }

  async recordChild(entry: WorkflowChildCheckpointEntry): Promise<void> { await this.call("recordChild", entry); }

  async appendChildCheckpoints(entry: Omit<WorkflowChildCheckpointEntry, "checkpoints">, checkpoints: readonly AgentWorkflowCheckpoint[]): Promise<void> {
    await this.call("appendChildCheckpoints", entry, checkpoints);
  }

  async linkCheckpoints(parentRunId: string, checkpoints: readonly { readonly checkpointId: string; readonly links: readonly WorkflowChildCheckpointLink[] }[]): Promise<void> {
    await this.call("linkCheckpoints", parentRunId, checkpoints);
  }

  async childCheckpoints(childRunId: string): Promise<AgentWorkflowCheckpoint[]> {
    return (await this.call("childCheckpoints", childRunId)) as AgentWorkflowCheckpoint[];
  }

  async childRunId(parentRunId: string, parentCheckpointId: string, nodeId: string, itemIndex?: number): Promise<string | undefined> {
    const found = await this.call("childRunId", parentRunId, parentCheckpointId, nodeId, itemIndex);
    return typeof found === "string" ? found : undefined;
  }

  async deleteRun(runId: string): Promise<void> { await this.call("deleteRun", runId); }

  async size(): Promise<number> { return Number(await this.call("size")); }
}
