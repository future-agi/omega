// Shared pieces of the run store contract (fixtures/run-store-contract.ts): the factory types, opening N handles on one
// location, and the rows the cases write.
import { expect } from "vitest";
import type { AgentWorkflow, AgentWorkflowCheckpoint } from "@omega/core";
import type { StudioRunOwner, StudioRunStart } from "../src/runs/run-index.js";
import type { StudioRunStore } from "../src/runs/run-store.js";
import type { StudioRunRecordsStore } from "../src/runs/run-store-records.js";

/** One handle on a run store location; `close` releases it. */
export interface RunStoreContractHandle {
  /** The run store and, since A7 slice b, its threads, keys and notices (runs/run-store-records.ts). */
  readonly store: StudioRunRecordsStore;
  close(): void | Promise<void>;
}

/** Opens one more handle on the store at `location` (the same location for every handle of a case). */
export type RunStoreContractFactory = (location: string) => Promise<RunStoreContractHandle>;

export interface RunStoreContractOptions {
  /** A fresh location for one case; `cleanup` runs after it. */
  readonly location: () => Promise<{ readonly location: string; cleanup(): Promise<void> }>;
}

export const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
export const AT = "2026-11-18T00:00:00.000Z";
export const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };

export const checkpoint = (id: string): AgentWorkflowCheckpoint => ({
  id, phase: "after_superstep", superstep: 1, createdAt: AT,
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ["next"], state: {}
});

export const started = (id: string, overrides: Partial<StudioRunStart> = {}): StudioRunStart => ({
  id, workflowId: "flow", traceId: TRACE, executionId: id, createdAt: AT, startedAt: AT,
  workflow, input: { input: {} }, steps: [], checkpoints: [checkpoint("c1")], ...overrides
});

/** An owner in this process; its server is gone unless the case registers it as live. */
export const owner = (attempt: string, server = "contract-gone-server"): StudioRunOwner => ({ pid: process.pid, server, attempt });

/** The Continue claim a case races: from interrupted or paused, at checkpoint c1. */
export const continueClaim = { from: ["interrupted" as const, "paused" as const], lastCheckpointId: "c1", at: AT };

/** Opens `count` handles on one fresh location, runs `body`, then closes them all. */
export async function withHandles(
  makeStore: RunStoreContractFactory, options: RunStoreContractOptions, count: number,
  body: (stores: readonly StudioRunRecordsStore[]) => Promise<void>
): Promise<void> {
  const where = await options.location();
  const handles: RunStoreContractHandle[] = [];
  try {
    for (let index = 0; index < count; index += 1) handles.push(await makeStore(where.location));
    await body(handles.map((handle) => handle.store));
  } finally {
    for (const handle of handles.reverse()) await handle.close();
    await where.cleanup();
  }
}

/** A run that attempt a1 left interrupted at checkpoint c1, ready for a Continue. */
export async function interruptedRun(store: StudioRunStore, id: string): Promise<void> {
  await store.index.start(started(id), owner("a1"));
  expect(await store.index.interrupt(id, "a1", AT)).toBe(true);
}

/** Everything a case may compare to show a write changed nothing: the row, its events and the change signature. */
export async function snapshot(store: StudioRunStore, id: string) {
  return { entry: await store.index.get(id), events: await store.events.list(id), signature: await store.index.changeSignature() };
}
