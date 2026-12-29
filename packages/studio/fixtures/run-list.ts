// Runs of every kind a list of runs chooses between (the index row, core's record, or both), and one run of many rounds,
// written through the store's own writes as Studio leaves them. No model and no execution.
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStepResult, JsonObject, WorkflowRunStore } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import type { StudioRunOwner } from "../src/runs/run-index.js";
import type { StudioRunStore } from "../src/runs/run-store.js";

export const listedWorkflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }, { id: "work", kind: "tool" }], edges: [] };
const owner = (attempt: string): StudioRunOwner => ({ pid: process.pid, server: "list-fixture", attempt });
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

const step = (round: number): AgentWorkflowStepResult => ({
  nodeId: round === 0 ? "input" : "work", kind: round === 0 ? "input" : "tool", status: "succeeded", startedAt: at(0), endedAt: at(0),
  ...(round === 0 ? { input: { message: "Go through the list" } } : {}), output: `round ${round} done`
}) as unknown as AgentWorkflowStepResult;

/** The checkpoints of a run of `rounds` rounds: each holds every step before it, as the runner's do. */
export function roundsOf(rounds: number): { steps: AgentWorkflowStepResult[]; checkpoints: AgentWorkflowCheckpoint[] } {
  const steps = Array.from({ length: rounds }, (_, round) => step(round));
  return { steps, checkpoints: steps.map((_, round) => ({
    id: `cp-${round}`, phase: round === rounds - 1 ? "finished" : "after_superstep", superstep: round, createdAt: at(0), completedNodeIds: ["work"], scheduledNodeIds: [],
    matchedEdgeIds: [], nextNodeIds: ["work"], state: { steps: steps.slice(0, round + 1) as unknown as JsonObject[], nodes: {} }
  }) as unknown as AgentWorkflowCheckpoint) };
}

export interface ListedRunInput {
  readonly id: string;
  readonly minute: number;
  /** Core's status; undefined: core has no record. */
  readonly core?: AgentWorkflowRunOutput["status"];
  /** The index row's status; undefined: no row. */
  readonly index?: StudioRunStatus;
  readonly rounds?: number;
  /** Stopped at a breakpoint. */
  readonly paused?: boolean;
  /** The index row stops at this round (it then names a checkpoint before the record's last one, or one it does not have). */
  readonly indexRounds?: number;
  /** The run's own result, for a run that is not paused. */
  readonly output?: JsonObject;
}

export const LISTED_RUNS: readonly ListedRunInput[] = [
  { id: "done", minute: 1, core: "succeeded", index: "succeeded" },
  { id: "failed", minute: 2, core: "failed", index: "failed", rounds: 3 },
  { id: "waiting", minute: 3, core: "waiting", index: "waiting" },
  { id: "paused", minute: 4, core: "waiting", index: "paused", paused: true },
  { id: "cancelled", minute: 5, core: "failed", index: "cancelled" },
  { id: "settled-past", minute: 6, core: "succeeded", index: "interrupted", rounds: 4, indexRounds: 2 },
  { id: "ahead-of-core", minute: 7, core: "failed", index: "interrupted", rounds: 2, indexRounds: 5 },
  { id: "resumed-here", minute: 8, core: "waiting", index: "interrupted" },
  { id: "core-only", minute: 9, core: "succeeded" },
  { id: "core-only-paused", minute: 10, core: "waiting", paused: true },
  { id: "index-only", minute: 11, index: "interrupted" },
  { id: "disagree", minute: 12, core: "succeeded", index: "failed" },
  { id: "same-minute-a", minute: 13, core: "succeeded", index: "succeeded" },
  { id: "same-minute-b", minute: 13, core: "refused", index: "refused" }
];

export async function writeListedRun(runs: WorkflowRunStore, store: StudioRunStore, given: ListedRunInput): Promise<void> {
  const { id, core, index, paused = false } = given, createdAt = at(given.minute), { steps, checkpoints } = roundsOf(given.rounds ?? 2);
  const input = { input: { message: "Go through the list" } }, last = checkpoints.at(-1)!.id;
  const write = async () => {
    if (core === undefined) return;
    await runs.save({ workflow: listedWorkflow, input, createdAt, run: {
      id, workflowId: "flow", traceId: `trace-${id}`, status: core, startedAt: createdAt, endedAt: createdAt, supersteps: steps.length,
      output: paused ? { waiting: { kind: "breakpoint", checkpointId: last, before: ["work"], after: [], nextNodeIds: ["work"] } } : given.output ?? { text: "ready" }, steps, checkpoints
    } as unknown as AgentWorkflowRunOutput });
  };
  if (index === undefined) { await write(); return; }
  const held = given.indexRounds === undefined ? { steps, checkpoints } : roundsOf(given.indexRounds), who = owner(`attempt-${id}`);
  await store.index.start({ id, workflowId: "flow", traceId: `trace-${id}`, executionId: id, createdAt, startedAt: createdAt, workflow: listedWorkflow, input, steps: [], checkpoints: [] }, who);
  for (const [round, checkpoint] of held.checkpoints.entries()) {
    await store.events.append(id, who.attempt, { kind: "studio.tool.finished", timestamp: createdAt, workflowRunId: id, nodeId: "work",
      metadata: { toolCall: { callId: `${id}-${round}`, ok: round % 2 === 0 } } });
    await store.events.append(id, who.attempt, { kind: "workflow.checkpointed", timestamp: createdAt, workflowRunId: id, checkpoint: checkpoint as unknown as JsonObject });
  }
  await write();
  await store.index.settle(id, who, index, { ...held, at: new Date().toISOString() });
}
