// Drift: one concern. A run records the graph it ran on (its entry's fingerprint and each node's) when it
// starts; once the entry's code changes, the run says it ran on an older graph and which nodes changed, and
// each of its checkpoints says whether a run could still be forked from it on the graph declared now.

/** `ok`: nothing the checkpoint relies on changed; `warn`: code changed since the run; `blocked`: it cannot be forked. */
export type StudioForkability = "ok" | "warn" | "blocked";

export interface StudioCheckpointDrift {
  readonly checkpointId: string;
  readonly forkable: StudioForkability;
  /** What the page shows: "Code changed since this run · 1 node", "Can't fork: node `fast` no longer exists"; null when ok. */
  readonly reason: string | null;
  /** The nodes the reason names. */
  readonly nodes: readonly string[];
}

export interface StudioRunDrift {
  readonly runId: string;
  /** The entry the run was started on, when Studio knows it. */
  readonly entryId: string | null;
  /** `current`: the entry declares the same graph now; `older`: it changed since; `unknown`: the entry is gone or did not load. */
  readonly graph: "current" | "older" | "unknown";
  /** `recorded`: fingerprints recorded when the run started; `graph`: derived from the graph stored with the run. */
  readonly basis: "recorded" | "graph";
  /** The fingerprint of what the run ran on, and of what the entry declares now (null when unknown). */
  readonly ranOn: string | null;
  readonly current: string | null;
  readonly changedNodes: readonly string[];
  readonly removedNodes: readonly string[];
  readonly addedNodes: readonly string[];
  /** "Ran on an older graph · 2 nodes changed" when `graph` is `older`; null otherwise. */
  readonly label: string | null;
  readonly checkpoints: readonly StudioCheckpointDrift[];
  /** Whether Continue can take the run up where it stopped: an entry still declares the graph it ran on. Absent from an older server. */
  readonly continues?: boolean;
}

/** The run bar's words for a run on an older graph. */
export function studioOlderGraphLabel(changed: number): string {
  if (changed === 0) return "Ran on an older graph";
  return `Ran on an older graph · ${changed} ${changed === 1 ? "node" : "nodes"} changed`;
}
