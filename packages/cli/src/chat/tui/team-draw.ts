/**
 * The whole team board as rows of text (pure): on the left always the team, on the right what belongs to it. The number
 * of rows is that of the window less one, however many helpers and messages there are, and no row is wider than the window.
 */
import {
  cells,
  fit,
  fitRow,
  padEnd,
  padStart,
  spread,
  wrap,
  type Piece,
  type Row,
  type Tone,
} from "./team-cells.js";
import { teamRow } from "./error-safety.js";
import type { TeamInRun } from "./run-state.js";
import { involves, type TeamMessage, type TeamParty } from "./team-feed.js";
import {
  countWords,
  differentModels,
  FOLD_LEVELS,
  itemRows,
  placeOf,
  teamColumns,
  teamHeadRow,
  teamItems,
  type TeamItem,
  type TeamListChoice,
} from "./team-list.js";
import {
  countedTokens,
  endsIn,
  hasBegun,
  lastOf,
  QUIET_AFTER_MS,
  stateOf,
  modelSilence,
  nothingNew,
  timeOfHelper,
  tryName,
  type TeamBoardModel,
  type TeamCounts,
  type TeamHelper,
  type TeamTokens,
} from "./team-rows.js";
import {
  countOf,
  doingNow,
  money,
  plainNumber,
  teamClock,
  timeOfDay,
  tokenCount,
} from "./team-words.js";

/** What fills the right half instead of all messages. */
export type TeamReader =
  | { readonly kind: "message"; readonly no: number; readonly scroll: number }
  /** `step` once the chosen step is open; `scroll` in its output. */
  | {
      readonly kind: "helper";
      readonly id: TeamParty;
      readonly at?: number;
      readonly step?: string;
      readonly scroll?: number;
    };

/** Where the person is on the board. It outlives the component, so nothing is lost when the board is away for a moment. */
export interface TeamView extends TeamListChoice {
  readonly half: "team" | "messages";
  readonly chosen: string;
  /** The chosen message; undefined follows the newest. */
  readonly message?: number;
  /** The first message on the screen while the list stands still. */
  readonly top?: number;
  readonly reader?: TeamReader;
  /** The helper a message was opened from: Esc goes back to it. */
  readonly from?: TeamReader;
  readonly wide: boolean;
  /** Tasks and plain results of a large team are shown too. */
  readonly all: boolean;
  /** The line at the bottom: a search, or words for a helper. */
  readonly input?: {
    readonly mode: "search" | "write";
    readonly text: string;
    readonly to?: TeamParty;
  };
  /** A stop that waits for `y`. */
  readonly question?: { readonly helper?: TeamParty; readonly also?: string; readonly at: number };
  readonly notice?: string;
  /** What you have just stopped: a helper, or all of them. The last row says so until they have ended. */
  readonly stopping?: TeamParty | "all";
  readonly keysShown: boolean;
  /** The newest message when the board was closed the last time. */
  readonly seen: number;
}

export const FIRST_VIEW: TeamView = {
  half: "team",
  chosen: "",
  open: new Set(),
  sort: "who works for whom",
  filter: undefined,
  search: "",
  wide: false,
  all: false,
  keysShown: false,
  seen: 0,
};

export interface TeamScreen {
  readonly board: TeamBoardModel;
  /** How much of its file is read, 0 to 1. Until all of it is, nothing is said about its helpers: they would seem to work. */
  readonly part?: number | undefined;
  readonly view: TeamView;
  readonly columns: number;
  /** Of the window; the board takes one less. */
  readonly rows: number;
  readonly now: number;
  readonly model?: string;
  /** Other teams of this chat. */
  readonly others?: number;
  /** Helpers of other teams that work now. */
  readonly elsewhere?: number;
  readonly controls: boolean;
}

export interface TeamFrame {
  readonly rows: readonly Row[];
  /** What a click on a row hits: in the left half (or the only one), and in the right one from `rightAt` on. */
  readonly left: ReadonlyMap<number, string>;
  readonly right: ReadonlyMap<number, number>;
  readonly rightAt: number;
  readonly items: readonly TeamItem[];
  readonly messages: readonly TeamMessage[];
  /** The first message drawn. */
  readonly top: number | undefined;
  /** From which message on the list has to be drawn so that message `no` stands at its end; only while the list is drawn. */
  readonly topFor?: (no: number) => number;
}

const BESIDE_FROM = 100;
const TWO_ROWS_BELOW = 70;
const SMALL_COLUMNS = 60;
const SMALL_ROWS = 16;
/** With more helpers than this the messages show what matters, and tasks and plain results are a number. */
export const LARGE_TEAM = 12;
const MESSAGES_AT_LEAST = 8;
const DETAIL_ROWS = 7;

export function leftCells(columns: number): number {
  return Math.min(64, Math.max(45, 45 + Math.floor((columns - 110) / 3)));
}

export function drawTeam(screen: TeamScreen): TeamFrame {
  const { board, view, columns } = screen;
  const height = Math.max(4, screen.rows - 1);
  const beside = columns >= BESIDE_FROM && screen.rows >= SMALL_ROWS;
  const small = columns < SMALL_COLUMNS || screen.rows < SMALL_ROWS;
  if (screen.part !== undefined) return readingFrame(screen, screen.part, height);
  const feed = feedOf(screen);
  const frame = {
    left: new Map<number, string>(),
    right: new Map<number, number>(),
    rightAt: 0,
    messages: feed,
    items: [] as readonly TeamItem[],
    top: undefined as number | undefined,
  };
  const head = [titleRow(screen), numbersRow(screen)];
  const foot = [footRow(screen)];
  const body = height - head.length - 1 - (small ? 0 : 1);
  const rule = (text: string): Row => [{ text, tone: "line" }];

  if (view.keysShown) {
    const keys = keyRows(columns).slice(0, height - 3);
    return {
      ...frame,
      rows: [
        ...head,
        rule("─".repeat(columns)),
        ...filled(keys, height - 4, columns),
        softRow(" any key goes back"),
      ].map((row) => fitRow(row, columns)),
    };
  }
  if (
    (view.wide && view.reader !== undefined) ||
    (small && (view.half === "messages" || view.reader !== undefined))
  ) {
    const part = rightPart(screen, columns, height - 4, frame, head.length + 1);
    return {
      ...frame,
      ...part.frame,
      rows: [...head, rule("─".repeat(columns)), ...part.rows, ...foot].map((row) =>
        fitRow(row, columns),
      ),
    };
  }
  if (beside) {
    const width = leftCells(columns);
    const left = leftPart(screen, width, body - 1, frame.left, head.length + 1, false);
    const right = rightPart(
      screen,
      columns - width - 2,
      body - 1,
      { ...frame, items: left.items },
      head.length + 1,
    );
    const rows = [...head, rule(`${"─".repeat(width + 1)}┬${"─".repeat(columns - width - 2)}`)];
    for (let index = 0; index < body - 1; index += 1)
      rows.push([
        ...fitRow(left.rows[index] ?? [], width),
        { text: " │", tone: "line" },
        ...(right.rows[index] ?? []),
      ]);
    rows.push(rule(`${"─".repeat(width + 1)}┴${"─".repeat(columns - width - 2)}`), ...foot);
    return {
      ...frame,
      ...right.frame,
      items: left.items,
      rightAt: width + 2,
      rows: rows.map((row) => fitRow(row, columns)),
    };
  }
  if (small) {
    const left = leftPart(screen, columns, height - 3, frame.left, head.length, true);
    return {
      ...frame,
      items: left.items,
      rows: [...head, ...left.rows, ...foot].map((row) => fitRow(row, columns)),
    };
  }
  // One below the other: the team takes what it needs, at most half; the messages keep their rows.
  const room = height - 5;
  const forTeam = Math.max(
    4,
    Math.min(
      room - MESSAGES_AT_LEAST,
      Math.max(Math.floor(height / 2), room - MESSAGES_AT_LEAST - 4),
    ),
  );
  const left = leftPart(
    screen,
    columns,
    forTeam,
    frame.left,
    head.length,
    columns >= TWO_ROWS_BELOW,
  );
  const teamRows = [...left.rows];
  while (teamRows.length > 0 && teamRows.at(-1)?.length === 0) teamRows.pop();
  const right = rightPart(
    screen,
    columns,
    room - teamRows.length,
    { ...frame, items: left.items },
    head.length + teamRows.length + 1,
  );
  return {
    ...frame,
    ...right.frame,
    items: left.items,
    rows: [
      ...head,
      ...teamRows,
      rule("─".repeat(columns)),
      ...right.rows,
      rule("─".repeat(columns)),
      ...foot,
    ]
      .slice(0, height)
      .map((row) => fitRow(row, columns)),
  };
}

