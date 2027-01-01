/**
 * What the chat shows of the agent's work while the steps are closed: a few rows above the input that are rewritten in
 * place (run-block.ts), and one or two rows that stay when the work is done (run-closing.ts). This file takes the events,
 * counts, and decides what is printed; it knows no React.
 *
 * A *run* begins with a message of the person and ends when the work is really over: `/continue`, a message sent with
 * Ctrl+S and the rounds of `/goal` belong to the same run. A step only changes numbers here and one kept row
 * (step-source.ts), so step 1,000,000 costs what step 5 costs and nothing about single steps is printed.
 */
import { withShortKeys } from "../typed-keys.js";
import { commandWords, type CommandWords, wordsOfFailure } from "./command-words.js";
import { exitCodeOnCard, isPendingToolState } from "./tool-result-status.js";
import { ownStopInNotice } from "./context-recovery-notice.js";
import { DEFAULT_MOTION_LEVEL, motionIntervalMs } from "./motion.js";
import { screenNotice } from "./plain-screen.js";
import { CARD_AFTER_MS, createRunBlock, pausedWords, SIDE_AFTER_MS, type BlockRow } from "./run-block.js";
import { closingRows, lateOwnStop, NAMED_FILES, timeRow, workFacts, type RunEnd } from "./run-closing.js";
import { saysSomething, type WorkFacts } from "./work-flow.js";
import { isSameAnswer } from "../refused-answer.js";
import { Beside } from "./run-beside.js";
import { amountIn } from "./command-amount.js";
import { foldDone, noteDone, noteSaid } from "./run-reached.js";
import { splitOutputTruncationNotice } from "../../output-truncation.js";
import { isFailedMessage, whereRowGoes } from "./run-rows.js";
import {
  FIRST_TIME_ROW_MS,
  LONG_TEXTS_IN_A_RUN,
  NAMES_KEPT,
  NOTHING_WRITTEN,
  elapsed,
  isLongText,
  newRun,
  type DoneStep,
  type ModelActivity,
  type Run,
  type RunFacts,
  type RunState,
  type RunWindow,
} from "./run-state.js";
import { changedInMessage, ChatFiles } from "./file-changes.js";
import {
  createKeptSteps,
  type KeptRows,
  readPrinted,
  type StepPlace,
  withKeptRows,
  workOf,
} from "./kept-steps.js";
import { finishedRow, runningRow, stepCard } from "./step-record.js";
import { besideStillOpen, noteProof, testedWords } from "./run-tested.js";
import { stepName } from "./step-names.js";
import { moreOfIt } from "./whole-output.js";
import { createStepMemory, type StepRow, type StepSource } from "./step-source.js";
import {
  commandLine,
  count,
  fit,
  isFileWork,
  isOwnStep,
  isTeamStep,
  oneLine,
  onlyLooks,
  plainOutput,
  plainSentences,
  readSavedOutput,
  runsAgents,
  stepAbout,
  stepKind,
  writtenCall,
} from "./step-words.js";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import { opensNoTurn } from "../begins-with-file.js";
import type { TuiMessage, TuiTool, TuiToolWriting } from "./types.js";
import type { ModelSigns } from "../held-request.js";

export interface RunView {
  readonly rows: readonly BlockRow[];
  /** The answer that is being written is drawn above the rows. */
  readonly showsText: boolean;
}

export interface RunTallyOptions {
  readonly now?: () => number;
  readonly model?: () => ModelActivity | undefined;
  /** The model by the name that the screen has for it: "Waiting for Opus 5.6". */
  readonly modelName?: () => string | undefined;
  /** What has come of the request to the model that runs now (held-request.ts). */
  readonly signs?: () => ModelSigns | undefined;
  /** Rows that come with the time, not with an event. */
  readonly print?: (rows: readonly TuiMessage[]) => void;
  /** A line to say once, above the first closing row. */
  readonly firstClosing?: () => string | undefined;
  /** How the message left these files, when they are as they were before (undo-plan.ts). */
  readonly leftAs?: (files: readonly string[]) => string | undefined;
  /** How many agents began in this time (work-flow.ts). */
  readonly agentsIn?: (since: number, until: number) => number;
  readonly readOutput?: (file: string) => string | undefined;
  /** The engine runs elsewhere: it does not say which of its texts is the last one before the work is over. */
  readonly remote?: boolean;
  /** Where the open chat keeps its steps for another day; undefined when nothing is kept. */
  readonly place?: StepPlace;
}

/** The events come in here; what a method gives back is to be printed in the chat. */
export interface RunTally {
  readonly subscribe: (listener: () => void) => () => void;
  /** The same object until something on the screen changes. */
  readonly getSnapshot: () => RunView;
  readonly showsText: () => boolean;
  /** What the model does now, for the line that `/verbose` has in place of the running rows. */
  readonly aboutModel: (room?: number) => string | undefined;
  /** It has begun, and nothing of its answer has come: that line does not call the silence a fault then. */
  readonly awaitsFirstWord: () => boolean;
  /** That text is finished: a second look judges it, and nothing is added to it. */
  readonly isWhole: () => boolean;
  /** So far this text is the refused answer that stands right above it. */
  readonly isRepeat: (text: string) => boolean;
  /** This text is finished and stands in the running rows now: no message comes for it. */
  readonly isInRows: (text: string) => boolean;
  readonly steps: StepSource;
  readonly fitTo: (window: RunWindow) => void;
  readonly facts: (facts: RunFacts) => void;
  /** `/verbose`: everything is counted and kept, but the chat prints the steps as rows itself. */
  readonly setOpen: (open: boolean) => void;

  /** The person sent a line, a message or a command: its answer has room, however much was printed before. */
  readonly typed: () => void;
  /** The person pressed Enter on this line. Gives the closing row of a run that was paused or stopped. */
  readonly asked: (line: string) => readonly TuiMessage[];
  readonly status: (patch: {
    readonly busy?: boolean;
    readonly statusLabel?: string;
    readonly managed?: unknown;
  }) => readonly TuiMessage[];
  /** True when the row belongs into the chat all the same (`/diff`). */
  readonly step: (tool: TuiTool) => boolean;
  /** The newest lines that the command of a running step has printed. */
  readonly printing: (id: string, lines: readonly string[]) => void;
  readonly delta: (text: string) => void;
  /** The model writes a call; undefined when it begins its answer anew. */
  readonly writing: (writing: TuiToolWriting | undefined) => void;
  /** A row of the engine. `written` is the text that was still being written. */
  readonly message: (row: TuiMessage, written?: string) => readonly TuiMessage[];
  /** A row of the app itself: may it be printed? */
  readonly own: (text: string) => boolean;
  readonly streamEnd: (written: string) => readonly TuiMessage[];
  /** A second look at the finished answer begins, or has ended. */
  readonly checking: (isOpen: boolean) => void;
  readonly approval: (id: string, byAgent: boolean) => readonly TuiMessage[];
  readonly approvalDone: (id: string) => void;
  /** Esc: said at the key, before the engine answers. */
  readonly stopping: () => void;
  /** The program ends. */
  readonly leave: () => readonly TuiMessage[];
  /** `goesOn`: the same chat is drawn anew. */
  readonly clear: (goesOn?: boolean) => void;
  readonly dispose: () => void;

