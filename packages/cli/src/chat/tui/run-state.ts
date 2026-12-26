/** What is known about the work of the moment: the numbers behind the running rows and the closing rows. */
import { noProof, type Proof } from "./run-tested.js";
import type { CommandWords } from "./command-words.js";
import type { LiveActivityView } from "./live-activity.js";
import type { MotionLevel } from "./motion.js";
import type { StepRow } from "./step-source.js";
import {
  cells,
  count,
  fileCounts,
  longTime,
  movedWords,
  plural,
  shortNames,
  type StepEnd,
  type StepKind,
} from "./step-words.js";
import type { TuiMessage, TuiTool } from "./types.js";

/** A text of the agent this long is an answer in itself, not a remark between two steps. */
const LONG_TEXT_CHARS = 240;
const LONG_TEXT_LINES = 4;
export const LONG_TEXTS_IN_A_RUN = 3;
/** Names of files that are kept; of more, only that there are more. */
export const NAMES_KEPT = 10_000;
export const FIRST_TIME_ROW_MS = 10 * 60_000;

/** The team of the message, in the words of its board (team-draw.ts); the same key opens that board. */
export interface TeamInRun {
  /** `team` or `helper`, then the numbers and what one of them said last, in at most `room` cells. Asked for at each drawing: its times run. */
  readonly words: (room: number) => readonly [label: string, text: string];
  /** Helpers work or wait for their turn; after them the second row is Omega's own again. */
  readonly atWork: boolean;
  /** Some of them work on while others wait for your answer. */
  readonly othersWork?: boolean;
  /** `6 helpers done, 1 failed`, for the time after that. */
  readonly ended?: string | undefined;
  readonly needYou: number;
  /** The one that needs you, when it is only one. */
  readonly asker?: string | undefined;
  /** Helpers of the message are at work: the first Esc asks, because one that was stopped cannot go on. */
  readonly asksFirst: boolean;
  /** That question, while it stands. */
  readonly asked?: ((room: number) => string) | undefined;
}

/** What the app knows beside the steps. */
export interface RunFacts {
  readonly plan?:
    | {
        readonly done: number;
        readonly total: number;
        /** The part that is worked on, and those that are done, in their own words. */
        readonly now?: string | undefined;
        readonly finished?: readonly string[];
      }
    | undefined;
  readonly team?: TeamInRun | undefined;
  readonly helpers?: number;
  readonly money?: { readonly spent: number; readonly limit: number } | undefined;
  /** What the chat has used up to now; the dollars only where the price of the model is known. */
  readonly used?: { readonly tokens: number; readonly dollars?: number | undefined };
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
  /** Something else has Esc now (the search in the chat), so the rows do not say that it stops the work. */
  readonly escIsTaken?: boolean;
}

/** What the model does at this moment (live-activity.ts), and what a local server says while it loads one. */
export type ModelActivity = LiveActivityView & { readonly waitingFor?: string | undefined };

/** Names that are counted, up to a bound. */
export class Names {
  readonly all = new Set<string>();
  /** More of them than are kept. */
  over = false;
  add(name: string): void {
    if (this.all.size < NAMES_KEPT) this.all.add(name);
    else if (!this.all.has(name)) this.over = true;
  }
  delete(name: string): void {
    this.all.delete(name);
  }
  get size(): number {
    return this.all.size;
  }
  words(one: string): string {
    return this.over ? `more than ${count(NAMES_KEPT)} ${one}s` : plural(this.all.size, one);
  }
}

/**
 * What Omega's own file tools did in a run, by the names the files have now: one that was changed and then deleted counts
 * as deleted only, one that was changed and then moved as both.
 */
export class FileWork {
  readonly changed = new Names();
  /** A folder ends with "/". */
  readonly deleted = new Names();
  /** The new places; the old ones are in {@link from}. */
  readonly moved = new Names();
  private readonly from = new Map<string, string>();
  /** Those of {@link changed} that were not there before the run. */
  private readonly created = new Set<string>();
  /** Changed files that lie outside the open folder. */
  private readonly outside = new Names();

