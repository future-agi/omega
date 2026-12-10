/**
 * The progress chip of a live orchestration-script run: one line with the run id, the script's current `phase()`,
 * how many lanes are running, queued, done and failed, and the time since the tool call started the run. The
 * full-screen interface puts it on the running row of the `run_orchestration_script` call; line mode puts it on
 * the activity line and prints one settle line when the run ends.
 *
 * A phase name is script data: it is written through the card's visible escaping, plus "\n", so the chip stays one
 * line and no control, bidi or zero-width character reaches the terminal.
 */
import stringWidth from "string-width";
import { escapeOrchestrationScriptText } from "./orchestration-script-escape.js";
import type { OrchestrationLiveRun, OrchestrationRunRegistry } from "./orchestration-script-registry.js";

/** The tool whose running row carries the chip. */
export const ORCHESTRATION_CHIP_TOOL_NAME = "run_orchestration_script";
/** How often a live run's chip is redrawn so its elapsed time moves. */
export const ORCHESTRATION_CHIP_REFRESH_MS = 1_000;

/** `9s`, `1m 05s`, `1h 02m`. Negative or fractional input rounds down to whole seconds, at least `0s`. */
export function formatOrchestrationElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const separator = " · ";

function escapePhase(phase: string): string {
  return escapeOrchestrationScriptText(phase).replace(/\n/g, "‹U+000A›");
}

function doneCount(run: OrchestrationLiveRun): number {
  return run.snapshot.counts.succeeded + run.snapshot.counts.replayed;
}

function fitText(text: string, columns: number, display: (text: string) => string = (value) => value): string {
  const full = display(text);
  if (stringWidth(full) <= columns) return full;
  if (columns <= 0) return "";
  let left = columns - 1;
  let prefix = "";
  for (const { segment } of graphemes.segment(text)) {
    const visible = display(segment);
    const width = stringWidth(visible);
    if (width > left) break;
    left -= width;
    prefix += visible;
  }
  return `${prefix}…`;
}

/**
 * Displays the run ID, phase, lane counts and elapsed time. With `columns`, fits that many terminal cells by
 * shortening the escaped phase and omitting secondary counts as space tightens. Done includes replays.
 */
export function formatOrchestrationChip(run: OrchestrationLiveRun, nowMs: number, columns?: number): string {
  const counts = run.snapshot.counts;
  const id = `script ${run.runId}`;
  const phase = run.phase || "–";
  const running = `${counts.running} running`;
  const queued = counts.queued > 0 ? `${counts.queued} queued` : undefined;
  const done = `${doneCount(run)} done`;
  const failed = `${counts.failed} failed`;
  const elapsed = formatOrchestrationElapsed(nowMs - run.startedAtMs);
  let stats = [running, ...(queued !== undefined ? [queued] : []), done, failed, elapsed];
  if (columns === undefined || !Number.isFinite(columns)) return [id, `phase ${escapePhase(phase)}`, ...stats].join(separator);
  const width = Math.max(0, Math.floor(columns));
  const phaseWidth = () => width - stringWidth([id, "phase ", ...stats].join(separator));
  const minPhaseWidth = Math.min(8, stringWidth(escapePhase(phase)));
  for (const secondary of [done, counts.failed > 0 ? queued : failed, counts.failed > 0 ? failed : queued, elapsed]) {
    if (phaseWidth() >= minPhaseWidth) break;
    stats = stats.filter((part) => part !== secondary);
  }
  const clipped = fitText(phase, phaseWidth(), escapePhase);
  return clipped.length > 0 ? [id, `phase ${clipped}`, ...stats].join(separator) : fitText([id, ...stats].join(separator), width);
}

/** Fits pre-escaped chip text when a row has less room than the formatter originally measured. */
export function fitOrchestrationChipText(text: string, columns: number): string {
  return fitText(text, columns);
}

/** A running tool row that already carries its own name and elapsed time in the chip. */
export function isOrchestrationChipRow(tool: { readonly name: string; readonly state: string; readonly detail?: string }): boolean {
  return tool.name === ORCHESTRATION_CHIP_TOOL_NAME && tool.state === "running" && tool.detail?.startsWith("script osr-") === true;
}

