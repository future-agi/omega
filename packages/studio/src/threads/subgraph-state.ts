// Nested child state for `GET /studio/v1/threads/{threadId}/state?subgraphs=true`: one concern. A native
// parent checkpoint embeds each child workflow / map item it is waiting on (`state.steps[*].childRuns[*]`,
// with the child's own last checkpoint while it waits or failed), so the nesting is read from that one
// snapshot alone: never from another run, and always as of the selected parent checkpoint.

import type { AgentWorkflow, JsonObject } from "@omega/core";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import {
  isJsonObject, parseStudioCheckpoint, STUDIO_SUBGRAPH_STATE_DEPTH,
  type StudioCheckpoint, type StudioRunState, type StudioThreadSubgraphState
} from "@omega/studio-protocol";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { ownField } from "../own-fields.js";

/**
 * The run kind whose checkpoints record no child workflow state: from the run's own recorded workflow first (so a
 * run with no checkpoint, whose entry left the manifest, still says so), then its checkpoint, then the entry kind.
 */
export function subgraphlessRunKind(
  workflow: AgentWorkflow | undefined, checkpoint: StudioCheckpoint | undefined, entryKind: string | undefined
): string | undefined {
  if (workflow !== undefined && isBridgeWorkflow(workflow)) return "bridge";
  if (workflow !== undefined && isOmegaAgentWorkflow(workflow)) return "omega-agent";
  if (checkpoint !== undefined && isJsonObject(ownField(checkpoint.state, "bridge"))) return "bridge";
  if (checkpoint !== undefined && typeof ownField(checkpoint.state, "omegaAgentSessionId") === "string") return "omega-agent";
  return entryKind === "bridge" || entryKind === "omega-agent" ? entryKind : undefined;
}

// The nodes a resume continues from: `nextNodeIds`, or after a failure the scheduled nodes that did not complete.
function frontier(checkpoint: StudioCheckpoint): ReadonlySet<string> {
  if (checkpoint.phase !== "failed") return new Set(checkpoint.nextNodeIds);
  const completed = new Set(checkpoint.completedNodeIds);
  return new Set(checkpoint.scheduledNodeIds.filter((id) => !completed.has(id)));
}

function childCheckpoint(value: unknown): StudioCheckpoint | undefined {
  try { return value === undefined ? undefined : parseStudioCheckpoint(value); } catch { return undefined; }
}

/** A waiting, failed or refused child of a parent checkpoint: its last checkpoint (`own`) and its earlier ones (`history`, oldest first). */
export interface SubgraphChild {
  readonly node: string;
  readonly namespace: string;
  readonly index: number | undefined;
  readonly status: "waiting" | "failed" | "refused";
  readonly runId: string;
  readonly own: StudioCheckpoint;
  readonly history: readonly StudioCheckpoint[];
}
type Child = SubgraphChild;

// The waiting, failed or refused children of `checkpoint`'s frontier workflow/map steps recorded in that superstep.
function* children(checkpoint: StudioCheckpoint, prefix: string): Generator<Child> {
  const steps = ownField(checkpoint.state, "steps");
  if (!Array.isArray(steps)) return;
  const open = frontier(checkpoint);
  for (const step of steps) {
    if (!isJsonObject(step)) continue;
    const node = ownField(step, "nodeId"), kind = ownField(step, "kind"), runs = ownField(step, "childRuns");
    if (typeof node !== "string" || (kind !== "workflow" && kind !== "map") || !open.has(node)
      || ownField(step, "superstep") !== checkpoint.superstep || !Array.isArray(runs)) continue;
    const namespace = prefix === "" ? node : `${prefix}:${node}`;
    for (const child of runs) {
      if (!isJsonObject(child)) continue;
      const status = ownField(child, "status"), runId = ownField(child, "runId"), index = ownField(child, "index");
      if ((status !== "waiting" && status !== "failed" && status !== "refused") || typeof runId !== "string") continue;
      const own = childCheckpoint(ownField(child, "checkpoint"));
      if (own === undefined) continue;
      const saved = ownField(child, "checkpoints");
      const history = (Array.isArray(saved) ? saved : []).map(childCheckpoint).filter((item): item is StudioCheckpoint => item !== undefined);
      yield { node, namespace, index: kind === "map" && typeof index === "number" ? index : undefined, status, runId, own, history };
    }
  }
}

// A child's values without the checkpoints of its own children: those are in `subgraphs` (or cut), not repeated.
function withoutChildCheckpoints(state: JsonObject): JsonObject {
  const steps = ownField(state, "steps");
  if (!Array.isArray(steps)) return state;
  return { ...state, steps: steps.map((step) => {
    const runs = isJsonObject(step) ? ownField(step, "childRuns") : undefined;
    if (!isJsonObject(step) || !Array.isArray(runs)) return step;
    return { ...step, childRuns: runs.map((child) => {
      if (!isJsonObject(child)) return child;
      const { checkpoint: _checkpoint, checkpoints: _history, ...rest } = child;
      return rest;
    }) };
  }) };
}