  /** Whether something that can be tested was changed in the open folder: more than texts, pictures and pages. */
  get holdsCode(): boolean {
    return [...this.changed.all, ...this.moved.all].some(
      (name) => !this.outside.all.has(name) && !IS_TEXT.test(name),
    );
  }
  /** Whether the file was not there before the run. */
  isNew(name: string): boolean {
    return this.created.has(name);
  }
  /** Whether `/diff` shows anything of it. */
  get inDiff(): boolean {
    return this.size > this.outside.size;
  }
  get size(): number {
    return this.changed.size + this.deleted.size + this.moved.size;
  }
  change(file: string, isOutside = false, isNew = false): void {
    const name = plainPath(file);
    if (isNew && !this.deleted.all.has(name) && !this.changed.all.has(name)) this.created.add(name);
    this.deleted.delete(name);
    this.changed.add(name);
    if (isOutside) this.outside.add(name);
  }
  delete(file: string): void {
    const name = plainPath(file);
    const before = this.leave(name);
    this.changed.delete(name);
    if (name.endsWith("/"))
      for (const inside of this.changed.all)
        if (inside.startsWith(name)) {
          this.changed.delete(inside);
          this.created.delete(inside);
        }
    // It came and went: nothing is left of it.
    if (this.created.delete(name)) return;
    this.deleted.add(before ?? name);
  }
  move(from: string, to: string): void {
    const [old, now] = [plainPath(from), plainPath(to)];
    const first = this.leave(old) ?? old;
    if (this.changed.all.has(old)) {
      this.changed.delete(old);
      this.changed.add(now);
    }
    this.deleted.delete(now);
    if (this.created.delete(old)) {
      this.created.add(now);
      return;
    }
    if (first === now) return; // it is back where it was
    this.moved.add(now);
    if (this.moved.all.has(now)) this.from.set(now, first);
  }
  private leave(name: string): string | undefined {
    const before = this.from.get(name);
    this.from.delete(name);
    this.moved.delete(name);
    return before;
  }
  /** The files that {@link names} can name and that are there, each with its whole path, in the order of their first change. */
  shown(): readonly { readonly name: string; readonly path: string }[] {
    const all = [...this.changed.all];
    const short = shortNames([...this.changed.all, ...this.deleted.all]);
    return [
      ...all.map((file, at) => ({
        name: this.outside.all.has(file) ? file : short[at]!,
        path: file,
      })),
      ...[...this.moved.all].map((file) => ({ name: file, path: file })),
    ];
  }
  /** `added cart.ts`, `changed refund.ts, total.ts`, `deleted old.ts`, `moved a.ts to archive/a.ts`: one text for each kind. */
  names(): readonly string[] {
    const list = (word: string, names: readonly string[]): readonly string[] =>
      names.length === 0 ? [] : [`${word}${names.join(", ")}`];
    const isNew = (name: string): boolean => this.created.has(name);
    const added = [...this.changed.all].filter(isNew);
    const edited = [...this.changed.all].filter((name) => !isNew(name));
    const all = [...added, ...edited, ...this.deleted.all];
    // A file outside the open folder keeps its whole path: its bare name would stand for one inside.
    const short = shortNames(all).map((name, at) =>
      this.outside.all.has(all[at]!) ? all[at]! : name,
    );
    return [
      ...list("added ", short.slice(0, added.length)),
      ...list("changed ", short.slice(added.length, this.changed.size)),
      ...list("deleted ", short.slice(this.changed.size)),
      ...list(
        "moved ",
        [...this.moved.all].map((to) => movedWords(this.from.get(to) ?? to, to)),
      ),
    ];
  }
  /** `changed 3 files`, `deleted 2`, `moved 5`; or `3 files changed`, `2 deleted`, `5 moved`. */
  counts(wordFirst = true): readonly string[] {
    const folders = [...this.deleted.all].filter((name) => name.endsWith("/")).length;
    const deleted =
      folders === 0
        ? this.deleted.words("file")
        : folders === this.deleted.size
          ? this.deleted.words("folder")
          : `${this.deleted.words("file")} and folders`;
    const parts: (readonly [string, string])[] = [];
    const added = this.changed.over ? 0 : this.created.size;
    if (added > 0) parts.push(["added", plural(added, "file")]);
    if (this.changed.size > added)
      parts.push([
        "changed",
        added === 0 ? this.changed.words("file") : plural(this.changed.size - added, "file"),
      ]);
    if (this.deleted.size > 0) parts.push(["deleted", deleted]);
    if (this.moved.size > 0) parts.push(["moved", this.moved.words("file")]);
    return fileCounts(parts, wordFirst);
  }
}

