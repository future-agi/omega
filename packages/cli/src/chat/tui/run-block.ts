/**
 * The rows above the input while Omega works. From the top: its name, the part of its plan, the older steps in one row, the newest ones
 * with what it said before them, the command that runs as a card, one empty row, then the live row and below it one row that is always
 * kept free, for the newest thought or for what the person can do.
 *
 *     Omega
 *     6 earlier steps: read checkout.js and mail.js, searched, changed 2 files
 *     The mail goes out after the answer now. I check it.
 *     Ran      npm test                14 tests pass, 3rd try      5s
 *
 *     Running  npx playwright test     26 of 60 tests  ━━━━───    12s
 *              ✓ pays with a card
 *
 *   ◆ Running npx playwright test · 1m 34s · Esc stops
 *
 *
 * Every {@link BlockRow} is one row of the window. While a run goes on they never get fewer: what a card leaves stays empty until new
 * rows fill it, so the message box does not move.
 */
import type { Word, Wording } from "./components/surface/Words.js";
import { commandWords } from "./command-words.js";
import {
  LONG_TEXTS_IN_A_RUN,
  elapsed,
  isLongText,
  rowWidth,
  wholeMinutes,
  type DoneStep,
  type ModelActivity,
  type PlannedStep,
  type Run,
  type RunState,
  type RunningStep,
  type TeamInRun,
  type WrittenCall,
} from "./run-state.js";
import { freeSearchWaitsSince, WHY_SEARCH_WAITS } from "../free-search-notice.js";
import { isLowWindow, pageColumns, withoutMark } from "./page.js";
import { memberRoom } from "./team-now.js";
import { quoted } from "../plain-tool-card.js";
import { listOf, nameNow, noteThought, triesBefore, tryWords, type Done } from "./run-reached.js";
import { commandAtStart, whyFailed } from "./run-tested.js";
import { LONGEST_PAUSE_MS, type ModelSigns } from "../held-request.js";
import { ownStepWords, PLANNING } from "./own-step-words.js";
import { stepName, stepPhrase } from "./step-names.js";
import { hasOwnTime } from "./elapsed-words.js";
import { lastLineOf, silentWords } from "./live-activity-tracker.js";
import { oldestToolWait } from "../tool-wait.js";
import { namingWords, ONE_FOR_EACH } from "./parts-named.js";
import {
  capital,
  cells,
  count,
  fit,
  fitSentences,
  longTime,
  oneLine,
  plainSentences,
  A_COMMAND,
  NEXT_STEP,
  plural,
  runsAgents,
  shortNames,
} from "./step-words.js";

/** A step in the columns of the look. */
export interface StepCells {
  readonly kind: string;
  readonly thing: Wording;
  readonly result?: Wording;
  readonly time?: string;
  /** How much of it is done, from 0 to 1, when the command says so itself. */
  readonly share?: number;
}

/** What a row is drawn as. `room` is an empty row of the page, `air` one of a card. The live row has none. */
export type RowLook =
  | "name"
  | "plan"
  | "earlier"
  | "said"
  | "step"
  | "team"
  | "now"
  | "failed"
  | "output"
  | "air"
  | "room"
  | "below"
  | "hint";

/** One of the running rows. `text` says all of it in one line, fitted to the window. */
export interface BlockRow {
  /** The live row: what happens now. */
  readonly first: boolean;
  /** `●` what happens now, `✗` what failed right before a question. */
  readonly mark: "●" | "✗" | "";
  readonly text: string;
  readonly look?: RowLook;
  readonly step?: StepCells;
  /** `text` with its colours. */
  readonly words?: Wording;
  /** Omega needs the person, or it seems to be stuck. */
  readonly warn: boolean;
  /** The words that are being written: nobody knows yet whether they are the answer. */
  readonly isWritten?: true;
  /** It says how many helpers are at work. */
  readonly team?: boolean;
  /** What a command printed. */
  readonly quoted?: true;
  /** It stands on the surface of the card, with the rows next to it that do too. */
  readonly onCard?: true;
  /** The last part of `text`: how long it takes, and the key that stops it. */
  readonly end?: string;
  /** Nothing is at work: no sign stands in front. */
  readonly rests?: true;
  /** Nothing has come for a while: the light on the words stands still. */
  readonly isQuiet?: true;
}

/** What happens now stays this long at least, so that it can be read. */
const LIVE_MS = 1_000;
/** A command that runs this long is opened as a card; one that is over before is only a row, and nothing makes room for it. */
export const CARD_AFTER_MS = 1_000;
/** A step that runs this long takes the live row at once. */
const STEP_COUNTS_MS = 300;
/** A command of the person, or the start: no row for what is over at once. */
export const SIDE_AFTER_MS = 400;
/** The first searches of a row are answered within this time: then nothing has to be explained. */
const SEARCH_WAITS_MS = 3_000;
/** The newest thought stays this long, and one that took this long leaves a row. */
const THOUGHT_MS = 4_000;
const LONG_THOUGHT_MS = 5_000;
/** Omega's own work before or behind a command is named after this time. */
const OWN_WORK_MS = 2_000;
/** The last line of a command stands in the live row only with this much room. */
const LEAST_LAST_LINE = 12;
/** The columns of `  12m 05s` in the line of `/verbose`. */
const TIME_BESIDE = 9;
const CHECKING = "Checking the answer";
/** Nothing below the live row for three minutes; then one quiet sentence. */
const LONG_THOUGHT_ADVICE_MS = 180_000;
/** A step of Omega's own that runs this long is named. */
const OWN_STEP_COUNTS_MS = 1_000;
/** A command that failed this often without a success in between. */
const STUCK_AFTER = 3;
/** With less room than this for what happens now, the time goes. */
const LEAST_WORDS = 20;
const STOPS = " · Esc stops";
/** From this height on one row below the live row is kept free, and from this one the steps stand above it. */
const BELOW_FROM_ROWS = 18;
const STEPS_FROM_ROWS = 16;
/** From this height on empty rows stand between what was said and the steps before it. */
const TALL_ROWS = 40;
const WIDE_COLUMNS = 100;
/** Several commands at once: so many are named. */
const NAMED_COMMANDS = 5;
/** The tasks of a plan that have a row each, in a high window. */
const PLAN_ROWS = 8;
const PLAN_SIGNS: Readonly<Record<PlannedStep["state"], string>> = {
  done: "✓",
  running: "●",
  failed: "✗",
  stale: "✗",
  cancelled: "✗",
  pending: "○",
};