/**
 * The waiting, failed or refused children of `checkpoint`'s frontier workflow/map steps recorded in that superstep, each
 * with its own state, nested to {@link STUDIO_SUBGRAPH_STATE_DEPTH} levels (`cut` when deeper children exist).
 * Below the limit it only checks whether a child exists; it never parses further down.
 */
export function subgraphStates(checkpoint: StudioCheckpoint, threadId: string | null, prefix = "", depth = 1): StudioThreadSubgraphState[] {
  const found: StudioThreadSubgraphState[] = [];
  for (const { node, namespace, index, status, runId, own } of children(checkpoint, prefix)) {
    const deeper = depth < STUDIO_SUBGRAPH_STATE_DEPTH;
    const nested = deeper ? subgraphStates(own, threadId, namespace, depth + 1) : [];
    const cut = !deeper && !children(own, namespace).next().done;
    found.push({
      node, namespace, ...(index === undefined ? {} : { index }),
      state: childState(runId, threadId, status, own),
      subgraphs: nested, cut
    });
  }
  return found;
}

/**
 * A child's state at one of its checkpoints, as `subgraphs=true` reports it: its last checkpoint keeps the child's
 * status; an earlier one takes the status its phase means (after a step: running; waiting; failed; finished: succeeded).
 */
export function childState(runId: string, threadId: string | null, status: "waiting" | "failed" | "refused", checkpoint: StudioCheckpoint, last = true): StudioRunState {
  const phaseStatus = checkpoint.phase === "finished" ? "succeeded" : checkpoint.phase === "after_superstep" ? "running" : checkpoint.phase;
  return {
    runId, threadId, status: last ? status : phaseStatus, checkpointId: checkpoint.id, phase: checkpoint.phase, superstep: checkpoint.superstep,
    values: withoutChildCheckpoints(checkpoint.state), next: checkpoint.nextNodeIds, completed: checkpoint.completedNodeIds, output: null
  };
}

/**
 * The children of `checkpoint` in `namespace` (`node`, or `parent:child` as {@link subgraphStates} names them), found
 * level by level through each level's waiting or failed children: the namespaces `subgraphs=true` reports.
 */
export function childrenIn(checkpoint: StudioCheckpoint, namespace: string): SubgraphChild[] {
  const parts = namespace.split(":");
  let level: SubgraphChild[] = [...children(checkpoint, "")].filter((child) => child.node === parts[0]);
  for (let depth = 1; depth < parts.length; depth += 1) {
    level = level.flatMap((child) => [...children(child.own, child.namespace)].filter((item) => item.node === parts[depth]));
  }
  return level;
}

/** A child's checkpoints, newest first: its last one, then its earlier ones. */
export function childCheckpoints(child: Pick<SubgraphChild, "own" | "history">): Array<{ readonly checkpoint: StudioCheckpoint; readonly last: boolean }> {
  return [{ checkpoint: child.own, last: true },
    ...[...child.history].reverse().filter((item) => item.id !== child.own.id).map((checkpoint) => ({ checkpoint, last: false }))];
}

/**
 * The direct children of `checkpoint` named `node` that ran to their end in a step the parent has finished: the
 * child's last checkpoint (`own`, no next step) and its earlier ones. They are not in {@link childrenIn}: a parent
 * checkpoint lists only the children it is waiting on or that failed. A state write with no checkpoint id falls back to them.
 */
export function finishedChildrenIn(checkpoint: StudioCheckpoint, node: string): Array<Omit<SubgraphChild, "status"> & { readonly status: "succeeded" }> {
  const steps = ownField(checkpoint.state, "steps");
  if (!Array.isArray(steps)) return [];
  const found: Array<Omit<SubgraphChild, "status"> & { readonly status: "succeeded" }> = [];
  for (const step of steps) {
    if (!isJsonObject(step) || ownField(step, "nodeId") !== node || ownField(step, "kind") !== "workflow" || ownField(step, "status") !== "succeeded") continue;
    const runs = ownField(step, "childRuns");
    if (!Array.isArray(runs)) continue;
    for (const child of runs) {
      if (!isJsonObject(child) || ownField(child, "status") !== "succeeded" || typeof ownField(child, "runId") !== "string") continue;
      const saved = ownField(child, "checkpoints");
      const all = (Array.isArray(saved) ? saved : []).map(childCheckpoint).filter((item): item is StudioCheckpoint => item !== undefined);
      const own = all.at(-1);
      if (own === undefined) continue;
      found.push({ node, namespace: node, index: undefined, status: "succeeded", runId: ownField(child, "runId") as string, own, history: all.slice(0, -1) });
    }
  }
  return found;
}
