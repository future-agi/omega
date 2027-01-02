/**
 * The whole team board as rows of text (pure): on the left always the team, on the right what belongs to it. The number
 * of rows is that of the window less one, however many helpers and messages there are, and no row is wider than the window.
 */
import { wayRow, type JobView, type Way } from "./job-view.js";
import { insideMargins, isLowWindow, pageColumns } from "./page.js";
import { plainOutput } from "./step-words.js";
import {
  cells,
  fit,
  fitPath,
  fitRow,
  padEnd,
  padStart,
  rowCells,
  spread,
  wrap,
  type Piece,
  type Row,
  type Tone,
} from "./team-cells.js";
import {
  AIR,
  capital,
  countsOf,
  endAt,
  headRow as tableHead,
  helperRow,
  isRoomy,
  lay,
  memberRows,
  namesIn,
  PAGE,
  restWords,
  stateWord,
  tableColumns,
  tokensShort,
  whatOf,
  type At,
  type Laid,
  type RowLook,
  type TableColumns,
} from "./team-table.js";
import { toolCardBody } from "./tool-card-body.js";
import { frameSigns, lineAcross } from "../cell-width.js";
import { CHOICE_HINT, MARKED, markOf, UNMARKED } from "./components/choice-hint.js";
import { teamRow } from "./error-safety.js";
import { withHiddenKeys } from "../hidden-keys.js";
import { involves, type TeamMessage, type TeamParty } from "./team-feed.js";
import {
  byNeed,
  countWords,
  differentModels,
  fileWords,
  FOLD_LEVELS,
  itemRows,
  othersIn,
  placeOf,
  spentOf,
  stateWords,
  teamColumns,
  teamHeadRow,
  teamItems,
  tokensOfAll,
  type TeamAct,
  type TeamItem,
  type TeamListChoice,
} from "./team-list.js";
import {
  countedTokens,
  doingOf,
  endsIn,
  filesOf,
  hasBegun,
  lastOf,
  longWaitOf,
  QUIET_AFTER_MS,
  stateOf,
  timeOfHelper,
  tokensOf,
  tryName,
  waitWords,
  type HelperState,
  type TeamBoardModel,
  type TeamHelper,
  type TeamTokens,
} from "./team-rows.js";
import {
  AGENT,
  countOf,
  doingNow,
  money,
  plainNumber,
  teamClock,
  timeOfDay,
  tokenCount,
  withoutSigns,
} from "./team-words.js";
import {
  LARGE_TEAM,
  SMALL_COLUMNS,
  BLOCK_ROWS,
  FIRST_VIEW,
  tasksOf,
  standing,
  notBegunOf,
  goesOn,
  gaveNothing,
  openHelpers,
  isBackgroundTask,
  memberRoom,
  chatWords,
  type TeamNews,
} from "./team-now.js";
export {
  LARGE_TEAM,
  FIRST_VIEW,
  openHelpers,
  openElsewhere,
  isBackgroundTask,
  stopRow,
  memberRoom,
  teamInRun,
  type TeamWait,
  type TeamNews,
} from "./team-now.js";

/** What fills the right half instead of all messages. */
export type TeamReader =
  /** The whole team: what can be done with it. */
  | { readonly kind: "team"; readonly act?: TeamAct }
  /** Every file that is changed, and who changes it. */
  | { readonly kind: "files" }
  | { readonly kind: "message"; readonly no: number; readonly scroll: number }
  /** `step` once the chosen step is open; `scroll` in its output. */
  | {
      readonly kind: "helper";
      readonly id: TeamParty;
      /** The marked step or message; without it one of the lines below them is marked. */
      readonly at?: number;
      readonly act?: TeamAct;
      readonly step?: string;
      readonly scroll?: number;
    };

/** Where the person is on the board. It outlives the component, so nothing is lost when the board is away for a moment. */
export interface TeamView extends TeamListChoice {
  /** What has the window: one list at a time, or both halves beside each other. */
  readonly shows: "both" | "team" | "messages";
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
  /** A stop that waits for a yes; `yes` while that line is marked. */
  readonly question?: {
    readonly helper?: TeamParty;
    readonly also?: string;
    readonly at: number;
    readonly yes?: boolean;
    /** One job of several is stopped: its agents, and what is said before that. */
    readonly stops?: {
      readonly agents: readonly TeamHelper[];
      /** The background tasks in which they work. */
      readonly lanes: readonly string[];
      readonly goesOn: () => boolean;
      readonly title: string;
      readonly after: string;
    };
  };
  /** The page of a job or of an agent. All else that is open here was opened from it, and Esc leads back to it. */
  readonly page?: JobView;
  readonly notice?: string;
  /** What you have just stopped: a helper, or all of them. The last row says so until they have ended. */
  readonly stopping?: TeamParty | "all";
  readonly keysShown: boolean;
  /** Filter the Message Board to all posts or only the selected agent's posts. */
  readonly boardFilter?: "all" | "selected";
  /** The newest message when the board was closed the last time. */
  readonly seen: number;
}

export interface TeamScreen {
  readonly board: TeamBoardModel;
  /** How much of its file is read, 0 to 1. Until all of it is, nothing is said about its helpers: they would seem to work. */
  readonly part?: number | undefined;
  readonly view: TeamView;
  readonly columns: number;
  /** Of the window; the board takes one less. */
  readonly rows: number;
  /** The rows of the board where the message box stands below it. */
  readonly height?: number | undefined;
  /** Opened from a page: the names from the chat to here, and where Esc leads. */
  readonly way?: { readonly names: readonly string[]; readonly back: string };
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
  /** What each row is, for the pages that stand on a surface; their rows are as wide as the words between its edges. */
  readonly looks?: readonly (RowLook | undefined)[];
  /** What a click on a row hits: in the left half (or the only one), and in the right one from `rightAt` on. */
  readonly left: ReadonlyMap<number, string>;
  readonly right: ReadonlyMap<number, number>;
  readonly rightAt: number;
  readonly items: readonly TeamItem[];
  readonly messages: readonly TeamMessage[];
  /** The first message drawn. */
  readonly top: number | undefined;
  /** The lines that can be chosen, by their row. */
  readonly acts: ReadonlyMap<number, TeamAct>;
  /** How far the open text can be scrolled; 0 when all of it is seen. */
  readonly scrolls: number;
  /** From which message on the list has to be drawn so that message `no` stands at its end; only while the list is drawn. */
  readonly topFor?: (no: number) => number;
  /** The names at the top, for a click on one of them. */
  readonly way?: Way & { readonly at: number };
}

const BESIDE_FROM = 100;
const TWO_ROWS_BELOW = 70;
const SMALL_ROWS = 16;
const MESSAGES_AT_LEAST = 8;
const DETAIL_ROWS = 7;

export function leftCells(columns: number): number {
  return Math.min(64, Math.max(45, 45 + Math.floor((columns - 110) / 3)));
}

export function drawTeam(screen: TeamScreen): TeamFrame {
  const { board, view, columns } = screen;
  const height = Math.max(4, screen.height ?? screen.rows - 1);
  const beside = columns >= BESIDE_FROM && screen.rows >= SMALL_ROWS;
  const small = columns < SMALL_COLUMNS || screen.rows < SMALL_ROWS;
  if (screen.part !== undefined) return readingFrame(screen, screen.part, height);
  if (view.shows !== "both") return drawPlain(screen);
  const feed = feedOf(screen);
  const frame = {
    left: new Map<number, string>(),
    right: new Map<number, number>(),
    rightAt: 0,
    messages: feed,
    items: [] as readonly TeamItem[],
    top: undefined as number | undefined,
    acts: new Map<number, TeamAct>(),
    scrolls: 0,
  };
  const asks = view.question !== undefined && stillWorks(board, view.question.helper);
  const head = [titleRow(screen), numbersRow(screen)];
  const foot = [footRow(screen)];
  const body = height - head.length - 1 - (small ? 0 : 1);
  const rule = (text: string): Row => [{ text: frameSigns(text), tone: "line" }];

  if (view.keysShown) {
    const all = keyRows(columns);
    const keys = all.length < height - 4 ? [[], ...all] : all;
    return {
      ...frame,
      rows: [
        ...head,
        rule(lineAcross(columns)),
        ...filled(keys, height - 4, columns),
        softRow(" any key goes back"),
      ].map((row) => fitRow(row, columns)),
    };
  }
  if (
    (view.wide && view.reader !== undefined) ||
    (!beside && (asks || view.reader !== undefined)) ||
    (small && view.half === "messages")
  ) {
    const part = rightPart(screen, columns, height - 4, frame, head.length + 1);
    return {
      ...frame,
      ...part.frame,
      rows: [...head, rule(lineAcross(columns)), ...part.rows, ...foot].map((row) =>
        fitRow(row, columns),
      ),
    };
  }
  if (small) {
    const left = leftPart(screen, columns, height - 3, frame.left, head.length, {
      inline: true,
      about: false,
    });
    return {
      ...frame,
      items: left.items,
      rows: [...head, ...left.rows, ...foot].map((row) => fitRow(row, columns)),
    };
  }
  if (beside) {
    const width = leftCells(columns);
    const left = leftPart(screen, width, body - 1, frame.left, head.length + 1, {
      inline: false,
      about: true,
    });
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
        { text: frameSigns(" │"), tone: "line" },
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
  // One below the other: the team takes what it needs, at most half; the messages keep their rows.
  const room = height - 5;
  const forTeam = Math.max(
    4,
    Math.min(
      room - MESSAGES_AT_LEAST,
      Math.max(Math.floor(height / 2), room - MESSAGES_AT_LEAST - 4),
    ),
  );
  const left = leftPart(screen, columns, forTeam, frame.left, head.length, {
    inline: columns >= TWO_ROWS_BELOW,
    about: columns < TWO_ROWS_BELOW,
  });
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
      rule(lineAcross(columns)),
      ...right.rows,
      rule(lineAcross(columns)),
      ...foot,
    ]
      .slice(0, height)
      .map((row) => fitRow(row, columns)),
  };
}

/** A team of another day that is long: its file is read between the keys, and the board says how far it is. */
function readingFrame(
  { board, view, now, columns }: TeamScreen,
  part: number,
  height: number,
): TeamFrame {
  const began = `${dayOf(board.startedAt, now)}${timeOfDay(board.startedAt)}`;
  if (view.shows !== "both") {
    const room = insideMargins(columns);
    const all: Laid[] = [
      AIR,
      { row: [{ text: `Team: ${teamName(board)}`, bold: true }], look: { kind: "title" } },
      AIR,
      quiet(`Reading this team, it is long · ${Math.floor(part * 100)}%`),
      AIR,
      { row: [{ text: "Esc back" }], look: { kind: "hint" } },
    ];
    while (all.length < height) all.push(PAGE);
    return {
      ...noFrame,
      rows: all.slice(0, height).map(({ row }) => fitRow(row, room, false)),
      looks: all.slice(0, height).map(({ look }) => look),
    };
  }
  const rows: Row[] = [
    headRow(board, began, columns),
    softRow(`  Reading this team, it is long · ${Math.floor(part * 100)}%`),
    [{ text: lineAcross(columns), tone: "line" }],
    ...filled([], height - 4, columns),
    softRow(" Esc back"),
  ];
  return { ...noFrame, rows: rows.map((row) => fitRow(row, columns)) };
}

/** Nothing that can be hit or chosen. */
const noFrame: Omit<TeamFrame, "rows"> = {
  left: new Map(),
  right: new Map(),
  rightAt: 0,
  items: [],
  messages: [],
  top: undefined,
  acts: new Map(),
  scrolls: 0,
};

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
      { text: `   ${teamName(board)}` },
    ],
    [{ text: time, tone: "soft" }],
    columns,
  );
}

