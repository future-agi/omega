// Drift of one run against what its entry declares now: one concern, pure. Nodes are compared by
// fingerprint (recorded when the run started, else derived from the graph stored with it), and a node whose
// edges changed counts as changed. A checkpoint is `blocked` when it relies on a node that no longer exists
// (it completed, scheduled or would run next), `warn` when anything changed, and `ok` otherwise.

import { canonicalJson, type AgentWorkflow, type AgentWorkflowEdge } from "@omega/core";
import { studioOlderGraphLabel, type StudioCheckpoint, type StudioCheckpointDrift, type StudioRunDrift } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { entryGraphFingerprints, graphOnlyFingerprints, type StudioGraphFingerprints } from "./fingerprints.js";
import type { StudioRunGraph } from "./run-graphs.js";

export interface StudioRunDriftInput {
  readonly runId: string;
  readonly entryId: string | null;
  /** The graph stored with the run (what it executed). */
  readonly ranOn: AgentWorkflow | undefined;
  readonly recorded: StudioRunGraph | undefined;
  /** The entry as the project declares it now (undefined: no such entry any more). */
  readonly current: StudioProjectEntry | undefined;
  readonly checkpoints: readonly StudioCheckpoint[];
}

const quote = (ids: readonly string[]) => ids.map((id) => `\`${id}\``).join(", ");

export function computeRunDrift(input: StudioRunDriftInput): StudioRunDrift {
  const base = { runId: input.runId, entryId: input.entryId };
  const workflow = input.current?.body?.workflow;
  if (input.current === undefined || input.current.body === undefined || workflow === undefined || input.ranOn === undefined) {
    const reason = input.entryId === null ? "Can't fork: Studio does not know which entry this run belongs to"
      : input.current === undefined ? `Can't fork: entry \`${input.entryId}\` is no longer in this project`
        : input.current.body === undefined ? `Can't fork: entry \`${input.entryId}\` didn't load` : `Can't fork: entry \`${input.entryId}\` has no graph`;
    return {
      ...base, graph: "unknown", basis: input.recorded === undefined ? "graph" : "recorded", ranOn: input.recorded?.fingerprints.entry ?? null, current: null,
      changedNodes: [], removedNodes: [], addedNodes: [], label: null,
      checkpoints: input.checkpoints.map((checkpoint) => ({ checkpointId: checkpoint.id, forkable: "blocked", reason, nodes: [] }))
    };
  }
  const recorded = input.recorded !== undefined && input.recorded.entryId === input.entryId ? input.recorded : undefined;
  const before: StudioGraphFingerprints = recorded?.fingerprints ?? graphOnlyFingerprints(input.ranOn);
  const after: StudioGraphFingerprints = recorded === undefined
    ? graphOnlyFingerprints(workflow) : entryGraphFingerprints(input.current.kind, input.current.body);
  const rewired = edgeTouchedNodes(input.ranOn.edges, workflow.edges);
  const removed = Object.keys(before.nodes).filter((id) => !(id in after.nodes));
  const added = Object.keys(after.nodes).filter((id) => !(id in before.nodes));
  const changed = Object.keys(before.nodes).filter((id) => id in after.nodes && (before.nodes[id] !== after.nodes[id] || rewired.has(id)));
  const older = before.entry !== after.entry || removed.length + added.length + changed.length > 0;
  const touched = [...changed, ...removed, ...added];
  return {
    ...base, graph: older ? "older" : "current", basis: recorded === undefined ? "graph" : "recorded", ranOn: before.entry, current: after.entry,
    changedNodes: changed, removedNodes: removed, addedNodes: added,
    label: older ? studioOlderGraphLabel(touched.length) : null,
    checkpoints: input.checkpoints.map((checkpoint) => forkability(checkpoint, new Set(removed), older, touched))
  };
}

function forkability(checkpoint: StudioCheckpoint, removed: ReadonlySet<string>, older: boolean, touched: readonly string[]): StudioCheckpointDrift {
  const missing = [...referencedNodes(checkpoint)].filter((id) => removed.has(id));
  if (missing.length > 0) {
    const what = missing.length === 1 ? `node ${quote(missing)} no longer exists` : `nodes ${quote(missing)} no longer exist`;
    return { checkpointId: checkpoint.id, forkable: "blocked", reason: `Can't fork: ${what}`, nodes: missing };
  }
  if (!older) return { checkpointId: checkpoint.id, forkable: "ok", reason: null, nodes: [] };
  const count = touched.length === 0 ? "" : ` · ${touched.length} ${touched.length === 1 ? "node" : "nodes"}`;
  return { checkpointId: checkpoint.id, forkable: "warn", reason: `Code changed since this run${count}`, nodes: [...touched] };
}

/** Every node a checkpoint relies on: completed, scheduled, next, and every node output in its state. */
function referencedNodes(checkpoint: StudioCheckpoint): Set<string> {
  const nodes = checkpoint.state.nodes;
  const fromState = nodes !== null && typeof nodes === "object" && !Array.isArray(nodes) ? Object.keys(nodes) : [];
  return new Set([...checkpoint.completedNodeIds, ...checkpoint.scheduledNodeIds, ...checkpoint.nextNodeIds, ...fromState]);
}

/** The ends of every edge added, removed or changed between two graphs. */
function edgeTouchedNodes(before: readonly AgentWorkflowEdge[], after: readonly AgentWorkflowEdge[]): Set<string> {
  const key = (edge: AgentWorkflowEdge) => canonicalJson(edge);
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  const touched = new Set<string>();
  for (const edge of before) if (!afterKeys.has(key(edge))) { touched.add(edge.source); touched.add(edge.target); }
  for (const edge of after) if (!beforeKeys.has(key(edge))) { touched.add(edge.source); touched.add(edge.target); }
  return touched;
}