/** A team of another day that is long: its file is read between the keys, and the board says how far it is. */
function readingFrame(
  { board, now, columns }: TeamScreen,
  part: number,
  height: number,
): TeamFrame {
  const began = `${dayOf(board.startedAt, now)}${timeOfDay(board.startedAt)}`;
  const rows: Row[] = [
    headRow(board, began, columns),
    softRow(`  Reading this team, it is long · ${Math.floor(part * 100)}%`),
    [{ text: "─".repeat(columns), tone: "line" }],
    ...filled([], height - 4, columns),
    softRow(" Esc back"),
  ];
  return {
    rows: rows.map((row) => fitRow(row, columns)),
    left: new Map(),
    right: new Map(),
    rightAt: 0,
    items: [],
    messages: [],
    top: undefined,
  };
}

function softRow(text: string): Row {
  return [{ text, tone: "soft" }];
}

function filled(rows: readonly Row[], height: number, width: number): Row[] {
  const shown = rows.slice(0, height).map((row) => fitRow(row, width, false));
  while (shown.length < height) shown.push([]);
  return shown;
}

/** The first row of the board: what the team is for, how long, the way out. */
function titleRow({ board, now, columns }: TeamScreen): Row {
  const time =
    board.endedAt === undefined
      ? teamClock(now - board.startedAt)
      : `${dayOf(board.startedAt, now)}${timeOfDay(board.startedAt)} to ${timeOfDay(board.endedAt)}`;
  return headRow(board, time, columns);
}

function headRow(board: TeamBoardModel, time: string, columns: number): Row {
  return spread(
    [
      { text: "▌ ", tone: "title" },
      { text: "Team", tone: "title", bold: true },
      { text: `   ${teamRow(board.job, 400)}` },
    ],
    [{ text: `${time} · Esc back`, tone: "soft" }],
    columns,
  );
}

function dayOf(at: number, now: number): string {
  const day = new Date(at);
  return day.toDateString() === new Date(now).toDateString()
    ? ""
    : `${day.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, `;
}

/** How the team stands, in numbers that count everybody. */
export function teamNumbers(board: TeamBoardModel, narrow = false): string {
  const counts = board.counts();
  const asks = board.omegaAsks === undefined ? [] : ["Omega asks something"];
  if (counts.all === 0)
    return [
      ...asks,
      board.endedAt === undefined ? "the team is being put together" : "no helper began",
    ].join(" · ");
  const root = board.roots.length === 1 ? board.roots[0] : undefined;
  if (root?.before !== undefined) {
    const tries = [`${capital(tryName(root.attempt))}: ${countWords(counts, false).join(" · ")}`];
    for (
      let before: typeof root.before | undefined = root.before;
      before !== undefined;
      before = before.before
    ) {
      const earlier = board.counts(board.current([before]));
      const none = earlier.all - earlier.done;
      tries.push(
        `${capital(tryName(before.attempt))}: ${plainNumber(earlier.done)} done${none > 0 ? ` · ${plainNumber(none)} gave no result` : ""}`,
      );
    }
    return [...asks, tries.join("      ")].join(" · ");
  }
  if (counts.all === 1 && board.endedAt === undefined && board.toBegin === 0) {
    const [words = ""] = countWords(counts, false);
    return [
      ...asks,
      "1 helper so far",
      words.replace(/^1 /u, "it ").replace("it done", "it is done"),
    ].join(" · ");
  }
  return [...asks, ...standing(board, counts, board.endedAt === undefined, narrow)].join(" · ");
}

/** All tasks of the team, once it is known that some have not begun: `212 done` alone sounds like nearly everything. */
function tasksOf({ toBegin }: TeamBoardModel, { all, notBegun }: TeamCounts): number | undefined {
  return toBegin + notBegun === 0 ? undefined : all + toBegin;
}

/**
 * The numbers of the whole team. What was never begun is said, or a team that was cut off looks nearly finished; where not
 * all of them fit it stands right behind the done ones.
 */
function standing(
  board: TeamBoardModel,
  counts: TeamCounts,
  soFar: boolean,
  narrow = false,
): readonly string[] {
  const { toBegin } = board;
  const rest = notBegunOf(board, counts);
  const words = countWords({ ...counts, notBegun: rest }, soFar, tasksOf(board, counts));
  if (narrow && rest > 0) words.splice(counts.needsYou > 0 ? 2 : 1, 0, ...words.splice(-1));
  return board.endedAt !== undefined || toBegin === 0
    ? words
    : [...words, `${plainNumber(toBegin)} to come`];
}

/** Tasks that nobody began and nobody will: those nobody had, once the team has ended, and those that were stopped before their turn. */
function notBegunOf({ toBegin, endedAt }: TeamBoardModel, { notBegun }: TeamCounts): number {
  return endedAt === undefined ? notBegun : notBegun + toBegin;
}