const IS_TEXT =
  /\.(?:md|mdx|markdown|txt|text|rst|adoc|org|tex|rtf|docx?|odt|pdf|csv|tsv|log|eml|ics|srt|svg|png|jpe?g|gif|webp|ico|xlsx?|pptx?|html?|css)$|(?:^|\/)(?:licen[cs]e|notice|authors|changelog|readme|codeowners|\.gitignore|\.gitattributes|\.editorconfig)$/iu;

export function plainPath(file: string): string {
  return file.replace(/^(?:\.\/)+(?=.)/u, "");
}

export interface DoneStep {
  readonly kind: StepKind;
  readonly about: string;
  /** A command in words: what stands in the rows instead of its code. */
  readonly command?: CommandWords | undefined;
  /** Tells this very call from every other one. Undefined when nobody said it: such a call is never taken for the same. */
  readonly call: string | undefined;
  readonly end: StepEnd;
  readonly elapsedMs: number | undefined;
}

export interface RunningStep {
  readonly row: StepRow;
  readonly kind: StepKind;
  readonly command?: CommandWords | undefined;
  /** What only the first event of the call has. */
  readonly first: Pick<TuiTool, "whole" | "call">;
  /** Omega's look-up about itself: never named on the running rows. */
  readonly own: boolean;
  /** The newest line that it printed. */
  printed?: string;
}

/** Something that a run has reached: `✓` a step has shown it, `✗` the tests failed, `·` only the agent says it. */
export interface ReachedMark {
  readonly kind: "said" | "tests" | "otherTests" | "files";
  readonly mark: "✓" | "✗" | "·";
  /** Empty for files: they are named when they are drawn. */
  readonly text: string;
  /** The command of the tests. */
  readonly call?: string;
}

