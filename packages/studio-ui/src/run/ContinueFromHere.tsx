// The step view's Continue from here: a paused run (a fork from an edited checkpoint stops before its next step) carries
// on from where it stopped, by the same continue route the turn's button calls. Where the bar under the turns already
// holds Continue (this run is the last turn), the step view only says where the run stopped: there is one Continue.

import type { ReactElement } from "react";
import type { RunModel } from "./run-model.js";

export interface ContinueFromHereProps {
  readonly run: RunModel | undefined;
  /** Absent where the agent cannot run here (omega dev would refuse it). */
  readonly onContinue: (() => void) | undefined;
  readonly busy: boolean;
  /** The bar under the turns has this run's Continue: say so, and offer no second button. */
  readonly inBar?: boolean;
}

export function ContinueFromHere({ run, onContinue, busy, inBar = false }: ContinueFromHereProps): ReactElement | null {
  if (run === undefined || run.status !== "paused" || onContinue === undefined) return null;
  if (inBar) {
    return <p className="turn-note turn-stopped step-continue" data-testid="step-paused"><span>Paused here. Continue below runs the next step.</span></p>;
  }
  return (
    <p className="turn-note turn-stopped step-continue" data-testid="step-paused">
      <span>Paused here.</span>{" "}
      <button type="button" className="button" data-variant="secondary" data-testid="step-continue" aria-busy={busy} disabled={busy} onClick={onContinue}>Continue from here</button>
    </p>
  );
}
