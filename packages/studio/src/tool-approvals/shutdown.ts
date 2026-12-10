// Stopping omega dev while a tool call waits: one concern. A call that waits for a person is not work in flight:
// nothing ran, and the decision lived only in this process. So a graceful stop (Ctrl+C, SIGTERM) treats the run
// as a crash does: it is interrupted, keeps its last checkpoint, and Continue runs the step again, which asks
// again. Without this the stop's abort failed the run, and a failed run cannot be continued.

import { StudioWorkerExited } from "../worker/dev-control.js";

/**
 * The attempt ended because Studio stopped while one of its tool calls waited for a decision. It is a
 * `StudioWorkerExited`, so every place that interrupts a run whose worker went away interrupts this one too.
 */
export class StudioStoppedWhileToolWaited extends StudioWorkerExited {
  constructor() {
    super(process.pid, null, null, "close");
    this.name = "StudioStoppedWhileToolWaited";
    this.message = "omega dev stopped while a tool call in this run waited for a decision; nothing ran. The run is interrupted, and Continue " +
      "runs the step again, which asks again.";
  }
}

/**
 * Watches one attempt's abort signal. The returned function says, after the attempt returned, whether the abort
 * came from Studio stopping (`closing`) while a tool call of the attempt waited (`waiting`), both read the moment
 * the abort fired (before the attempt's end withdraws what it left undecided).
 */
export function watchStopWhileToolWaits(signal: AbortSignal, closing: () => boolean, waiting: () => boolean): () => boolean {
  let stoppedWhileWaiting = false;
  if (!signal.aborted) signal.addEventListener("abort", () => { stoppedWhileWaiting = closing() && waiting(); }, { once: true });
  return () => stoppedWhileWaiting;
}