/** The tasks of a plan by name, at most so many pieces: what is done is counted first, then what comes last. */
function planNames(steps: readonly PlannedStep[], most: number): readonly Word[] {
  const named = ({ title, state }: PlannedStep): Word => ({
    text: `${PLAN_SIGNS[state]} ${oneLine(title)}`,
    ...(state === "running" ? { bold: true } : state === "done" ? { tone: "muted" as const } : {}),
  });
  if (steps.length <= most) return steps.map(named);
  const done = steps.filter(({ state }) => state === "done").length;
  const open = steps.filter(({ state }) => state !== "done");
  const inOrder = [...open.filter(({ state }) => state !== "pending"), ...open.filter(({ state }) => state === "pending")];
  const shown = inOrder.slice(0, Math.max(1, most - (done > 0 ? 1 : 0) - 1));
  const more = open.length - shown.length;
  return [
    ...(done > 0 ? [{ text: `✓ ${count(done)} done`, tone: "muted" as const }] : []),
    ...shown.map(named),
    ...(more > 0 ? [{ text: `and ${count(more)} more` }] : []),
  ];
}

/** `pieces` in as many rows of `room` cells as they need, two spaces between them. */
function sideBySide(pieces: readonly Word[], room: number): readonly (readonly Word[])[] {
  const rows: Word[][] = [];
  let left = 0;
  for (const piece of pieces) {
    const words = { ...piece, text: fit(piece.text, room) };
    const needs = cells(words.text);
    const row = rows.at(-1);
    if (row === undefined || needs + 2 > left) {
      rows.push([words]);
      left = room - needs;
    } else {
      row.push({ text: "  " }, words);
      left -= needs + 2;
    }
  }
  return rows;
}

export interface RunBlock {
  readonly rows: () => readonly BlockRow[];
  /** What the model does, for a line that has a time of its own; undefined while a step runs or nobody knows what came of the request. */
  readonly aboutModel: (room?: number) => string | undefined;
  /** The model has taken up the request and nothing of its answer has come: a silence is usual then. */
  readonly awaitsFirstWord: () => boolean;
  /** The answer that is being written is drawn above the rows. */
  readonly showsText: () => boolean;
  /** New work: nothing of the old rows is held on to. */
  readonly forget: () => void;
  /** A step or a text begins: a long thought before it becomes a row. */
  readonly thoughtEnds: () => void;
}

