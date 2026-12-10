// Whether a run could be forked from a step (UX spec §4.8): nothing when it can, an amber "Code changed since
// this run · 1 node" with the node names when code changed, and a grey "Can't fork: node `fast` no longer
// exists" when a node the step relies on is gone. Beside a grey chip the step panel names the next step the server
// allows: a removed node is a changed graph, and Studio refuses a fork or a state write under a changed graph at every
// step (studio fork-plan.ts), so the way on is a new run. From the composer where the page runs the agent; else what
// unblocks one (the entry is gone, its code does not load, or the page does not run it: read only, a caller refused).

import type { ReactElement } from "react";
import { refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { NEW_RUN_NEXT } from "../fork/fork-words.js";
import { reasonPieces } from "./dev-state.js";
import { useRunDrift } from "./useRunDrift.js";
import "./drift.css";

export interface ForkabilityChipProps {
  readonly runId: string | undefined;
  readonly status: string | undefined;
  readonly checkpointId: string;
  /** The step panel's word on whether the page runs the agent: given, a grey chip names a next step beside it. */
  readonly readOnly?: boolean;
}

export function ForkabilityChip({ runId, status, checkpointId, readOnly }: ForkabilityChipProps): ReactElement | null {
  const drift = useRunDrift(runId, status);
  const info = useConnection().connection.info;
  const checkpoint = drift?.runId === runId ? drift?.checkpoints.find((item) => item.checkpointId === checkpointId) : undefined;
  if (checkpoint === undefined || checkpoint.forkable === "ok" || checkpoint.reason === null) return null;
  const chip = (
    <p className="fork-chip" data-testid="forkability" data-forkable={checkpoint.forkable}>
      {reasonPieces(checkpoint.reason).map((piece, at) => piece.code ? <code key={at}>{piece.text}</code> : <span key={at}>{piece.text}</span>)}
      {checkpoint.forkable === "warn" && checkpoint.nodes.length > 0 && (
        <span className="fork-chip-nodes">: {checkpoint.nodes.map((node, at) => <span key={node}>{at > 0 && ", "}<code>{node}</code></span>)}</span>
      )}
    </p>
  );
  if (checkpoint.forkable !== "blocked" || readOnly === undefined) return chip;
  const runs = !readOnly && refusedReason(info, "run") === null && refusedReason(info, "runs:create") === null;
  return <>{chip}<p className="fork-next quiet" data-testid="fork-next-step">{nextStep(checkpoint.reason, runs)}</p></>;
}

/** The way on from a step that can't be forked: a new run, or what unblocks one. */
function nextStep(reason: string, runs: boolean): string {
  if (reason.includes("is no longer in this project")) return "Start a new run from an agent in this project.";
  if (reason.includes("didn't load")) return "Fix the load error, then start a new run.";
  return runs ? NEW_RUN_NEXT : "Start a new run once this agent can run here.";
}