  /**
   * A chat was opened again, or this one is drawn anew: its steps come back from the disk, and the rows about its work
   * stand above the answers again.
   */
  readonly reopened: (messages: readonly TuiMessage[]) => readonly TuiMessage[];
  /** A line that stays below the last answer when the chat is opened again: a server was stopped. */
  readonly stays: (text: string) => void;
  /** What the steps of this chat did with its files. */
  readonly files: ChatFiles;
  /** Files changed in this chat by Omega's own edits; without those of a team when `mainOnly`. */
  readonly touched: (mainOnly: boolean) => readonly string[];
  /** The number of the run that goes on or rests, once it has done something; undefined when there is none, or the chat prints its steps itself. */
  readonly workNow: () => number | undefined;
  /** What that run has done up to now. */
  readonly factsNow: () => WorkFacts | undefined;
  /** It waits for the person: nothing works. */
  readonly isResting: () => boolean;
  /** The steps of one run that are kept, and what was said between them, oldest first. */
  readonly stepsOf: (run: number) => readonly StepRow[];
  /** The rows of a chat with the kept steps in their places, for the reader of the whole chat. */
  readonly withSteps: (messages: readonly TuiMessage[]) => readonly TuiMessage[];
}

/** The id of an answer that a second look refused begins so. */
const REFUSED_ANSWER = "refused-answer-";
/** Rows about money and access that a run prints; other rows that it prints; other rows while nothing runs. */
const ACCOUNT_ROWS_IN_A_RUN = 10;
const OTHER_ROWS_IN_A_RUN = 5;
const OTHER_ROWS_AT_REST = 20;
/** Rows about a newer version of a file that was written over: so many files by name in a run. */
const REPLACED_ROWS_IN_A_RUN = 3;
/** Commands whose failures in a row are counted. */
const COMMANDS_COMPARED = 200;
/** Commands and changes that were cut off and that are remembered by name. */
const CUT_OFF_KEPT = 1_000;
/** The rows follow the work this often at most, and the clock when nothing else changes. */
const REDRAW_MS = 400;
const CLOCK_MS = 1_000;
/** With `/access on`, for both. */
const CALM_MS = 10_000;
/** Busy, but not with a message: a command, the start, folding the chat. */
const SIDE_WORK = /^(?:running \/|shell: |starting$|setup complete$|compacting\b)/iu;
/** Lines of the person's own `! command` that stay, and those at the beginning and the end of a longer one. */
const SHELL_LINES = 10;
const SHELL_ENDS = 5;