export function createRunBlock(
  s: RunState,
  now: () => number,
  model: () => ModelActivity | undefined,
  modelName: () => string | undefined = () => undefined,
  signs: () => ModelSigns | undefined = () => undefined,
  /** False when the commands run on another machine: what they print is not heard here, so nobody can say that they are silent. */
  hearsCommands: () => boolean = () => true,
): RunBlock {
  let live:
    | {
        readonly key: string;
        readonly shownAt: number;
        /** The step that it names. */
        readonly seq?: number | undefined;
        readonly draw: () => string;
      }
    | undefined;
  /** What it thinks: since when, until when it was seen, and the sentence that is shown. */
  let thought: { readonly since: number; seenAt: number; text: string; shownAt: number } | undefined;
  /** The most rows that the steps of this run took so far. */
  let tallest = 0;
  /** Until then Omega worked itself around a command: that was no silence of the command. */
  let ownWorkUntil = 0;

  /** Sentences are not as wide as the page. */
  const width = (): number => pageColumns(rowWidth(s.window));
  const windowColumns = (): number => s.window.wide ?? s.window.columns + 8;
  const hasSteps = (): boolean => s.window.rows >= STEPS_FROM_ROWS;
  const hasRowBelow = (): boolean => s.window.rows >= BELOW_FROM_ROWS;
  const isTall = (): boolean => s.window.rows >= TALL_ROWS;
  const stops = (): string => (s.window.escIsTaken === true ? "" : STOPS);
  const time = (ms: number): string =>
    !s.window.calm ? longTime(ms) : ms < 60_000 ? "less than a minute" : wholeMinutes(ms);
  /** ` · 12s`; nothing in the first seconds, and nothing when the rows change only every ten seconds. */
  const since = (at: number): string => spentWords(now() - at);
  const spentWords = (ms: number): string =>
    ms < (s.window.calm ? 60_000 : LIVE_FROM_MS) ? "" : ` · ${time(ms)}`;

  const isTight = (spent: string, stop: string): boolean =>
    width() - cells(spent + stop) < LEAST_WORDS && stop !== "";
  /** `end` stays, the words in front of it give way. */
  const liveRow = (text: string, spent = "", stop = "", warn = false): BlockRow => {
    const end = `${isTight(spent, stop) ? "" : spent}${stop}`;
    return {
      first: true,
      mark: "●",
      text: withoutStop(fitSentences(text, Math.max(8, width() - cells(end))), end) + end,
      warn,
      ...(end === "" ? {} : { end }),
    };
  };
  const plain = (look: RowLook, text: string, more: Partial<BlockRow> = {}): BlockRow => ({
    first: false,
    mark: "",
    text: fitSentences(text, width()),
    warn: false,
    look,
    ...more,
  });
  const ROOM = plain("room", "");
  const AIR = plain("air", "");
  const oneOf = (forms: readonly string[], room = width()): string =>
    forms.find((form) => cells(form) <= room) ?? forms.at(-1)!;

  const rows = (): readonly BlockRow[] => {
    const { run } = s;
    if (s.approvals.size > 0) return waitingRows();
    if (run === undefined && !s.busy && s.changedLast === true && s.window.down?.changes === true)
      return [plain("hint", oneOf(["Down: see the changed lines, take them back", "Down: see the changes"]))];
    if (run === undefined || (s.side !== undefined && s.busy)) {
      if (!s.busy || (s.answered && s.side === undefined)) return [];
      const at = s.side?.since ?? s.quietSince;
      return s.side !== undefined && now() - at < SIDE_AFTER_MS
        ? []
        : [liveRow(sideWords(), since(at), stops())];
    }
    const spent = spentWords(elapsed(run, now()));
    // Nothing runs that the live row could still name.
    if (run.phase !== "working") live = undefined;
    if (run.phase === "paused" || run.phase === "stopped") return restRows(run);
    if (run.phase === "stopping") {
      const last = [...s.running.values()].find((step) => !step.own);
      const waits = last === undefined ? "" : `, waiting for ${nameOf(last)} to end`;
      const stopping: BlockRow = { ...liveRow(`Stopping${waits}`, spent), rests: true };
      return withSteps(run, [stopping, ...(hasRowBelow() ? [plain("below", "")] : [])]);
    }
    noteThinking();
    const { asksFirst, asked } = s.facts.team ?? {};
    const stop = asksFirst === true && stops() !== "" ? " · Esc asks, then stops" : stops();
    const need = asked?.(width()) ?? needWords(run);
    const below = hasRowBelow() && need === undefined ? belowWords(run) : "";
    // Never duplicate "Esc stops" on adjacent rows when the 3-minute quiet sentence already names it below.
    const liveStop = below === "A long thought can take minutes. Esc stops." ? "" : stop;
    const words = liveWords(run, (isTight(spent, liveStop) ? "" : spent) + liveStop, liveStop);
    // Words with a time of their own need no second one.
    const total = hasOwnTime(words) ? "" : spent;
    const quiet = isQuiet() ? { isQuiet: true as const } : {};
    if (!hasRowBelow()) {
      // The question of the first Esc stands whole: behind it is what the keys do.
      const first = asked !== undefined ? liveRow(need!, "", "", true) : liveRow(need ?? words, need === undefined ? total : spent, stop, need !== undefined);
      return withSteps(run, [{ ...first, ...quiet }]);
    }
    return withSteps(run, [
      // It speaks of the team, so nothing else on the screen has to (App.tsx, TeamChatLine).
      { ...liveRow(words, total, liveStop), ...quiet, ...(agentsWork() ? { team: true } : {}) },
      plain("below", need ?? below, { warn: need !== undefined }),
    ]);
  };

  // ── what was done ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** Rows for the steps and the card together. */
  const mostRows = (): number => {
    const { rows: high } = s.window;
    if (high >= TALL_ROWS) return Math.min(20, Math.floor(high * 0.35));
    return high >= 30 ? 10 : high >= 24 ? 8 : high >= STEPS_FROM_ROWS ? 6 : 0;
  };

  /** The steps, one empty row, the rows below them. When the answer is being written it begins in the place of the steps. */
  const withSteps = (run: Run, below: readonly BlockRow[]): readonly BlockRow[] => {
    if (!hasSteps() || (s.written.chars > 0 && showsText())) {
      tallest = 0;
      return below;
    }
    const steps = stepRows(run, mostRows());
    return steps.length === 0 ? below : [...steps, ROOM, ...below];
  };

  const stepRows = (run: Run, most: number, isCalm = false): readonly BlockRow[] => {
    const card = isCalm ? NO_CARD : cardNow(run);
    const team = teamRows();
    const written = writtenNow();
    const planned = planRows();
    let done: readonly BlockRow[] = [];
    let high = 0;
    for (;;) {
      done = doneRows(run, shownNow(run, card), written);
      const isEmpty = planned.length + done.length + team.length + card.rows.length === 0;
      const name = s.window.beginsOmega === true && !isEmpty ? 1 : 0;
      const between = card.rows.length > 0 && name + planned.length + done.length + team.length > 0 ? 1 : 0;
      high = name + planned.length + done.length + team.length + between + card.reserved;
      const oldest = run.done[0];
      // What has no room any more goes into the one row of the older steps, for good.
      if (high <= most || oldest === undefined || isHeld(oldest) || oldest === card.of) break;
      run.earlier.add(oldest);
      run.done = run.done.slice(1);
    }
    const above = [...planned, ...done, ...team];
    const isNamed = s.window.beginsOmega === true && above.length + card.rows.length > 0;
    if (isNamed) above.unshift(plain("name", "Omega"));
    const all = [...above, ...(card.rows.length > 0 && above.length > 0 ? [ROOM] : []), ...card.rows];
    if (all.length === 0 && tallest === 0) return [];
    const shown = all.slice(0, Math.max(most, 1));
    if (isCalm) return shown;
    tallest = Math.min(most, Math.max(tallest, high));
    return [...shown, ...Array.from({ length: Math.max(0, tallest - shown.length) }, () => ROOM)];
  };

  /** The live row still names it: a step stands in one place only. */
  const isHeld = (done: Done): boolean => live?.seq !== undefined && done.seq >= live.seq;
  const shownNow = (run: Run, card: Card): readonly Done[] =>
    run.done.filter((done) => done !== card.of && !isHeld(done));

  const doneRows = (run: Run, done: readonly Done[], written: string): readonly BlockRow[] => {
    const out: BlockRow[] = [];
    if (run.earlier.steps > 0) {
      const words = run.earlier.words(width());
      out.push(plain("earlier", textOf(words), { words }));
    }
    for (let at = 0; at < done.length; at += 1) {
      const step = done[at]!;
      if (step.kind === "said") {
        if (isTall() && out.length > 0) out.push(ROOM);
        out.push(plain("said", step.name));
        continue;
      }
      // Files that were read one after the other are one row.
      let last = at;
      while (step.kind === "read" && step.state === "ok" && done[last + 1]?.kind === "read" && done[last + 1]!.state === "ok") last += 1;
      out.push(stepRow(done.slice(at, last + 1)));
      at = last;
    }
    if (written !== "") {
      if (isTall() && out.length > 0) out.push(ROOM);
      out.push(plain("said", written, { isWritten: true }));
    }
    return out;
  };

  /** The room for the name of a step: in a wide window its column, else what the result leaves. */
  const nameRoom = (result: readonly Word[]): number =>
    windowColumns() >= WIDE_COLUMNS ? 34 : Math.max(10, width() - 12 - cells(textOf(result)));

  const stepRow = (steps: readonly Done[]): BlockRow => {
    const last = steps.at(-1)!;
    const lines = steps.reduce<number | undefined>((sum, step) => (sum === undefined || step.lines === undefined ? undefined : sum + step.lines), 0);
    const result: readonly Word[] = steps.length === 1 ? last.result : lines === undefined ? [] : [{ text: plural(lines, "line") }];
    const names = [...new Set(steps.map(({ name }) => name))];
    const room = nameRoom(result);
    const ms = steps.reduce((sum, step) => sum + (step.ms ?? 0), 0);
    return stepAs("step", {
      kind: last.word,
      thing: last.isFile ? fileWords(names, room) : last.name,
      ...(result.length === 0 ? {} : { result }),
      ...(ms >= 1_000 && !s.window.calm ? { time: longTime(ms) } : {}),
    });
  };
  const stepAs = (look: RowLook, step: StepCells): BlockRow => ({
    first: false,
    mark: "",
    text: fit([`${step.kind} ${textOf(step.thing)}`, textOf(step.result ?? ""), step.time ?? ""].filter((part) => part !== "").join(" · "), width()),
    warn: false,
    look,
    step,
  });

  /**
   * The plan as a list: `Plan, 2 of 5 tasks done`, then each task by its name, only when Omega has a list of its own. A bare
   * "Part 3 of 5" left everybody asking which parts. A high window has a row for each; elsewhere they stand side by side.
   */
  const planRows = (): readonly BlockRow[] => {
    const { plan } = s.facts;
    if (plan === undefined || plan.total < 2) return [];
    // A list that nobody works on, beside a team that does something else: Omega has laid it aside.
    if (s.facts.team?.hasPlan === false && (plan.steps ?? []).every(({ state }) => state !== "running")) return [];
    // The list hears of a team's task only when it is over; the team says which one it works on.
    const inHand = new Set(s.facts.team?.inHand);
    const steps = (plan.steps ?? []).map((step) =>
      step.state === "pending" && step.id !== undefined && inHand.has(step.id) ? { ...step, state: "running" as const } : step);
    const doneTasks = Math.min(plan.total, Math.max(plan.done, steps.filter(({ state }) => state === "done").length));
    const head =
      doneTasks >= plan.total
        ? `Plan, all ${count(plan.total)} tasks done`
        : `Plan, ${count(doneTasks)} of ${count(plan.total)} tasks done`;
    if (steps.length === 0 || s.window.calm) {
      const words: readonly Word[] = [
        { text: head, bold: true },
        ...(plan.now === undefined ? [] : [{ text: `: ${fit(oneLine(plan.now), width() - cells(head) - 2)}` }]),
      ];
      return [plain("plan", textOf(words), { words }), ...(isTall() ? [ROOM] : [])];
    }
    if (isTall()) {
      const most = Math.max(3, Math.min(PLAN_ROWS, Math.floor(mostRows() / 2)));
      const words = planNames(steps, most).map((name): Wording => [{ ...name, text: fit(name.text, width()) }]);
      return [
        plain("plan", head, { words: [{ text: head, bold: true }] }),
        ...words.map((one) => plain("plan", textOf(one), { words: one })),
        ROOM,
      ];
    }
    const most = mostRows() < 8 ? 2 : 3;
    for (let named = steps.length; ; named -= 1) {
      const rows = sideBySide([{ text: head, bold: true }, ...planNames(steps, named)], width());
      if (rows.length <= most || named <= 2)
        return rows.slice(0, most).map((words) => plain("plan", textOf(words), { words }));
    }
  };

  /** The helpers work, or the call that waits for them runs. */
  const agentsWork = (): boolean =>
    s.facts.team !== undefined &&
    (s.facts.team.atWork ||
      [...s.running.values()].some((step) => step.own || runsAgents(step.row.tool ?? "")));
  /** The team, however large it is, in the words of its board: one row, also when its work is done. */
  const teamRows = (): readonly BlockRow[] => {
    const { team } = s.facts;
    if (team === undefined) return [];
    // Fewer than the person asked for: it is said while they work, and not only at the end.
    const fewer = team.fewer === undefined ? [] : [plain("team", team.fewer)];
    // The table in the chat has a row for each of them: here stands only what none of those rows can say.
    if (hasTable()) {
      const trouble = hasRowBelow() ? undefined : teamTrouble();
      return trouble === undefined ? fewer : [...fewer, plain("team", trouble)];
    }
    if (agentsWork()) return [...fewer, teamRow(team)];
    if (team.ended === undefined) return fewer;
    const isGood = !/failed|stopped|not begun/u.test(team.ended);
    return [...fewer, stepAs("step", { kind: isGood ? "Team" : "Failed", thing: team.ended })];
  };
  /** Where that table stands the live row is about all of them. */
  const hasTable = (): boolean =>
    s.facts.team?.headline !== undefined && !s.window.calm && memberRoom({ columns: windowColumns(), rows: s.window.rows }) > 0;
  /** Requests that wait, or a model that is silent: it stands below the live row, so that nothing above it moves. */
  const teamTrouble = (): string | undefined => {
    const trouble = agentsWork() && hasTable() ? s.facts.team?.trouble?.() : undefined;
    return trouble === undefined ? undefined : capital(trouble);
  };
  const teamHeadline = (): string | undefined =>
    agentsWork() && hasTable() ? s.facts.team?.headline?.() : undefined;
  const teamRow = (team: TeamInRun): BlockRow => {
    const door = team.needYou > 0 ? "" : ` · ${s.window.key ? "Ctrl+O" : "/team"} shows more`;
    const room = width() - "Agent: ".length;
    const [name, said] = team.words(room);
    const words: readonly Word[] = [
      { text: capital(name), tone: "omega" },
      { text: `: ${said}` },
      ...(door !== "" && cells(said) + cells(door) <= room ? [{ text: door, tone: "muted" as const }] : []),
    ];
    return plain("team", textOf(words), { words, team: true });
  };

  // ── the command that runs, or the one that failed right now ─────────────────────────────────────────────────────────
  interface Card {
    readonly rows: readonly BlockRow[];
    /** The rows that it takes once it has printed something: they are kept from its first picture on. */
    readonly reserved: number;
    readonly of?: Done;
  }
  const NO_CARD: Card = { rows: [], reserved: 0 };
  const cardOf = (head: BlockRow, body: readonly BlockRow[], of?: Done): Card => {
    const lines = s.window.rows < 24 ? 2 : 3;
    const air = isLowWindow(s.window.rows) ? [] : [AIR];
    return {
      rows: [...air, head, ...body, ...air].map((row) => ({ ...row, onCard: true as const })),
      reserved: 1 + 2 * air.length + Math.max(lines, body.length),
      ...(of === undefined ? {} : { of }),
    };
  };
  const printedRows = (lines: readonly string[]): readonly BlockRow[] =>
    lines
      .slice(s.window.rows < 24 ? -2 : -3)
      .map((line) => plain("output", withoutMark(line).trimEnd(), { quoted: true }));

  const cardNow = (run: Run): Card => {
    // Read aloud it would never be quiet.
    if (s.window.calm) return NO_CARD;
    const running = [...s.running.values()].filter((step) => !step.own && step.kind === "run" && now() - step.row.at >= CARD_AFTER_MS);
    const [one] = running;
    if (one === undefined) return failedCard(run);
    if (running.length === 1) {
      const { amount } = one;
      return cardOf(
        stepAs("now", {
          kind: "Running",
          thing: nameNow(one),
          result: runningResult(run, one),
          ...timeOf(one),
          ...(amount === undefined ? {} : { share: amount.done / amount.of }),
        }),
        printedRows(one.printed ?? []),
      );
    }
    const rest = running.length - NAMED_COMMANDS;
    return cardOf(stepAs("now", { kind: "Running", thing: plural(running.length, "command"), ...timeOf(one) }), [
      ...running.slice(0, NAMED_COMMANDS).map((step) =>
        stepAs("step", { kind: "Running", thing: nameNow(step), result: resultBeside(run, step) }),
      ),
      ...(rest > 0 ? [plain("output", `and ${count(rest)} more`)] : []),
    ]);
  };
  const timeOf = (step: RunningStep): { readonly time?: string } => {
    const ms = now() - step.row.at;
    return ms < 1_000 ? {} : { time: longTime(ms) };
  };
  /** One of several commands: its own time and its own last line tell them apart. The time comes first, so a long line cannot push it out. */
  const resultBeside = (run: Run, step: RunningStep): Wording => {
    const { time } = timeOf(step);
    const known = runningResult(run, step);
    const said = known === "" ? fit(lastLineOf(step.printed) ?? "", Math.floor(width() / 2) - TIME_BESIDE) : known;
    const parts = typeof said === "string" ? (said === "" ? [] : [said]) : said;
    return time === undefined ? parts : [time, ...(parts.length === 0 ? [] : [" · ", ...parts])];
  };
  /** What Omega does itself while the command has not begun, or after it has ended: `not started yet: saving the files here for /rewind`. */
  const ownWorkNow = (): string | undefined => {
    const wait = s.running.size > 0 ? oldestToolWait() : undefined;
    if (wait !== undefined) ownWorkUntil = now();
    return wait !== undefined && now() - wait.since >= OWN_WORK_MS ? wait.what : undefined;
  };
  /** `no output for 40s`, `no answer for 40s`. The time of a question to the person is no silence, nor is Omega's own work. */
  const silenceOf = (step: RunningStep): string | undefined => {
    ownWorkNow();
    if (step.kind === "run" && !hearsCommands()) return undefined;
    const about = { kind: step.kind, tool: step.row.tool ?? "", about: step.row.what };
    return silentWords(about, now() - Math.max(step.printedAt ?? step.row.at, s.repliedAt, ownWorkUntil));
  };
  /** `26 of 60 tests` in the command's own numbers, else which try it is, and that it is quiet. */
  const runningResult = (run: Run, step: RunningStep): Wording => {
    const { amount } = step;
    const silence = silenceOf(step);
    if (amount !== undefined)
      return [
        { text: count(amount.done), tone: "bright", bold: true },
        ` of ${count(amount.of)}${amount.what === "" ? "" : ` ${amount.what}`}${silence === undefined ? "" : `, ${silence}`}`,
      ];
    if (silence !== undefined) return silence;
    const before = triesBefore(run, step.first.call);
    return before === 0 ? "" : tryWords(before + 1, before + 1);
  };
  /** The newest step failed and nothing runs yet: it stays open with what it says itself. */
  const failedCard = (run: Run): Card => {
    const last = run.done.at(-1);
    if (last?.state !== "failed" || last.tail.length === 0 || isHeld(last) || [...s.running.values()].some((step) => !step.own))
      return NO_CARD;
    const why = last.why ?? "";
    // What a line below says is not said twice.
    const isBelow = last.tail.some((line) => oneLine(line).includes(why.replace(/…$/u, "")));
    return cardOf(
      stepAs("failed", {
        kind: "Failed",
        thing: last.name,
        result: [isBelow ? "" : why, last.tries < 2 ? "" : `${last.tries} tries`].filter((part) => part !== "").join(", "),
        ...((last.ms ?? 0) >= 1_000 ? { time: longTime(last.ms!) } : {}),
      }),
      printedRows(last.tail),
      last,
    );
  };

  /** The card with the question stands below. In a low window it needs the row itself, and says itself that it waits. */
  const waitingRows = (): readonly BlockRow[] => {
    if (s.window.rows < 24) return [];
    const all = [...s.approvals.values()];
    const agents = all.filter((question) => question.byAgent).length;
    const who =
      agents === 0
        ? "Waiting for your answer"
        : agents === 1
          ? `${s.facts.team?.asker ?? "1 agent"} waits for your answer`
          : `${plural(agents, "agent")} wait for your answer`;
    const others = agents > 0 && s.facts.team?.othersWork !== false ? ", the others go on" : "";
    const failed = agents === 0 ? failedJustNow(s.run, width()) : undefined;
    const steps = isTall() && s.run !== undefined ? stepRows(s.run, Math.min(8, s.window.rows - 36), true) : [];
    return [
      ...(steps.length === 0 ? [] : [...steps, ROOM]),
      { ...liveRow(who + others, since(Math.min(...all.map((question) => question.at))), "", true), rests: true },
      ...(failed === undefined ? [] : [plain("below", failed, { mark: "✗" })]),
    ];
  };

  /** At rest: that it was stopped, what was cut off, what stays, and how it goes on. */
  const restRows = (run: Run): readonly BlockRow[] => {
    const isStop = run.phase === "stopped";
    const after = ` after ${time(elapsed(run, now()))}`;
    const words = isStop ? `Stopped by you${after}${run.answerUnchecked ? ", the answer is not checked" : ""}` : pausedWords(run);
    const goesOn = s.window.down?.goOn === true;
    const first: BlockRow = { ...liveRow(words), rests: true };
    const next = plain("hint", oneOf(isStop ? (goesOn ? STOPPED_DOWN : STOPPED_NEXT) : goesOn ? PAUSED_DOWN : PAUSED_NEXT));
    const more = isStop ? leftWords(run, width()) : [];
    const said = plainSentences(run.unprinted?.slice(0, 2_000) ?? "");
    if (!hasSteps()) return [first, next];
    // What it said last is in the chat only when something else is written: until then it stands here.
    const isSaid = said !== "" && !run.done.some(({ kind, name }) => kind === "said" && name === said);
    const steps = stepRows(run, mostRows(), true);
    return [
      ...steps,
      ...(steps.length === 0 ? [] : [ROOM]),
      ...(isSaid ? [plain("said", said)] : []),
      first,
      ...more.map((line) => plain("below", line)),
      next,
    ];
  };

  /** Busy without a message: the command that runs, the start, folding the chat. */
  const sideWords = (): string => {
    const text = oneLine(s.side?.label ?? s.label);
    const own = /^running (\/\S+)/u.exec(text)?.[1];
    if (own !== undefined) return `Running ${own}`;
    const command = /^shell: (.+)$/u.exec(text)?.[1];
    if (command !== undefined) return `Running ${commandWords(command).name}`;
    if (/^compacting/iu.test(text)) return "Shortening the chat so far";
    return text === "" || text === "finalizing" ? "Thinking" : capital(text);
  };

  /** It needs the person or it seems to be stuck: that comes before everything else, and says what to do. */
  const needWords = (run: Run): string | undefined => {
    const { money, team } = s.facts;
    if ((team?.needYou ?? 0) > 0) {
      const many = team!.needYou;
      return `${plural(many, "agent")} ${many === 1 ? "needs" : "need"} you`;
    }
    const last = run.lastWork;
    const times = last?.end.state === "failed" ? timesInARow(run, last) : 0;
    if (last !== undefined && times >= STUCK_AFTER)
      return `It may be stuck: ${nameOf(last)} failed ${count(times)} times in a row. Write what it should do instead`;
    if (money !== undefined && money.spent >= money.limit * 0.9)
      return `${dollars(money.spent)} of ${dollars(money.limit)} used, it stops at ${dollars(money.limit)}`;
    return run.accountExtra;
  };

  const silenceElapsedMs = (run: Run): number => {
    const sign = signs();
    return now() - Math.max(s.heardAt, s.quietSince, s.repliedAt, sign?.askedAt ?? run.startedAt, sign?.lastAt ?? 0);
  };
  const longThoughtAdvice = (): string =>
    s.window.escIsTaken === true
      ? "A long thought can take minutes."
      : "A long thought can take minutes. Esc stops.";

  /** The row below the live one: nothing for 3 minutes while waiting/thinking, then one quiet sentence. */
  const belowWords = (run: Run): string => {
    const trouble = teamTrouble();
    if (trouble !== undefined) return trouble;
    const silent = silentFor();
    if (silent !== undefined && run.phase === "working") {
      if (s.window.down?.askAgain === true || s.written.chars > 0 || activeCall() !== undefined) {
        return silenceWords(run, silent);
      }
    }
    if (ownStepNow() === PLANNING) return "Omega splits it into parts first";
    if (s.call?.parts !== undefined && s.running.size === 0) return ONE_FOR_EACH;
    if (s.running.size > 0) return runningBelow();
    if (s.written.chars > 0 || activeCall() !== undefined) return "";
    const waitedMs = silenceElapsedMs(run);
    if (model()?.thinks === true && (thought?.text ?? "") !== "" && waitedMs < LONG_THOUGHT_ADVICE_MS) {
      return thought!.text;
    }
    return waitedMs >= LONG_THOUGHT_ADVICE_MS ? longThoughtAdvice() : "";
  };

  /** Why a command has not begun, or that a page or a search does not answer. That a command is silent stands in its card. */
  const runningBelow = (): string => {
    const own = ownWorkNow();
    if (own !== undefined) return capital(own);
    const running = [...s.running.values()].filter((step) => !step.own);
    const silent = running.map((step) => (step.kind === "run" ? undefined : silenceOf(step)));
    if (silent.length === 0 || silent.includes(undefined) || searchWaitWords(running, "") !== undefined) return "";
    return `${capital(silent.at(-1)!)}, still waiting`;
  };

  /** Nobody answers, or the answer has stopped: what is safe, and which key helps. A key that has another job now is not named. */
  const silenceWords = (run: Run, silent: string): string => {
    const hasEsc = s.window.escIsTaken !== true;
    if (s.window.down?.askAgain === true)
      return oneOf(["Nothing has come back yet. Down: ask again, or take another model", "Nothing yet. Down: ask again, or another model"]);
    if (s.written.chars > 0) return hasEsc ? "What is written stays when you press Esc" : "";
    const last = run.steps === 0 ? undefined : run.lastStep;
    const hasCome = thought !== undefined || s.call !== undefined;
    const what = hasCome
      ? `Nothing has come for ${silent}`
      : signs()?.lastAt !== undefined
        ? "Nothing more has come"
        : last === undefined
          ? "Nothing has come back yet"
          : `Nothing since ${resultName(last)}`;
    if (!hasEsc) return what;
    return last === undefined
      ? `${what}. Esc stops`
      : oneOf([`${what}. Esc stops, /continue goes on`, "The steps so far stay. Esc stops, /continue goes on", "Esc stops, /continue goes on"]);
  };

  /**
   * Before the first step a text is drawn from its first letter: it may be the whole answer. After it, only once it is
   * long, and no longer after the third long one.
   */
  const showsText = (): boolean => {
    if (s.open || s.run === undefined || (s.run.steps === 0 && !s.run.goal)) return true;
    // It is finished: the person can read it while a second look judges it.
    if (isChecked() && s.written.chars > 0) return true;
    return isLongText(s.written.chars, s.written.lines) && s.run.longTexts < LONG_TEXTS_IN_A_RUN;
  };
  /** A short text between two steps stands where it will stay, sentence by sentence. */
  const writtenNow = (): string =>
    s.written.chars === 0 || showsText() ? "" : wholeSentences(plainSentences(s.written.head));

  // ── what happens now ────────────────────────────────────────────────────────────────────────────────────────────────
  const noteThinking = (): void => {
    const activity = model();
    if (activity?.thinks !== true) return;
    const text = oneLine(activity.summary ?? "");
    thought ??= { since: now(), seenAt: now(), text, shownAt: now() };
    thought.seenAt = now();
    if (text !== "" && text !== thought.text && (thought.text === "" || text.startsWith(thought.text) || now() - thought.shownAt >= THOUGHT_MS)) {
      thought.text = text;
      thought.shownAt = now();
    }
  };
  const thoughtEnds = (): void => {
    if (thought !== undefined && s.run !== undefined && thought.text !== "" && now() - thought.since >= LONG_THOUGHT_MS)
      noteThought(s.run, thought.text, now() - thought.since, 0);
    thought = undefined;
  };

  /** True only while s.call still belongs to the active request and has not gone stale behind a newer request or long silence. */
  const activeCall = (): WrittenCall | undefined => {
    const call = s.call;
    if (call === undefined) return undefined;
    const sign = signs();
    if (sign !== undefined && sign.askedAt > call.since) return undefined;
    if (call.what === NEXT_STEP && call.parts === undefined && now() - s.heardAt >= NEXT_STEP_STALE_MS) return undefined;
    return call;
  };
  /** The call that is written, once that takes longer than a moment. */
  const callBeingWritten = (): WrittenCall | undefined => {
    const call = activeCall();
    return call !== undefined && (call.what !== NEXT_STEP || call.parts !== undefined) && now() - call.since >= LIVE_MS
      ? call
      : undefined;
  };
  /** `Writing index.html, 12,000 characters`: a long path gives way, the number does not. A command is short. */
  const callWords = ({ what, chars, parts }: WrittenCall, end: string): string => {
    if (parts !== undefined) return namingWords({ parts, wished: s.facts.wished }, width() - cells(end));
    const much = chars === 0 || what === A_COMMAND ? "" : `, ${plural(chars, "character")}`;
    const room = width() - cells(`Writing ${much}${end}`);
    return `Writing ${fit(what, Math.max(4, room))}${much}`;
  };

  /** What Omega does itself, once that takes longer than a moment. */
  const ownStepNow = (): string | undefined => {
    const step = [...s.running.values()].find(({ own, row }) => own && now() - row.at >= OWN_STEP_COUNTS_MS);
    return step === undefined ? undefined : ownStepWords(step.row.tool ?? "");
  };

  /** Why a free web search waits for its turn, when nothing but searches runs. */
  const searchWaitWords = (running: readonly RunningStep[], end: string): string | undefined => {
    const from = freeSearchWaitsSince();
    if (from === undefined || now() - from < SEARCH_WAITS_MS) return undefined;
    if (running.some((step) => step.row.tool !== "web_search")) return undefined;
    const room = width() - cells(end);
    return WHY_SEARCH_WAITS.find((form) => cells(form) <= room) ?? WHY_SEARCH_WAITS.at(-1)!;
  };

  /** In a low window no card stands above: the live row says itself what the command printed last, or that nothing comes. */
  const withLastLine = (running: readonly RunningStep[], room: number): string => {
    const [step] = running;
    const words = runningWords(running, room);
    if (hasSteps() || s.window.calm || running.length !== 1 || step!.kind !== "run" || now() - step!.row.at < CARD_AFTER_MS) return words;
    const last = silenceOf(step!) ?? lastLineOf(step!.printed);
    if (last === undefined) return words;
    // A long command gives way, down to half of the row.
    const name = runningWords(running, Math.max(Math.floor(room / 2), room - cells(last) - 3));
    const left = room - cells(name) - 3;
    return left < Math.min(LEAST_LAST_LINE, cells(last)) ? words : `${name} · ${fit(last, left)}`;
  };
  /** What happens now, in the words of the step that runs. A step takes the place of a wait at once; a wait lets it stand for a second. */
  const liveWords = (run: Run, end: string, stop: string): string => {
    const running = [...s.running.values()].filter((step) => !step.own);
    const [step] = running;
    const call = callBeingWritten();
    const own = ownStepNow();
    const next =
      s.facts.team !== undefined && agentsWork()
        ? { key: "team", draw: () => teamHeadline() ?? "Working with agents" }
        : step !== undefined
          ? {
              key: `now ${step.row.seq}`,
              seq: step.row.seq,
              draw: () => searchWaitWords(running, end) ?? withLastLine(running, width() - cells(end)),
            }
          : call !== undefined
            ? { key: `call ${call.id}`, draw: () => callWords(call, end) }
            : own !== undefined
              ? { key: `own ${own}`, draw: () => own }
            : { key: "model", draw: () => modelWords(run, width() - cells(end), width() - cells(stop)) };
    const isShort = step === undefined || now() - step.row.at < STEP_COUNTS_MS;
    const holds = live?.seq !== undefined && live.key !== next.key && isShort && next.key !== "team" && now() - live.shownAt < LIVE_MS;
    if (!holds) live = { ...next, shownAt: live?.key === next.key ? live.shownAt : now() };
    return live!.draw();
  };
  /** Behind an answer of the person the old notice stands for a moment: that was no silence of the model. */
  const silentFor = (): string | undefined =>
    s.running.size > 0 || now() - s.repliedAt < AFTER_A_REPLY_MS
      ? undefined
      : /^no data for (.+)$/u.exec(model()?.notice ?? "")?.[1];
  /** The answer is finished, and a second look judges it. */
  const isChecked = (): boolean => s.written.checkedSince !== undefined;
  const named = (): string => modelName() ?? "the model";
  /** How long nothing at all has come from the service, not even a sign of life. */
  const quietMs = (): number => {
    const sign = signs();
    return now() - Math.max(s.heardAt, s.quietSince, s.repliedAt, sign?.askedAt ?? 0, sign?.lastAt ?? 0);
  };
  /** Only the model is awaited, and nothing comes. A command may be quiet. */
  const isQuiet = (): boolean =>
    s.running.size === 0 &&
    !isChecked() &&
    !agentsWork() &&
    signs() !== undefined &&
    quietMs() >= (awaitsFirstWord() ? LONGEST_PAUSE_MS : QUIET_MS);
  /** The service has taken up the request, or says that its model thinks. Then many send nothing for a long time, and nothing is wrong. */
  const hasBegun = (): boolean => signs()?.begun === true || signs()?.thinks === true;
  /** It has begun, and nothing of the answer has come. Once a text or a call is written, a silence is a silence. */
  const awaitsFirstWord = (): boolean => hasBegun() && s.written.chars === 0 && activeCall() === undefined;
  /** What the model does while no step runs. "Thinking" is said only when thoughts come: else nobody has answered yet, and who that is. A short form takes the place of words that would be cut; words with a time of their own have `whole`, for the other time goes. */
  const modelWords = (run: Run, room: number, whole: number): string => {
    const activity = model();
    const sign = signs();
    // The next try is under way: how that one goes says more than how the last one ended.
    const asksAgain = sign?.tries !== undefined && now() - sign.askedAt >= LIVE_FROM_MS;
    const tryingAgain = (reason: string, when: string): string =>
      oneOf([`${whyAgain(reason)}trying again${when}`, `Trying again${when}`].map(capital), room);
    if (activity?.waitingFor !== undefined && activity.phase === activity.waitingFor)
      return capital(activity.waitingFor);
    // A service that cannot be reached is named, with when the next try goes out.
    if (activity?.answerWait?.kind === "failed" && !(asksAgain && quietMs() >= QUIET_MS)) {
      const { text } = activity.answerWait;
      return oneOf([text, text.replace(/^.*, (?=trying again)/u, "")].map(capital), room);
    }
    // Once the answer comes again it is being written: a line that dropped is over.
    if (!(activity?.summary === "the line dropped" && s.written.chars > 0)) {
      const again = /^(?:retrying|reconnecting|trying again) (?:in (\d+) ?s|now)/u.exec(activity?.phase ?? "");
      if (again !== null && !(asksAgain && again[1] === undefined))
        return tryingAgain(activity?.summary ?? "", again[1] === undefined ? " now" : ` in ${again[1]}s`);
      if (again === null && !asksAgain && activity?.tone === "retry" && silentFor() === undefined && s.written.chars === 0 && !/^(?:thinking|writing)$/u.test(activity.phase))
        return tryingAgain(activity.summary ?? "", "");
    }
    if (isChecked()) return CHECKING;
    if (s.written.chars > 0) {
      // "Writing" is true only while words come.
      const pause = now() - Math.max(s.heardAt, s.quietSince);
      if (pause >= PAUSE_MS && sign !== undefined && !s.window.calm)
        return oneOf([", still waiting for the rest", ", still waiting", ""].map((more) => `No new words for ${longTime(pause)}${more}`), whole);
      const closed =
        isLongText(s.written.chars, s.written.lines) && run.longTexts >= LONG_TEXTS_IN_A_RUN;
      if (closed) return `Writing, ${count(s.written.chars)} characters`;
      const words = s.written.words ?? 0;
      return words < WORDS_FROM ? "Writing" : `Writing, ${count(words - (words % 10))} words`;
    }
    // It writes the next call: something has come (never hold stale NEXT_STEP over a newer request or active thinking).
    if (activeCall() !== undefined) return "Preparing the next step";
    // Omega has asked again by itself: a time that begins anew must have a reason.
    const again = sign?.tries === undefined ? "" : `, try ${sign.tries}`;
    // "is thinking" only when genuinely thinking (thoughts streaming or model reported thinking).
    if (activity?.thinks === true || sign?.thinks === true) return oneOf([`${capital(named())} is thinking${again}`, `Thinking${again}`], room);
    // What Omega does itself before it asks (e.g. starting an MCP server).
    if (activity?.answerWait !== undefined && !activity.answerWait.text.endsWith(NOT_ANSWERED)) return capital(activity.answerWait.text);
    // What the person allowed is about to begin.
    if (s.repliedAt > 0 && now() - s.repliedAt < GOES_ON_MS) return "Going on";
    // Clean single waiting line: the elapsed clock stands beside it on the live row.
    if (again !== "") return oneOf([`Waiting for ${named()}${again}`, `Waiting${again}`], room);
    return oneOf([`Waiting for ${named()}`, "Waiting for the model", "Waiting"], room);
  };

  let hadSigns = false;
  const aboutModel = (room = Number.POSITIVE_INFINITY): string | undefined => {
    const { run } = s;
    const isAsked = signs() !== undefined;
    hadSigns ||= isAsked;
    if (run?.phase !== "working" || !hadSigns) return undefined;
    if (s.approvals.size > 0 || s.running.size > 0 || agentsWork()) return undefined;
    // Right before the request goes out, and right after the last word: the words stay the same.
    if (!isAsked && s.written.chars === 0 && !(run.steps === 0 && now() - run.startedAt < LIVE_FROM_MS)) return undefined;
    noteThinking();
    const call = callBeingWritten();
    if (call !== undefined) return callWords(call, "");
    return modelWords(run, room - TIME_BESIDE, room);
  };

  return {
    rows,
    aboutModel,
    awaitsFirstWord,
    showsText,
    thoughtEnds,
    forget: () => {
      live = undefined;
      thought = undefined;
      tallest = 0;
      ownWorkUntil = 0;
    },
  };
}