/**
 * What the team is for, as Omega named the work when it split it; else how many they are. Never the message of the person,
 * who wrote it and has it in the chat: a team that was given just that message has no name of its own.
 */
export function teamName(board: TeamBoardModel): string {
  const about = board.roots.length === 1 ? (board.roots[0]?.about ?? "") : "";
  const plain = (text: string): string =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const [name, message] = [plain(about), plain(board.job)];
  const isTheirs = message !== "" && (message.includes(name) || name.includes(message));
  if (name !== "" && !isTheirs) return teamRow(about, 400);
  const counts = board.counts();
  // As many as the numbers behind it speak of: "10 helpers · 1 of 13 done" reads like two teams. Tasks that nobody has yet are no agents.
  const tasks = tasksOf(board, counts);
  if (tasks !== undefined) return countOf(tasks, "task");
  return counts.all === 0 ? "Agents" : countOf(counts.all, AGENT);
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
      board.endedAt === undefined ? "the team is being put together" : "no agent began",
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
      const none = earlier.all - earlier.done - earlier.couldNot;
      tries.push(
        `${capital(tryName(before.attempt))}: ${plainNumber(earlier.done)} done${earlier.couldNot > 0 ? ` · ${plainNumber(earlier.couldNot)} could not do all of it` : ""}${none > 0 ? ` · ${plainNumber(none)} gave no result` : ""}`,
      );
    }
    return [...asks, tries.join("      ")].join(" · ");
  }
  if (counts.all === 1 && board.endedAt === undefined && board.toBegin === 0) {
    const [words = ""] = countWords(counts, false);
    return [
      ...asks,
      "1 agent so far",
      words.replace(/^1 /u, "it ").replace("it done", "it is done"),
    ].join(" · ");
  }
  return [...asks, ...standing(board, counts, board.endedAt === undefined, narrow)].join(" · ");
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

interface LeftForm {
  /** One row for each helper, what it does beside its state. */
  readonly inline: boolean;
  /** What there is to say of the chosen one stands under the list, once there is room for it. */
  readonly about: boolean;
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
  { inline, about: tellsMore }: LeftForm,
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
  const { first, last } = windowOf(items, chosen, room, (item) =>
    item.two && !(inline && item.kind !== "omega") ? 2 : 1,
  );
  // Over the whole width the file has a place of its own.
  const files =
    inline && tellsMore && width >= BESIDE_FROM
      ? items
          .slice(first, last + 1)
          .map(({ helper }) => (helper === undefined ? 0 : cells(fileWords(board, helper))))
      : [];
  const columns = teamColumns(
    width,
    inline,
    longest,
    board.tokens !== undefined,
    Math.max(0, ...files),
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
    const mark = item.key === items[chosen]?.key;
    for (const row of itemRows(board, item, columns, now, mark, keysInList(view))) {
      hits.set(from + rows.length, item.key);
      rows.push(row);
    }
  }
  const free = height - rows.length;
  const { reader } = view;
  const isOpen = reader?.kind === "helper" && reader.id === items[chosen]?.helper?.id;
  const about = aboutChosen(board, items[chosen], now, width, isOpen);
  if (free >= DETAIL_ROWS && tellsMore && about.length > 0)
    rows.push(
      [],
      [{ text: `  ${lineAcross(width - 3)}`, tone: "line" }],
      ...about.slice(0, free - 2),
    );
  else if (free > 0) {
    const task = items[chosen]?.helper?.task ?? "";
    while (rows.length < height - 1 && tellsMore) rows.push([]);
    if (task !== "")
      rows.push([{ text: "  Task  ", tone: "soft" }, { text: fit(task, width - 9) }]);
  }
  while (rows.length < height) rows.push([]);
  return { rows: rows.slice(0, height), items };
}

/** Whether Up and Down move in the list of the team. */
function keysInList({ half, reader, question }: TeamView): boolean {
  return half === "team" && reader === undefined && question === undefined;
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
  /** Its own page stands beside this. */
  isOpen = false,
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
    const branch = isOpen ? undefined : worktreeWords(helper, width - 11);
    if (branch !== undefined) say("Branch", branch);
    if (helper.stepCount > 0) say("Did", countOf(helper.stepCount, "step"));
    const { changes, reads } = filesOf(helper);
    if (changes.length > 0) say("Changed", listOf(changes), 3);
    if (reads.length > 0) say("Read", listOf(reads), 2);
    const shared = changes.flatMap((file) =>
      othersIn(board, helper, file).map((other) => `${other.name} changes ${file} too`),
    );
    if (shared.length > 0) say("Also", shared.join("; "), 2);
    if (helper.tokens !== undefined) say("Used", usedWords(helper.tokens), 2);
    say("Talked", talkOf(board, helper), 2);
    const quiet = now - helper.heardAt;
    const wait = longWaitOf(helper, now);
    if (wait !== undefined && wait.is !== "quiet") say("Waits", waitWords(wait));
    else if (helper.end === undefined && hasBegun(helper) && quiet >= QUIET_AFTER_MS)
      say("Quiet", `nothing heard of it for ${teamClock(quiet)}`);
    const left = endsIn(helper, now);
    if (left !== undefined) say("Ends", `in ${teamClock(left)}, that is Omega's limit`);
    if (helper.end !== undefined && helper.reason !== undefined && helper.end !== "unconfirmed")
      say("Why", helper.reason, 2);
    return rows;
  }
  if (item?.kind === "omega" && board.endedAt === undefined) return changedRows(board, width);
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
    const held = all.filter(({ end }) => end === "could not");
    if (held.length > 0)
      say("Not all", held.map((one) => `${one.name}: “${one.reason ?? ""}”`).join("; "), 4);
    if (rest > 0) say("Rest", neverBegun(board, all, rest), 2);
    if (board.answeredBefore) rows.push(...resultRows(all, width));
    else if (!board.byHand) say("Answer", board.answer === undefined ? "none" : "in the chat");
    return rows;
  }
  if (item?.team !== undefined || item?.of !== undefined) {
    rows.push([{ text: `  ${item.sums === true ? item.name : capital(item.name)}`, bold: true }]);
    if (item.team !== undefined && item.team.about !== "") say("Task", item.team.about, 4);
    say(
      "Now",
      `${countOf(item.of?.length ?? 0, AGENT)}: ${countWords(board.counts(item.of ?? []), false).join(", ")}`,
      2,
    );
    const used = tokensOfAll(item.of ?? []);
    if (used !== "" && used !== "?") say("Used", `${used} tokens${spentOf(board, item.of ?? [])}`);
    const changed = [...new Set((item.of ?? []).flatMap((one) => [...one.changed].reverse()))];
    if (changed.length > 0) say("Changed", listOf(changed), 3);
    const longest = (item.of ?? [])
      .filter((one) => one.end === undefined && hasBegun(one))
      .sort((a, b) => timeOfHelper(b, now) - timeOfHelper(a, now))
      .slice(0, 3);
    if (longest.length > 0)
      say(
        "Longest",
        longest.map((one) => `${one.name} ${teamClock(timeOfHelper(one, now))}`).join(", "),
        2,
      );
    return rows;
  }
  return rows;
}

/** Files that are named one by one. */
const FILES_NAMED = 6;

function listOf(files: readonly string[]): string {
  const named = files.length > FILES_NAMED ? files.slice(0, FILES_NAMED - 1) : files;
  const more = files.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${plainNumber(more)} more` : ""}`;
}

/** A row that is set in by two cells for the old view, without that. */
function setOut([first, ...rest]: Row): Row {
  return first === undefined ? [] : [{ ...first, text: first.text.replace(/^ {2}/u, "") }, ...rest];
}

/** Who changes which file, one row for each file; the ones that several change stand first. */
function changedRows(board: TeamBoardModel, width: number): readonly Row[] {
  const files = [...board.writers].filter(([, who]) => who.size > 0).reverse();
  if (files.length === 0) return [];
  files.sort(([, a], [, b]) => Math.min(b.size, 2) - Math.min(a.size, 2));
  const named = files.length > FILES_LISTED ? files.slice(0, FILES_LISTED - 1) : files;
  const room = Math.min(
    Math.max(...named.map(([file]) => cells(file))),
    Math.floor((width - 6) * 0.6),
  );
  return [
    [{ text: "  Files that are changed", bold: true }],
    ...named.map(
      ([file, who]): Row => [
        { text: `  ${padEnd(fitPath(file, room), room)}  ` },
        {
          text: fit([...who].map(({ name }) => name).join(" and "), width - room - 5),
          tone: who.size > 1 ? "need" : "soft",
        },
      ],
    ),
    ...(named.length < files.length
      ? [softRow(`  and ${plainNumber(files.length - named.length)} more`)]
      : []),
  ];
}

/** Results that are named under the team; the messages have all of them, whole. */
const RESULTS_NAMED = 8;
const FILES_LISTED = 12;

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
    return helper.team.talk ? "with nobody" : "with nobody, these agents cannot ask each other";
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
function selectedPartiesOf(
  board: TeamBoardModel,
  chosenKey: string,
): ReadonlySet<TeamParty> | undefined {
  const helper = board.helper(chosenKey);
  if (helper === undefined) return undefined;
  const ids = new Set<TeamParty>([helper.id]);
  const walk = (h: TeamHelper): void => {
    for (const sub of h.teams) {
      for (const child of board.current([sub])) {
        if (!ids.has(child.id)) {
          ids.add(child.id);
          walk(child);
        }
      }
    }
  };
  walk(helper);
  for (const candidate of board.current()) {
    if (
      candidate.parentId !== undefined &&
      (candidate.parentId === helper.id || candidate.parentId === helper.memberId)
    ) {
      ids.add(candidate.id);
    }
  }
  return ids;
}

