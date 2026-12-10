// A node's own time on the map (STUDIO-10X §6.5, G10, calm rule 16): one concern, pure. The numbers are the server's
// run totals for that execution of the step (`GET /studio/v1/runs/{runId}/totals`, lane L3), the same figures the
// story's step rows show, so the map and the conversation never disagree. Its own time counts model and tool time
// only; a person's wait is its own mark ("✋ 21 s"), never inside it. Without the server's totals the card shows no
// time at all (calm rule 5): nothing here reads a clock or works a duration out of timestamps.

/** The part of the server's run totals the map reads (lane L3's `TurnTotals` has this shape). */
export interface NodeTotalsSource {
  readonly steps: ReadonlyArray<{
    readonly nodeId: string;
    /** 1 for the node's first execution in the run. */
    readonly occurrence: number;
    /** Its own time with no person's time in it; null when it has no start. */
    readonly agentMs: number | null;
    readonly humanWaitMs: number;
  }>;
  /** The run's own figures (`StudioRunTotals`), for the one agent of a turn: its card says the turn's time. */
  readonly agentMs?: number;
  readonly idleMs?: number;
  readonly live?: boolean;
}

export interface NodeTime {
  /** "0.4 s"; undefined when the server has no figure for it yet. */
  readonly own: string | undefined;
  /** "✋ 4.1 s" when a person took time on it. */
  readonly wait: string | undefined;
}

/** "0.4 s", "6.3 s", "2 min 5 s" (the story's format, so the same figure reads the same everywhere). */
export function seconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const whole = Math.round(ms / 1000);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** The node's time for its `occurrence`-th execution; undefined when the totals have no row for it. */
export function nodeTime(totals: NodeTotalsSource | undefined, nodeId: string, occurrence: number): NodeTime | undefined {
  const row = totals?.steps.find((step) => step.nodeId === nodeId && step.occurrence === occurrence);
  if (row === undefined) return undefined;
  const own = row.agentMs === null ? undefined : seconds(row.agentMs);
  const wait = row.humanWaitMs > 0 ? `✋ ${seconds(row.humanWaitMs)}` : undefined;
  return own === undefined && wait === undefined ? undefined : { own: own === "" ? undefined : own, wait };
}