/** The line printed when a run settles: `script <runId> <status> · <n> done · <n> failed · <elapsed>`. */
export function formatOrchestrationSettleLine(run: OrchestrationLiveRun, nowMs: number): string {
  return `script ${run.runId} ${run.snapshot.status} · ${doneCount(run)} done · ${run.snapshot.counts.failed} failed · ${formatOrchestrationElapsed(nowMs - run.startedAtMs)}`;
}

export interface OrchestrationChipSink {
  /** A live run's current chip (on start, on progress, and once per refresh while live). */
  readonly onChip: (run: OrchestrationLiveRun, chip: string) => void;
  /** The run settled; `line` is its settle line. */
  readonly onSettled?: (run: OrchestrationLiveRun, line: string) => void;
}

export interface OrchestrationChipWatchOptions {
  readonly now?: () => number;
  readonly refreshMs?: number;
  /** Available terminal cells for the chip, read at each redraw. Undefined leaves it unbounded. */
  readonly getColumns?: () => number | undefined;
}

/**
 * Follows the registry and hands each live run's chip to `sink`, redrawing once per `refreshMs` while any run is
 * live. Returns the stop function. Without a registry (scripts off) it does nothing.
 */
export function watchOrchestrationRunChips(
  registry: OrchestrationRunRegistry | undefined,
  sink: OrchestrationChipSink,
  options: OrchestrationChipWatchOptions = {}
): () => void {
  if (registry === undefined) return () => {};
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | undefined;
  const draw = (run: OrchestrationLiveRun): void => {
    try {
      sink.onChip(run, formatOrchestrationChip(run, now(), options.getColumns?.()));
    } catch {
      // A drawing failure must not reach the run.
    }
  };
  const stopTimer = (): void => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const ensureTimer = (): void => {
    if (timer !== undefined) return;
    timer = setInterval(() => {
      const live = registry.list();
      if (live.length === 0) {
        stopTimer();
        return;
      }
      for (const run of live) draw(run);
    }, options.refreshMs ?? ORCHESTRATION_CHIP_REFRESH_MS);
    timer.unref?.();
  };
  const unsubscribe = registry.subscribe((event) => {
    if (event.kind === "settled") {
      try {
        sink.onSettled?.(event.run, formatOrchestrationSettleLine(event.run, now()));
      } catch {
        // As above.
      }
      if (registry.list().length === 0) stopTimer();
      return;
    }
    draw(event.run);
    ensureTimer();
  });
  return () => {
    unsubscribe();
    stopTimer();
  };
}

/** A running tool row as the full-screen interface takes it (`TuiTool` with state `running`). */
export interface OrchestrationChipToolRow {
  readonly id: string;
  readonly name: string;
  readonly state: "running";
  readonly detail: string;
}

/**
 * Full-screen wiring: re-sends the running row of the run's `run_orchestration_script` call with the chip as its
 * detail. `isRunning` gates on the controller's own row state, so a row that has settled is not drawn again.
 */
export function watchOrchestrationToolRows(
  registry: OrchestrationRunRegistry | undefined,
  input: {
    readonly onTool: (tool: OrchestrationChipToolRow) => void;
    readonly isRunning: (toolCallId: string) => boolean;
    readonly now?: () => number;
    readonly refreshMs?: number;
    /** Available terminal cells for the chip detail, after row chrome. */
    readonly getColumns?: () => number | undefined;
  }
): () => void {
  return watchOrchestrationRunChips(registry, {
    onChip: (run, chip) => {
      const id = run.toolCallId;
      if (id === undefined || !input.isRunning(id)) return;
      input.onTool({ id, name: ORCHESTRATION_CHIP_TOOL_NAME, state: "running", detail: chip });
    }
  }, {
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.refreshMs !== undefined ? { refreshMs: input.refreshMs } : {}),
    ...(input.getColumns !== undefined ? { getColumns: input.getColumns } : {})
  });
}
