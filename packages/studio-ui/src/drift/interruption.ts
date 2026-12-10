// Why a turn was interrupted, in words (STUDIO-10X §6.4 "Interrupted"): one concern, pure. A turn is interrupted when
// the process running it went away, and the run's record says only when (`interruptedAt`). What omega dev said about its
// worker says why: inside a restart a file save began, your code reloaded; inside one the worker's own exit began, the
// worker exited; outside every restart, the process that ran the turn was omega dev itself, which stopped. That last
// reading needs every restart this omega dev reported since it started (dev-state.ts `fullHistory`); without it, and
// without a time, the line names no cause rather than a wrong one.

import type { DevState } from "./dev-state.js";

export type InterruptionCause = "reload" | "crash" | "stopped";

/** How far a moment may sit outside a restart's window and still be that restart's: one clock, read in two places. */
const SLACK_MS = 1_000;

/** Why a turn interrupted at `at` stopped, when the page can tell; undefined when it cannot. */
export function interruptionCause(at: string | undefined, dev: Pick<DevState, "restarts" | "fullHistory">): InterruptionCause | undefined {
  const time = at === undefined ? Number.NaN : Date.parse(at);
  if (!Number.isFinite(time)) return undefined;
  for (let index = dev.restarts.length - 1; index >= 0; index -= 1) {
    const restart = dev.restarts[index]!;
    const from = Date.parse(restart.from);
    // One still on its way (or whose end the page never heard: omega dev stopped meanwhile) lasts at most its bound.
    const to = restart.to === undefined ? from + restart.withinMs : Date.parse(restart.to);
    if (time >= from - SLACK_MS && time <= to + SLACK_MS) return restart.reason === "files" ? "reload" : "crash";
  }
  return dev.fullHistory ? "stopped" : undefined;
}

const CAUSE_WORDS: Readonly<Record<InterruptionCause, string>> = {
  reload: "your code reloaded",
  crash: "the worker running your code exited",
  stopped: "omega dev stopped"
};

/** "Interrupted: your code reloaded", or plain "Interrupted" when the cause is not known (then "during …" follows). */
export function interruptedLead(cause: InterruptionCause | undefined): string {
  return cause === undefined ? "Interrupted" : `Interrupted: ${CAUSE_WORDS[cause]}`;
}

/** The whole note for a turn the reader is not at (an earlier turn): "Interrupted: your code reloaded during this turn. …". */
export function interruptedNote(cause: InterruptionCause | undefined): string {
  return `${interruptedLead(cause)} during this turn. Every finished step is kept.`;
}
