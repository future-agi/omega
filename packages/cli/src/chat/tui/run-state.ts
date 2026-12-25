/** What is known about the work of the moment: the numbers behind the running rows and the closing rows. */
import type { LiveActivityView } from "./live-activity.js";
import type { MotionLevel } from "./motion.js";
import type { StepRow } from "./step-source.js";
import { cells, count, longTime, plural, type StepEnd, type StepKind } from "./step-words.js";
import type { TuiMessage } from "./types.js";

/** A text of the agent this long is an answer in itself, not a remark between two steps. */
const LONG_TEXT_CHARS = 240;
const LONG_TEXT_LINES = 4;
export const LONG_TEXTS_IN_A_RUN = 3;
/** Names of files that are kept; of more, only that there are more. */
export const NAMES_KEPT = 10_000;
export const FIRST_TIME_ROW_MS = 10 * 60_000;

export interface TeamCounts {
  readonly working: number;
  readonly done: number;
  readonly failed: number;
  /** Those that the board of agents puts first: they failed, wait for an answer, or stand still. */
  readonly needYou?: number;
  /** Model calls that were refused: how many, and when the next one is sent again. */
  readonly again?: { readonly calls: number; readonly at: number } | undefined;
}

/** What the app knows beside the steps. */
export interface RunFacts {
  readonly plan?: { readonly done: number; readonly total: number } | undefined;
  readonly team?: TeamCounts | undefined;
  readonly helpers?: number;
  readonly money?: { readonly spent: number; readonly limit: number } | undefined;
}

export interface RunWindow {
  readonly columns: number;
  readonly rows: number;
  /** `/access on`: the rows change every ten seconds, and what matters is printed once as an ordinary line. */
  readonly calm: boolean;
  /** `/motion`: with less motion the rows change less often. */
  readonly motion?: MotionLevel;
  /** Ctrl+O opens all steps; false when another action sits on it. */
  readonly key: boolean;
}

/** What the model does at this moment (live-activity.ts), and what a local server says while it loads one. */
export type ModelActivity = LiveActivityView & { readonly waitingFor?: string | undefined };

/** Names that are counted, up to a bound. */
export class Names {
  readonly all = new Set<string>();
  private over = false;
  add(name: string): void {
    if (this.all.size < NAMES_KEPT) this.all.add(name);
    else if (!this.all.has(name)) this.over = true;
  }
  get size(): number {
    return this.all.size;
  }
  words(one: string): string {
    return this.over ? `more than ${count(NAMES_KEPT)} ${one}s` : plural(this.all.size, one);
  }
}

export interface DoneStep {
  readonly kind: StepKind;
  readonly about: string;
  readonly end: StepEnd;
  readonly elapsedMs: number | undefined;
}

export interface RunningStep {
  readonly row: StepRow;
  readonly kind: StepKind;
  /** Omega's look-up about itself: never named on the running rows. */
  readonly own: boolean;
}

/** What the agent said or thought last. */
export interface Sentence {
  readonly text: string;
  readonly at: number;
  /** Steps of the run until then. */
  readonly steps: number;
}

/** One run: from a message of the person to the end of the work on it. */
export interface Run {
  readonly id: number;
  readonly text: string;
  readonly startedAt: number;
  phase: "working" | "paused" | "stopping" | "stopped";
  /** At rest since then; that time does not count. */
  restSince: number | undefined;
  restMs: number;
  /** The limit of steps for one go, when it paused the run. */
  stepLimit: number | undefined;
  /** `/goal` works in rounds; they are one run. */
  goal: boolean;
  steps: number;
  ownSteps: number;
  readonly read: Names;
  readonly changed: Names;
  readonly times: Record<StepKind, number>;
  /** Calls that a rule or the person said no to. */
  notRun: number;
  failed: number;
  /**
   * Steps that can have changed files without Omega knowing which: commands, programs of others, agents, a change that
   * was cut off. While there is one, nobody may say that nothing changed.
   */
  unseen: number;
  /** The sentence that tells the person why the last of them could not run, and what helps. */
  whyNotRun?: string | undefined;
  /** The first steps by name; from the fourth on they are only counted. */
  readonly named: DoneStep[];
  lastCommand: DoneStep | undefined;
  lastChange: DoneStep | undefined;
  /** The last command or change. */
  lastWork: DoneStep | undefined;
  lastStep: DoneStep | undefined;
  cut: { readonly about: string; readonly afterMs: number } | undefined;
  /** Commands that failed, and how often without a success in between. */
  readonly failedInARow: Map<string, number>;
  said: Sentence | undefined;
  /** The newest text while it stands only in the list. */
  unprinted: string | undefined;
  /** The newest text that stands in the chat. */
  printed: string | undefined;
  longTexts: number;
  readonly accountRows: Set<string>;
  /** The newest row about money or access when there were too many to print. */
  accountExtra: string | undefined;
  secretSaid: boolean;
  timeRowAt: number;
  /** When the last row with the time was printed. */
  timeRowSaidAt: number;
  /** The newest answer when more may follow (a round of `/goal`, a remote chat); the last one is printed at the end. */
  heldAnswer: TuiMessage | undefined;
}

