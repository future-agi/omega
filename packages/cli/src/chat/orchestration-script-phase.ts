/**
 * The script API's `phase(name)`: a script marks which stage it is in, and the progress chip and `/scripts` show it.
 *
 * The interpreter's globals are fixed, so the tool supplies `phase` as code around the script: a host wrapper puts
 * the script inside a block and appends one function declaration after it. The wrapper text is a code constant. It
 * sits outside the approved hash: the card, the approval, the run and the journal all hash the script bytes alone,
 * and the wrapper adds bytes around them without changing any byte of the script. The block lets a script declare
 * its own `phase` binding without a clash; the opening brace shares the script's first line, so line numbers in
 * errors match the script.
 *
 * A phase travels as a marker line starting with a unit separator (U+001F), with a budget separate from ordinary
 * logs. A script can write the same line with `log`, which only changes its own display. Phase names are data:
 * render them escaped.
 */
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";

/** The log-line prefix of a phase marker. */
export const ORCHESTRATION_PHASE_MARKER = "\u001fphase:";
/** Characters kept from a phase name. */
export const ORCHESTRATION_PHASE_NAME_CHARS = 120;
export const ORCHESTRATION_PHASE_LINE_CHARS = ORCHESTRATION_PHASE_MARKER.length + ORCHESTRATION_PHASE_NAME_CHARS;
/** Maximum phase markers in one IPC state or run snapshot. The last slot tracks the latest marker. */
export const ORCHESTRATION_PHASE_HISTORY_LINES = 1000;

/** Opens the block the script runs in (on the script's first line). */
export const ORCHESTRATION_SCRIPT_PHASE_PREFIX = "{";
/** Closes the block and declares `phase` in the function scope around it. */
export const ORCHESTRATION_SCRIPT_PHASE_SUFFIX =
  `\n}\nfunction phase(name) { log(${JSON.stringify(ORCHESTRATION_PHASE_MARKER)} + String(name).slice(0, ${ORCHESTRATION_PHASE_NAME_CHARS})); }`;

/** Wraps a host so every script it opens can call `phase(name)`. The script bytes pass through as they are. */
export function withOrchestrationPhaseApi(host: OrchestrationInterpreterHost): OrchestrationInterpreterHost {
  return {
    kind: host.kind,
    open: (input, options) => host.open({ ...input, script: ORCHESTRATION_SCRIPT_PHASE_PREFIX + input.script + ORCHESTRATION_SCRIPT_PHASE_SUFFIX }, options)
  };
}

export interface OrchestrationPhaseSplit {
  /** Log lines without the phase markers. */
  readonly logs: readonly string[];
  /** Phase names in the order the script entered them (a repeat of the current phase is not added again). */
  readonly phases: readonly string[];
  /** The most recent phase, if any. */
  readonly phase?: string;
}

/** Separates phase markers from ordinary log lines. */
export function splitOrchestrationPhases(lines: readonly string[]): OrchestrationPhaseSplit {
  const logs: string[] = [];
  const phases: string[] = [];
  for (const line of lines) {
    if (!line.startsWith(ORCHESTRATION_PHASE_MARKER)) {
      logs.push(line);
      continue;
    }
    const name = line.slice(ORCHESTRATION_PHASE_MARKER.length);
    if (phases[phases.length - 1] !== name) phases.push(name);
  }
  const phase = phases[phases.length - 1];
  return { logs, phases, ...(phase !== undefined ? { phase } : {}) };
}