const textOf = (words: Wording): string =>
  typeof words === "string" ? words : words.map((word) => (typeof word === "string" ? word : word.text)).join("");

/** `src/cart.js, src/tax.js`, by their own names when that is too long, and `cart.js and 9 more` when it still is. */
function fileWords(files: readonly string[], room: number): Wording {
  const inBlue = (names: readonly string[]): readonly Word[] =>
    names.flatMap((text, index) => [...(index === 0 ? [] : [{ text: ", " }]), { text, tone: "omega" as const }]);
  const fits = (words: readonly Word[]): boolean => cells(textOf(words)) <= room;
  const short = shortNames(files);
  for (const names of [files, short]) if (names.length <= 3 && fits(inBlue(names))) return inBlue(names);
  const more = files.length < 2 ? "" : ` and ${count(files.length - 1)} more`;
  return [{ text: fit(short[0]!, Math.max(6, room - cells(more))), tone: "omega" }, ...(more === "" ? [] : [{ text: more }])];
}

/** How held-request.ts says it of a request that waits for its first word. */
const NOT_ANSWERED = " has not answered yet";

/** Why a request is sent again, in front of "trying again" (the reasons are those of turn-retry-reason.ts). Nothing where nobody knows it. */
const whyAgain = (reason: string): string =>
  /line dropped/iu.test(reason)
    ? "The line dropped, "
    : /overload/iu.test(reason)
      ? "The service is overloaded, "
      : /rate limit|pause/iu.test(reason)
      ? "Too many requests at the service, "
      : /server error/iu.test(reason)
        ? "The service has trouble, "
        : /network/iu.test(reason)
          ? "No connection to the service, "
          : /timed out|went quiet|not answer/iu.test(reason)
            ? "The service does not answer, "
            : "";