export function newRun(id: number, text: string, startedAt: number): Run {
  return {
    id,
    text,
    startedAt,
    phase: "working",
    restSince: undefined,
    restMs: 0,
    stepLimit: undefined,
    goal: false,
    steps: 0,
    ownSteps: 0,
    read: new Names(),
    changed: new Names(),
    times: { read: 0, search: 0, list: 0, open: 0, run: 0, change: 0, use: 0 },
    notRun: 0,
    failed: 0,
    unseen: 0,
    named: [],
    lastCommand: undefined,
    lastChange: undefined,
    lastWork: undefined,
    lastStep: undefined,
    cut: undefined,
    failedInARow: new Map(),
    said: undefined,
    unprinted: undefined,
    printed: undefined,
    longTexts: 0,
    accountRows: new Set(),
    accountExtra: undefined,
    secretSaid: false,
    timeRowAt: FIRST_TIME_ROW_MS,
    timeRowSaidAt: startedAt,
    heldAnswer: undefined,
  };
}

/** Everything the running rows are drawn from. The tally changes it, the drawing only reads it. */
export interface RunState {
  run: Run | undefined;
  /** Steps that run now, oldest first. */
  readonly running: Map<string, RunningStep>;
  /** Questions that are open. */
  readonly approvals: Map<string, { readonly at: number; readonly byAgent: boolean }>;
  /** Busy, but not with a message: a command, the start, folding the chat. */
  side: { readonly label: string; readonly since: number } | undefined;
  busy: boolean;
  label: string;
  /** The answer is there and only checks run on: nothing more to say about them. */
  answered: boolean;
  /** The text that is being written now: its beginning and its length. */
  written: { readonly head: string; readonly chars: number; readonly lines: number };
  /** When the last step or text ended: "thinking" is counted from here. */
  quietSince: number;
  /** Rows that went only into the list and that the closing row has to mention. */
  notes: number;
  facts: RunFacts;
  window: RunWindow;
  /** `/verbose`: the chat draws every step itself. */
  open: boolean;
}

export const NOTHING_WRITTEN: RunState["written"] = { head: "", chars: 0, lines: 1 };

/**
 * What is known about changed files: how many Omega changed itself, that there are none, or how many commands ran, because
 * nobody counts the files of those. Undefined when nothing can be said.
 */
export function changeWords(
  run: Run,
  words: { readonly some: string; readonly none: string },
): string | undefined {
  if (run.changed.size > 0) return words.some;
  if (run.unseen === 0) return words.none;
  return ranWords(run);
}

export function ranWords(run: Run): string | undefined {
  return run.times.run === 0 ? undefined : `ran ${plural(run.times.run, "command")}`;
}

/** The time of a run without the time it was at rest. */
export function elapsed(run: Run, now: number): number {
  return (run.restSince ?? now) - run.startedAt - run.restMs;
}

export function isLongText(chars: number, lines: number): boolean {
  return chars >= LONG_TEXT_CHARS || lines >= LONG_TEXT_LINES;
}

/** Cells a row may take. */
export function rowWidth(window: RunWindow): number {
  return Math.max(20, window.columns - 1);
}

/** Pieces side by side; the last ones go when there is no room. */
export function pieces(parts: readonly (string | undefined)[], room: number): string {
  const kept = parts.filter((part): part is string => part !== undefined && part !== "");
  while (kept.length > 1 && cells(kept.join(" · ")) > room) kept.pop();
  return kept.join(" · ");
}

/** Where all steps are. */
export function stepsKeyWords(state: Pick<RunState, "window" | "facts">, short = false): string {
  if (!state.window.key) return "/steps shows all";
  const what = state.facts.team === undefined ? "steps" : "agents";
  return short ? `Ctrl+O ${what}` : `Ctrl+O all ${what}`;
}

/** A time without its seconds: `3m`, `13h 42m`. */
export function wholeMinutes(ms: number): string {
  return longTime(ms).replace(/ \d\ds$/u, "");
}
