// Why a turn was interrupted, in words (STUDIO-10X §6.4 "Interrupted"): one concern, pure. A turn is interrupted when
// the process running it went away, and the run's record says only when (`interruptedAt`). What omega dev said about its
// worker says why: inside a restart a file save began, your code reloaded; inside one the worker's own exit began, the
// worker exited; outside every restart, the turn ran under an omega dev that is gone. Whether that one was stopped, or
// reloaded the code before it was, no record says, so the words hold for both. That last reading needs every restart this
// omega dev reported since it started (dev-state.ts `fullHistory`); without it, and without a time, the line names no
// cause rather than a wrong one. A reload names the files that began it: a file Studio should not have reloaded for (a
// report an agent wrote into the project) is then found at once.

import type { DevState, WorkerExit } from "./dev-state.js";

export type InterruptionCause = "reload" | "crash" | "stopped";

export interface Interruption {
  readonly cause: InterruptionCause;
  /** The changed files that began the reload, relative to the project. */
  readonly files?: readonly string[];
  /** How the worker ended, where it ended on its own. */
  readonly exit?: WorkerExit;
}

/** How far a moment may sit outside a restart's window and still be that restart's: one clock, read in two places. */
const SLACK_MS = 1_000;

/** Why a turn interrupted at `at` stopped, when the page can tell; undefined when it cannot. */
export function interruption(at: string | undefined, dev: Pick<DevState, "restarts" | "fullHistory">): Interruption | undefined {
  const time = at === undefined ? Number.NaN : Date.parse(at);
  if (!Number.isFinite(time)) return undefined;
  for (let index = dev.restarts.length - 1; index >= 0; index -= 1) {
    const restart = dev.restarts[index]!;
    const from = Date.parse(restart.from);
    // One still on its way (or whose end the page never heard: omega dev stopped meanwhile) lasts at most its bound.
    const to = restart.to === undefined ? from + restart.withinMs : Date.parse(restart.to);
    if (time >= from - SLACK_MS && time <= to + SLACK_MS) {
      return restart.reason === "crash" ? { cause: "crash", ...(restart.exit === undefined ? {} : { exit: restart.exit }) } : { cause: "reload", ...(restart.files === undefined ? {} : { files: restart.files }) };
    }
  }
  return dev.fullHistory ? { cause: "stopped" } : undefined;
}

export const interruptionCause = (at: string | undefined, dev: Pick<DevState, "restarts" | "fullHistory">): InterruptionCause | undefined =>
  interruption(at, dev)?.cause;

const CAUSE_WORDS: Readonly<Record<InterruptionCause, string>> = {
  reload: "your code reloaded",
  crash: "the worker running your code exited",
  stopped: "omega dev stopped or reloaded your code"
};

/** "nohup.out changed", "a.ts and b.ts changed", "a.ts and 3 other files changed". */
function changed(files: readonly string[]): string {
  const [first, second] = files;
  return `${files.length === 2 ? `${first} and ${second}` : files.length > 2 ? `${first} and ${files.length - 1} other files` : first} changed`;
}

/** " with code 3 (2 runs were going: any of them may have ended it)": a turn never blames its own step for what another run did. */
function exitWords({ code, signal, runs }: WorkerExit): string {
  const how = signal !== null ? ` (${signal})` : code !== null ? ` with code ${code}` : "";
  return `${how}${runs > 1 ? ` (${runs} runs were going: any of them may have ended it)` : ""}`;
}

/** "your code reloaded (nohup.out changed)": the cause alone, as it follows "Interrupted: "; undefined when it is not known. */
export function interruptionWords(found: Interruption | undefined): string | undefined {
  if (found === undefined) return undefined;
  return `${CAUSE_WORDS[found.cause]}${found.exit === undefined ? "" : exitWords(found.exit)}${found.files === undefined || found.files.length === 0 ? "" : ` (${changed(found.files)})`}`;
}

/** "Interrupted: your code reloaded (agent.ts changed)", or plain "Interrupted" when the cause is not known (then "during …" follows). */
export function interruptedLead(cause: InterruptionCause | undefined, files?: readonly string[], exit?: WorkerExit): string {
  const words = interruptionWords(cause === undefined ? undefined : { cause, ...(files === undefined ? {} : { files }), ...(exit === undefined ? {} : { exit }) });
  return words === undefined ? "Interrupted" : `Interrupted: ${words}`;
}

/** The same for a question that its run took along: "Withdrawn: your code reloaded". */
export function withdrawnLead(cause: InterruptionCause | undefined): string {
  return cause === undefined ? "Withdrawn: its run was cut off" : `Withdrawn: ${CAUSE_WORDS[cause]}`;
}

/** The whole note for a turn the reader is not at (an earlier turn): "Interrupted: your code reloaded during this turn. …". */
export function interruptedNote(cause: InterruptionCause | undefined, files?: readonly string[]): string {
  return `${interruptedLead(cause, files)} during this turn. Every finished step is kept.`;
}

/** Files that were saved since `at`, as far as this omega dev told of them, newest first. */
export function filesSavedSince(at: string | undefined, dev: Pick<DevState, "restarts">): readonly string[] {
  const from = at === undefined ? Number.NaN : Date.parse(at);
  return [...new Set([...dev.restarts].reverse().flatMap((restart) => (Date.parse(restart.from) > from ? restart.files ?? [] : [])))];
}