/** What Omega says itself of a command that did not end by itself (step-words.ts). */
const OWN_REASON = /^it (?:took too long and was ended|was ended from outside|crashed)$/u;

/**
 * `npm test failed: “Cannot find package 'left-pad'”`, when that was the last step: often it is why Omega asks again, with almost
 * the same command. The reason stands there only when it is known and there is room for all of it. It stands in marks, because the
 * command has written it: beside a question nothing may look like advice of Omega. A search that found nothing is no failure.
 */
function failedJustNow(run: Run | undefined, room: number): string | undefined {
  const last = run?.lastStep;
  if (last?.kind !== "run" || last.end.state !== "failed" || last.command?.effect === "looks")
    return undefined;
  const why = whyFailed(last);
  const failed = `${commandAtStart(nameOf(last))} failed`;
  if (why === undefined) return failed;
  const whole = `${failed}: ${OWN_REASON.test(why) ? why : quoted(why)}`;
  return cells(whole) <= room ? whole : failed;
}

/** How often this command failed without a success in between. */
function timesInARow(run: Run, done: DoneStep): number {
  return run.failedInARow.get(done.call ?? done.about) ?? 0;
}

export function pausedWords(run: Run): string {
  return `Paused after ${plural(run.stepLimit ?? run.steps, "step")}, the limit for one go`;
}