export function createRunTally(options: RunTallyOptions = {}): RunTally {
  const now = options.now ?? Date.now;
  const readOutput = (file: string): string | undefined => {
    const text = (options.readOutput ?? readSavedOutput)(file);
    return text === undefined ? undefined : plainOutput(text);
  };
  const memory = createStepMemory(readOutput, undefined, readPrinted);
  const kept = createKeptSteps(
    options.place ?? (() => undefined),
    () => memory.isOlder?.() === true,
  );
  /** The last message and its answer, for a line that comes after them. */
  let last = { run: 0, asked: "", answer: "" };
  /** Messages of the person in this chat, for an engine that does not number them. */
  let sent = 0;
  const newest = (text: string): { readonly number: number; readonly text: string } =>
    options.place?.()?.newestMessage?.() ?? { number: sent, text };
  const s: RunState = {
    run: undefined,
    running: new Map(),
    approvals: new Map(),
    side: undefined,
    busy: false,
    label: "",
    answered: false,
    written: NOTHING_WRITTEN,
    call: undefined,
    quietSince: 0,
    heardAt: 0,
    repliedAt: 0,
    facts: {},
    window: { columns: 80, rows: 24, calm: false, key: true },
    open: false,
  };
  const block = createRunBlock(s, now, () => options.model?.(), () => options.modelName?.(), () => options.signs?.(), () => !remote);

  let runs = 0;
  let printedRows = 0;
  /** What the next run is about. */
  let asked = "";
  /** The person typed a command that may start new work (`/goal run …`): a run at rest then ends. */
  let newWork = false;
  let remote = options.remote === true;
  /** The closing row of the last run said that Omega stopped by itself. */
  let ownStopSaid = false;
  /** Rows of all other kinds since the person last pressed Enter: those of the engine, those of the app itself. */
  const otherRows = { engine: 0, app: 0 };
  /** Changed files of the whole chat; true: by the agent of this chat, false: only by a team. */
  const touched = new Map<string, boolean>();
  const files = new ChatFiles();

  // ── drawing ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  const listeners = new Set<() => void>();
  let view: RunView = { rows: [], showsText: true };
  let clock: ReturnType<typeof setInterval> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drawnAt = 0;

  const every = (ms: number): number =>
    s.window.calm
      ? CALM_MS
      : (motionIntervalMs(s.window.motion ?? DEFAULT_MOTION_LEVEL, ms, true) ?? ms);
  const redraw = (): void => {
    clearTimeout(timer);
    timer = undefined;
    drawnAt = now();
    const next: RunView = { rows: block.rows(), showsText: block.showsText() };
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    for (const listener of listeners) listener();
  };
  /** Something changed: draw it soon, but not at every step. */
  const changed = (): void => {
    if (timer !== undefined) return;
    timer = setTimeout(redraw, Math.max(0, every(REDRAW_MS) - (now() - drawnAt)));
    timer.unref?.();
  };
  /** A command that is not over at once opens its card, or gets its row: that moment has no event of its own. */
  let cardTimer: ReturnType<typeof setTimeout> | undefined;
  const drawAfter = (ms: number): void => {
    if (s.window.calm || cardTimer !== undefined) return;
    cardTimer = setTimeout(() => {
      cardTimer = undefined;
      if (s.running.size > 0 || s.side !== undefined) changed();
    }, ms + 20);
    cardTimer.unref?.();
  };
  /** A new situation (a question, a stop, the end) never waits for its turn. */
  const changedNow = (): void => {
    const ticks = s.busy || s.run?.phase === "working" || s.approvals.size > 0;
    if (!ticks) {
      clearInterval(clock);
      clock = undefined;
    } else if (clock === undefined) {
      clock = setInterval(tick, every(CLOCK_MS));
      clock.unref?.();
    }
    redraw();
  };
  const tick = (): void => {
    printTimeRow();
    redraw();
  };
  /** After 10, 20, 40, 80 … minutes one row is printed: what was done until then, and the agent's newest sentence. */
  const printTimeRow = (): void => {
    const { run } = s;
    if (s.open || run === undefined || run.phase !== "working") return;
    const spent = elapsed(run, now());
    if (spent < run.timeRowAt) return;
    const first = run.timeRowAt === FIRST_TIME_ROW_MS;
    while (run.timeRowAt <= spent) run.timeRowAt *= 2;
    if (run.steps > 0)
      options.print?.([systemRow(first ? "run-first-time" : "run-time", timeRow(s, run, now()))]);
    run.timeRowSaidAt = now();
  };

  // ── the run ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Agents and helpers change files beside the steps that are counted here. */
  const noteOthersAtWork = (): void => {
    if (s.run?.unseen === 0 && (s.facts.team !== undefined || (s.facts.helpers ?? 0) > 0))
      s.run.unseen = 1;
  };
  const begin = (): Run => {
    s.run = newRun((runs += 1), asked, now());
    s.run.usedBefore = s.facts.used;
    noteOthersAtWork();
    asked = "";
    newWork = false;
    s.answered = false;
    s.side = undefined;
    s.quietSince = s.heardAt = now();
    s.changedLast = false;
    ownStopSaid = false;
    block.forget();
    return s.run;
  };
  const current = (): Run => s.run ?? begin();
  const rest = (phase: "paused" | "stopped"): void => {
    s.call = undefined;
    if (s.run === undefined) return;
    s.run.phase = phase;
    s.run.restSince ??= now();
    s.running.clear();
  };
  const goOn = (): void => {
    const { run } = s;
    if (run === undefined || run.phase === "working") return;
    run.restMs += now() - (run.restSince ?? now());
    run.restSince = undefined;
    run.phase = "working";
    run.cut = undefined;
    run.answerUnchecked = false;
    // "I stopped at the limit" is no longer true once it goes on.
    run.said = undefined;
    s.quietSince = now();
    block.forget();
  };
  /** Work that goes on, or new work: then a run at rest gets its closing row. */
  const goOnOrStart = (): readonly TuiMessage[] => {
    const about = asked;
    const closing =
      s.run !== undefined && s.run.phase !== "working" && newWork ? finish("stopped") : [];
    asked = about;
    if (s.run === undefined) begin();
    else goOn();
    return closing;
  };
  const unprintedWords = (run: Run): readonly TuiMessage[] => {
    const text = run.unprinted;
    run.unprinted = undefined;
    return text === undefined || s.open ? [] : [answerRow(text)];
  };
  const agentsOf = (run: Run): number => options.agentsIn?.(run.startedAt, now()) ?? 0;
  const withoutProof = ({ proof: _, ...work }: WorkFacts): WorkFacts => work;
  /** To say whether files are as they were before, all of them are read: two who want to know it ask once. */
  const askedOnce = (ask: RunTallyOptions["leftAs"]): RunTallyOptions["leftAs"] => {
    const known = new Map<string, string | undefined>();
    return ask === undefined
      ? undefined
      : (names) => {
          const key = names.join("\n");
          if (!known.has(key)) known.set(key, ask(names));
          return known.get(key);
        };
  };
  let testsFailSaid = false;
  const beside = new Beside();
  /** The work is over: the rows that stay, in front of the answer. */
  const finish = (how: RunEnd, answer = "", stillOpen = false): readonly TuiMessage[] => {
    const { run } = s;
    if (run === undefined) return [];
    const out: TuiMessage[] = [];
    // Without an answer the last words of the agent stand in its place. Beside a short answer only a long text does.
    if (answer.trim() !== "" && (isLong(answer) || !isLong(run.unprinted ?? ""))) leaveInList(run);
    ownStopSaid = how === "done" && run.ownStop !== undefined;
    const isUnfinished = how === "done" && run.notFinished !== undefined;
    files.last =
      how === "done" && run.steps > run.ownSteps
        ? { names: [...run.files.changed.all, ...run.files.moved.all], since: run.startedAt }
        : undefined;
    s.changedLast = files.last !== undefined && files.last.names.length > 0;
    const hasSteps = run.steps > run.ownSteps;
    // A stop leaves a row also when nothing had been done yet: else the answer ends in the middle and nobody says why.
    if (how === "stopped" && !hasSteps && !ownStopSaid && run.phase === "stopped" && !s.open)
      out.push(systemRow("run-stopped", closingRows(s, run, how, now())));
    if ((hasSteps || ownStopSaid) && !s.open && !isUnfinished) {
      const once = options.firstClosing?.();
      if (once !== undefined) out.push(systemRow("run-once", once));
      const changed = how === "done" && run.files.isOnlyChanged ? changedInMessage(files, run.id, NAMED_FILES, memory.output) : undefined;
      // Files that others changed for the message are known by name only.
      const changes = changed?.length === run.files.size ? changed : undefined;
      const stopped = beside.words(run, answer);
      const leftAs = askedOnce(options.leftAs);
      const text = closingRows(s, run, how, now(), stopped, leftAs, changes);
      const work = workFacts(s, run, now(), { how, text, beside: stopped, leftAs, changes }, agentsOf(run));
      // Where the answer says all there is to say the row has no sentence, but its card still opens to the steps.
      const isShown = text !== "" || saysSomething(work);
      const made = files.take(run.files);
      const shown = run.files.shown();
      testsFailSaid = how === "done" && testedWords(run)?.failed === true;
      const below = stillOpen ? besideStillOpen(text) : text;
      const message = newest(run.text);
      kept.rows(
        {
          run: run.id,
          at: now(),
          message: message.number,
          rows: !isShown
            ? []
            : [
                {
                  text: below,
                  ...(shown.length === 0 ? {} : { files: shown }),
                  work: stillOpen ? withoutProof(work) : work,
                },
              ],
          ...(made.length === 0 ? {} : { made }),
        },
        message.text,
        answer,
      );
      if (isShown)
        out.push({
          id: `run-closed-${run.id}`,
          role: "system",
          text,
          work,
          ...(shown.length === 0 ? {} : { files: shown }),
          ...(changes === undefined ? {} : { changes: { files: changes, most: s.window.rows >= 40 ? 12 : 6 } }),
        });
    }
    out.push(...unprintedWords(run));
    // Below the answer, also while the list of the steps is open: whoever reads the answer has to know it.
    if (isUnfinished) {
      const files = run.files.shown();
      const said = closingRows(s, run, how, now());
      const work = workFacts(s, run, now(), { how, text: said }, agentsOf(run));
      const row: TuiMessage = {
        id: `run-closed-${run.id}`,
        role: "system",
        text: said,
        work,
        ...(files.length === 0 ? {} : { files }),
      };
      if (answer.trim() === "") out.push(row);
      else {
        // The steps stand above the answer as always, and only the warning is read after it.
        if (hasSteps && !s.open) {
          const { lead: _, notes: __, ...done } = work;
          out.push({ id: row.id, role: "system", text: "", work: done });
        }
        const { work: _work, ...warning } = row;
        run.after.unshift({ ...warning, id: `run-unfinished-${run.id}` });
      }
    }
    last = { run: run.id, asked: run.text, answer };
    s.run = undefined;
    asked = "";
    s.answered = s.busy;
    s.running.clear();
    s.written = NOTHING_WRITTEN;
    s.call = undefined;
    changedNow();
    return out;
  };
  /** More texts may follow: only when the work is over it is known which one was the answer. */
  const moreMayFollow = (run: Run): boolean => run.goal || remote;
  const hold = (run: Run, answer: TuiMessage): readonly TuiMessage[] => {
    const rows = between(answer);
    run.heldAnswer = rows.length === 0 ? answer : undefined;
    return rows;
  };
  /** A long text that nobody saw, and that is not the last one either, stands only in the list. */
  const leaveInList = (run: Run): void => {
    run.unprinted = undefined;
  };
  /**
   * The text that ends a go which is paused or stopped. No answer follows it, and it may ask something, so it stands in
   * the chat whole, whatever its length. The same words again after `/continue` stand right above already.
   */
  const lastWords = (run: Run, row: TuiMessage): readonly TuiMessage[] => {
    said(run, row.text, true);
    leaveInList(run);
    if (run.printed === row.text) return [];
    run.printed = row.text;
    return [row];
  };
  /** The answer that a second look refused, as it stands on the screen: only there one line can speak of it. */
  let refusedOnScreen: string | undefined;
  /** The newest text that went into the running rows, until the next one is written. */
  let inRows = "";
  const orItStays = (row: TuiMessage): readonly TuiMessage[] => {
    if (isSameAnswer(row.text, refusedOnScreen)) return [];
    // The same words once more, only that this one was cut for good.
    const cut = splitOutputTruncationNotice(row.text);
    if (cut !== undefined && isSameAnswer(cut.text, refusedOnScreen))
      return [systemRow("same-answer", cut.notice)];
    return [row];
  };
  const answered = (row: TuiMessage): readonly TuiMessage[] => {
    const { run } = s;
    if (run !== undefined && row.ownStop !== undefined) run.ownStop = row.ownStop;
    if (run !== undefined && run.phase !== "working") return lastWords(run, row);
    // A second look sent it back: the answer stands there, and the work on the same message goes on.
    if (run !== undefined && row.id.startsWith(REFUSED_ANSWER)) {
      leaveInList(run);
      run.printed = row.text;
      foldDone(run);
      s.quietSince = now();
      changedNow();
      return orItStays(row);
    }
    return run !== undefined && moreMayFollow(run)
      ? hold(run, row)
      : [
          ...finish("done", row.text, row.stillOpen === true),
          ...orItStays(row),
          ...(run?.after ?? []),
        ];
  };
  const finishWithHeldAnswer = (): readonly TuiMessage[] => {
    const answer = s.run?.heldAnswer;
    if (s.run === undefined || answer === undefined) return finish("done");
    const { after } = s.run;
    s.run.unprinted = undefined;
    return [...finish("done", answer.text, answer.stillOpen === true), answer, ...after];
  };

  // ── rows of the chat ────────────────────────────────────────────────────────────────────────────────────────────────
  const nextId = (name: string): string => `${name}-${(printedRows += 1)}`;
  const systemRow = (name: string, text: string): TuiMessage => ({
    id: nextId(name),
    role: "system",
    text,
  });
  const answerRow = (text: string): TuiMessage => ({
    id: nextId("a-run"),
    role: "assistant",
    text,
  });
  /** With `/access on` what matters is printed once as an ordinary line, for a screen reader. */
  const spoken = (text: string): readonly TuiMessage[] =>
    s.window.calm ? [systemRow("run-now", text)] : [];

  /** A row of the list that is no step. */
  const list = (word: string, said: string, wholly: string, saved?: TuiMessage["leftOut"]): void => {
    const [text, whole] = [withShortKeys(said), withShortKeys(wholly)]; // as the chat shows them
    const what = fit(oneLine(text), 400);
    const row: StepRow = {
      seq: memory.nextSeq(),
      run: s.run?.id ?? runs,
      at: now(),
      word,
      what,
      state: "text",
      right: [],
      tail: [],
      ...(whole.trim() !== what ? { output: whole.trim() } : {}),
      ...(saved?.outputPath === undefined
        ? {}
        : { outputPath: saved.outputPath, facts: { lines: saved.all, end: [] } }),
    };
    memory.put(row);
    kept.step(row, memory.failed());
  };
  const note = (row: Pick<TuiMessage, "id" | "text">): void => {
    const text = screenNotice(row, false);
    // What the chat does not draw either: Ctrl+T shows it with `r`.
    if (text !== "") list("note", text, text);
  };
  /** A row that would have been printed stands only in the list. */
  const withheld = (row: Pick<TuiMessage, "id" | "text">): false => {
    note(row);
    return false;
  };
  const otherRow = (
    row: Pick<TuiMessage, "id" | "text">,
    from: keyof typeof otherRows = "engine",
  ): boolean => {
    otherRows[from] += 1;
    const most = s.run === undefined ? OTHER_ROWS_AT_REST : OTHER_ROWS_IN_A_RUN;
    return otherRows[from] <= most || withheld(row);
  };
  const accountRow = (row: TuiMessage): boolean => {
    const { run } = s;
    if (run === undefined) return true;
    if (run.accountRows.has(row.text)) return false;
    if (run.accountRows.size < ACCOUNT_ROWS_IN_A_RUN) {
      run.accountRows.add(row.text);
      return true;
    }
    run.accountExtra = oneLine(screenNotice(row, false));
    return withheld(row);
  };
  const secretRow = (row: TuiMessage): boolean => {
    if (s.run?.secretSaid === true) return withheld(row);
    if (s.run !== undefined) s.run.secretSaid = true;
    return true;
  };
  /** A doubt about the work is for the time when the work is finished. */
  const checkedRow = (row: TuiMessage): readonly TuiMessage[] => {
    const text = row.id.startsWith("completion-file-check-")
      ? row.text
          .split("\n")
          .filter((line) => line.startsWith("File check failed"))
          .join("\n")
      : // The row that stays says it already, with the numbers.
        row.text.replace(testsFailSaid ? /^⚠ The last test run failed: .*(?:\n|$)/mu : "", "");
    const shown = { ...row, text };
    if (text === "") {
      note(row);
      return [];
    }
    if (s.run !== undefined) note(shown);
    return s.run === undefined && otherRow(shown) ? [shown] : [];
  };
  /** The answer names steps that are open: said below it, once, without the name of a setting. */
  const afterRow = (row: TuiMessage): readonly TuiMessage[] => {
    const shown = {
      ...row,
      text: "The answer names steps that are still open. Write continue, and Omega goes on with them.",
    };
    if (s.run === undefined) return otherRow(shown) ? [shown] : [];
    if (s.run.after.length === 0) s.run.after.push(shown);
    return [];
  };
  /** Omega wrote over a version it had not read: somebody's work may be gone. Each file once, the first ones by name. */
  const replacedRow = (row: TuiMessage): readonly TuiMessage[] => {
    const { run } = s;
    const key = s.window.key ? "Ctrl+O" : "/steps";
    const words = row.text
      .replace("for example in another chat", "for example by you or in another chat")
      // The card with the removed lines is the step in the list.
      .replace(
        / The lines it removed are on its card.*$/su,
        ` ${key} shows the lines it removed, in the step that wrote the file.`,
      );
    const shown = { ...row, text: `⚠ ${words}` };
    if (run === undefined) return otherRow(shown) ? [shown] : [];
    const before = run.replaced.size;
    run.replaced.add(/^(.+?) had changed since /su.exec(row.text)?.[1] ?? row.text);
    if (run.replaced.size > before && run.replacedSaid < REPLACED_ROWS_IN_A_RUN) {
      run.replacedSaid += 1;
      return [shown];
    }
    note(row);
    return [];
  };
  /** Omega ended the work by itself. The closing row says it; when that is printed already, a row of its own does. */
  const ownStopRow = (row: TuiMessage): readonly TuiMessage[] => {
    const why = ownStopInNotice(row.text);
    note(row);
    if (why === undefined || ownStopSaid) return [];
    if (s.run !== undefined) {
      s.run.ownStop = why;
      return [];
    }
    ownStopSaid = true;
    return [systemRow("run-closed-own-stop", lateOwnStop(s, why))];
  };
  /** `isInChat`: it is printed there, so the steps before it are over; else it stands above the steps that follow. */
  const said = (run: Run, whole: string, isInChat: boolean): void => {
    const text = whole.trim();
    const shown = plainSentences(text.slice(0, 2_000));
    if (shown !== "") run.said = { text: shown, at: now(), steps: run.steps };
    list("said", shown === "" ? text : shown, text);
    if (isInChat) foldDone(run);
    else noteSaid(run, shown, memory.nextSeq());
    s.quietSince = now();
    s.written = NOTHING_WRITTEN;
    // What was being written and the row that takes its place change in one picture.
    changedNow();
  };
  /** What the agent says between two steps. A long text stays in the chat, up to three of them. */
  const between = (row: TuiMessage): readonly TuiMessage[] => {
    const run = current();
    const isRemark = !isLong(row.text) || run.longTexts >= LONG_TEXTS_IN_A_RUN;
    said(run, row.text, !isRemark);
    leaveInList(run);
    if (s.open) return [];
    if (isRemark) {
      inRows = row.text;
      run.unprinted = row.text;
      return [];
    }
    run.longTexts += 1;
    run.printed = row.text;
    return [row];
  };
  /** Rows that the running rows or the closing row stand for. */
  const blockEvent = (row: TuiMessage): readonly TuiMessage[] => {
    if (row.id.startsWith("context-recovery-")) return ownStopRow(row);
    if (row.id.startsWith("tool-call-cap-")) {
      const run = current();
      run.stepLimit = Number(/\((\d+) call/u.exec(row.text)?.[1] ?? run.steps);
      rest("paused");
      changedNow();
      return spoken(`${pausedWords(run)}. /continue goes on where it was.`);
    }
    // The work ends here: its answer follows, and below that the one row that says so.
    if (row.id.startsWith("no-progress-")) {
      current().notFinished = row.text;
      return [];
    }
    if (row.id.startsWith("interrupt-")) {
      note(row);
      rest("stopped");
    } else if (row.id.startsWith("resume-")) goOn();
    changedNow();
    return [];
  };
  const goalRow = (row: TuiMessage): readonly TuiMessage[] | undefined => {
    if (row.id.startsWith("goal-start-")) {
      const closing = goOnOrStart();
      current().goal = true;
      changedNow();
      return [...closing, ...(otherRow(row) ? [row] : [])];
    }
    if (s.run?.goal !== true || !/^goal-(?:done|stop|esc|err)-/u.test(row.id)) return undefined;
    s.run.goal = false;
    return s.run.phase === "working" ? [...finishWithHeldAnswer(), row] : [row];
  };
  /** A row that takes the text which is being written off the screen takes it off the running rows too. */
  const message = (row: TuiMessage, written = ""): readonly TuiMessage[] => {
    const isSilent = row.text === "" && row.liveStream === "discard"; // only the text goes: there is nothing to place
    const rows = isSilent ? [] : placed(row, written);
    if (row.role === "assistant" && row.id.startsWith(REFUSED_ANSWER))
      refusedOnScreen = rows.includes(row) ? row.text : undefined;
    if ((row.liveStream ?? (row.role === "assistant" ? "discard" : "keep")) !== "keep") {
      s.written = NOTHING_WRITTEN;
      if (row.role !== "assistant") changedNow();
    }
    return rows;
  };
  const placed = (row: TuiMessage, written: string): readonly TuiMessage[] => {
    const goal = goalRow(row);
    if (goal !== undefined) return goal;
    if (row.id.startsWith("sh-")) return [shellRow(row)];
    switch (whereRowGoes(row)) {
      case "always":
        if (row.role === "assistant") return answered(row);
        // It stood still, and its last answer is empty: the same one row as below an answer, and nothing about a failure.
        if (s.run?.phase === "working" && isFailedMessage(row) && row.text.startsWith("✗ Not finished: ")) {
          s.run.notFinished = row.text.split("\n")[0]!.slice(2);
          const half = row.liveStream === "fold" && written.trim() !== "" ? [answerRow(written)] : [];
          return [...half, ...finish("done")];
        }
        return [
          ...(s.run?.phase === "working" && isFailedMessage(row)
            ? finish("fault", row.liveStream === "fold" ? written : "")
            : []),
          // The half-written answer that the person was reading stays above what went wrong.
          ...(row.liveStream === "fold" && written.trim() !== "" ? [answerRow(written)] : []),
          row,
        ];
      case "between":
        return between(row);
      case "account":
        return accountRow(row) ? [row] : [];
      case "secret":
        return secretRow(row) ? [row] : [];
      case "checked":
        return checkedRow(row);
      case "after":
        return afterRow(row);
      case "replaced":
        return replacedRow(row);
      case "note":
        note(row);
        return [];
      case "block":
        return blockEvent(row);
      case "other":
        return otherRow(row) ? [row] : [];
    }
  };
  /** The person's own `! command`: ten lines stay, of a longer output the first and the last five. */
  const shellRow = (row: TuiMessage): TuiMessage => {
    const lines = row.text.split("\n");
    const body = lines.flatMap((line, index) => (/^\s*│(?! ↳ )/u.test(line) ? [index] : []));
    const command = oneLine(/\$ (.*)$/u.exec(lines[0] ?? "")?.[1] ?? "");
    // It was stopped or refused: a sentence says so, and names it.
    if (command === "") {
      note(row);
      return row;
    }
    const { leftOut } = row;
    // The list shows this text when there is no file, or when it is gone.
    const notKept = leftOut === undefined ? "" : `${moreOfIt(leftOut.lines, leftOut.chars)}, not kept`;
    const printed = body.map((index, at) => at === leftOut?.top ? notKept : lines[index]!.replace(/^\s*│ ?/u, ""));
    list("you", `! ${command}`, printed.join("\n"), leftOut);
    if (s.open || (leftOut === undefined && body.length <= SHELL_LINES)) return row;
    // Of a very long output only the ends came, with a row between them that says so.
    const above = leftOut === undefined ? body : body.slice(0, leftOut.top);
    const below = leftOut === undefined ? body : body.slice(leftOut.top + 1);
    const top = above.slice(0, SHELL_ENDS);
    const end = below.slice(-SHELL_ENDS);
    const hidden =
      leftOut === undefined
        ? body.length - top.length - end.length
        : leftOut.lines + above.length - top.length + below.length - end.length;
    const opens = `${s.window.key ? "Ctrl+O" : "/steps"} opens all`;
    const how = leftOut !== undefined && leftOut.outputPath === undefined ? ", not kept" : ` · ${opens}`;
    return {
      ...row,
      text: [
        ...lines.slice(0, body[0]),
        ...top.map((index) => lines[index]!),
        `  │ ${moreOfIt(hidden, leftOut?.chars ?? 0)}${how}`,
        ...end.map((index) => lines[index]!),
        ...lines.slice(body.at(-1)! + 1),
      ].join("\n"),
    };
  };

  // ── steps ───────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Nothing goes on while the person is asked: since when. */
  let waitsSince: number | undefined;
  const step = (tool: TuiTool): boolean => {
    if (tool.name === "diff") return true;
    if (isPendingToolState(tool.state)) return false;
    s.call = undefined;
    const run = current();
    if (run.phase === "paused") goOn();
    const before = s.running.get(tool.id);
    if (tool.state === "running") {
      if (before === undefined) {
        block.thoughtEnds();
        s.running.set(tool.id, {
          row: startStep(run, tool),
          kind: stepKind(tool),
          command: wordsOf(tool),
          first: {
            ...(tool.whole !== undefined ? { whole: tool.whole } : {}),
            ...(tool.call !== undefined ? { call: tool.call } : {}),
          },
          own: isOwnStep(tool.name),
        });
        drawAfter(CARD_AFTER_MS);
      }
    } else {
      s.running.delete(tool.id);
      const started = before?.row ?? startStep(run, tool);
      const done = { ...tool, ...before?.first };
      const { row, kind, end, about } = finishedRow(done, started, {
        wasRunning: before !== undefined,
        drawn: s.open,
        now: now(),
        readOutput,
      });
      const failedBefore = memory.failed();
      memory.put(row);
      if (end.state === "ok") files.note(kind, row, end);
      const { call } = done;
      const words = before?.command ?? wordsOf({ ...done, detail: about });
      const command =
        words !== undefined && end.state === "failed"
          ? wordsOfFailure(words, commandLine(done), exitCodeOnCard(done) ?? 1)
          : words;
      const counted = { kind, about, command, call, end, elapsedMs: row.elapsedMs };
      // The event has only the beginning of a long output, and a test program says at the end how it went.
      const saved =
        command?.testsToo === true && tool.outputPath !== undefined
          ? readOutput(tool.outputPath)
          : undefined;
      const output = saved ?? tool.output ?? "";
      countStep(run, tool.name, counted, output, row.seq);
      if (kind === "open") countPage(run, end.state, pageOf(done.whole ?? about));
      beside.note(run, tool.name, counted, tool.raw);
      if (!isOwnStep(tool.name)) {
        // How its helpers ended says the row of the team: that one of them is not confirmed is no failure of the work.
        const isTold = runsAgents(tool.name) && s.facts.team?.ended !== undefined && end.state === "failed";
        const told = isTold ? { ...counted, end: { ...end, state: "ok" as const } } : counted;
        noteProof(run.proof, tool.name, told, output, /^exit 0\b/u.test(tool.summary ?? ""));
      }
      const verdict = run.done.find(({ seq }) => seq === row.seq)?.result.map(({ text }) => text).join("");
      if (kind === "run" && verdict !== undefined && /\btests? |^works now|^failed: /u.test(verdict)) row.verdict = verdict;
      kept.step(row, failedBefore, workOf(kind, end));
      s.quietSince = now();
    }
    changed();
    return false;
  };
  const wordsOf = (tool: TuiTool): CommandWords | undefined =>
    stepKind(tool) === "run" ? commandWords(tool.whole ?? stepAbout(tool)) : undefined;
  const startStep = (run: Run, tool: TuiTool): StepRow => {
    run.steps += 1;
    if (isOwnStep(tool.name)) run.ownSteps += 1;
    if (!onlyLooks(tool.name)) run.unseen += 1;
    if (isTeamStep(tool.name)) run.agentsAtWork = true;
    run.cut = undefined;
    run.ownStop = undefined;
    run.notFinished = undefined;
    const row = runningRow(tool, {
      seq: memory.nextSeq(),
      n: memory.nextNumber(),
      run: run.id,
      at: now(),
      drawn: s.open,
    });
    memory.put(row);
    return row;
  };
  const countStep = (run: Run, name: string, done: DoneStep, output: string, seq: number): void => {
    const { kind, about, end } = done;
    for (const file of isFileWriterTool(name) ? end.files : []) {
      if (touched.size < NAMES_KEPT || touched.has(file))
        touched.set(file, touched.get(file) === true || !isTeamStep(name));
    }
    if (end.state === "ok") {
      // What Omega looks up about itself is no call of a tool for the person, and its agents are counted as agents.
      if (kind !== "use" || !(isOwnStep(name) || runsAgents(name))) run.times[kind] += 1;
      if (kind === "read") run.read.add(about);
      const own = end.files.length > 0 ? end.files : [about];
      // Written once more as it was: nobody has to look at it.
      if (kind === "change" && end.unchanged !== true)
        for (const file of own)
          run.files.change(file, end.outside, end.created?.includes(file) === true);
      if (kind === "delete") for (const file of own) run.files.delete(file);
      if (kind === "move" && end.moved !== undefined) run.files.move(...end.moved);
      else if (kind === "move" || kind === "copy") run.files.change(end.moved?.[1] ?? about);
    }
    if (end.state === "unclear") run.times[kind] += 1;
    if (end.state === "failed") {
      run.failed += 1;
      if (kind === "run") run.failedCommands += 1;
    }
    // It did nothing, or its files are known.
    if (!onlyLooks(name) && (end.state === "notRun" || (isFileWork(kind) && end.state !== "cut")))
      run.unseen -= 1;
    if (isOwnStep(name)) return;
    // How a team ended stands in its own row.
    if (!isTeamStep(name) && !runsAgents(name)) {
      run.leftOpen.note(done);
      if (end.state === "failed") run.failedInWork += 1;
    }
    if (end.state === "notRun") {
      run.notRun += 1;
      run.lastNotRun = done;
      if (run.whyNotRunAll.size < 2) run.whyNotRunAll.add(end.result);
      if (end.tail[0] !== undefined) {
        run.whyNotRun = end.tail[0];
        run.lastRefused = done;
      }
    }
    if (run.named.length < 4) run.named.push(done);
    run.lastStep = done;
    const isWork = kind === "run" || isFileWork(kind);
    if (isWork) run.lastWork = done;
    if (isFileWork(kind) && end.state !== "notRun") run.lastChange = done;
    if (end.state === "ok") run.endedWell += 1;
    noteDone(run, name, done, output, seq);
    // That a team was stopped, and how far it had come, stands in a row of its own.
    if (end.state === "cut" && !runsAgents(name)) run.cut = { about: stepName(done), afterMs: done.elapsedMs ?? 0 };
    if (!onlyLooks(name) && end.state !== "notRun") noteCutOff(run, done);
    if (kind === "run" && end.state === "cut") run.lastCommand = done;
    if (kind === "run" && end.state !== "cut" && end.state !== "notRun")
      countCommand(run, done, end.state === "failed");
  };
  const countPage = (run: Run, state: DoneStep["end"]["state"], page: string): void => {
    if (state === "ok") run.notOpened.delete(page);
    if (state !== "notRun") return;
    run.notOpenedCalls += 1;
    run.notOpened.add(page);
  };
  /** Work that was cut off may be half done. That stays open until the same command or change runs again. */
  const noteCutOff = (run: Run, done: DoneStep): void => {
    if (done.call !== undefined) run.leftCutOff.delete(done.call);
    if (done.end.state !== "cut") return;
    run.cutOff += 1;
    // Of a call that nobody told from others it cannot be said later that it ran again.
    if (run.leftCutOff.size < CUT_OFF_KEPT)
      run.leftCutOff.set(done.call ?? `cut off ${count(run.cutOff)}`, done);
  };
  const countCommand = (run: Run, done: DoneStep, failed: boolean): void => {
    run.lastCommand = done;
    const call = done.call ?? done.about;
    const times = run.failedInARow.get(call) ?? 0;
    run.failedInARow.delete(call);
    if (!failed) return;
    run.times.run += 1;
    run.failedInARow.set(call, times + 1);
    if (run.failedInARow.size > COMMANDS_COMPARED)
      run.failedInARow.delete(run.failedInARow.keys().next().value!);
  };

  // ── the events ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const status: RunTally["status"] = (patch) => {
    if (patch.managed !== undefined) remote = true;
    s.label = patch.statusLabel ?? s.label;
    if (patch.busy === undefined || patch.busy === s.busy) {
      // A command such as `/plan` starts a message: from here on it is a run.
      if (
        !s.busy ||
        s.side === undefined ||
        patch.statusLabel === undefined ||
        SIDE_WORK.test(s.label)
      )
        return [];
      s.side = undefined;
      const closing = goOnOrStart();
      changedNow();
      return closing;
    }
    s.busy = patch.busy;
    s.answered = false;
    refusedOnScreen = undefined;
    let out: readonly TuiMessage[] = [];
    if (s.busy) {
      if (SIDE_WORK.test(s.label)) {
        s.side = { label: s.label, since: now() };
        drawAfter(SIDE_AFTER_MS);
      } else out = goOnOrStart();
    } else {
      s.side = undefined;
      out = cameToRest();
    }
    changedNow();
    return out;
  };
  const cameToRest = (): readonly TuiMessage[] => {
    const { run } = s;
    if (run === undefined || run.phase === "paused" || run.phase === "stopped") return [];
    if (s.label === "interrupted" || run.phase === "stopping") {
      rest("stopped");
      return s.window.calm
        ? [
            ...spoken(
              `Stopped by you.${run.answerUnchecked ? " The answer above was not checked." : ""} /continue goes on, or write what it should do instead.`,
            ),
            ...unprintedWords(run),
          ]
        : [];
    }
    if (run.goal) return [];
    return s.label === "failed" || s.label === "attachment failed"
      ? finish("fault")
      : finishWithHeldAnswer();
  };
  /** With `/verbose` the chat prints everything itself. */
  const unlessOpen =
    <Args extends readonly unknown[]>(event: (...args: Args) => readonly TuiMessage[]) =>
    (...args: Args): readonly TuiMessage[] => {
      const rows = event(...args);
      return s.open ? [] : rows;
    };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => view,
    showsText: block.showsText,
    aboutModel: block.aboutModel,
    awaitsFirstWord: block.awaitsFirstWord,
    isWhole: () => s.written.checkedSince !== undefined,
    isRepeat: (text) =>
      text.trim() !== "" && refusedOnScreen?.trim().startsWith(text.trim()) === true,
    isInRows: (text) => text.trim() !== "" && inRows.trim().startsWith(text.trim()),
    steps: memory,
    fitTo: (window) => {
      if (JSON.stringify(window) === JSON.stringify(s.window)) return;
      if (window.calm !== s.window.calm || window.motion !== s.window.motion) {
        clearInterval(clock);
        clock = undefined;
      }
      s.window = window;
      changedNow();
    },
    facts: (facts) => {
      const teamCameOrWent = (s.facts.team === undefined) !== (facts.team === undefined);
      const asks = facts.team?.asked !== undefined;
      const askedOrNot = (s.facts.team?.asked !== undefined) !== asks;
      s.facts = facts;
      noteOthersAtWork();
      if (teamCameOrWent || askedOrNot) changedNow();
      else changed();
    },
    setOpen: (open) => {
      s.open = open;
      redraw();
    },
    typed: () => {
      otherRows.engine = otherRows.app = 0;
    },
    asked: unlessOpen((line: string) => {
      otherRows.engine = otherRows.app = 0;
      const text = line.trim();
      if (text.startsWith("/") && !/^\/continue\b/u.test(text) && /\s/u.test(text)) {
        newWork = true;
        if (s.run?.phase !== "working") asked = text;
      }
      if (text === "" || opensNoTurn(text)) return [];
      const closing = s.run !== undefined && s.run.phase !== "working" ? finish("stopped") : [];
      asked = text;
      sent += 1;
      list("you", text, text);
      return closing;
    }),
    status: unlessOpen(status),
    step,
    printing: (id, lines) => {
      const running = s.running.get(id);
      if (running === undefined || lines.length === 0) return;
      running.printed = lines;
      running.printedAt = now();
      running.amount = amountIn(lines, running.amount);
      memory.printing(running.row, lines);
      changed();
    },
    delta: (text) => {
      if (text === "") return;
      if (s.run === undefined && s.busy && s.side === undefined) begin();
      const before = block.showsText();
      const { head, chars, lines } = s.written;
      inRows = "";
      if (chars === 0) block.thoughtEnds();
      s.written = {
        head: head.length < 600 ? (head + text).slice(0, 600) : head,
        chars: chars + text.length,
        lines: lines + text.split("\n").length - 1,
        // A word ends with the space behind it, whatever pieces it came in.
        words:
          (s.written.words ?? 0) + (`${s.written.last ?? ""}${text}`.match(/\S\s/gu)?.length ?? 0),
        last: text.slice(-1),
      };
      s.heardAt = now();
      // The text itself is drawn at once, so the row below it may not lag behind.
      if (block.showsText() !== before || chars === 0) redraw();
      else changed();
    },
    writing: (writing) => {
      if (writing === undefined) {
        if (s.call === undefined) return;
        s.call = undefined;
      } else {
        if (s.run === undefined && s.busy && s.side === undefined) begin();
        const { id, chars } = writing;
        const since = s.call?.id === id ? s.call.since : now();
        const { parts } = writing;
        s.call = { id, chars, since, what: writtenCall(writing.name, writing.file), ...(parts === undefined ? {} : { parts }) };
        s.heardAt = now();
      }
      changed();
    },
    message: unlessOpen(message),
    own: (text) => s.open || otherRow({ id: "app", text }, "app"),
    streamEnd: unlessOpen((text: string) => {
      if (text.trim() === "") return [];
      const row = answerRow(text);
      const seen = block.showsText();
      s.written = NOTHING_WRITTEN;
      const { run } = s;
      // Half a text, cut by Esc: what was on the screen stays there.
      return run === undefined || run.phase === "working" || run.phase === "paused" || seen
        ? answered(row)
        : between(row);
    }),
    checking: (isOpen) => {
      if (isOpen) s.written = { ...s.written, checkedSince: s.written.checkedSince ?? now() };
      // The word stays with the text until the text goes: nobody writes any more.
      else if (s.written.chars === 0) s.written = NOTHING_WRITTEN;
      changedNow();
    },
    approval: unlessOpen((id: string, byAgent: boolean) => {
      const first = s.approvals.size === 0;
      if (!s.approvals.has(id)) s.approvals.set(id, { at: now(), byAgent });
      // It is written: the time until the answer belongs to the person, not to the writing and not to the work.
      s.call = undefined;
      if (first && !byAgent && s.running.size === 0) waitsSince = now();
      changedNow();
      return first ? spoken("Waits for your answer.") : [];
    }),
    approvalDone: (id) => {
      if (!s.approvals.delete(id)) return;
      if (s.approvals.size === 0) {
        if (waitsSince !== undefined && s.run !== undefined)
          s.run.restMs += now() - Math.max(waitsSince, s.run.startedAt);
        waitsSince = undefined;
      }
      s.quietSince = s.repliedAt = now();
      changedNow();
    },
    stopping: () => {
      if (s.run?.phase !== "working") return;
      s.run.phase = "stopping";
      s.run.answerUnchecked = s.written.checkedSince !== undefined && s.written.chars > 0;
      changedNow();
    },
    leave: unlessOpen(() => (s.run === undefined || s.run.steps === 0 ? [] : finish("stopped"))),
    clear: (goesOn = false) => {
      s.run = undefined;
      s.running.clear();
      s.approvals.clear();
      waitsSince = undefined;
      s.written = NOTHING_WRITTEN;
      s.call = undefined;
      s.answered = false;
      s.changedLast = false;
      otherRows.engine = otherRows.app = 0;
      touched.clear();
      files.clear();
      memory.clear();
      if (goesOn) kept.flush();
      else kept.leave();
      last = { run: 0, asked: "", answer: "" };
      sent = 0;
      asked = "";
      newWork = false;
      changedNow();
    },
    reopened: (messages) => {
      const above = messages.filter(({ id }) => !id.startsWith("run-closed-"));
      // A chat whose only message was left without an answer has steps, too.
      if (!above.some(({ role, id }) => role === "assistant" || id.endsWith("-end")))
        return messages;
      const number =
        options.place?.()?.newestMessage?.()?.number ??
        above.reduce(
          (sum, row) => sum + (row.role === "user" ? 1 : (row.compactionSummary?.turns ?? 0)),
          0,
        );
      sent = number;
      const chat = kept.load(number) ?? { entries: [], isOlder: true };
      // What Omega said while it started comes after the steps from before.
      const early = memory.page(0, Number.MAX_SAFE_INTEGER, false);
      memory.clear();
      files.clear();
      const steps = chat.entries.filter((entry) => entry.kind === "step");
      const first = steps.find(({ row }) => row.n !== undefined);
      const lost = (first?.row.n ?? 1) - 1;
      memory.goOn(lost, first?.failed ?? 0, chat.isOlder);
      files.isWhole = !chat.isOlder && lost === 0;
      const numbers = new Map<number, number>();
      const numberOf = (run: number): number => {
        if (!numbers.has(run)) numbers.set(run, (runs += 1));
        return numbers.get(run)!;
      };
      const rows: KeptRows[] = [];
      for (const entry of chat.entries) {
        if (entry.kind === "rows") {
          files.takeAgain(entry.rows.made ?? []);
          rows.push({ ...entry.rows, run: numberOf(entry.rows.run) });
          continue;
        }
        const { drawn: _, n, ...kindOf } = entry.row;
        const row: StepRow = {
          ...kindOf,
          seq: memory.nextSeq(),
          run: numberOf(entry.row.run),
          ...(n === undefined ? {} : { n: memory.nextNumber() }),
        };
        memory.put(row);
        if (entry.work !== undefined) files.note(entry.work.kind, row, entry.work.end);
      }
      const newest = (wanted: TuiMessage["role"]): string =>
        above.filter(({ role }) => role === wanted).at(-1)?.text ?? "";
      for (const row of early) memory.put({ ...row, seq: memory.nextSeq() });
      last = {
        run: runs,
        asked: newest("user"),
        answer: newest("assistant"),
      };
      changedNow();
      return withKeptRows(above, number, rows);
    },
    stays: (text) => {
      const message = newest(last.asked);
      kept.rows(
        { run: last.run, at: now(), message: message.number, rows: [{ text }], isLine: true },
        message.text,
        last.answer,
      );
    },
    dispose: () => {
      kept.close();
      clearInterval(clock);
      clearTimeout(timer);
      clearTimeout(cardTimer);
      clock = timer = cardTimer = undefined;
      listeners.clear();
    },
    files,
    touched: (mainOnly) =>
      [...touched].filter(([, main]) => main || !mainOnly).map(([file]) => file),
    workNow: () => {
      const { run } = s;
      return run === undefined || s.open || (run.steps <= run.ownSteps && s.facts.team === undefined) ? undefined : run.id;
    },
    factsNow: () => (s.run === undefined ? undefined : workFacts(s, s.run, now())),
    isResting: () => s.run !== undefined && s.run.phase !== "working",
    stepsOf: (run) => memory.page(0, Number.MAX_SAFE_INTEGER, false).filter((row) => row.run === run),
    withSteps: (messages) => {
      const cards = new Map<number, TuiMessage[]>();
      for (const row of memory.page(0, Number.MAX_SAFE_INTEGER, false)) {
        // The reader takes a saved output from its file, as many of them as it has room for.
        const card =
          row.drawn === true
            ? undefined
            : stepCard(row, row.outputAt === undefined ? row.output : memory.output(row));
        if (card === undefined) continue;
        const ofRun = cards.get(row.run) ?? [];
        ofRun.push(card);
        cards.set(row.run, ofRun);
      }
      const placed = messages.flatMap((row) => {
        const id = Number(/^run-closed-(\d+)$/u.exec(row.id)?.[1] ?? -1);
        const own = cards.get(id) ?? [];
        cards.delete(id);
        return row.text === "" ? own : [...own, row];
      });
      return [...placed, ...[...cards.values()].flat()];
    },
  };
}

function isLong(text: string): boolean {
  const body = text.trim();
  return isLongText(body.length, body.split("\n").length);
}

/** The address without the place in the page: `/guide#start` is the page `/guide`. */
function pageOf(address: string): string {
  if (!URL.canParse(address)) return address;
  const url = new URL(address);
  url.hash = "";
  return url.href;
}