function capital(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** Model, tokens and money of the whole message, as much of it as is known and as fits into `room`: the numbers of the helpers go first. */
function spentWords({ board, model }: TeamScreen, room: number): string {
  const count = board.tokens === undefined ? undefined : countedTokens(board.tokens);
  const tokens =
    count === undefined ? [] : [count === "?" ? "tokens not reported" : `${count} tokens`];
  const cost =
    board.tokens === undefined
      ? []
      : board.planPays
        ? ["your plan pays"]
        : board.tokens.usd === undefined
          ? ["price not known"]
          : board.tokens.usd === 0
            ? []
            : [`${money(board.tokens.usd)} so far`];
  const names = model === undefined || differentModels(board) ? [] : [model];
  return (
    [
      [...names, ...tokens, ...cost],
      [...tokens, ...cost],
      tokens,
      [count === "?" ? "" : (count ?? "")],
    ]
      .map((words) => words.join(" · "))
      .find((words) => cells(words) <= room) ?? ""
  );
}

/** What was spent has at least this much room. */
const SPENT_CELLS = 6;

function numbersRow(screen: TeamScreen): Row {
  const { board, columns } = screen;
  const how =
    board.endedHow === "stopped by you"
      ? "You stopped it"
      : board.endedHow === "closed"
        ? "Omega was closed"
        : "Ended";
  const ended =
    board.endedAt === undefined
      ? goesOn(board)
        ? "In the background · "
        : ""
      : `${how} after ${teamClock(board.endedAt - board.startedAt)} · `;
  const counts = board.counts();
  const tone: Tone = counts.needsYou > 0 || board.omegaAsks !== undefined ? "need" : "text";
  const words = teamNumbers(board);
  // How long it took goes before a number does: the row above says from when to when.
  const numbers =
    [
      `  ${ended}${words}`,
      `  ${board.endedAt === undefined ? "" : `${how} · `}${words}`,
      `  ${words}`,
    ].find((row) => cells(row) <= columns - SPENT_CELLS - 1) ?? `  ${teamNumbers(board, true)}`;
  const spent = spentWords(screen, Math.max(SPENT_CELLS, columns - cells(numbers) - 1));
  return spread(
    [{ text: numbers, tone, bold: tone === "need" }],
    [{ text: spent, tone: "soft" }],
    columns,
  );
}

/** Its message is over, or it never had one, and background tasks still work. */
function goesOn(board: TeamBoardModel): boolean {
  return board.over !== undefined && board.endedAt === undefined;
}

interface LeftPart {
  readonly rows: readonly Row[];
  readonly items: readonly TeamItem[];
}

function leftPart(
  { board, view, now }: TeamScreen,
  width: number,
  height: number,
  hits: Map<number, string>,
  from: number,
  inline: boolean,
): LeftPart {
  const size = (items: readonly TeamItem[]): number =>
    items.reduce((sum, item) => sum + (item.two && !(inline && item.kind !== "omega") ? 2 : 1), 0);
  let level = 0;
  let items = teamItems(board, view, level, now);
  // The task of the chosen one keeps its row; with seven rows free there is more about it.
  const room = height - 2;
  while (size(items) > room && level < FOLD_LEVELS) {
    level += 1;
    items = teamItems(board, view, level, now);
  }
  const chosen = placeOf(items, view.chosen);
  const longest = items.reduce(
    (most, item) =>
      item.kind === "omega" ? most : Math.max(most, cells(item.rails) + cells(item.name)),
    0,
  );
  const columns = teamColumns(width, inline, longest, board.tokens !== undefined);
  const { first, last } = windowOf(items, chosen, room, (item) =>
    item.two && !(inline && item.kind !== "omega") ? 2 : 1,
  );
  const rows: Row[] = [
    teamHeadRow(
      columns,
      titleOf(
        view,
        items.length > last - first + 1
          ? `${plainNumber(chosen + 1)} of ${plainNumber(items.length)}`
          : "",
      ),
    ),
  ];
  for (const item of items.slice(first, last + 1)) {
    for (const row of itemRows(board, item, columns, now, item.key === items[chosen]?.key)) {
      hits.set(from + rows.length, item.key);
      rows.push(row);
    }
  }
  const free = height - rows.length;
  const about = aboutChosen(board, items[chosen], now, width);
  if (free >= DETAIL_ROWS && !inline && about.length > 0)
    rows.push(
      [],
      [{ text: `  ${"─".repeat(width - 3)}`, tone: "line" }],
      ...about.slice(0, free - 2),
    );
  else if (free > 0) {
    const task = items[chosen]?.helper?.task ?? "";
    while (rows.length < height - 1 && !inline) rows.push([]);
    if (task !== "")
      rows.push([{ text: "  Task  ", tone: "soft" }, { text: fit(task, width - 9) }]);
  }
  while (rows.length < height) rows.push([]);
  return { rows: rows.slice(0, height), items };
}

function titleOf(view: TeamView, place: string): string {
  const said = [
    view.search !== "" ? `“${view.search}”` : "",
    view.filter ?? "",
    view.sort !== "who works for whom" ? `by ${view.sort}` : "",
    place,
  ].filter((part) => part !== "");
  return ["TEAM", ...said].join(" · ");
}

/** The rows around the chosen one that fit. */
function windowOf<T>(
  items: readonly T[],
  chosen: number,
  room: number,
  rowsOf: (item: T) => number,
): { readonly first: number; readonly last: number } {
  let first = chosen;
  let last = chosen;
  let used = items[chosen] === undefined ? 0 : rowsOf(items[chosen]);
  for (let grew = true; grew; ) {
    grew = false;
    const before = items[first - 1];
    // A third of the rows stays below the chosen one, so what comes next is in sight.
    if (
      before !== undefined &&
      used + rowsOf(before) <= room &&
      (last === items.length - 1 || last - chosen >= (chosen - first) / 2)
    ) {
      used += rowsOf(before);
      first -= 1;
      grew = true;
    }
    const after = items[last + 1];
    if (after !== undefined && used + rowsOf(after) <= room) {
      used += rowsOf(after);
      last += 1;
      grew = true;
    } else if (!grew && before !== undefined && used + rowsOf(before) <= room) {
      used += rowsOf(before);
      first -= 1;
      grew = true;
    }
  }
  return { first, last };
}

/** What stands under the team about the chosen one. */
function aboutChosen(
  board: TeamBoardModel,
  item: TeamItem | undefined,
  now: number,
  width: number,
): readonly Row[] {
  const rows: Row[] = [];
  const say = (label: string, text: string, most = 1): void => {
    wrap(text, width - 11, most).forEach((line, index) =>
      rows.push([
        { text: padEnd(index === 0 ? `  ${label}` : "", 10), tone: "soft" },
        { text: line },
      ]),
    );
  };
  const helper = item?.helper;
  if (helper !== undefined) {
    rows.push([{ text: `  ${helper.name}`, bold: true }]);
    if (helper.task !== "") say("Task", helper.task, 4);
    if (helper.may !== undefined) say("May", helper.may);
    if (helper.stepCount > 0)
      say(
        "Did",
        `${countOf(helper.stepCount, "step")}${helper.changed.size > 0 ? `, changed ${[...helper.changed].map((file) => file.split("/").at(-1)).join(", ")}` : ""}`,
        2,
      );
    if (helper.tokens !== undefined) say("Used", usedWords(helper.tokens), 2);
    say("Talked", talkOf(board, helper), 2);
    const quiet = now - helper.heardAt;
    if (helper.end === undefined && hasBegun(helper) && quiet >= QUIET_AFTER_MS)
      say("Quiet", `nothing heard of it for ${teamClock(quiet)}`);
    const left = endsIn(helper, now);
    if (left !== undefined) say("Ends", `in ${teamClock(left)}, that is Omega's limit`);
    if (helper.end !== undefined && helper.reason !== undefined && helper.end !== "unconfirmed")
      say("Why", helper.reason, 2);
    return rows;
  }
  if (item?.kind === "omega" && board.endedAt !== undefined) {
    const all = [...board.current()];
    const files = [...new Set(all.flatMap((one) => [...one.changed]))];
    const missing = all
      .filter(gaveNothing)
      .map((one) => `${one.name}, ${one.reason ?? "no result"}`);
    const rest = notBegunOf(board, board.counts());
    rows.push([{ text: "  What came out", bold: true }]);
    if (files.length > 0) say("Files", files.map((file) => file.split("/").at(-1)).join(", "), 2);
    say("Failed", missing.length === 0 ? "nobody" : missing.join("; "), 3);
    if (rest > 0) say("Rest", neverBegun(board, all, rest), 2);
    if (board.answeredBefore) rows.push(...resultRows(all, width));
    else if (!board.byHand) say("Answer", board.answer === undefined ? "none" : "in the chat");
    return rows;
  }
  if (item?.team !== undefined || item?.of !== undefined) {
    rows.push([{ text: `  ${capital(item.name)}`, bold: true }]);
    if (item.team !== undefined && item.team.about !== "") say("Task", item.team.about, 4);
    say(
      "Now",
      `${countOf(item.of?.length ?? 0, "helper")}: ${countWords(board.counts(item.of ?? []), false).join(", ")}`,
      2,
    );
    return rows;
  }
  return rows;
}

/** Results that are named under the team; the messages have all of them, whole. */
const RESULTS_NAMED = 8;

/** What each background task found, one row each: Omega had answered before they were done. */
function resultRows(all: readonly TeamHelper[], width: number): readonly Row[] {
  const found = all.filter((one) => isBackgroundTask(one) && one.sentence !== undefined);
  if (found.length === 0) return [];
  const named = found.length > RESULTS_NAMED ? found.slice(0, RESULTS_NAMED - 1) : found;
  return [
    softRow("  Results, each one whole in the messages:"),
    ...named.map(
      ({ name, sentence }): Row => [{ text: fit(`    ${name}: “${sentence}”`, width - 1) }],
    ),
    ...(named.length < found.length
      ? [softRow(`    and ${plainNumber(found.length - named.length)} more`)]
      : []),
  ];
}

/** It worked, or was to, and there is no result of it. */
function gaveNothing({ end }: TeamHelper): boolean {
  return end !== "done" && end !== "unconfirmed" && end !== "not begun";
}

/** `81 tasks were never begun: Omega's time limit for this team`. */
function neverBegun(board: TeamBoardModel, all: readonly TeamHelper[], rest: number): string {
  const limit = all.find((one) => /^Omega's .*limit/u.test(one.reason ?? ""))?.reason;
  const why =
    board.endedHow === "stopped by you" || board.over?.how === "stopped by you"
      ? "you stopped the team"
      : board.endedHow === "closed"
        ? "Omega was closed"
        : limit?.replace(/, .*$/u, "");
  return `${countOf(rest, "task")} ${rest === 1 ? "was" : "were"} never begun${why === undefined ? "" : `: ${why}`}`;
}

function usedWords({ input, output, cached, unknown }: TeamTokens): string {
  if (input + output === 0) return "the provider does not say how many tokens";
  const cache = cached > 0 ? `, ${tokenCount(cached)} of them from the cache` : "";
  return `${unknown > 0 ? "at least " : ""}${tokenCount(input)} tokens in${cache}, ${tokenCount(output)} out`;
}

function talkOf(board: TeamBoardModel, helper: TeamHelper): string {
  if (helper.asked.size === 0 && helper.answered.size === 0)
    return helper.team.talk ? "with nobody" : "with nobody, these helpers cannot ask each other";
  const parties = new Set([...helper.asked.keys(), ...helper.answered.keys()]);
  return [...parties]
    .map((party) => {
      const asked = helper.asked.get(party) ?? 0;
      const answered = helper.answered.get(party) ?? 0;
      return `${board.nameOf(party)}: ${[...(asked > 0 ? [countOf(asked, "question")] : []), ...(answered > 0 ? [countOf(answered, "answer")] : [])].join(", ")}`;
    })
    .join("; ");
}

/** The messages that are shown now, oldest first: what is drawn, and what every key and click goes by. */
export function feedOf({
  board,
  view,
}: Pick<TeamScreen, "board" | "view">): readonly TeamMessage[] {
  const words = view.search.toLowerCase();
  const list = board.feed.shown({ folded: isFolded(board, view) });
  const reports = !view.all && onlyReports(board);
  return words === "" && !reports
    ? list
    : list.filter(
        (message) =>
          !(reports && NO_REPORTS.has(message.kind)) &&
          (words === "" ||
            [message.text, message.note ?? "", ...(message.tasks ?? [])].some((text) =>
              text.toLowerCase().includes(words),
            )),
      );
}

function isFolded(board: TeamBoardModel, view: TeamView): boolean {
  return !view.all && board.helpers.size > LARGE_TEAM && board.feed.countOf("question") > 0;
}

/** These helpers can only report to Omega: each report is one row, and what they were told is a number above them. */
function onlyReports(board: TeamBoardModel): boolean {
  return !board.talk && board.feed.countOf("question") === 0 && board.helpers.size > 0;
}
const NO_REPORTS: ReadonlySet<TeamMessage["kind"]> = new Set(["tasks", "wish"]);

/** The message that is marked: the chosen one, or the one before it while that is folded away; the newest while nobody chose one. */
export function markedMessage(
  list: readonly TeamMessage[],
  no: number | undefined,
): TeamMessage | undefined {
  return no === undefined ? list.at(-1) : (lastOf(list, (message) => message.no <= no) ?? list[0]);
}

/** How many messages there are of the kinds that are shown, with those that are no longer in memory. */
function countShown({ board, view }: TeamScreen, list: readonly TeamMessage[]): number {
  if (view.search !== "") return list.length;
  const { feed } = board;
  const hidden = isFolded(board, view)
    ? feed.countOf("tasks") + feed.countOf("result")
    : !view.all && onlyReports(board)
      ? feed.countOf("tasks") + feed.countOf("wish")
      : 0;
  return Math.max(list.length, feed.total - hidden);
}

type RightFrame = Pick<TeamFrame, "top" | "topFor">;

interface RightInput {
  readonly right: Map<number, number>;
  readonly messages: readonly TeamMessage[];
  readonly items: readonly TeamItem[];
}

function rightPart(
  screen: TeamScreen,
  width: number,
  height: number,
  frame: RightInput,
  from: number,
): { readonly rows: readonly Row[]; readonly frame: RightFrame } {
  const { board, view } = screen;
  const pad = (row: Row): Row => [{ text: " " }, ...row];
  if (view.reader?.kind === "message") {
    const message = board.feed.get(view.reader.no);
    if (message !== undefined)
      return {
        rows: filled(
          messageReader(screen, message, view.reader.scroll, width - 1, height, frame.messages).map(
            pad,
          ),
          height,
          width,
        ),
        frame: { top: undefined },
      };
  }
  if (view.reader?.kind === "helper") {
    const helper = board.helper(view.reader.id);
    if (helper !== undefined)
      return {
        rows: filled(
          (view.reader.step === undefined
            ? helperReader(screen, helper, view.reader.at, width - 1, height)
            : stepReader(
                screen,
                helper,
                view.reader.step,
                view.reader.scroll ?? 0,
                width - 1,
                height,
              )
          ).map(pad),
          height,
          width,
        ),
        frame: { top: undefined },
      };
  }
  return feedPart(screen, width, height, frame, from);
}

/** Names of several helpers stand there when they are not longer than this together. */
const NAMES_CELLS = 44;

/** Who said it to whom: `Cart tester → Login tester · answer, after 7s`. */
export function whoToWhom(board: TeamBoardModel, message: TeamMessage): string {
  // The team stands behind a name only where nothing else in the row says which one it is.
  const teamOf = (party: TeamParty): TeamParty => board.helper(party)?.team.id ?? party;
  const to = message.to
    .slice(0, 5)
    .map((party) => board.nameOf(party, teamOf(party) !== message.from));
  const names =
    message.to.length > 1 && to.join(", ").length > NAMES_CELLS
      ? `${to[0]} and ${countOf(message.to.length - 1, "other")}`
      : to.join(", ");
  const from = board.nameOf(
    message.from,
    !message.to.some((party) => teamOf(party) === teamOf(message.from)),
  );
  switch (message.kind) {
    case "tasks":
      return `${from} → ${names}${to.length === 1 ? " · task" : ""}`;
    case "try":
      return `Omega starts a ${message.note?.split("\n")[0] ?? "new try"}`;
    case "check":
    case "gap":
      return message.note ?? "Omega checked it";
    case "question":
      return `${from} → ${names} · question`;
    case "answer":
      return `${from} → ${names} · answer${message.afterMs !== undefined ? `, after ${teamClock(message.afterMs)}` : ""}`;
    case "needs":
      return `${from} → you · needs your yes`;
    case "final":
      return "Omega → you · its answer in the chat";
    case "wish":
    case "allowed":
    case "said":
      return `${from} → ${names}`;
    default:
      return `${from} → ${names} · ${message.kind}`;
  }
}

/** In front of what somebody else wrote; Omega's own words never have it. */
const SAID: Piece = { text: "│ ", tone: "soft" };

const MOST_ROWS: Partial<Record<TeamMessage["kind"], number>> = { result: 6, final: 6, wish: 4 };

/** One message in the list: who to whom, then its words behind a thin line. */
function messageRows(
  screen: TeamScreen,
  message: TeamMessage,
  width: number,
  marked: boolean,
): readonly Row[] {
  const { board, view } = screen;
  const mine =
    view.half === "team" &&
    board.helper(view.chosen) !== undefined &&
    (message.from === view.chosen || message.to.includes(view.chosen));
  const mark = marked ? "›" : mine ? "•" : " ";
  const tone: Tone = message.kind === "failed" ? "bad" : message.kind === "needs" ? "need" : "text";
  const head: Row = [
    { text: mark, tone: "title", bold: true },
    { text: `${timeOfDay(message.at)}  `, tone: "soft" },
    { text: whoToWhom(board, message), tone, bold: mine || tone === "need" },
  ];
  const inset = 8;
  const under = (text: string, foreign: boolean): Row =>
    foreign
      ? [{ text: " ".repeat(inset) }, SAID, { text }]
      : [{ text: `${" ".repeat(inset)}  ` }, { text, tone: "soft" }];
  const room = width - inset - 2;
  const said: Row[] = [];
  if (message.kind === "tasks" && message.to.length > 1)
    said.push(under(`${message.to.length} tasks · Enter opens them`, false));
  if (message.text !== "") {
    const most = MOST_ROWS[message.kind] ?? 4;
    const lines = wrap(message.text, room).filter((line) => line !== "");
    said.push(
      ...(lines.length <= most ? lines : lines.slice(0, most - 1)).map((line) => under(line, true)),
    );
    if (lines.length > most)
      said.push(under(`… ${plainNumber(lines.length - most + 1)} more lines`, false));
  }
  const note =
    message.kind === "try"
      ? (message.note?.split("\n").slice(1) ?? [])
      : message.kind === "check" || message.kind === "gap"
        ? []
        : message.note === undefined || message.note === ""
          ? []
          : [message.note];
  for (const line of note)
    if (line !== "") said.push(...wrap(line, room, 3).map((part) => under(part, false)));
  return [head, ...said];
}

function feedPart(
  screen: TeamScreen,
  width: number,
  height: number,
  frame: RightInput,
  from: number,
): { readonly rows: readonly Row[]; readonly frame: RightFrame } {
  const { board, view, columns } = screen;
  const { feed } = board;
  const beside = columns >= BESIDE_FROM;
  const shown = frame.messages;
  const compact = onlyReports(board);
  const heads: Row[] = [];
  const say = (text: string): void => {
    for (const line of wrap(text, width - 3)) heads.push(softRow(` ${beside ? "" : " "}${line}`));
  };
  if (board.treeOnly) say("What they say to each other does not reach this window.");
  else if (board.helpers.size === 0 && board.endedAt === undefined)
    say(
      "No helper has begun yet. Omega cuts the job into tasks and chooses the helpers. This can take a minute or two.",
    );
  else if (compact) {
    say("These helpers cannot talk to each other.");
    say("Each one reports to Omega.");
    heads.push([]);
  }
  const forming = board.helpers.size === 0;
  const room = Math.max(1, height - 1 - heads.length);

  const marked = view.half === "messages" ? markedMessage(shown, view.message)?.no : undefined;
  const newFrom = view.seen > 0 ? firstNew(shown, view.seen) : undefined;
  const all = countShown(screen, shown);
  const older = all - shown.length;
  const rowsOf = (message: TeamMessage): readonly Row[] => {
    const isMarked = message.no === marked;
    const rows =
      compact && !view.all
        ? [reportRow(screen, message, width, isMarked)]
        : messageRows(screen, message, width, isMarked);
    return [
      ...(older > 0 && message.no === shown[0]?.no
        ? [softRow(`        ${plainNumber(older)} older ones cannot be shown any more`)]
        : []),
      ...(message.no === newFrom
        ? [[{ text: ` ${beside ? "" : " "}` }, ...inLine(" new since you last looked ", width - 3)]]
        : []),
      ...rows,
    ];
  };
  // From the first message that stands still, or from the newest upwards.
  const drawn: { readonly message: TeamMessage; readonly rows: readonly Row[] }[] = [];
  let used = 0;
  const start = view.top === undefined ? -1 : shown.findIndex((message) => message.no >= view.top!);
  if (start >= 0) {
    for (let index = start; index < shown.length && used < room; index += 1) {
      const rows = rowsOf(shown[index]!);
      drawn.push({ message: shown[index]!, rows });
      used += rows.length;
    }
  } else {
    for (let index = shown.length - 1; index >= 0; index -= 1) {
      const rows = rowsOf(shown[index]!);
      if (used + rows.length > room && drawn.length > 0) break;
      drawn.unshift({ message: shown[index]!, rows });
      used += rows.length;
    }
  }
  const body: Row[] = [];
  for (const { message, rows } of drawn)
    for (const row of rows) {
      if (body.length >= room) break;
      frame.right.set(from + 1 + (forming ? 0 : heads.length) + body.length, message.no);
      body.push(row);
    }
  // Upwards from the message that shall stand at the end, as many as fit: no more than one screen of them is laid out.
  const topFor = (no: number): number => {
    let index = shown.findIndex((message) => message.no === no);
    if (index === -1) return no;
    for (let left = room - rowsOf(shown[index]!).length; index > 0; index -= 1) {
      left -= rowsOf(shown[index - 1]!).length;
      if (left < 0) break;
    }
    return shown[index]!.no;
  };
  const first = drawn[0]?.message;
  const last = drawn.at(-1)?.message;
  const above =
    first === undefined
      ? 0
      : shown.findIndex((message) => message.no === first.no) + (all - shown.length);
  const below =
    last === undefined
      ? 0
      : shown.length - 1 - shown.findIndex((message) => message.no === last.no);
  const chosen =
    view.half === "team" ? frame.items[placeOf(frame.items, view.chosen)]?.helper : undefined;
  const withChosen =
    chosen === undefined || (compact && !view.all)
      ? 0
      : all === feed.total
        ? feed.countFor(chosen.id)
        : shown.filter((message) => involves(message, chosen.id)).length;
  const count = `${plainNumber(all)}${withChosen > 0 ? ` · ${plainNumber(withChosen)} with ${chosen?.name}` : ""}`;
  const folded =
    compact && !view.all
      ? `${countOf(feed.tasks, "task")} ${feed.tasks === 1 ? "is" : "are"} folded here`
      : isFolded(board, view)
        ? "a shows all of them"
        : "";
  const hint =
    below > 0
      ? `${plainNumber(below)} ${board.endedAt === undefined ? "new" : "more below"}, End`
      : folded !== ""
        ? folded
        : above > 0
          ? `${plainNumber(above)} earlier ${above === 1 ? "one" : "ones"} above`
          : board.endedAt === undefined
            ? "new ones come in below"
            : "";
  const title = spread(
    [{ text: ` ${beside ? "" : " "}` }, { text: "MESSAGES", bold: true }, { text: `  ${count}` }],
    hint === "" ? [] : [{ text: hint, tone: below > 0 ? "title" : "soft" }],
    width,
  );
  if (isFolded(board, view))
    heads.push([
      {
        text: `        ${plainNumber(feed.tasks)} tasks and ${plainNumber(feed.countOf("result"))} results are folded here`,
        tone: "soft",
      },
    ]);
  return {
    rows: filled(
      forming ? [title, ...body, [], ...heads] : [title, ...heads, ...body],
      height,
      width,
    ),
    frame: { top: first?.no, topFor },
  };
}

function firstNew(list: readonly TeamMessage[], seen: number): number | undefined {
  return list.find((message) => message.no > seen)?.no;
}

/** Words in the middle of a line. */
function inLine(text: string, width: number): Row {
  const side = Math.max(0, width - cells(text));
  return [
    { text: "─".repeat(Math.floor(side / 2)), tone: "line" },
    { text: fit(text, width), tone: "soft" },
    { text: "─".repeat(Math.ceil(side / 2)), tone: "line" },
  ];
}

/** A helper that can only report: one row, its name and the first sentence of what it found. */
function reportRow(screen: TeamScreen, message: TeamMessage, width: number, marked: boolean): Row {
  const { board, view } = screen;
  const helper = board.helper(message.from);
  if (helper === undefined) {
    const said =
      message.kind === "allowed" && message.note !== undefined ? ` · ${message.note}` : "";
    return [...(messageRows(screen, message, width, marked)[0] ?? []), { text: said }];
  }
  const mark = marked ? "›" : view.chosen === helper.id && view.half === "team" ? "•" : " ";
  const said =
    message.kind === "result"
      ? `“${helper.sentence ?? ""}”`
      : message.kind === "needs"
        ? `needs your yes: ${message.text}`
        : `${message.kind}: ${message.note ?? ""}`;
  return [
    { text: mark, tone: "title", bold: true },
    { text: `${timeOfDay(message.at)}  `, tone: "soft" },
    { text: padEnd(helper.name, 12) },
    { text: ` ${said}`, tone: message.kind === "failed" ? "bad" : "text" },
  ];
}

/** One message whole, with the answer under its question and the question over its answer. */
function messageReader(
  screen: TeamScreen,
  message: TeamMessage,
  scroll: number,
  width: number,
  height: number,
  list: readonly TeamMessage[],
): readonly Row[] {
  const { board } = screen;
  const all = countShown(screen, list);
  const at = list.findIndex((one) => one.no === message.no);
  // One that is opened from a helper need not be in the list.
  const place =
    at === -1 ? "" : ` ${plainNumber(at + 1 + all - list.length)} of ${plainNumber(all)}`;
  const said: Row[] = [];
  const add = (one: TeamMessage): void => {
    if (said.length > 0) said.push([]);
    said.push([
      {
        text: whoToWhom(board, one),
        bold: true,
        ...(one.kind === "failed" ? { tone: "bad" as const } : {}),
      },
    ]);
    one.tasks?.forEach((task, index) => {
      if (one.to.length > 1)
        said.push([{ text: `for ${board.nameOf(one.to[index] ?? "", true)}`, tone: "soft" }]);
      for (const line of wrap(task, width - 2)) said.push([SAID, { text: line }]);
    });
    const text = one.context === undefined ? one.text : `${one.text}\n\nContext: ${one.context}`;
    if (text !== "")
      for (const line of wrap(text, Math.min(width - 2, 90))) said.push([SAID, { text: line }]);
    if (one.shortened === true)
      said.push([{ text: "Older texts are no longer kept, their first lines are.", tone: "soft" }]);
    for (const line of (one.kind === "check" || one.kind === "gap" ? "" : (one.note ?? ""))
      .split("\n")
      .slice(one.kind === "try" ? 1 : 0))
      if (line !== "")
        said.push(...wrap(line, width).map((part): Row => [{ text: part, tone: "soft" }]));
  };
  const question = message.answers === undefined ? undefined : board.feed.get(message.answers);
  if (question !== undefined) add(question);
  add(message);
  if (message.kind === "question") {
    const answer = board.feed.kept.find((one) => one.answers === message.no);
    if (answer !== undefined) add(answer);
  }
  const room = height - 2;
  const from = Math.max(0, Math.min(scroll, said.length - room));
  const hint =
    said.length > room ? `lines ${from + 1} to ${from + room} of ${said.length}` : "↑ ↓ the others";
  return [
    spread(
      [
        { text: "MESSAGE", bold: true },
        {
          text: `${place} · ${timeOfDay(message.at, true)}`,
        },
      ],
      [{ text: hint, tone: "soft" }],
      width,
    ),
    [],
    ...said.slice(from, from + room),
  ];
}

/** One step whole: what ran, how it ended, and all it gave. */
function stepReader(
  { now }: TeamScreen,
  helper: TeamHelper,
  id: string,
  scroll: number,
  width: number,
  height: number,
): readonly Row[] {
  const step = helper.steps.find((one) => one.id === id);
  if (step === undefined) return [softRow("This step is no longer kept.")];
  const took = teamClock((step.endedAt ?? now) - step.at);
  const said: Row[] = wrap(
    `${step.endedAt === undefined ? step.words.doing : step.words.did} ${step.words.subject}`,
    width,
  ).map((line): Row => [{ text: line, bold: true }]);
  said.push(
    [
      {
        text:
          step.endedAt === undefined
            ? `running for ${took}`
            : `${step.ok === false ? "failed" : "done"} after ${took}`,
        tone: step.ok === false ? "bad" : "soft",
      },
    ],
    [],
  );
  if (step.output === undefined)
    said.push(
      softRow(
        step.endedAt === undefined
          ? "Nothing yet: its output comes when it has ended."
          : "Its output is no longer kept.",
      ),
    );
  else if (step.output.trim() === "") said.push(softRow("It gave nothing."));
  else for (const line of wrap(step.output, width - 2)) said.push([SAID, { text: line }]);
  const room = height - 2;
  const from = Math.max(0, Math.min(scroll, said.length - room));
  return [
    spread(
      [
        { text: helper.name.toUpperCase(), bold: true },
        { text: ` · a step, ${timeOfDay(step.at, true)}` },
      ],
      [
        {
          text:
            said.length > room
              ? `lines ${from + 1} to ${from + room} of ${plainNumber(said.length)}`
              : "",
          tone: "soft",
        },
      ],
      width,
    ),
    [],
    ...said.slice(from, from + room),
  ];
}

/** The steps of a helper and what it said and heard, in one list by time. */
export function lifeOf(
  board: TeamBoardModel,
  helper: TeamHelper,
): readonly {
  readonly at: number;
  readonly step?: TeamHelper["steps"][number];
  readonly message?: TeamMessage;
}[] {
  return [
    ...helper.steps.map((step) => ({ at: step.at, step })),
    ...board.feed.shown({ party: helper.id }).map((message) => ({ at: message.at, message })),
  ].sort((a, b) => a.at - b.at);
}

function helperReader(
  { board, now }: TeamScreen,
  helper: TeamHelper,
  at: number | undefined,
  width: number,
  height: number,
): readonly Row[] {
  const life = lifeOf(board, helper);
  const said = life.map(({ message }) => message?.kind);
  const talked = said.filter((kind) => kind === "question" || kind === "answer" || kind === "said");
  const asked = said.filter((kind) => kind === "needs").length;
  const counts = [
    countOf(helper.stepCount, "step"),
    ...(talked.length > 0 ? [countOf(talked.length, "message")] : []),
    ...(asked > 0 ? [`asked you ${asked === 1 ? "once" : `${plainNumber(asked)} times`}`] : []),
  ];
  const chosen = at ?? life.length - 1;
  const rows: { readonly index: number; readonly row: Row }[] = [];
  if (board.treeOnly)
    return [
      [{ text: helper.name.toUpperCase(), bold: true }],
      [],
      softRow("What it does and says does not reach this window."),
    ];
  life.forEach(({ at: when, step, message }, index) => {
    const lead: Row = [
      { text: index === chosen ? "›" : " ", tone: "title", bold: true },
      { text: `${timeOfDay(when, true)}  `, tone: "soft" },
    ];
    if (step !== undefined) {
      const runs = step.endedAt === undefined;
      const took = teamClock((step.endedAt ?? now) - step.at);
      const words = runs
        ? doingNow(step.words)
        : `${padEnd(step.words.did, 9)} ${step.words.subject}`;
      rows.push({
        index,
        row: spread(
          [...lead, { text: words, ...(step.ok === false ? { tone: "bad" as const } : {}) }],
          [
            {
              text: runs
                ? took
                : step.ok === false
                  ? `failed · ${took}`
                  : (step.lines ?? 0) > 0
                    ? countOf(step.lines ?? 0, "line")
                    : "",
              tone: step.ok === false ? "bad" : "soft",
            },
          ],
          width,
        ),
      });
      return;
    }
    if (message === undefined) return;
    const mine = message.from === helper.id;
    const other = board.nameOf(mine ? (message.to[0] ?? "") : message.from, true);
    const title =
      message.kind === "tasks"
        ? `its task, from ${other}`
        : message.kind === "question"
          ? mine
            ? `asks ${other}`
            : `question from ${other}`
          : message.kind === "answer"
            ? mine
              ? `its answer to ${other}`
              : `answer from ${other}`
            : message.kind === "said"
              ? "from you"
              : message.kind === "needs"
                ? "needs your yes"
                : message.kind === "allowed"
                  ? "your answer"
                  : `its ${message.kind === "result" ? "result" : "end"}, to ${other}`;
    rows.push({ index, row: [...lead, { text: title }] });
    const text = message.tasks?.[message.to.indexOf(helper.id)] ?? message.text;
    const lines = wrap(
      [text, message.note ?? ""].filter((part) => part !== "").join("\n"),
      width - 13,
      message.kind === "result" ? 6 : 3,
    );
    if (text !== "" || message.note !== undefined)
      for (const line of lines)
        rows.push({
          index,
          row: [{ text: "           " }, SAID, { text: line }],
        });
  });
  // Under the list the last lines of the chosen step.
  const open = life[chosen]?.step;
  const tail =
    open?.output === undefined
      ? []
      : wrap(open.output.trimEnd(), width - 2)
          .filter((line) => line !== "")
          .slice(-Math.max(3, Math.floor(height / 4)));
  const below: Row[] =
    open === undefined || tail.length === 0 || height < 14
      ? []
      : [
          [{ text: "─".repeat(width), tone: "line" }],
          softRow(
            `of the chosen step, ${fit(`${open.words.did} ${open.words.subject}`, width - 40)}, its last lines:`,
          ),
          ...tail.map((line): Row => [SAID, { text: line }]),
        ];
  const room = height - 2 - below.length;
  const last = rows.reduce(
    (found, { index }, place) => (index === chosen ? place : found),
    rows.length - 1,
  );
  const from = Math.max(
    0,
    Math.min(last - room + 1 + Math.min(3, rows.length - 1 - last), rows.length - room),
  );
  const start = Math.min(
    Math.max(0, from),
    Math.max(
      0,
      rows.findIndex(({ index }) => index === chosen),
    ),
  );
  return [
    spread(
      [{ text: helper.name.toUpperCase(), bold: true }, { text: ` · ${counts.join(", ")}` }],
      [{ text: at === undefined ? "" : "End newest", tone: "soft" }],
      width,
    ),
    [],
    ...rows.slice(start, start + room).map(({ row }) => row),
    ...below,
  ];
}

const KEYS: readonly (readonly [string, string])[] = [
  ["↑ ↓", "choose"],
  ["PgUp PgDn", "a page"],
  ["Home End", "first, newest (also g G)"],
  ["← → Tab", "the other half"],
  ["Enter", "opens; on something open: over the whole width"],
  ["Esc", "one step back; q and Ctrl+O close the board"],
  ["/", "finds a helper, a task or a word"],
  ["f", "shows only: need you, working, failed, done"],
  ["a", "shows all again"],
  ["s", "order: for whom, state, time, tokens, name, newest message"],
  ["m", "writes to the chosen helper"],
  ["p", "lets it begin no new task; on Omega's row nobody (also H). Again: goes on"],
  ["x", "stops it; on Omega's row all. It asks first"],
  ["c", "copies"],
  ["t", "other teams of this chat"],
];

function keyRows(columns: number): readonly Row[] {
  return [
    [],
    ...KEYS.map(
      ([key, does]): Row => [
        { text: padStart(key, 12), bold: true },
        { text: `   ${fit(does, columns - 16)}` },
      ],
    ),
  ];
}

/** Whether there is still somebody to stop: one helper, or anybody at all. */
export function stillWorks(board: TeamBoardModel, helper: TeamParty | undefined): boolean {
  return helper === undefined
    ? openHelpers(board) > 0
    : board.helper(helper) !== undefined && board.helper(helper)?.end === undefined;
}

/** The question before all helpers stop, as much of it as fits. That another team goes on is never left out. */
function stopAllQuestion({ board, elsewhere = 0 }: TeamScreen, room: number): string {
  const open = openHelpers(board);
  const question = stopQuestion(open);
  const them = `${open === 1 ? "It" : "They"} cannot go on afterwards.`;
  if (elsewhere === 0) return `${question} ${them}`;
  const others = `${plainNumber(elsewhere)} ${elsewhere === 1 ? "other" : "others"}`;
  const go = elsewhere === 1 ? "goes on" : "go on";
  // Beside the team of a message all others work in the background.
  const where = board.over === undefined ? " in the background" : " of another team";
  return (
    [
      `${question} ${them} ${others}${where} ${go}.`,
      `${question} ${others}${where} ${go}.`,
      `${question} ${others} ${go}.`,
    ].find((words) => cells(words) <= room) ?? `${question} ${others} ${go}.`
  );
}

/** The last row: a question, a line to write in, what just happened, or the keys that work now. */
function footRow(screen: TeamScreen): Row {
  const { board, view, columns, controls } = screen;
  if (view.question !== undefined && stillWorks(board, view.question.helper)) {
    const { helper, also } = view.question;
    const text =
      helper === undefined
        ? stopAllQuestion(screen, columns - 22)
        : `Stop ${board.nameOf(helper)}${also === undefined ? "" : ` and ${also}`}? It cannot go on afterwards.`;
    return [
      { text: ` ${fit(text, columns - 22)}`, tone: "need", bold: true },
      { text: " y stops, Esc no", bold: true },
    ];
  }
  if (view.input !== undefined) {
    const label = view.input.mode === "search" ? "Find" : `To ${board.nameOf(view.input.to ?? "")}`;
    const room = columns - cells(label) - 5;
    const text = view.input.text;
    return [
      { text: ` ${label}: `, tone: "title", bold: true },
      { text: `${cells(text) > room ? `…${text.slice(-Math.max(1, room - 2))}` : text}▍` },
    ];
  }
  if (view.notice !== undefined) return [{ text: ` ${view.notice}`, tone: "title" }];
  if (view.stopping !== undefined) {
    const one = view.stopping === "all" ? undefined : view.stopping;
    const who = one === undefined ? "All helpers of this team are" : `${board.nameOf(one)} is`;
    if (stillWorks(board, one)) return [{ text: ` ${who} being stopped.`, tone: "title" }];
  }
  const helper = board.helper(view.chosen);
  const works = board.endedAt === undefined;
  const many = board.helpers.size >= 8;
  const keys =
    view.reader !== undefined
      ? [
          view.reader.kind === "message"
            ? "↑ ↓ message before, after"
            : view.reader.step !== undefined
              ? "PgUp PgDn scroll"
              : "↑ ↓ choose a step",
          ...(view.reader.kind === "helper" && view.reader.step === undefined
            ? ["Enter opens all of it"]
            : view.wide
              ? []
              : ["Enter over the whole width"]),
          "c copies",
          "Esc back",
        ]
      : [
          ...(board.omegaAsks !== undefined || helper?.needs !== undefined
            ? ["Enter shows the question"]
            : ["↑ ↓ choose", "Enter opens"]),
          columns >= BESIDE_FROM
            ? "← → other half"
            : view.half === "team"
              ? "Tab messages"
              : "Tab team",
          ...(works &&
          controls &&
          helper !== undefined &&
          helper.end === undefined &&
          helper.taskId !== undefined
            ? ["m write to it", helper.paused === true ? "p goes on" : "p no new task", "x stop"]
            : works && helper !== undefined && isBackgroundTask(helper) && helper.end === undefined
              ? ["x stop"]
              : []),
          ...(works && controls && helper?.end !== undefined && helper.paused === true
            ? ["p goes on"]
            : []),
          ...(works && view.chosen === "omega"
            ? ["x stop all", ...(controls ? [board.held ? "p goes on" : "p no new task"] : [])]
            : []),
          ...((screen.others ?? 0) > 0 ? ["t other teams"] : []),
          ...(many ? ["f filter", "s sort", "/ find"] : []),
        ];
  const all = "? all keys";
  let line = "";
  for (const key of keys)
    if (cells(`${line} · ${key} · ${all}`) + 1 <= columns)
      line = line === "" ? key : `${line} · ${key}`;
  return [{ text: ` ${line} · ${all}`, tone: "soft" }];
}

/** Helpers that have not ended; `of the message` leaves out those that work in the background and outlive it. */
export function openHelpers(
  board: TeamBoardModel,
  which: "all" | "of the message" = "all",
): number {
  let open = 0;
  for (const helper of board.current())
    if (helper.end === undefined && (which === "all" || helper.lane === undefined)) open += 1;
  return open;
}

/** Helpers that work now on other boards than this one. */
export function openElsewhere(boards: readonly TeamBoardModel[], board: TeamBoardModel): number {
  return boards
    .filter((one) => one !== board && one.endedAt === undefined)
    .reduce((sum, one) => sum + openHelpers(one), 0);
}

/** Whether `helper` is a background task itself, not one of the helpers it put to work. */
export function isBackgroundTask(helper: TeamHelper): boolean {
  return helper.lane !== undefined && helper.lane === helper.memberId;
}

/** What the first Esc in the chat asks while helpers work. */
export function stopRow(board: TeamBoardModel, columns: number): Row {
  const open = openHelpers(board, "of the message");
  const them = open === 1 ? "It" : "They";
  const long = `  ${stopQuestion(open)} ${them} cannot go on afterwards. Esc again stops ${open === 1 ? "it" : "them"}, any other key goes on`;
  return fitRow(
    [
      {
        text:
          cells(long) <= columns
            ? long
            : `  ${stopQuestion(open)} Esc again: yes, any other key: no`,
        tone: "need",
        bold: true,
      },
    ],
    columns,
    false,
  );
}

function stopQuestion(open: number): string {
  return open === 1 ? "Stop the helper?" : `Stop all ${plainNumber(open)} helpers?`;
}

/** Requests that the provider sent back and that are sent again. */
export interface TeamWait {
  readonly calls: number;
  readonly reason: string;
  readonly nextAtMs: number;
}

/** The team without its messages, for a person who wants it above the input all the time (`OMEGA_SOCIETY_TREE`). */
export function teamAbove(
  board: TeamBoardModel,
  now: number,
  columns: number,
  most: number,
): readonly Row[] {
  const screen: TeamScreen = {
    board,
    view: { ...FIRST_VIEW, chosen: "omega" },
    columns,
    rows: most,
    now,
    controls: false,
  };
  const rows = [
    numbersRow(screen),
    ...leftPart(screen, columns, most - 1, new Map(), 0, true).rows,
  ];
  while (rows.at(-1)?.length === 0) rows.pop();
  return rows;
}

/** Of the helpers that ask the person, the one whose question ends first. */
function firstToEnd(board: TeamBoardModel, now: number): TeamHelper | undefined {
  return [...board.current()]
    .filter((helper) => stateOf(helper) === "needs you")
    .sort(
      (a, b) =>
        (endsIn(a, now) ?? Number.POSITIVE_INFINITY) -
          (endsIn(b, now) ?? Number.POSITIVE_INFINITY) || (a.needs?.at ?? 0) - (b.needs?.at ?? 0),
    )[0];
}

/** What the chat says of a team, beside other things it knows. */
export interface TeamNews {
  /** The newest thing one of them said. */
  readonly said?: TeamMessage | undefined;
  readonly wait?: TeamWait | undefined;
  /** Helpers of other teams of this chat that work too. */
  readonly others?: number;
}

const CHAT_LABEL_CELLS = 10;

/** One row for the chat while a team works, and after it until the next message; `door` is what opens its board. */
export function teamChatRow(
  board: TeamBoardModel,
  news: TeamNews,
  now: number,
  columns: number,
  door: string,
): Row {
  // While a card stands there it has the keys, and nothing can be typed.
  const asks = board.omegaAsks !== undefined || board.counts().needsYou > 0;
  const opens = board.endedAt !== undefined ? `${door} shows it` : asks ? "" : `${door} opens it`;
  const right: Row = opens === "" ? [] : [{ text: opens, tone: "soft" }];
  const room = columns - CHAT_LABEL_CELLS - (opens === "" ? 0 : cells(opens) + 1);
  const [label, words] = chatWords(board, news, now, room, true);
  const name = {
    text: `  ${label.padEnd(CHAT_LABEL_CELLS - 2)}`,
    tone: "title",
    bold: true,
  } as const;
  return spread([name, ...words], right, columns);
}

/** The same words as one of the rows above the input while Omega works (run-block.ts): how long it takes stands there already. */
export function teamInRun(
  board: TeamBoardModel,
  news: () => TeamNews,
  /** The question of the first Esc stands. */
  asks: boolean,
): TeamInRun {
  const asking = [...board.current()].filter((helper) => helper.needs !== undefined);
  return {
    words: (room) => {
      const [label, words] = chatWords(board, news(), Date.now(), room, false);
      return [label, words.map((piece) => piece.text).join("")];
    },
    atWork: openHelpers(board) > 0,
    othersWork: openHelpers(board) > asking.length,
    ended: endedWords(board.counts()),
    needYou: asking.length,
    asker: asking.length === 1 ? asking[0]?.name : undefined,
    asksFirst: openHelpers(board, "of the message") > 0,
    asked: asks
      ? (room) =>
          stopRow(board, room + 2)
            .map((piece) => piece.text)
            .join("")
            .trim()
      : undefined,
  };
}

/** `6 helpers done, 1 failed`. */
function endedWords({ done, failed, stopped, notBegun }: TeamCounts): string | undefined {
  const parts = (
    [
      [done, "done"],
      [failed, "failed"],
      [stopped, "stopped"],
      [notBegun, "not begun"],
    ] as const
  ).filter(([many]) => many > 0);
  return (
    parts
      .map(
        ([many, word], index) =>
          `${plainNumber(many)}${index > 0 ? "" : many === 1 ? " helper" : " helpers"} ${word}`,
      )
      .join(", ") || undefined
  );
}

/** `team` or `helper`, and what is said of it, for `room` cells; the end may be cut, the numbers stand first. */
function chatWords(
  board: TeamBoardModel,
  { said, wait, others = 0 }: TeamNews,
  now: number,
  room: number,
  timed: boolean,
): readonly [label: string, words: Row] {
  const counts = board.counts();
  const asks = board.omegaAsks !== undefined || counts.needsYou > 0;
  const behind = goesOn(board) ? " in the background" : "";
  const more = others === 0 ? "" : ` · ${plainNumber(others)} more in the background`;
  if (board.endedAt !== undefined) {
    const none = counts.failed + counts.stopped;
    const stopped = board.endedHow === "stopped by you" ? "you stopped it · " : "";
    const why = ({ reason = "no result", tries }: TeamHelper): string =>
      `${tries === undefined ? "" : `${tries} tries, `}${reason}`;
    const rest = notBegunOf(board, counts);
    const [only] = counts.all === 1 && rest === 0 ? [...board.current()] : [];
    if (only !== undefined) {
      const text = gaveNothing(only)
        ? `${only.name} gave no result: ${why(only)}`
        : `${only.name} is done · ${teamClock(timeOfHelper(only, now))}`;
      return ["helper", [{ text, ...(none > 0 ? { tone: "bad" as const } : {}) }]];
    }
    const missing = [...board.current()]
      .filter(gaveNothing)
      // Said once for all of them.
      .filter(({ reason }) => stopped === "" || reason?.startsWith("you stopped it") !== true)
      .map((helper) => `${helper.name}: ${why(helper)}`);
    const never = `${plainNumber(rest)} not begun`;
    const all = tasksOf(board, counts) ?? counts.all;
    // A helper with two tasks has two rows: then they are tasks, not so many helpers.
    const people = new Set(
      [...board.current()].map(({ team, memberId }) => `${team.id} ${memberId}`),
    ).size;
    const whole = `${stopped}${countOf(all, people === all ? "helper" : "task")}: ${plainNumber(counts.done)} done${none > 0 ? `, ${plainNumber(none)} gave no result` : ""}${rest > 0 ? `, ${never}` : ""}`;
    const some = `${plainNumber(counts.done)} of ${plainNumber(all)} done`;
    const numbers =
      rest === 0
        ? whole
        : ([whole, `${stopped}${some}, ${never}`, `${some}, ${never}`].find(
            (words) => cells(words) <= room,
          ) ?? `${never}, ${some}`);
    const words = `${numbers}${numbers === whole && missing.length > 0 ? ` · ${missing.join(" · ")}` : ""}`;
    return ["team", [{ text: words, ...(none > 0 ? { tone: "bad" as const } : {}) }]];
  }
  const held =
    wait === undefined
      ? ""
      : ` · ${countOf(wait.calls, "request")} ${wait.calls === 1 ? "waits" : "wait"}: ${wait.reason}, next try in ${teamClock(Math.max(1_000, wait.nextAtMs - now))}`;
  const time = teamClock(now - (board.formingAt ?? board.startedAt));
  const silence = held === "" ? modelSilence(board, now) : undefined;
  const silent = silence === undefined ? "" : ` · ${nothingNew(silence)}`;
  if (counts.all === 0)
    return ["team", [{ text: `is being put together · ${time}${held}${silent}` }]];
  const asking = counts.needsYou === 0 ? undefined : firstToEnd(board, now);
  const left = asking === undefined ? undefined : endsIn(asking, now);
  const ends = left === undefined ? "" : ` (${teamClock(left)} left)`;
  const [only] = counts.all === 1 ? [...board.current()] : [];
  if (only !== undefined) {
    const step = only.steps.find((one) => one.endedAt === undefined);
    const clock = hasBegun(only) ? ` · ${teamClock(timeOfHelper(only, now))}` : "";
    const says = (where: string): string =>
      `${only.name} ${stateOf(only) === "needs you" ? `needs you${ends}` : !hasBegun(only) ? `waits for its turn${where}` : only.end === undefined ? `works${where}` : stateOf(only)}${clock}`;
    // In a small window the place gives way to the time.
    const first = cells(says(behind)) <= room ? says(behind) : says("");
    const text = `${first}${step === undefined ? "" : ` · ${doingNow(step.words)}`}${held}${silent}${more}`;
    return ["helper", [{ text, ...(asks ? { tone: "need" as const } : {}) }]];
  }
  // Who needs you stands first, and how long the question still waits right behind it.
  const say = (narrow: boolean): string => {
    const [first = "", ...rest] = standing(board, counts, false, narrow);
    return [`${first}${ends}`, ...rest].join(", ");
  };
  const counted = say(cells(say(false)) > room);
  const clock = timed ? ` · ${time}` : "";
  const where = cells(`${counted}${behind}${more}${clock}`) <= room ? behind : "";
  const numbers = `${counted}${where}${more}`;
  const quote =
    held !== ""
      ? held
      : asking !== undefined
        ? ` · ${asking.name} asks you`
        : silent !== ""
          ? silent
          : said === undefined || counts.all > LARGE_TEAM
            ? ""
            : ` · ${saidShort(board, said)}`;
  return [
    "team",
    [{ text: numbers, ...(asks ? { tone: "need" as const } : {}) }, { text: `${clock}${quote}` }],
  ];
}

function saidShort(board: TeamBoardModel, message: TeamMessage): string {
  if (message.kind === "failed" || message.kind === "stopped")
    return `${board.nameOf(message.from)}: ${message.note ?? "failed"}`;
  const words = teamRow(message.text, 200);
  return message.kind === "result"
    ? `${board.nameOf(message.from)}: “${board.helper(message.from)?.sentence ?? words}”`
    : `${board.nameOf(message.from)} to ${board.nameOf(message.to[0] ?? "")}: “${words}”`;
}