export function feedOf({
  board,
  view,
}: Pick<TeamScreen, "board" | "view">): readonly TeamMessage[] {
  const words = view.search.toLowerCase();
  const parties =
    view.boardFilter === "selected" ? selectedPartiesOf(board, view.chosen) : undefined;
  const list = board.feed
    .shown({ folded: isFolded(board, view) })
    // The person knows what they wrote.
    .filter(({ kind }) => kind !== "wish");
  const reports = !view.all && onlyReports(board);
  return words === "" && !reports && parties === undefined
    ? list
    : list.filter(
        (message) =>
          !(reports && NO_REPORTS.has(message.kind)) &&
          (parties === undefined ||
            parties.has(message.from) ||
            message.to.some((party) => parties.has(party))) &&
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
  if (view.search !== "" || view.boardFilter === "selected") return list.length;
  const { feed } = board;
  const hidden = isFolded(board, view)
    ? feed.countOf("tasks") + feed.countOf("result")
    : !view.all && onlyReports(board)
      ? feed.countOf("tasks")
      : 0;
  return Math.max(list.length, feed.total - hidden - feed.countOf("wish"));
}

type RightFrame = Pick<TeamFrame, "top" | "topFor"> & Partial<Pick<TeamFrame, "scrolls">>;

interface RightInput {
  readonly right: Map<number, number>;
  readonly messages: readonly TeamMessage[];
  readonly items: readonly TeamItem[];
  readonly acts: Map<number, TeamAct>;
}

/** A page and the lines to choose at its end; `acts` learns on which rows of the window they stand, for a click. */
function withLines<T extends string>(
  page: readonly Row[],
  lines: readonly (readonly [T, string])[],
  marked: T | undefined,
  acts: Map<number, T>,
  from: number,
): readonly Row[] {
  return [
    ...page,
    ...lines.map(([act, words], index): Row => {
      acts.set(from + page.length + index, act);
      const isMarked = act === marked;
      return [
        { text: markOf(isMarked), tone: "title", bold: true },
        { text: words, bold: isMarked },
      ];
    }),
  ];
}

/** Before something is stopped. It cannot be undone, so No is marked. */
function questionPage(
  screen: TeamScreen,
  { helper, also, yes = false }: NonNullable<TeamView["question"]>,
  width: number,
  height: number,
): readonly Row[] {
  const { board } = screen;
  const [question, after] =
    helper === undefined
      ? stopAllWords(screen)
      : [
          `Stop ${board.nameOf(helper)}${also === undefined ? "" : ` and ${also}`}?`,
          "It cannot go on afterwards.",
        ];
  const asked = wrap(question, width, 2);
  // The two answers are always seen, however low the window is.
  const most = Math.max(1, height - asked.length - 3);
  return withLines(
    [
      ...asked.map((text): Row => [{ text, tone: "need", bold: true }]),
      ...wrap(after, width, most).map((text): Row => [{ text }]),
      [],
    ],
    [
      ["no", "No, go on"],
      ["yes", "Yes, stop"],
    ],
    yes ? "yes" : "no",
    new Map(),
    0,
  );
}

/** What can be done with the open helper, or with the whole team, as lines to choose. */
export function actsOf({
  board,
  view: { reader },
  controls,
  others = 0,
}: Pick<TeamScreen, "board" | "view" | "controls" | "others">): readonly (readonly [
  TeamAct,
  string,
])[] {
  const back = ["back", "Back"] as const;
  if (reader?.kind === "files") return [back];
  const open = openHelpers(board);
  const who = stillOpen(board);
  const stopAll =
    open === 0
      ? []
      : [["stop all", `Stop ${omegaStopsToo(board) ? "Omega and " : ""}${who}`] as const];
  if (reader?.kind === "team")
    return [
      ...(board.treeOnly
        ? []
        : [
            [
              "messages",
              onlyReports(board) ? "Read what they found" : "Read what they say to each other",
            ] as const,
          ]),
      ...([...board.writers.values()].some((writers) => writers.size > 0)
        ? [["files", "See which files they change"] as const]
        : []),
      ...stopAll,
      ...(others > 0 ? [["other team", "Show another team of this chat"] as const] : []),
      back,
    ];
  const helper = reader?.kind === "helper" ? board.helper(reader.id) : undefined;
  if (helper === undefined || helper.end !== undefined || board.endedAt !== undefined)
    return [back];
  const isReached = isReachable(helper, controls);
  return [
    ...(isReached ? [["write", "Write to it"] as const] : []),
    ...(isReached || isBackgroundTask(helper) ? [["stop", "Stop it"] as const] : stopAll),
    back,
  ];
}

/** The marked line of an open page: the chosen one while it is there, else the first that stops nothing. */
export function markedAct(
  acts: readonly (readonly [TeamAct, string])[],
  act: TeamAct | undefined,
): TeamAct {
  return (
    acts.find(([one]) => one === act)?.[0] ??
    acts.find(([one]) => one !== "stop" && one !== "stop all")?.[0] ??
    "back"
  );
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
  if (view.question !== undefined && stillWorks(board, view.question.helper))
    return {
      rows: filled(questionPage(screen, view.question, width - 1, height).map(pad), height, width),
      frame: { top: undefined },
    };
  if (view.reader?.kind === "files")
    return {
      rows: filled(
        withLines(
          [...changedRows(board, width + 1).map(setOut), []],
          actsOf(screen),
          "back",
          frame.acts,
          from,
        ).map(pad),
        height,
        width,
      ),
      frame: { top: undefined },
    };
  if (view.reader?.kind === "team") {
    const acts = actsOf(screen);
    const page = [
      [{ text: "The whole team", bold: true }],
      ...wrap(teamNumbers(board), width - 1).map((text): Row => [{ text }]),
      [],
    ];
    return {
      rows: filled(
        withLines(page, acts, markedAct(acts, view.reader.act), frame.acts, from).map(pad),
        height,
        width,
      ),
      frame: { top: undefined },
    };
  }
  if (view.reader?.kind === "message") {
    const message = board.feed.get(view.reader.no);
    if (message !== undefined) {
      const [rows, scrolls] = messageReader(
        screen,
        message,
        view.reader.scroll,
        width - 1,
        height,
        frame.messages,
      );
      return { rows: filled(rows.map(pad), height, width), frame: { top: undefined, scrolls } };
    }
  }
  if (view.reader?.kind === "helper") {
    const helper = board.helper(view.reader.id);
    if (helper !== undefined) {
      const { step, scroll = 0 } = view.reader;
      const [rows, scrolls] =
        step === undefined
          ? [helperReader(screen, helper, width - 1, height, frame, from), 0]
          : stepReader(screen, helper, step, scroll, width - 1, height);
      return { rows: filled(rows.map(pad), height, width), frame: { top: undefined, scrolls } };
    }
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
    case "finding":
    case "handoff":
      return `${from} → ${names}`;
    default:
      return `${from} → ${names} · ${message.kind}`;
  }
}

/** All that a team said, for a file: each message whole, and what is not kept of them any more. */
export function talkText(board: TeamBoardModel): string {
  const { kept, said, total, shortened } = board.feed;
  const gone = total - kept.length;
  const began = new Date(board.startedAt);
  const day = began.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const missing = [
    ...(gone === 0
      ? []
      : [`${countOf(gone, "older message")} ${gone === 1 ? "is" : "are"} no longer kept.`]),
    ...(shortened === 0
      ? []
      : [`Of ${countOf(shortened, "message")} only the first line is kept.`]),
  ];
  const messages = said.map((message) => {
    const { at, to, tasks = [], context, kind, note } = message;
    const own = [
      ...tasks.map((task, index) =>
        to.length > 1 ? `For ${board.nameOf(to[index] ?? "", true)}: ${task}` : task,
      ),
      message.text,
      context === undefined || context === "" ? "" : `Context: ${context}`,
      // The note of these stands in the line above already.
      kind === "check" || kind === "gap" ? "" : (note ?? ""),
    ].filter((text) => text !== "");
    const who = whoToWhom(board, message).replace(" → ", " to ");
    return [`## ${timeOfDay(at, true)} · ${who}`, ...own].join("\n\n");
  });
  return `${[
    `# ${teamName(board)}: what the agents said`,
    `${day}, ${timeOfDay(board.startedAt)}. ${countOf(said.length, "message")}.`,
    ...missing,
    ...(board.job === "" ? [] : [`You asked: ${board.job}`]),
    ...messages,
  ].join("\n\n")}\n`;
}

/** In front of what somebody else wrote; Omega's own words never have it. */
const said = (): Piece => ({ text: frameSigns("│ "), tone: "soft" });
/** With one page at a time it is set in and has no line. */
const SET_IN: Piece = { text: "  " };
const saidIn = ({ shows }: TeamView): Piece => (shows === "both" ? said() : SET_IN);

/** `Login reader to Omega · result`. */
function whoIn({ board, view }: TeamScreen, message: TeamMessage): string {
  const words = whoToWhom(board, message);
  return view.shows === "both" ? words : words.replace(" → ", " to ");
}

const read = new WeakMap<TeamMessage, { readonly text: string; readonly plain: string }>();
/** The words of a message as they are read. What a helper asks you to allow stands there letter by letter. */
function readable(message: TeamMessage): string {
  const { kind, text } = message;
  if (kind === "needs" || kind === "allowed") return text;
  const known = read.get(message);
  if (known?.text === text) return known.plain;
  const plain = withoutSigns(text);
  read.set(message, { text, plain });
  return plain;
}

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
  const mark = marked ? MARKED.trimEnd() : mine ? "•" : " ";
  const tone: Tone = message.kind === "failed" ? "bad" : message.kind === "needs" ? "need" : "text";
  const head: Row = [
    { text: `${mark} `, tone: "title", bold: true },
    { text: whoIn(screen, message), tone, bold: mine || tone === "need" },
  ];
  const inset = 2;
  const under = (text: string, foreign: boolean): Row =>
    foreign
      ? [{ text: " ".repeat(inset) }, saidIn(view), { text }]
      : [{ text: `${" ".repeat(inset)}  ` }, { text, tone: "soft" }];
  const room = width - inset - 2;
  const said: Row[] = [];
  if (message.kind === "tasks" && message.to.length > 1)
    said.push(under(`${message.to.length} tasks`, false));
  if (message.text !== "") {
    const most = MOST_ROWS[message.kind] ?? 4;
    const lines = wrap(readable(message), room).filter((line) => line !== "");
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
      "No agent has begun yet. Omega cuts the job into tasks and chooses the agents. This can take a minute or two.",
    );
  else if (compact) {
    say("These agents cannot talk to each other.");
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
  const { drawn, topFor } = inSpace(shown, view.top, room, rowsOf);
  const body: Row[] = [];
  for (const { message, rows } of drawn)
    for (const row of rows) {
      if (body.length >= room) break;
      frame.right.set(from + 1 + (forming ? 0 : heads.length) + body.length, message.no);
      body.push(row);
    }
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
  const filterBadge =
    view.boardFilter === "selected" ? ` [@${board.helper(view.chosen)?.name ?? view.chosen}]` : "";
  const count = `${plainNumber(all)}${withChosen > 0 ? ` · ${plainNumber(withChosen)} with ${chosen?.name}` : ""}${filterBadge}`;
  const folded =
    compact && !view.all
      ? `${countOf(feed.tasks, "task")} ${feed.tasks === 1 ? "is" : "are"} folded here`
      : isFolded(board, view)
        ? "the long ones are folded"
        : "";
  const hint =
    below > 0
      ? `${plainNumber(below)} ${board.endedAt === undefined ? "new" : "more"} below`
      : folded !== ""
        ? folded
        : above > 0
          ? `${plainNumber(above)} earlier ${above === 1 ? "one" : "ones"} above`
          : board.endedAt === undefined
            ? "new ones come in below"
            : "";
  const title = spread(
    [
      { text: ` ${beside ? "" : " "}` },
      {
        text: "MESSAGES",
        bold: true,
      },
      { text: `  ${count}` },
    ],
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

/** The messages that a list of `room` rows shows: from the first one that stands still, or from the newest upwards. */
function inSpace<R>(
  shown: readonly TeamMessage[],
  top: number | undefined,
  room: number,
  rowsOf: (message: TeamMessage) => readonly R[],
): {
  readonly drawn: readonly { readonly message: TeamMessage; readonly rows: readonly R[] }[];
  readonly topFor: (no: number) => number;
} {
  const drawn: { readonly message: TeamMessage; readonly rows: readonly R[] }[] = [];
  let used = 0;
  const start = top === undefined ? -1 : shown.findIndex((message) => message.no >= top);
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
  return {
    drawn,
    // Upwards from the message that shall stand at the end, as many as fit: no more than one screen of them is laid out.
    topFor: (no) => {
      let index = shown.findIndex((message) => message.no === no);
      if (index === -1) return no;
      for (let left = room - rowsOf(shown[index]!).length; index > 0; index -= 1) {
        left -= rowsOf(shown[index - 1]!).length;
        if (left < 0) break;
      }
      return shown[index]!.no;
    },
  };
}

function firstNew(list: readonly TeamMessage[], seen: number): number | undefined {
  return list.find((message) => message.no > seen)?.no;
}

/** Words in the middle of a line. */
function inLine(text: string, width: number): Row {
  const side = Math.max(0, width - cells(text));
  return [
    { text: lineAcross(Math.floor(side / 2)), tone: "line" },
    { text: fit(text, width), tone: "soft" },
    { text: lineAcross(Math.ceil(side / 2)), tone: "line" },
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
  const mark = marked
    ? MARKED.trimEnd()
    : view.chosen === helper.id && view.half === "team"
      ? "•"
      : " ";
  const said =
    message.kind === "result"
      ? `“${helper.sentence ?? ""}”`
      : message.kind === "needs"
        ? `needs your yes: ${message.text}`
        : `${message.kind}: ${message.note ?? ""}`;
  return [
    { text: `${mark} `, tone: "title", bold: true },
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
): readonly [rows: readonly Row[], scrolls: number] {
  const { board, view } = screen;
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
        text: whoIn(screen, one),
        bold: true,
        ...(one.kind === "failed" ? { tone: "bad" as const } : {}),
      },
    ]);
    one.tasks?.forEach((task, index) => {
      if (one.to.length > 1)
        said.push([{ text: `for ${board.nameOf(one.to[index] ?? "", true)}`, tone: "soft" }]);
      for (const line of wrap(task, width - 2)) said.push([saidIn(view), { text: line }]);
    });
    const text =
      one.context === undefined ? readable(one) : `${readable(one)}\n\nContext: ${one.context}`;
    if (text !== "")
      for (const line of wrap(text, Math.min(width - 2, 90)))
        said.push([saidIn(view), { text: line }]);
    if (one.shortened === true)
      said.push([{ text: "Only the first line of this is kept.", tone: "soft" }]);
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
  const hint = said.length > room ? `lines ${from + 1} to ${from + room} of ${said.length}` : "";
  const rows = [
    spread(
      [
        { text: "Message", bold: true },
        {
          text: place,
        },
      ],
      hint === "" ? [] : [{ text: hint, tone: "soft" }],
      width,
    ),
    [],
    ...said.slice(from, from + room),
  ];
  return [rows, Math.max(0, said.length - room)];
}

/** One step whole: what ran, how it ended, and all it gave. */
function stepReader(
  { now, view, way }: TeamScreen,
  helper: TeamHelper,
  id: string,
  scroll: number,
  width: number,
  height: number,
): readonly [rows: readonly Row[], scrolls: number] {
  const step = helper.steps.find((one) => one.id === id);
  if (step === undefined) return [[softRow("This step is no longer kept.")], 0];
  const ms = (step.endedAt ?? now) - step.at;
  const took = teamClock(ms);
  // Less than a second says nothing.
  const isTimed = ms >= 1_000;
  const said: Row[] = wrap(
    capital(
      `${step.endedAt === undefined ? step.words.doing : step.words.did} ${step.words.subject}`,
    ),
    width,
  ).map((line): Row => [{ text: line, bold: true }]);
  said.push(
    [
      {
        text:
          step.endedAt === undefined
            ? `running${isTimed ? ` for ${took}` : ""}`
            : `${step.ok === false ? "failed" : "done"}${isTimed ? ` after ${took}` : ""}`,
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
  else
    for (const line of wrap(stepOutput(step.output), width - 2))
      said.push([saidIn(view), { text: line }]);
  const room = height - 2;
  const from = Math.max(0, Math.min(scroll, said.length - room));
  const rows = [
    spread(
      // The way at the top names the agent already.
      way === undefined ? [{ text: helper.name, bold: true }, { text: " · a step" }] : [],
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
  return [rows, Math.max(0, said.length - room)];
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

const BRANCH = "Branch  ";
/** What has become of the work on a branch that is still there. */
const ON_ITS_BRANCH = {
  working: "",
  saved: " · saved",
  conflict: " · conflict, kept",
  kept: " · kept",
};

/**
 * `omega/chat/swarm-1f/physics-2c · conflict, kept`: where an agent writes, in one row. The branches of a swarm begin alike,
 * so a long one keeps its end; the checkout stands there only where all of it has room.
 */
export function worktreeWords({ worktree }: TeamHelper, width: number): string | undefined {
  if (worktree === undefined) return undefined;
  const { branch, path, is } = worktree;
  // Its branch goes with that.
  if (is === "merged") return "joined with the work of the others";
  if (is === "unchanged") return "nothing was changed on it";
  const words = `${fitPath(branch, width - cells(ON_ITS_BRANCH[is]))}${ON_ITS_BRANCH[is]}`;
  const whole = path === undefined ? words : `${words} · ${path}`;
  return cells(whole) <= width ? whole : words;
}

/** One helper: how it stands, its steps and messages, and below them what can be done with it. */
function helperReader(
  screen: TeamScreen,
  helper: TeamHelper,
  width: number,
  height: number,
  frame: RightInput,
  from: number,
): readonly Row[] {
  const { board, now } = screen;
  const { at, act } = screen.view.reader as Extract<TeamReader, { kind: "helper" }>;
  const acts = actsOf(screen);
  const marked = at === undefined ? markedAct(acts, act) : undefined;
  // That it has done no step yet is said by its task, which stands right below.
  const doing = doingOf(board, helper, now);
  const stands = [
    stateWords(helper),
    ...(hasBegun(helper) ? [teamClock(timeOfHelper(helper, now))] : []),
    ...(helper.tokens === undefined ? [] : [`${tokensOf(helper)} tokens`]),
    ...(doing.startsWith("task “") ? [] : [doing]),
  ].join(" · ");
  const branch = worktreeWords(helper, width - cells(BRANCH));
  const head = [
    ...wrap(stands, width, 2).map((text): Row => [{ text }]),
    ...(branch === undefined ? [] : [[{ text: BRANCH, tone: "soft" }, { text: branch }] as Row]),
  ];
  const life = lifeOf(board, helper);
  const said = life.map(({ message }) => message?.kind);
  const talked = said.filter((kind) => kind === "question" || kind === "answer" || kind === "said");
  const asked = said.filter((kind) => kind === "needs").length;
  const counts = [
    ...(helper.stepCount > 0 ? [countOf(helper.stepCount, "step")] : []),
    ...(talked.length > 0 ? [countOf(talked.length, "message")] : []),
    ...(asked > 0 ? [`asked you ${asked === 1 ? "once" : `${plainNumber(asked)} times`}`] : []),
  ];
  const chosen = at === undefined ? undefined : Math.min(at, life.length - 1);
  const rows: { readonly index: number; readonly row: Row }[] = [];
  if (board.treeOnly)
    return [
      [{ text: helper.name, bold: true }],
      ...withLines(
        [...head, [], softRow("What it does and says does not reach this window."), []],
        acts,
        marked,
        frame.acts,
        from + 1,
      ),
    ];
  life.forEach(({ step, message }, index) => {
    const lead: Row = [{ text: index === chosen ? MARKED : UNMARKED, tone: "title", bold: true }];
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
    const text = message.tasks?.[message.to.indexOf(helper.id)] ?? readable(message);
    const lines = wrap(
      [text, message.note ?? ""].filter((part) => part !== "").join("\n"),
      width - 4,
      message.kind === "result" ? 6 : 3,
    );
    if (text !== "" || message.note !== undefined)
      for (const line of lines)
        rows.push({
          index,
          row: [{ text: UNMARKED }, saidIn(screen.view), { text: line }],
        });
  });
  // Under the list the last lines of the chosen step; keep the preview band fixed in height so the list never jumps.
  const tailLimit =
    height < 14 || !life.some(({ step }) => step !== undefined)
      ? 0
      : Math.max(3, Math.floor(height / 4));
  const open = chosen === undefined ? undefined : life[chosen]?.step;
  const tail =
    open?.output === undefined || tailLimit === 0
      ? []
      : wrap(stepOutput(open.output).trimEnd(), width - 2)
          .filter((line) => line !== "")
          .slice(-tailLimit);
  const below: Row[] =
    tailLimit === 0
      ? []
      : open !== undefined && tail.length > 0
        ? [
            [{ text: lineAcross(width), tone: "line" }],
            softRow(
              `of the chosen step, ${fit(`${open.words.did} ${open.words.subject}`, width - 40)}, its last lines:`,
            ),
            ...tail.map((line): Row => [saidIn(screen.view), { text: line }]),
            ...Array.from({ length: Math.max(0, tailLimit - tail.length) }, (): Row => []),
          ]
        : Array.from({ length: tailLimit + 2 }, (): Row => []);
  const room = Math.max(1, height - 3 - head.length - acts.length - below.length);
  const last = rows.reduce(
    (found, { index }, place) => (index === chosen ? place : found),
    rows.length - 1,
  );
  const first = Math.max(
    0,
    Math.min(last - room + 1 + Math.min(3, rows.length - 1 - last), rows.length - room),
  );
  const start = Math.min(
    first,
    chosen === undefined
      ? first
      : Math.max(
          0,
          rows.findIndex(({ index }) => index === chosen),
        ),
  );
  const page: Row[] = [
    [
      { text: helper.name, bold: true },
      { text: counts.length === 0 ? "" : ` · ${counts.join(", ")}`, tone: "soft" },
    ],
    ...head,
    [],
    ...rows.slice(start, start + room).map(({ row }) => row),
    ...below,
    [],
  ];
  return withLines(page, acts, marked, frame.acts, from);
}

/** Of the levels of `teamItems`. */
const DONE_TOGETHER = 2;
const TEAMS_CLOSED = 4;
/** One page at a time: the list of the team, one of them, what they say to each other, or one message. */
function drawPlain(screen: TeamScreen): TeamFrame {
  const { board, view, way: led } = screen;
  const height = Math.max(4, screen.height ?? screen.rows - 1);
  const room = insideMargins(screen.columns);
  const isLow = isLowWindow(screen.rows);
  const inside = { ...screen, columns: room };
  const isAsked = view.question !== undefined && stillWorks(board, view.question.helper);
  const isList = !isAsked && view.reader === undefined && view.half === "team" && !view.keysShown;
  const isYours = board.omegaAsks !== undefined || board.counts().needsYou > 0;
  // Opened from a page it has the edges of that page, at every height.
  const edge = (led === undefined ? !isLow : height >= 10) ? [AIR] : [];
  const air = isLow ? [] : [AIR];
  const way = led === undefined ? undefined : { ...wayRow(led.names, "", room), at: edge.length };
  const head: Laid[] =
    way === undefined
      ? [
          ...edge,
          titleLine(inside),
          // A low window needs the row for what is open; that somebody waits for you stands on every page.
          ...(isList || !isLow || isYours ? [countsLine(inside, room), ...air] : []),
        ]
      : [...edge, { row: way.row, look: { kind: "title" } }, ...air];
  const beforeFoot = screen.rows < SMALL_ROWS ? [] : [AIR];
  const free = Math.max(1, height - head.length - beforeFoot.length - 1 - edge.length);
  const frame = {
    left: new Map<number, string>(),
    right: new Map<number, number>(),
    rightAt: 0,
    messages: feedOf(screen),
    items: [] as readonly TeamItem[],
    top: undefined as number | undefined,
    acts: new Map<number, TeamAct>(),
    scrolls: 0,
  };
  const page = (
    body: readonly Laid[],
    more: Partial<TeamFrame> = {},
    /** What the rest of a high window can show. */
    below: (free: number) => readonly Laid[] = () => [],
  ): TeamFrame => {
    const shown = body.slice(0, free);
    while (shown.length > 0 && shown.at(-1)!.row.length === 0) shown.pop();
    // A page keeps its height, and its keys stand in its last row.
    if (way !== undefined) while (shown.length < free) shown.push(AIR);
    const { items = [], scrolls = 0 } = more;
    const foot = footLine(inside, items[placeOf(items, view.chosen)], scrolls > 0);
    const all = [...head, ...shown, ...beforeFoot, foot, ...edge].slice(0, height);
    all.push(...below(height - all.length));
    // What is left of the window is the page.
    while (all.length < height) all.push(PAGE);
    all.forEach(({ key, act, no }, index) => {
      if (key !== undefined) frame.left.set(index, key);
      if (act !== undefined) frame.acts.set(index, act);
      if (no !== undefined) frame.right.set(index, no);
    });
    return {
      ...frame,
      ...more,
      ...(way === undefined ? {} : { way }),
      rows: all.map(({ row }) => fitRow(row, room, false)),
      looks: all.map(({ look }) => look),
    };
  };
  if (view.keysShown) return page(keyRows(room).map((row) => ({ row })));
  if (isAsked) return page(questionLines(inside, view.question!, room, free));
  if (view.reader?.kind === "files")
    return page([
      ...fileLines(board, room),
      ...(way === undefined ? [AIR, ...actLines(inside)] : []),
    ]);
  if (view.reader?.kind === "team") return page(actLines(inside));
  if (view.reader?.kind === "message") {
    const message = board.feed.get(view.reader.no);
    if (message !== undefined) {
      const [rows, scrolls] = messagePage(
        inside,
        message,
        view.reader.scroll,
        room,
        free,
        frame.messages,
      );
      return page(rows, { scrolls });
    }
  }
  if (view.reader?.kind === "helper") {
    const helper = board.helper(view.reader.id);
    if (helper !== undefined) {
      const { step, scroll = 0 } = view.reader;
      if (step === undefined) return page(helperPage(inside, helper, free));
      const [rows, scrolls] = stepPage(inside, helper, step, scroll, room, free);
      return page(rows, { scrolls });
    }
  }
  if (view.half === "messages") {
    const [rows, more] = talkPage(inside, room, free, frame.messages);
    return page(rows, more);
  }
  const hasHeads = screen.rows >= SMALL_ROWS;
  const space = free - (hasHeads ? 1 : 0);
  const items = plainItems(inside, space);
  const list = listLines(inside, items, space, isLow);
  const marked = items[placeOf(items, view.chosen)]?.helper;
  return page(
    [...(hasHeads ? [tableHead(columnsOf(board, room))] : []), ...list],
    { items },
    (left) => (marked === undefined || isLow ? [] : peekLines(inside, marked, left)),
  );
}

/** The columns of every table of this team. */
function columnsOf(board: TeamBoardModel, room: number): TableColumns {
  const names = [...board.helpers.values()].map(({ name }) => name);
  return tableColumns(room, names, board.tokens !== undefined);
}

/** `Team: make the checkout fast`, and at the right edge how long it has worked and what it used. */
function titleLine(screen: TeamScreen): Laid {
  const { board, now, columns: room } = screen;
  const counts = board.counts();
  const all = tasksOf(board, counts) ?? counts.all;
  const name = teamName(board);
  const title =
    all > 0 && name === countOf(all, AGENT) ? `Team of ${plainNumber(all)}` : `Team: ${name}`;
  const time = teamClock((board.endedAt ?? now) - board.startedAt);
  const left =
    room - cells(time) - 3 - Math.min(cells(title), Math.max(12, Math.floor(room * 0.5))) - 2;
  const { model: _model, ...unnamed } = screen;
  const spent = left < SPENT_CELLS ? "" : spentWords(unnamed, left);
  const right = spent === "" ? time : `${time} · ${spent}`;
  return {
    look: { kind: "title" },
    row: lay([{ at: 0, text: title, bold: true }, endAt(room, right)], room),
  };
}

/** How the team stands, in numbers that count everybody: who needs you first, and only what there is. */
function countsLine({ board }: TeamScreen, room: number): Laid {
  const counts = board.counts();
  const works = board.endedAt === undefined;
  const isYours = counts.needsYou > 0 || board.omegaAsks !== undefined;
  const parts = [
    ...(board.omegaAsks === undefined
      ? []
      : [{ words: "Omega asks something", tone: "need" as Tone, bold: true as const }]),
    ...(board.endedHow === "stopped by you"
      ? [{ words: "you stopped it", tone: "soft" as Tone }]
      : []),
    ...(board.endedHow === "closed" ? [{ words: "Omega was closed", tone: "soft" as Tone }] : []),
    ...countsOf({ ...counts, notBegun: notBegunOf(board, counts) }, works ? board.toBegin : 0),
  ];
  if (parts.length === 0)
    parts.push({ words: works ? "being put together" : "nobody began", tone: "soft" });
  const row = parts.flatMap(({ words, tone, ...bold }, index) => [
    ...(index === 0 ? [] : [{ text: " · ", tone: "soft" as Tone }]),
    { text: words, tone, ...bold },
  ]);
  const all = counts.all + (works ? board.toBegin : 0);
  const free = room - row.reduce((sum, { text }) => sum + cells(text), 0) - 3;
  // A true amount: done of all. Of a small team the numbers say it.
  const bar =
    all >= BAR_FROM && counts.done > 0 && free >= BAR_CELLS
      ? { share: counts.done / all, cells: BAR_CELLS }
      : undefined;
  return {
    row,
    look: {
      kind: "surface",
      ...(works
        ? { star: isYours && counts.working === 0 ? ("waits" as const) : ("omega" as const) }
        : {}),
      ...(bar === undefined ? {} : { bar }),
    },
  };
}
const BAR_FROM = 6;
const BAR_CELLS = 30;

/** The rows of the list and the lines below it. Omega's own row is there only while it has a question for you. */
function plainItems(screen: TeamScreen, room: number): readonly TeamItem[] {
  const { board, view, now } = screen;
  const acts = actsOf({ ...screen, view: { ...view, reader: { kind: "team" } } })
    .filter(([act]) => act !== "back")
    .map(
      ([act, name]): TeamItem => ({
        key: `act ${act}`,
        kind: "act",
        act,
        name,
        rails: "",
        branch: "",
        two: false,
      }),
    );
  const folded = (level: number): readonly TeamItem[] =>
    teamItems(board, view, level, now).filter(
      ({ kind }) => kind !== "omega" || board.omegaAsks !== undefined,
    );
  const fits = room - acts.length - 1;
  // The done ones in one row, then teams in one row each; a list that is still longer goes on below.
  let items = folded(0);
  if (items.length > fits) items = folded(DONE_TOGETHER);
  if (items.length > fits && items.some(({ kind }) => kind === "team"))
    items = folded(TEAMS_CLOSED);
  const isLong = items.length > fits && view.sort === "who works for whom";
  if (!isLong) return [...(view.sort === "who works for whom" ? needFirst(items) : items), ...acts];
  // A row for each thing they work on, once their work tells them apart; whoever needs you has a row of its own above.
  const groups = folded(FOLD_LEVELS);
  if (!groups.some(({ sums }) => sums === true)) return [...byNeed(items), ...acts];
  const asking = items.filter(({ state }) => state === "needs you" && view.open.size === 0);
  return [...asking, ...groups, ...acts];
}

/** Whoever needs you or has failed stands on top; the others keep the order in which they began, and what is below a row stays there. */
function needFirst(items: readonly TeamItem[]): readonly TeamItem[] {
  const blocks: TeamItem[][] = [];
  for (const item of items)
    if (item.rails === "" || blocks.length === 0) blocks.push([item]);
    else blocks.at(-1)!.push(item);
  const isFirst = ([head]: readonly TeamItem[]): boolean =>
    head?.kind === "omega" || (head?.state !== undefined && ON_TOP.has(head.state));
  return [...blocks.filter(isFirst), ...blocks.filter((block) => !isFirst(block))].flat();
}

/** The rows of the list, and below them what can be done with the whole team. */
function listLines(
  screen: TeamScreen,
  items: readonly TeamItem[],
  height: number,
  isLow: boolean,
): readonly Laid[] {
  const { board, view, columns: room } = screen;
  const columns = columnsOf(board, room);
  const chosen = items[placeOf(items, view.chosen)];
  const list = items.filter(({ kind }) => kind !== "act");
  const lines = items.slice(list.length);
  const rows: Laid[] = [];
  // Each one is a block of its own where the window has room for that.
  const hasTwo =
    isRoomy(list.length + board.toBegin, screen.rows) &&
    list.every(({ kind, rails }) => kind === "helper" && rails === "") &&
    list.length * 3 + lines.length + 2 <= height;
  const add = (item: TeamItem): void => {
    if (hasTwo && item.helper !== undefined) {
      memberRows(board, item.helper, screen.now, columns).forEach((row, index) =>
        rows.push({
          key: item.key,
          row,
          ...(item === chosen
            ? { look: { kind: index === 0 ? ("marked" as const) : ("marked too" as const) } }
            : {}),
        }),
      );
      return;
    }
    rows.push({
      key: item.key,
      row: itemRow(screen, item, columns),
      ...(item === chosen ? { look: { kind: "marked" as const } } : {}),
    });
  };
  const said = titleOf(view, "").replace(/^TEAM(?: · )?/u, "");
  if (said !== "") rows.push(quiet(`Shown: ${said}`));
  if (board.helpers.size === 0)
    rows.push(
      ...wrap(
        board.endedAt === undefined
          ? "Omega cuts the job into parts and chooses who does them. This can take a minute or two."
          : "Nobody was given a part of this job.",
        pageColumns(room),
      ).map((text) => quiet(text)),
    );
  const space = height - rows.length - (lines.length === 0 ? 0 : lines.length + 1);
  const isLong = list.length > space;
  const { first, last } = windowOf(
    list,
    chosen === undefined ? 0 : Math.min(items.indexOf(chosen), list.length - 1),
    isLong ? space - 2 : space,
    () => 1,
  );
  if (isLong) rows.push(quiet(first === 0 ? "" : `${plainNumber(first)} more above`));
  const isNeeded = ({ state }: TeamItem): boolean => state === "needs you" || state === "failed";
  list.slice(first, last + 1).forEach((item, index, shown) => {
    const before = shown[index - 1];
    if (hasTwo) rows.push(AIR);
    else if (
      !isLow &&
      !isLong &&
      list.length < space &&
      before !== undefined &&
      isNeeded(before) &&
      !isNeeded(item) &&
      item.rails === ""
    )
      rows.push(AIR);
    add(item);
  });
  if (isLong) {
    const below = list.length - 1 - last;
    rows.push(quiet(below === 0 ? "" : `${plainNumber(below)} more below`));
  }
  if (lines.length > 0) rows.push(AIR);
  lines.forEach(add);
  return rows;
}

const quiet = (text: string): Laid => ({ row: text === "" ? [] : [{ text, tone: "soft" }] });

/** One of the team, a group of them, or what can be done with all, in the columns of the table. */
function itemRow(screen: TeamScreen, item: TeamItem, columns: TableColumns): Row {
  const { board, now } = screen;
  const { room, state, what, tokensEnd } = columns;
  if (item.kind === "act") return actRow(item.name, actMore(screen, item.act), 0, room);
  if (item.kind === "omega")
    return lay(
      [
        { at: 0, text: "Omega", bold: true },
        { at: state, text: "asks you", tone: "need", bold: true },
        { at: what, text: "Omega asks something" },
      ],
      room,
    );
  const inset = item.rails.length;
  if (item.helper !== undefined) return helperRow(board, item.helper, now, columns, { inset });
  const of = item.of ?? [];
  const counts = board.counts(of);
  if (item.kind === "more")
    return lay([{ at: inset, text: `and ${item.name}`, tone: "soft" }], room);
  if (item.sums === true) {
    const used = { input: 0, output: 0, unknown: 0 };
    for (const { tokens } of of) {
      used.input += (tokens?.input ?? 0) + (tokens?.output ?? 0);
      used.unknown += tokens?.unknown ?? 0;
    }
    const spent = spentOf(board, of);
    const row = [
      ...lay(
        [
          { at: 0, text: item.name, bold: true },
          { at: state, text: `${plainNumber(counts.done)} of ${plainNumber(counts.all)} done` },
        ],
        room,
      ),
      ...countsOf({ ...counts, done: 0 }).flatMap(({ words, tone, ...bold }) => [
        { text: " · ", tone: "soft" as Tone },
        { text: words, tone, ...bold },
      ]),
      ...(spent === "" ? [] : [{ text: spent, tone: "soft" as Tone }]),
    ];
    const end = tokensShort(used);
    const gap = tokensEnd === undefined ? 0 : tokensEnd - cells(end) - rowCells(row);
    return end === "" || gap < 2
      ? row
      : [...row, { text: " ".repeat(gap) }, { text: end, tone: "soft" }];
  }
  if (item.kind === "team" || item.key.startsWith("before "))
    return lay(
      [
        { at: inset, text: capital(item.name), bold: item.kind === "team" },
        {
          at: Math.max(state, inset + cells(item.name) + 2),
          text: `${plainNumber(counts.done)} of ${plainNumber(counts.all)} done`,
          tone: "soft",
        },
      ],
      room,
    );
  const word = item.name.replace(/^done \S+$/u, "done");
  const [said, tone] =
    word === "need you"
      ? stateWord("needs you")
      : word in GROUPS
        ? stateWord(GROUPS[word]!)
        : [word, "soft" as Tone];
  return lay(
    [
      { at: inset, text: countOf(of.length, "other"), bold: true },
      { at: state, text: said, tone },
      { at: what, text: namesIn(of, pageColumns(room - what)), tone: "soft" },
    ],
    room,
  );
}
const GROUPS: Readonly<Record<string, HelperState>> = {
  done: "done",
  failed: "failed",
  "could not": "could not",
  stopped: "stopped",
  working: "working",
  waiting: "waiting",
  "not begun": "not begun",
};
const ACT_MORE_AT = 45;
/** What can be done, and behind it a quiet word about it where that has room as a whole. */
function actRow(words: string, more: string, at: number, room: number): Row {
  const moreAt = Math.min(at + ACT_MORE_AT, room - cells(more));
  return lay(
    [
      { at, text: words },
      ...(moreAt < at + cells(words) + 2
        ? []
        : [{ at: moreAt, text: more, tone: "soft" as const }]),
    ],
    room,
  );
}

/** Behind a line of what can be done: how much there is, or what happens first. */
function actMore({ board, others = 0 }: TeamScreen, act: TeamAct | undefined): string {
  switch (act) {
    case "messages":
      return countOf(board.feed.total - board.feed.countOf("wish"), "message");
    case "files":
      return countOf([...board.writers.values()].filter((who) => who.size > 0).length, "file");
    case "other team":
      return `${plainNumber(others)} more in this chat`;
    case "stop all":
    case "stop":
      return "asks you first";
    default:
      return "";
  }
}

/** The lines below an open page. */
function actLines(screen: TeamScreen, at = 0): readonly Laid[] {
  const acts = actsOf(screen);
  const { reader } = screen.view;
  const marked =
    reader === undefined || (reader.kind === "helper" && reader.at !== undefined)
      ? undefined
      : markedAct(
          acts,
          reader.kind === "helper" || reader.kind === "team" ? reader.act : undefined,
        );
  return acts.map(([act, words]) => ({
    act,
    row: actRow(words, actMore(screen, act), at, screen.columns),
    ...(act === marked ? { look: { kind: "marked" as const } } : {}),
  }));
}

/** Before something is stopped. It cannot be undone, so No is marked. */
function questionLines(
  screen: TeamScreen,
  { helper, also, stops, yes = false }: NonNullable<TeamView["question"]>,
  room: number,
  height: number,
): readonly Laid[] {
  const { board, way } = screen;
  const others = openHelpers(board) > (also === undefined ? 1 : 2);
  const [question, after] =
    stops !== undefined
      ? [stops.title, stops.after]
      : helper === undefined
        ? stopAllWords(screen)
        : way === undefined
          ? [
              `Stop ${board.nameOf(helper)}${also === undefined ? "" : ` and ${also}`}?`,
              "It cannot go on afterwards.",
            ]
          : [
              `Stop the agent “${board.nameOf(helper)}”${also === undefined ? "" : ` and ${also}`}?`,
              `It cannot go on afterwards. What it has done stays here.${others ? "\nAll others keep working." : ""}`,
            ];
  const asked = wrap(question, room, 2);
  // The two answers are always seen, however low the window is.
  const most = Math.max(1, height - asked.length - 3);
  const answer = (words: string, isMarked: boolean): Laid => ({
    row: [{ text: words }],
    ...(isMarked ? { look: { kind: "marked" } } : {}),
  });
  return [
    ...asked.map(
      (text): Laid => ({ row: [{ text, tone: "need", bold: true }], look: { kind: "question" } }),
    ),
    ...(isLowWindow(screen.rows) ? [] : [AIR]),
    ...wrap(after, pageColumns(room), most).map((text): Laid => ({ row: [{ text }] })),
    AIR,
    answer(way === undefined ? "No, go on" : "No, keep it", !yes),
    answer(way === undefined ? "Yes, stop" : "Yes, stop it", yes),
  ];
}

/** Who changes which file; the ones that several change stand first. */
function fileLines(board: TeamBoardModel, room: number): readonly Laid[] {
  const [head, ...rows] = changedRows(board, room + 1).map(setOut);
  return head === undefined
    ? []
    : [{ row: head, look: { kind: "head" } }, ...rows.map((row): Laid => ({ row }))];
}

/** Where the words of an opened one begin, and what its steps are about. */
const OPEN_KIND = 11;
const OPEN_THING = 22;

/** One of them, opened: its job, its steps and its words in the order in which they came, and what can be done with it. */
function helperPage(
  screen: TeamScreen,
  helper: TeamHelper,
  height: number,
  isPeek = false,
): readonly Laid[] {
  const { board, now, columns: room } = screen;
  const { at } = screen.view.reader as Extract<TeamReader, { kind: "helper" }>;
  const isLow = isLowWindow(screen.rows);
  const air = isLow ? [] : [AIR];
  const columns = columnsOf(board, room);
  const acts = isPeek ? [] : actLines(screen, OPEN_KIND);
  const width = pageColumns(room - OPEN_KIND);
  const say = (label: string, text: string, most: number, tone?: Tone): readonly Laid[] =>
    wrap(text, width, most).map((line, index) => ({
      row: lay(
        [
          { at: 0, text: index === 0 ? label : "", tone: "soft" },
          { at: OPEN_KIND, text: line, tone },
        ],
        room,
      ),
    }));
  const branch = worktreeWords(helper, width);
  const { changes } = filesOf(helper);
  const shared = changes.flatMap((file) =>
    othersIn(board, helper, file).map((other) => `${other.name} changes ${file} too`),
  );
  const wait = longWaitOf(helper, now);
  const ends = endsIn(helper, now);
  const hasEndedBadly =
    helper.end !== undefined && helper.end !== "done" && helper.end !== "unconfirmed";
  const life = board.treeOnly ? [] : lifeOf(board, helper);
  const hasJob = life.some(({ message }) => message?.kind === "tasks");
  const facts: readonly Laid[] = [
    ...(helper.task === "" || hasJob ? [] : say("Its job", helper.task, isLow ? 2 : 4)),
    ...(branch === undefined ? [] : say("Branch", branch, 1)),
    ...(changes.length === 0 ? [] : say("Changed", listOf(changes), 2)),
    ...(shared.length === 0 ? [] : say("Also", shared.join(", "), 2)),
    ...(hasEndedBadly && helper.reason !== undefined
      ? say("Why", whatOf(board, helper, now), 3, helper.end === "failed" ? "bad" : undefined)
      : []),
    ...(board.treeOnly ? [quiet("What it does and says does not reach this window.")] : []),
  ];
  const silence =
    wait !== undefined
      ? say(
          "Now",
          `${capital(waitWords(wait))}.${ends === undefined ? "" : ` Omega ends it by itself in ${teamClock(ends)}.`}`,
          2,
        )
      : [];
  const chosen = isPeek || at === undefined ? undefined : Math.min(at, life.length - 1);
  const lines = lifeLines(screen, helper, life, columns, chosen);
  // Keep preview band height constant whenever the helper has steps so moving the mark or ticking never shifts the list.
  const tailLimit =
    isPeek || height < 14 || !life.some(({ step }) => step !== undefined)
      ? 0
      : Math.max(3, Math.floor(height / 4));
  const open = chosen === undefined ? undefined : life[chosen]?.step;
  const tail =
    open?.output === undefined || tailLimit === 0
      ? []
      : wrap(stepOutput(open.output).trimEnd(), width)
          .filter((line) => line !== "")
          .slice(-tailLimit);
  const below: readonly Laid[] =
    tailLimit === 0
      ? []
      : [
          ...tail.map((text, index) => ({
            row: lay(
              [
                { at: 0, text: index === 0 ? "It gave" : "", tone: "soft" },
                { at: OPEN_KIND, text, tone: "soft" },
              ],
              room,
            ),
          })),
          ...Array.from({ length: Math.max(0, tailLimit - tail.length) }, () => AIR),
        ];
  const head: Laid = {
    row: helperRow(board, helper, now, columns, { isOpened: helper.end !== undefined }),
    look: { kind: "head" },
  };
  const fixed =
    1 +
    air.length +
    facts.length +
    silence.length +
    below.length +
    (acts.length === 0 ? 0 : acts.length + 1);
  const space = Math.max(1, height - fixed);
  const last = lines.reduce(
    (found, { index }, place) => (index === chosen ? place : found),
    lines.length - 1,
  );
  const first = Math.max(
    0,
    Math.min(last - space + 1 + Math.min(3, lines.length - 1 - last), lines.length - space),
  );
  const start =
    chosen === undefined
      ? first
      : Math.min(
          first,
          Math.max(
            0,
            lines.findIndex(({ index }) => index === chosen),
          ),
        );
  const shown = lines.slice(start, start + space).map(({ laid }) => laid);
  if (start > 0 && shown.length > 1)
    shown[0] = {
      row: lay(
        [
          { at: 0, text: "Its steps", tone: "soft" },
          { at: OPEN_KIND, text: `${plainNumber(start + 1)} earlier rows`, tone: "soft" },
        ],
        room,
      ),
    };
  return [
    head,
    ...air,
    ...facts,
    ...(shown.length === 0 && !board.treeOnly && helper.end === undefined
      ? say(
          "Its steps",
          hasBegun(helper) ? "It has begun, no step yet." : "It begins when it is its turn.",
          1,
        )
      : shown),
    ...silence,
    ...below,
    ...(acts.length === 0 ? [] : [AIR, ...acts]),
  ];
}

/** What a step gave, as the chat shows it: never the envelope that a tool puts round it. */
export function stepOutput(output: string): string {
  return plainOutput(toolCardBody(output).text);
}

/** `Read src/login.js  118 lines`: every step in the columns of the table, and between them what it said and heard. */
function lifeLines(
  { board, now }: TeamScreen,
  helper: TeamHelper,
  life: ReturnType<typeof lifeOf>,
  { room, said: resultAt, timeEnds = room }: TableColumns,
  chosen: number | undefined,
): readonly { readonly index: number; readonly laid: Laid }[] {
  const rows: { readonly index: number; readonly laid: Laid }[] = [];
  let hasSteps = false;
  life.forEach(({ step, message }, index) => {
    const isMarked = index === chosen;
    const add = (pieces: readonly At[], look?: RowLook["kind"]): void => {
      const isFurther = rows.at(-1)?.index === index;
      const kind = isMarked ? (isFurther ? "marked too" : "marked") : look;
      rows.push({
        index,
        laid: { row: lay(pieces, room), ...(kind === undefined ? {} : { look: { kind } }) },
      });
    };
    if (step !== undefined) {
      const runs = step.endedAt === undefined;
      const took = (step.endedAt ?? now) - step.at;
      const [kind = "", ...rest] = (runs ? step.words.doing : step.words.did).split(" ");
      const thing = [...rest, step.words.subject].join(" ").trim();
      const result =
        step.ok === false
          ? "failed"
          : !runs && (step.lines ?? 0) > 0
            ? countOf(step.lines ?? 0, "line")
            : "";
      const time = took >= 1_000 ? teamClock(took) : "";
      const free = timeEnds - cells(time) - 2;
      const at = resultAt ?? Math.min(OPEN_THING + cells(thing) + 2, free - cells(result));
      add([
        { at: 0, text: hasSteps ? "" : "Its steps", tone: "soft" },
        {
          at: OPEN_KIND,
          text: capital(kind),
          tone: step.ok === false ? "bad" : runs ? undefined : "soft",
          bold: runs,
        },
        { at: OPEN_THING, text: fit(thing, at - OPEN_THING - 2), bold: runs },
        { at, text: result, tone: step.ok === false ? "bad" : "soft" },
        ...(time === "" ? [] : [endAt(timeEnds, time)]),
      ]);
      hasSteps = true;
      return;
    }
    if (message === undefined) return;
    const isIts = message.from === helper.id;
    const other = board.nameOf(isIts ? (message.to[0] ?? "") : message.from, true);
    const text = message.tasks?.[message.to.indexOf(helper.id)] ?? readable(message);
    const words = [text, message.note ?? ""].filter((part) => part !== "").join("\n");
    const lines = (at: number, most: number): readonly string[] =>
      wrap(words, pageColumns(room - at), most).filter((line) => line !== "");
    if (message.kind === "tasks") {
      lines(OPEN_KIND, 4).forEach((line, row) =>
        add([
          { at: 0, text: row === 0 ? "Its job" : "", tone: "soft" },
          { at: OPEN_KIND, text: line },
        ]),
      );
      return;
    }
    if (
      isIts &&
      message.kind !== "question" &&
      message.kind !== "answer" &&
      message.kind !== "needs"
    ) {
      const isEnd = message.kind === "failed" || message.kind === "stopped";
      const shown = lines(OPEN_KIND, 6);
      (shown.length === 0 ? [message.kind] : shown).forEach((line, row) =>
        add([
          { at: 0, text: row > 0 ? "" : isEnd ? "Its end" : "It says", tone: "soft" },
          {
            at: OPEN_KIND,
            text: line,
            ...(message.kind === "failed" ? { tone: "bad" as const } : {}),
          },
        ]),
      );
      return;
    }
    const [kind, tone, look]: readonly [string, Tone, RowLook["kind"]?] =
      message.kind === "said"
        ? ["You", "need", "yours"]
        : message.kind === "needs"
          ? ["Asked you", "need"]
          : message.kind === "allowed"
            ? ["You", "need"]
            : [
                message.kind === "question"
                  ? isIts
                    ? "Asked"
                    : "Question"
                  : isIts
                    ? "Answered"
                    : "Answer",
                "soft",
              ];
    const who =
      message.kind === "question" || message.kind === "answer"
        ? `${isIts ? "to" : "from"} ${other}: `
        : "";
    const shown = wrap(who + words, pageColumns(room - OPEN_THING), 3).filter(
      (line) => line !== "",
    );
    shown.forEach((line, row) =>
      add(
        [
          { at: OPEN_KIND, text: row === 0 ? kind : "", tone, bold: look === "yours" },
          { at: OPEN_THING, text: line },
        ],
        look,
      ),
    );
  });
  return rows;
}

/** Below the list, where the window has room: the marked one with its job and its newest steps, so that Up and Down show each one's work. */
function peekLines(screen: TeamScreen, helper: TeamHelper, free: number): readonly Laid[] {
  if (free < PEEK_ROWS) return [];
  const inside: TeamScreen = {
    ...screen,
    view: { ...screen.view, reader: { kind: "helper", id: helper.id } },
  };
  const rows = helperPage(inside, helper, free - 3, true);
  return [PAGE, AIR, ...rows.slice(0, free - 3), AIR];
}
const PEEK_ROWS = 10;

/** What they said to each other, the newest at the end: who to whom, then the words. */
function talkPage(
  screen: TeamScreen,
  room: number,
  height: number,
  shown: readonly TeamMessage[],
): readonly [rows: readonly Laid[], more: Partial<TeamFrame>] {
  const { board, view } = screen;
  const all = countShown(screen, shown);
  const older = all - shown.length;
  const marked = markedMessage(shown, view.message)?.no;
  const newFrom = view.seen > 0 ? firstNew(shown, view.seen) : undefined;
  const isReport = onlyReports(board);
  const note = board.treeOnly
    ? "What they say to each other does not reach this window."
    : board.helpers.size === 0 && board.endedAt === undefined
      ? "Nobody has begun yet. Omega cuts the job into parts and chooses who does them. This can take a minute or two."
      : isReport
        ? "They report to Omega only, not to each other."
        : isFolded(board, view)
          ? `${plainNumber(board.feed.tasks)} jobs and ${plainNumber(board.feed.countOf("result"))} results are folded.`
          : "";
  const notes = note === "" ? [] : wrap(note, pageColumns(room)).map((text) => quiet(text));
  const rowsOf = (message: TeamMessage): readonly Laid[] => [
    ...(older > 0 && message.no === shown[0]?.no
      ? [quiet(`${plainNumber(older)} older ones cannot be shown any more`)]
      : []),
    ...(message.no === newFrom
      ? [{ row: [{ text: "new since you last looked", tone: "title" as Tone }] }]
      : []),
    ...talkRows(screen, message, room, message.no === marked),
  ];
  const air = isLowWindow(screen.rows) ? [] : [AIR];
  const space = Math.max(1, height - 1 - notes.length - air.length);
  const { drawn, topFor } = inSpace(shown, view.top, space, (message) => rowsOf(message));
  const rows = drawn
    .flatMap(({ message, rows: its }) => its.map((one): Laid => ({ ...one, no: message.no })))
    .slice(0, space);
  const last = drawn.at(-1)?.message;
  const first = drawn[0]?.message;
  const below = last === undefined ? 0 : shown.length - 1 - shown.indexOf(last);
  const above = first === undefined ? 0 : shown.indexOf(first) + older;
  const hint =
    below > 0
      ? `${plainNumber(below)} newer below`
      : above > 0
        ? `${plainNumber(above)} earlier above`
        : board.endedAt === undefined
          ? "new ones come in below"
          : "";
  const title = isReport ? "What they found" : "What they say to each other";
  return [
    [
      {
        look: { kind: "head" },
        row: lay(
          [
            { at: 0, text: title, bold: true },
            { at: cells(title) + 2, text: plainNumber(all), tone: "soft" },
            endAt(room, hint),
          ],
          room,
        ),
      },
      ...notes,
      ...air,
      ...rows,
    ],
    { top: first?.no, topFor },
  ];
}

/** `Login to Mail`, and beside it what it said: one sentence or two; the whole message opens with Enter. */
function talkRows(
  screen: TeamScreen,
  message: TeamMessage,
  room: number,
  isMarked: boolean,
): readonly Laid[] {
  const { board, view } = screen;
  const isReport = onlyReports(board) && !view.all;
  const helper = isReport ? board.helper(message.from) : undefined;
  const isWide = room >= TALK_WIDE_FROM;
  const at = isWide ? TALK_WORDS_AT : 2;
  const isYours =
    message.kind === "needs" ||
    message.kind === "allowed" ||
    message.from === "you" ||
    message.to.includes("you");
  const who =
    helper !== undefined
      ? helper.name
      : message.to.length > 1
        ? `${board.nameOf(message.from)} to ${countOf(message.to.length, AGENT)}`
        : whoIn(screen, message).replace(
            / · (?:question|answer(?:, after [^·]*)?|result|task|needs your yes|failed|stopped)$/u,
            "",
          );
  const after =
    message.kind === "answer" && message.afterMs !== undefined
      ? `after ${teamClock(message.afterMs)}`
      : "";
  const words =
    message.kind === "tasks" && message.to.length > 1
      ? `Gave out ${countOf(message.to.length, "job")}: ${message.to.map((party) => board.nameOf(party)).join(", ")}`
      : message.kind === "tasks"
        ? (message.tasks?.[0] ?? readable(message))
        : helper !== undefined && message.kind === "result"
          ? (helper.sentence ?? "")
          : message.kind === "needs"
            ? `needs your yes: ${message.text}`
            : [
                readable(message),
                message.kind === "try"
                  ? (message.note?.split("\n").slice(1).join("\n") ?? "")
                  : message.kind === "check" || message.kind === "gap"
                    ? ""
                    : (message.note ?? ""),
              ]
                .filter((part) => part !== "")
                .join("\n");
  const most = helper !== undefined ? 1 : isLowWindow(screen.rows) ? 3 : 4;
  const width = pageColumns(room - at - (after === "" || !isWide ? 0 : cells(after) + 2));
  const lines = wrap(words, width).filter((line) => line !== "");
  const shown =
    lines.length <= most
      ? lines
      : [...lines.slice(0, most - 1), `${plainNumber(lines.length - most + 1)} more lines`];
  const isCut = (index: number): boolean => lines.length > most && index === most - 1;
  const tone: Tone | undefined = message.kind === "failed" ? "bad" : isYours ? "need" : undefined;
  const look = (index: number) =>
    isMarked ? { look: { kind: index === 0 ? ("marked" as const) : ("marked too" as const) } } : {};
  const name: At = { at: 0, text: who, tone, bold: true };
  const text = (line: string, index: number): At => ({
    at,
    text: line,
    ...(isCut(index) ? { tone: "soft" as const } : {}),
  });
  const end = after === "" ? [] : [endAt(room, after)];
  // A long pair of names, and a narrow window, has the words below it.
  const isBeside = isWide && cells(who) <= at - 2;
  const own: readonly Laid[] = isBeside
    ? (shown.length === 0 ? [""] : shown).map((line, index) => ({
        ...look(index),
        row: lay(
          [...(index === 0 ? [name] : []), text(line, index), ...(index === 0 ? end : [])],
          room,
        ),
      }))
    : [
        { ...look(0), row: lay([name, ...end], room) },
        ...shown.map((line, index) => ({
          ...look(index + 1),
          row: lay([text(line, index)], room),
        })),
      ];
  return own;
}
const TALK_WIDE_FROM = 80;
const TALK_WORDS_AT = 32;

/** One message whole, with the answer under its question and the question over its answer. */
function messagePage(
  screen: TeamScreen,
  message: TeamMessage,
  scroll: number,
  room: number,
  height: number,
  list: readonly TeamMessage[],
): readonly [rows: readonly Laid[], scrolls: number] {
  const [rows, scrolls] = messageReader(screen, message, scroll, room, height, list);
  return [asPage(rows), scrolls];
}

function stepPage(
  screen: TeamScreen,
  helper: TeamHelper,
  id: string,
  scroll: number,
  room: number,
  height: number,
): readonly [rows: readonly Laid[], scrolls: number] {
  const [rows, scrolls] = stepReader(screen, helper, id, scroll, room, height);
  // Below the way there is nothing left to name, but which lines are seen of a long one.
  if (screen.way !== undefined && scrolls === 0)
    return [rows.slice(2).map((row): Laid => ({ row })), 0];
  return [asPage(rows), scrolls];
}

/** The first row is the head of the page. */
const asPage = ([head = [], ...rows]: readonly Row[]): readonly Laid[] => [
  { row: head, look: { kind: "head" } },
  ...rows.map((row): Laid => ({ row })),
];

/** Four keys do everything; the letters of earlier versions still work, and nobody has to learn them. */
const KEYS: readonly (readonly [string, string])[] = [
  ["Up Down", "move"],
  ["Enter", "opens what is marked"],
  ["Esc", "one step back"],
];

function keyRows(columns: number): readonly Row[] {
  return [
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

/** Whether the controls of the running team reach `helper`; not one that a background task beside it has put to work. */
export function isReachable(helper: TeamHelper, controls: boolean): boolean {
  return controls && helper.taskId !== undefined && helper.lane === undefined;
}

/** Stopping all helpers of a message that Omega still works on ends the message, and with it Omega's own work. */
function omegaStopsToo(board: TeamBoardModel): boolean {
  return openHelpers(board, "of the message") > 0;
}

/** The question before all helpers stop, and what is to know about it. That another team goes on is never left out. */
function stopAllWords({
  board,
  elsewhere = 0,
}: TeamScreen): readonly [question: string, after: string] {
  const open = openHelpers(board);
  const question = `Stop ${stillOpen(board)}?`;
  const them = `${open === 1 ? "It" : "They"} cannot go on afterwards.${omegaStopsToo(board) ? " Omega stops too, so this message gets no answer. What was done stays, and /continue goes on." : ""}`;
  if (elsewhere === 0) return [question, them];
  const others = `${plainNumber(elsewhere)} ${elsewhere === 1 ? "other" : "others"}`;
  const go = elsewhere === 1 ? "goes on" : "go on";
  // Beside the team of a message all others work in the background.
  const where = board.over === undefined ? " in the background" : " of another team";
  return [question, `${them} ${others}${where} ${go}.`];
}

/** The last row: a line to write in, what just happened, or the one hint there is. The other keys stand behind `?`. */
export function footRow(screen: TeamScreen): Row {
  const { board, view, columns } = screen;
  if (view.input !== undefined) {
    const label = view.input.mode === "search" ? "Find" : `To ${board.nameOf(view.input.to ?? "")}`;
    const room = columns - cells(label) - 5;
    const text = withHiddenKeys(view.input.text);
    return [
      { text: ` ${label}: `, tone: "title", bold: true },
      { text: `${cells(text) > room ? `…${text.slice(-Math.max(1, room - 2))}` : text}▍` },
    ];
  }
  if (view.notice !== undefined) return [{ text: ` ${view.notice}`, tone: "title" }];
  if (view.stopping !== undefined) {
    const one = view.stopping === "all" ? undefined : view.stopping;
    const who = one === undefined ? "All agents of this team are" : `${board.nameOf(one)} is`;
    if (stillWorks(board, one)) return [{ text: ` ${who} being stopped.`, tone: "title" }];
  }
  // A page that is only read has nothing to choose.
  const { reader } = view;
  const isRead =
    reader?.kind === "message" || (reader?.kind === "helper" && reader.step !== undefined);
  return softRow(` ${isRead && view.question === undefined ? "Esc back" : CHOICE_HINT}`);
}

/** The same for a page on a surface; the hint says what Enter does with the marked line. */
function footLine(screen: TeamScreen, marked: TeamItem | undefined, isLong: boolean): Laid {
  const { view, columns: room } = screen;
  const [first, ...rest] = footRow({ ...screen, columns: room + 1 });
  const said: Row =
    first === undefined ? [] : [{ ...first, text: first.text.replace(/^ /u, "") }, ...rest];
  if (view.input !== undefined)
    return { row: said, look: { kind: view.input.mode === "write" ? "yours" : "title" } };
  if (first?.tone !== "soft") return { row: said };
  const { reader } = view;
  const esc =
    view.question !== undefined
      ? "Esc: no"
      : screen.way === undefined
        ? "Esc back"
        : `Esc back to ${screen.way.back}`;
  const choose = "Up and Down move";
  const enter =
    view.question !== undefined || view.reader !== undefined || view.half === "messages"
      ? reader?.kind === "helper" && reader.at !== undefined
        ? "Enter shows all of it"
        : view.half === "messages" && reader === undefined
          ? "Enter opens it"
          : "Enter chooses"
      : enterWords(marked, view);
  const isRead =
    reader?.kind === "message" || (reader?.kind === "helper" && reader.step !== undefined);
  // A page of files is only read, too.
  const isOnlyRead = isRead || (reader?.kind === "files" && screen.way !== undefined);
  const forms = view.keysShown
    ? ["Any key goes back"]
    : isOnlyRead && view.question === undefined
      ? [isLong ? `Up and Down read on · ${esc}` : esc, esc, "Esc back"]
      : [`${choose} · ${enter} · ${esc}`, `${enter} · ${esc}`, `Enter chooses · ${esc}`];
  return {
    row: [{ text: forms.find((form) => cells(form) <= room) ?? forms.at(-1)! }],
    look: { kind: "hint" },
  };
}

/** What Enter does with this line, by its name. */
function enterWords(item: TeamItem | undefined, { open }: TeamView): string {
  if (item?.helper !== undefined)
    return item.helper.needs === undefined
      ? `Enter opens ${item.name}`
      : `Enter opens the question of ${item.name}`;
  if (item?.kind === "omega") return "Enter opens the question";
  if (item === undefined || item.kind === "act") return "Enter chooses";
  return open.has(item.key.replace(/^more /u, "")) ? "Enter folds them" : "Enter shows them";
}

/** `all 5 agents`, `the 2 that still work`: whom a stop of all reaches. */
function stillOpen(board: TeamBoardModel): string {
  const open = openHelpers(board);
  if (open < board.counts().all)
    return open === 1 ? "the one that still works" : `the ${plainNumber(open)} that still work`;
  return open === 1 ? "the agent" : open === 2 ? "both agents" : `all ${plainNumber(open)} agents`;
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
    ...leftPart(screen, columns, most - 1, new Map(), 0, { inline: true, about: false }).rows,
  ];
  while (rows.at(-1)?.length === 0) rows.pop();
  return rows;
}

/** Whoever needs you and whoever failed stands on top; the others keep the order in which they began, so that nothing else moves. */
const ON_TOP: ReadonlySet<HelperState> = new Set(["needs you", "failed"]);
const SEEN_FIRST: Readonly<Partial<Record<HelperState, number>>> = {
  "needs you": 0,
  failed: 1,
  "could not": 1,
  working: 2,
  waiting: 3,
};

/** The team in the chat, the same table as on the board: who does what, and what each one said last. Empty where one row has to do. */
export function teamBlock(
  board: TeamBoardModel,
  now: number,
  window: { readonly columns: number; readonly rows: number },
  /** What opens the board. */
  door: string,
): readonly Laid[] {
  const all = [...board.current()];
  const most = memberRoom(window);
  if (all.length === 0 || most === 0) return [];
  const isLow = isLowWindow(window.rows);
  // By all there will be: the form does not change when the seventh one begins.
  const hasTwo = isRoomy(all.length + board.toBegin, window.rows);
  const isWhole = hasTwo || all.length <= Math.min(most, BLOCK_ROWS);
  const rank = (helper: TeamHelper): number => SEEN_FIRST[stateOf(helper)] ?? 4;
  const chosen = new Set(
    isWhole
      ? all
      : [...all].sort((a, b) => rank(a) - rank(b)).slice(0, Math.min(BLOCK_ROWS, most - 1)),
  );
  const isOnTop = (helper: TeamHelper): boolean => ON_TOP.has(stateOf(helper));
  const shown = all.filter((helper) => chosen.has(helper));
  const columns = columnsOf(board, insideMargins(window.columns));
  const rest = all.filter((helper) => !chosen.has(helper));
  const air = isLow ? [] : [AIR];
  const [only] = all.length === 1 ? all : [];
  // The message is over and so is everybody: nobody comes any more.
  const isOver = board.endedAt !== undefined && board.toBegin > 0;
  const others = [
    ...[restWords(board, rest, isOver ? 0 : board.toBegin)].filter((words) => words !== ""),
    ...(isOver ? [`${plainNumber(board.toBegin)} not begun`] : []),
  ].join(", ");
  const more = rest.length === 0 ? others : `and ${plainNumber(rest.length + board.toBegin)} more`;
  return [
    ...(isLow ? [] : [AIR, tableHead(columns)]),
    ...[...shown.filter(isOnTop), ...shown.filter((helper) => !isOnTop(helper))].flatMap(
      (helper): Laid[] =>
        hasTwo
          ? [
              AIR,
              ...memberRows(board, helper, now, columns).map(
                (row): Laid => ({ key: helper.id, row }),
              ),
            ]
          : [{ key: helper.id, row: helperRow(board, helper, now, columns) }],
    ),
    // Whoever is still to come has its rows already, so that nothing moves when it begins.
    ...(hasTwo
      ? Array.from(
          { length: board.toBegin * 3 },
          (_, index): Laid => (index === 1 ? quiet(others) : AIR),
        )
      : rest.length + board.toBegin === 0
        ? []
        : [
            {
              row: lay(
                [
                  { at: 0, text: more, tone: "soft" },
                  {
                    at: Math.max(columns.state, cells(more) + 2),
                    text: rest.length === 0 ? "" : others,
                    tone: "soft",
                  },
                ],
                columns.room,
              ),
            },
          ]),
    ...(board.boardFeed.length > 0 && !isLow
      ? board.recentBoardFeed(2).map(
          (entry): Laid => ({
            row: lay(
              [
                { at: 0, text: `${entry.from} → ${entry.to}:`, tone: "title", bold: true },
                {
                  at: Math.min(
                    Math.floor(columns.room * 0.45),
                    cells(`${entry.from} → ${entry.to}:`) + 1,
                  ),
                  text: entry.content,
                  tone: "soft",
                },
              ],
              columns.room,
            ),
          }),
        )
      : []),
    ...air,
    {
      row: [
        {
          text: `${door}: ${only === undefined ? "open one of them" : `open ${only.name}`}${goesOn(board) ? ` · ${only === undefined ? "They work" : "It works"} in the background` : ""}`,
        },
      ],
      look: { kind: "hint" },
    },
    ...air,
  ];
}

const CHAT_LABEL_CELLS = 8;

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
  const isOver = board.endedAt !== undefined || news.isOver === true;
  const opens = isOver ? `${door} shows it` : asks ? "" : `${door} opens it`;
  const right: Row = opens === "" ? [] : [{ text: opens, tone: "soft" }];
  const room = columns - CHAT_LABEL_CELLS - (opens === "" ? 0 : cells(opens) + 2);
  const [label, words] = chatWords(board, news, now, room, true);
  return spread(
    [{ text: capital(label).padEnd(CHAT_LABEL_CELLS), bold: true }, ...words],
    right,
    columns,
  );
}