/** `npm run migrate was cut off after 9s, it may have done a part of its work.` and `The 2 changed files stay.`, in as few rows as fit. */
function leftWords(run: Run, room: number): readonly string[] {
  const { cut, files } = run;
  const after = cut === undefined ? "" : ` was cut off after ${longTime(cut.afterMs)}`;
  const whole = `${after}, it may have done a part of its work.`;
  const end = room >= cells(whole) + 16 ? whole : after;
  const lost = cut === undefined ? "" : `${commandAtStart(fit(cut.about, room - cells(end)))}${end}`;
  const names = files.names();
  const stays =
    files.size === 0
      ? ""
      : files.size === 1 && names.length === 1
        ? "The changed file stays."
        : `The ${count(files.size)} changed files stay.`;
  const both = [lost, stays].filter((part) => part !== "");
  return cells(both.join(" ")) <= room ? both.slice(0, 1).map(() => both.join(" ")) : both;
}

/** A time that is already over at once is no news. */
const LIVE_FROM_MS = 3_000;
/** So long without any sign of the service the row says so. */
const QUIET_MS = 10_000;
/** Between two words of an answer before naming a pause (stay calm across normal 10–30s Opus thinking/tool gaps). */
const PAUSE_MS = 60_000;
/** A generic "Preparing the next step" call delta that stops updating yields back to waiting/thinking. */
const NEXT_STEP_STALE_MS = 15_000;
/** From then on it helps to know that the service is there. */
const SIGNS_AFTER_MS = 8_000;
const WORDS_FROM = 10;
const AFTER_A_REPLY_MS = 5_000;
const GOES_ON_MS = 1_500;