/** One of the last steps, for the words of what it is at. */
export interface RecentStep {
  readonly kind: StepKind;
  readonly about: string;
  readonly tests: boolean;
  readonly tool: string | undefined;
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
  /** The limit of steps for one go that somebody set, when it paused the run. */
  stepLimit: number | undefined;
  /** Steps in a row that brought nothing new, when they paused the run. */
  stepsWithoutNews: number | undefined;
  /** What the chat had used when the run began. */
  usedBefore: RunFacts["used"];
  /** `/goal` works in rounds; they are one run. */
  goal: boolean;
  steps: number;
  ownSteps: number;
  readonly read: Names;
  readonly files: FileWork;
  readonly times: Record<StepKind, number>;
  /** Calls that a rule or the person said no to. */
  notRun: number;
  failed: number;
  /** Those of them that were commands. */
  failedCommands: number;
  /**
   * Steps that can have changed files without Omega knowing which: commands, programs of others, agents, a change that
   * was cut off. While there is one, nobody may say that nothing changed.
   */
  unseen: number;
  /** The sentence that tells the person why the last of them could not run, and what helps. */
  whyNotRun?: string | undefined;
  /** Agents have made steps, so they are no longer being prepared. */
  agentsAtWork: boolean;
  /** Why Omega ended the work by itself; gone when it goes on all the same. */
  ownStop: string | undefined;
  /** Files whose newer version was written over, and how many rows say so by name. */
  readonly replaced: Names;
  replacedSaid: number;
  /** Rows that stand below the answer. */
  readonly after: TuiMessage[];
  /** The first steps by name; from the fourth on they are only counted. */
  readonly named: DoneStep[];
  lastCommand: DoneStep | undefined;
  lastChange: DoneStep | undefined;
  /** The last command or change. */
  lastWork: DoneStep | undefined;
  lastStep: DoneStep | undefined;
  cut: { readonly about: string; readonly afterMs: number } | undefined;
  /** The person stopped it while a second look judged the answer: the answer stays, and nobody has checked it to its end. */
  answerUnchecked: boolean;
  /** Commands and changes that were cut off: how many, and those that did not run again since. */
  cutOff: number;
  readonly leftCutOff: Map<string, DoneStep>;
  /** What Omega stopped again of the commands beside the chat, by their words, with the ports that they named. */
  readonly stoppedBeside: Map<string, ReadonlySet<string>>;
  /** Commands that failed, and how often without a success in between. */
  readonly failedInARow: Map<string, number>;
  said: Sentence | undefined;
  /** In the order in which it was reached. */
  reached: readonly ReachedMark[];
  /** Steps that ended well, and how many there were at the last sentence that said a result. */
  endedWell: number;
  endedAtResult: number;
  recent: readonly RecentStep[];
  /** What the steps show of the tests. */
  readonly proof: Proof;
  /** Steps of the run when the tests ran last. */
  testsAtStep: number;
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
    stepsWithoutNews: undefined,
    usedBefore: undefined,
    goal: false,
    steps: 0,
    ownSteps: 0,
    read: new Names(),
    files: new FileWork(),
    times: {
      read: 0,
      search: 0,
      list: 0,
      open: 0,
      run: 0,
      change: 0,
      delete: 0,
      move: 0,
      copy: 0,
      answer: 0,
      use: 0,
    },
    notRun: 0,
    failed: 0,
    failedCommands: 0,
    unseen: 0,
    agentsAtWork: false,
    ownStop: undefined,
    replaced: new Names(),
    replacedSaid: 0,
    after: [],
    named: [],
    lastCommand: undefined,
    lastChange: undefined,
    lastWork: undefined,
    lastStep: undefined,
    cut: undefined,
    answerUnchecked: false,
    cutOff: 0,
    leftCutOff: new Map(),
    stoppedBeside: new Map(),
    failedInARow: new Map(),
    said: undefined,
    reached: [],
    endedWell: 0,
    endedAtResult: 0,
    recent: [],
    proof: noProof(),
    testsAtStep: 0,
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

export interface WrittenCall {
  readonly id: number;
  readonly what: string;
  readonly chars: number;
  readonly since: number;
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
  /**
   * The text that is being written now: its beginning and its length. `checkedSince`: it is finished, and a second look
   * judges it from then on.
   */
  written: {
    readonly head: string;
    readonly chars: number;
    readonly lines: number;
    readonly checkedSince?: number;
  };
  /** The call that is being written now: `index.html`, how much of it came, since when. */
  call: WrittenCall | undefined;
  /** When the last step or text ended: "thinking" is counted from here. */
  quietSince: number;
  /** When the person answered a question last. */
  repliedAt: number;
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
  if (run.files.size > 0) return words.some;
  if (run.unseen === 0) return words.none;
  return ranWords(run);
}

/** `ran 3 commands, 1 cut off`: nobody knows what the one that was cut off has done. */
export function ranWords(run: Run): string | undefined {
  return ranParts(run).join(", ") || undefined;
}

export function ranParts(run: Run): readonly string[] {
  return [
    ...(run.times.run === 0 ? [] : [`ran ${plural(run.times.run, "command")}`]),
    ...(run.cutOff === 0 ? [] : [`${count(run.cutOff)} cut off`]),
  ];
}

/** The time of a run without the time it was at rest. */
export function elapsed(run: Run, now: number): number {
  return (run.restSince ?? now) - run.startedAt - run.restMs;
}

/** After this time and more steps than that an old sentence no longer says what is being done. */
const SENTENCE_HOLDS_MS = 60_000;
const STEPS_OF_A_SENTENCE = 20;

/** Said long ago, and much was done since. */
export function isPast(run: Run, sentence: Sentence, now: number): boolean {
  return now - sentence.at >= SENTENCE_HOLDS_MS && run.steps - sentence.steps > STEPS_OF_A_SENTENCE;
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

/** Where all steps are; for a message with a team the key leads to the team. */
export function stepsKeyWords(state: Pick<RunState, "window" | "facts">, short = false): string {
  const { team } = state.facts;
  if (!state.window.key) return team === undefined ? "/steps shows all" : "/team shows the team";
  if (team !== undefined) return short ? "Ctrl+O team" : "Ctrl+O team · /steps all steps";
  return short ? "Ctrl+O steps" : "Ctrl+O all steps";
}

/** The same in a row that stays: the team has a row of its own above the input, and the key is the next message's soon. */
export function stepsKeyAfter(state: Pick<RunState, "window" | "facts">): string {
  return state.facts.team !== undefined && state.window.key
    ? "/steps all steps"
    : stepsKeyWords({ window: state.window, facts: {} });
}

/** A time without its seconds: `3m`, `13h 42m`. */
export function wholeMinutes(ms: number): string {
  return longTime(ms).replace(/ \d\ds$/u, "");
}