const PAUSED_NEXT = [
  "/continue goes on where it was, or write something else",
  "/continue goes on, or write something else",
  "/continue goes on",
];
const PAUSED_DOWN = ["Down: go on where it was · or write something else", "Down: go on"];
const STOPPED_NEXT = ["/continue goes on, or write what it should do instead", "/continue goes on"];
const STOPPED_DOWN = [
  "Down: go on where it was · or write what it should do instead",
  "Down: go on · or write what to do instead",
  "Down: go on",
];

/** What runs now: `Running npm test`, `Reading cart.js and tax.js`, `Running a Python script`. */
function runningWords(running: readonly RunningStep[], room: number): string {
  const first = running[0]!;
  const same = running.every(({ kind }) => kind === first.kind);
  if (running.length > 1 && same) {
    if (first.kind === "read") {
      const names = `Reading ${listOf(shortNames(running.map(({ row }) => row.what)))}`;
      return running.length <= 3 && cells(names) <= room ? names : `Reading ${plural(running.length, "file")}`;
    }
    if (first.kind === "run") return `Running ${plural(running.length, "command")}`;
  }
  const more = running.length > 1 ? ` and ${count(running.length - 1)} more` : "";
  const words = runsAgents(first.row.tool ?? "")
    ? "Getting the agents ready"
    : capital(
        stepPhrase(
          { kind: first.kind, about: first.row.what, command: first.command },
          "running",
        ).join(" "),
      );
  return fit(words, room - cells(more)) + more;
}

/** A command has a name of its own; "since cart.js" would say nothing. */
function resultName(step: DoneStep): string {
  return step.kind === "run" ? nameOf(step) : "the last step";
}

function nameOf(step: RunningStep | DoneStep): string {
  return stepName("about" in step ? step : { ...step, about: step.row.what });
}

/** A sentence that is still being written is not shown yet. */
function wholeSentences(text: string): string {
  return /^.*[.!?\u3002\uff01\uff1f](?=\s|$)/su.exec(text)?.[0] ?? "";
}

/** `The loader reads three files · 7s`: no full stop in front of what follows. */
function withoutStop(text: string, end: string): string {
  return end === "" ? text : text.replace(/[.:\u3002]+$/u, "");
}

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}
