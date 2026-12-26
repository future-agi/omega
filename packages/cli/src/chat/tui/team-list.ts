/**
 * The left half of the team board (pure): who works for whom, folded until it fits. The numbers count everybody, also
 * those that are not drawn.
 */
import { cells, fit, padEnd, padStart, type Row, type Tone } from "./team-cells.js";
import {
  countedTokens,
  doingOf,
  hasBegun,
  stateOf,
  timeOfHelper,
  tokensOf,
  tryName,
  type HelperState,
  type TeamBoardModel,
  type TeamCounts,
  type TeamGroup,
  type TeamHelper,
} from "./team-rows.js";
import { countOf, plainNumber, teamClock } from "./team-words.js";
import { MARKED, UNMARKED } from "./components/choice-hint.js";

export const TEAM_SORTS = [
  "who works for whom",
  "state",
  "time",
  "tokens",
  "name",
  "newest message",
] as const;
export type TeamSort = (typeof TEAM_SORTS)[number];
/** What `f` goes through; undefined shows all. */
export const TEAM_FILTERS = [undefined, "need you", "working", "failed", "done"] as const;
export type TeamFilter = (typeof TEAM_FILTERS)[number];

/** What decides which rows there are, besides the team itself. */
export interface TeamListChoice {
  /** Groups and teams the person opened. */
  readonly open: ReadonlySet<string>;
  readonly sort: TeamSort;
  readonly filter: TeamFilter;
  readonly search: string;
}

/** What a line that can be chosen does: below the list, below an open helper, or for the whole team. */
export type TeamAct = "write" | "stop" | "stop all" | "messages" | "other team" | "back";

export interface TeamItem {
  readonly key: string;
  readonly kind: "omega" | "helper" | "team" | "group" | "more" | "act";
  readonly act?: TeamAct;
  readonly helper?: TeamHelper;
  readonly team?: TeamGroup;
  /** The helpers a closed row stands for. */
  readonly of?: readonly TeamHelper[];
  readonly name: string;
  readonly state?: HelperState;
  /** The rails of the levels above, and the branch of this one. */
  readonly rails: string;
  readonly branch: string;
  /** Whether it has a second row. */
  readonly two: boolean;
  /** Said in the second row in front of what it does. */
  readonly lead?: string;
}

/** Folded so far: 0 nothing, 1 done ones in one row each, 2 done ones together, 3 the others in one row each, 4 teams closed, 5 grouped by state. */
export const FOLD_LEVELS = 5;
/** In "working" these many stand by name: whom nothing was heard of for longest, then who works longest. */
const NAMED_WORKING = 3;

const SIGNS: Readonly<Record<HelperState, readonly [sign: string, word: string, tone: Tone]>> = {
  "needs you": ["!", "needs you", "need"],
  working: ["●", "working", "text"],
  waiting: ["○", "waiting", "text"],
  done: ["✓", "done", "text"],
  unconfirmed: ["?", "done", "text"],
  failed: ["✗", "failed", "bad"],
  stopped: ["■", "stopped", "text"],
  "no end": ["?", "no end", "text"],
  "not begun": ["–", "not begun", "text"],
};

/** `● working`, `✓ done`. */
export function stateWords(helper: TeamHelper): string {
  return SIGNS[stateOf(helper)].slice(0, 2).join(" ");
}

const ORDER: readonly HelperState[] = [
  "needs you",
  "failed",
  "no end",
  "stopped",
  "not begun",
  "working",
  "waiting",
  "unconfirmed",
  "done",
];

/** What the filter "failed" shows. */
const NO_RESULT: ReadonlySet<HelperState> = new Set(["failed", "stopped", "no end", "not begun"]);

/** The list in the order in which it matters to a person: who needs you, what failed, who works; what is below a row stays there. */
export function byNeed(items: readonly TeamItem[]): readonly TeamItem[] {
  const blocks: TeamItem[][] = [];
  for (const item of items)
    if (item.rails === "" || blocks.length === 0) blocks.push([item]);
    else blocks.at(-1)!.push(item);
  const rank = ({ kind, state }: TeamItem): number =>
    kind === "omega" ? -1 : state === undefined ? ORDER.length : ORDER.indexOf(state);
  return blocks.sort((a, b) => rank(a[0]!) - rank(b[0]!)).flat();
}

function isDone(helper: TeamHelper): boolean {
  return helper.end === "done" || helper.end === "unconfirmed";
}

/** `helper` and everybody it put to work. */
function* withHelpers(helper: TeamHelper): Generator<TeamHelper> {
  yield helper;
  for (const team of helper.teams) yield* helpersOf(team);
}

/** The one that needs you first, the longest wait before the others; the rest as they were given work. */
function inOrder(helpers: readonly TeamHelper[]): readonly TeamHelper[] {
  const asking = helpers
    .filter((helper) => stateOf(helper) === "needs you")
    .sort((a, b) => (a.needs?.at ?? 0) - (b.needs?.at ?? 0));
  return asking.length === 0
    ? helpers
    : [...asking, ...helpers.filter((helper) => stateOf(helper) !== "needs you")];
}

function matches(
  board: TeamBoardModel,
  helper: TeamHelper,
  { filter, search }: TeamListChoice,
): boolean {
  const state = stateOf(helper);
  if (filter === "need you" && state !== "needs you") return false;
  if (filter === "working" && helper.end !== undefined) return false;
  if (filter === "failed" && !NO_RESULT.has(state)) return false;
  if (filter === "done" && !isDone(helper)) return false;
  if (search === "") return true;
  const wanted = search.toLowerCase();
  return (
    [helper.name, helper.task, helper.sentence ?? "", ...helper.changed].some((text) =>
      text.toLowerCase().includes(wanted),
    ) ||
    board.feed.kept.some(
      (message) => message.from === helper.id && message.text.toLowerCase().includes(wanted),
    )
  );
}

const SORTED: Readonly<
  Record<
    Exclude<TeamSort, "who works for whom">,
    (board: TeamBoardModel, now: number) => (a: TeamHelper, b: TeamHelper) => number
  >
> = {
  state: () => (a, b) => ORDER.indexOf(stateOf(a)) - ORDER.indexOf(stateOf(b)),
  time: (_, now) => (a, b) => timeOfHelper(b, now) - timeOfHelper(a, now),
  tokens: () => (a, b) =>
    (b.tokens === undefined ? 0 : b.tokens.input + b.tokens.output) -
    (a.tokens === undefined ? 0 : a.tokens.input + a.tokens.output),
  name: () => (a, b) => a.name.localeCompare(b.name, "en", { numeric: true }),
  "newest message": (board) => {
    const newest = new Map<string, number>();
    for (const message of board.feed.kept)
      for (const party of [message.from, ...message.to]) newest.set(party, message.no);
    return (a, b) => (newest.get(b.id) ?? 0) - (newest.get(a.id) ?? 0);
  },
};

/** Where the chosen one stands: its own row, or the closed row it is in. */
export function placeOf(items: readonly TeamItem[], key: string): number {
  const own = items.findIndex((item) => item.key === key);
  return Math.max(
    0,
    own !== -1
      ? own
      : items.findIndex((item) => item.of?.some((helper) => helper.id === key) === true),
  );
}

/** The rows of the team, folded to `level`. */
export function teamItems(
  board: TeamBoardModel,
  choice: TeamListChoice,
  level: number,
  now: number,
): readonly TeamItem[] {
  const items: TeamItem[] = [
    {
      key: "omega",
      kind: "omega",
      name: "Omega, this chat",
      rails: "",
      branch: "",
      two: omegaDoing(board) !== undefined,
    },
  ];
  const plain =
    choice.sort === "who works for whom" && choice.filter === undefined && choice.search === "";
  if (!plain) {
    const found = [...board.current()].filter((helper) => matches(board, helper, choice));
    if (choice.sort !== "who works for whom") found.sort(SORTED[choice.sort](board, now));
    found.forEach((helper, index) =>
      items.push({
        key: helper.id,
        kind: "helper",
        helper,
        name: helper.name,
        state: stateOf(helper),
        rails: "",
        branch: index === found.length - 1 ? "└ " : "├ ",
        two: level < 3,
        lead: `for ${board.nameOf(board.bossOf(helper.team))}`,
      }),
    );
    return items;
  }
  const only = board.roots.length === 1 ? board.roots[0] : undefined;
  const teams = only === undefined ? board.roots : only.teams;
  const helpers = only?.helpers ?? [];
  if (level >= FOLD_LEVELS) addGroups(items, [...board.current()], choice, now);
  else addBranch(items, helpers, teams, only?.before, choice, level, "", "done");
  return items;
}

function addBranch(
  items: TeamItem[],
  helpers: readonly TeamHelper[],
  teams: readonly TeamGroup[],
  before: TeamGroup | undefined,
  choice: TeamListChoice,
  level: number,
  rails: string,
  /** The key of the row that stands for the done ones here. */
  doneKey: string,
): void {
  const together = level >= 2 ? helpers.filter(isDone) : [];
  const single =
    together.length > 1 ? inOrder(helpers).filter((helper) => !isDone(helper)) : inOrder(helpers);
  type Entry = Omit<TeamItem, "rails" | "branch"> & { readonly below?: (rails: string) => void };
  const entries: Entry[] = single.map((helper) => ({
    key: helper.id,
    kind: "helper",
    helper,
    name: helper.name,
    state: stateOf(helper),
    two: isDone(helper) ? level < 1 : level < 3,
    ...(helper.teams.length > 0 && level < 4
      ? {
          below: (below: string) =>
            addBranch(
              items,
              helper.teams.flatMap((team) => team.helpers),
              [],
              undefined,
              choice,
              level,
              below,
              `done ${helper.id}`,
            ),
        }
      : {}),
  }));
  for (const team of teams) {
    const closed = level >= 4 && !choice.open.has(team.id);
    entries.push({
      key: team.id,
      kind: "team",
      team,
      of: [...helpersOf(team)],
      name: team.name,
      state: teamState(team),
      two: closed || team.about !== "",
      ...(closed
        ? {}
        : {
            below: (below: string) =>
              addBranch(
                items,
                team.helpers,
                team.teams,
                team.before,
                choice,
                level,
                below,
                `done ${team.id}`,
              ),
          }),
    });
  }
  if (together.length > 1)
    entries.push(
      groupEntry(
        doneKey,
        "done",
        together.flatMap((helper) => [...withHelpers(helper)]),
        choice,
        items,
      ),
    );
  for (let earlier = before; earlier !== undefined; earlier = earlier.before) {
    const of = [...helpersOf(earlier)];
    entries.push(groupEntry(`before ${earlier.id}`, tryName(earlier.attempt), of, choice, items));
  }
  addEntries(items, entries, rails);
}

type GroupEntry = Omit<TeamItem, "rails" | "branch"> & { readonly below?: (rails: string) => void };

function groupEntry(
  key: string,
  name: string,
  of: readonly TeamHelper[],
  choice: TeamListChoice,
  items: TeamItem[],
  named: readonly TeamHelper[] = [],
): GroupEntry {
  const open = choice.open.has(key);
  const shown = open ? of : named;
  return {
    key,
    kind: "group",
    of,
    name,
    two: false,
    ...(shown.length > 0
      ? {
          below: (rails: string) =>
            addEntries(
              items,
              [
                ...shown.map(
                  (helper): GroupEntry => ({
                    key: helper.id,
                    kind: "helper",
                    helper,
                    name: helper.name,
                    state: stateOf(helper),
                    two: !open,
                  }),
                ),
                ...(open || of.length === shown.length
                  ? []
                  : [
                      {
                        key: `more ${key}`,
                        kind: "more" as const,
                        name: `${plainNumber(of.length - shown.length)} more`,
                        two: false,
                      },
                    ]),
              ],
              rails,
            ),
        }
      : {}),
  };
}

function addEntries(items: TeamItem[], entries: readonly GroupEntry[], rails: string): void {
  entries.forEach(({ below, ...item }, index) => {
    const last = index === entries.length - 1;
    items.push({ ...item, rails, branch: last ? "└ " : "├ " });
    below?.(rails + (last ? "  " : "│ "));
  });
}

function addGroups(
  items: TeamItem[],
  helpers: readonly TeamHelper[],
  choice: TeamListChoice,
  now: number,
): void {
  const of = (...states: readonly HelperState[]): TeamHelper[] =>
    helpers.filter((helper) => states.includes(stateOf(helper)));
  const working = of("working");
  const quietest = [...working]
    .sort((a, b) => a.heardAt - b.heardAt || a.handedAt - b.handedAt)
    .slice(0, NAMED_WORKING);
  const asking = inOrder(of("needs you"));
  const entries = [
    ...(asking.length > 0
      ? [
          groupEntry(
            "need you",
            "need you",
            asking,
            choice,
            items,
            asking.length <= NAMED_WORKING ? asking : [],
          ),
        ]
      : []),
    ...groupsOf(choice, items, ["failed", of("failed")], ["stopped", of("stopped", "no end")]),
    ...(working.length > 0
      ? [groupEntry("working", "working", working, choice, items, now >= 0 ? quietest : [])]
      : []),
    ...groupsOf(
      choice,
      items,
      ["waiting", of("waiting")],
      ["not begun", of("not begun")],
      ["done", of("done", "unconfirmed")],
    ),
  ];
  addEntries(items, entries, "");
}

function groupsOf(
  choice: TeamListChoice,
  items: TeamItem[],
  ...groups: readonly (readonly [string, readonly TeamHelper[]])[]
): GroupEntry[] {
  return groups
    .filter(([, helpers]) => helpers.length > 0)
    .map(([name, helpers]) => groupEntry(name, name, helpers, choice, items));
}

function* helpersOf(team: TeamGroup): Generator<TeamHelper> {
  for (const helper of team.helpers) yield* withHelpers(helper);
  for (const below of team.teams) yield* helpersOf(below);
}

function teamState(team: TeamGroup): HelperState {
  const states = [...helpersOf(team)].map(stateOf);
  return states.includes("needs you")
    ? "needs you"
    : states.some((state) => state === "working" || state === "waiting") || states.length === 0
      ? "working"
      : states.some((state) => state === "done" || state === "unconfirmed")
        ? "done"
        : (states[0] ?? "working");
}

/** How the rows are laid out: where the state stands, whether what a helper does stands beside it, where the time ends. */
export interface TeamColumns {
  readonly width: number;
  readonly stateAt: number;
  /** One row for each helper, what it does beside its state. */
  readonly inline: boolean;
  /** Cells of the tokens at the right edge; 0 while nobody reported any. */
  readonly tokens: number;
}

const STATE_CELLS = 11;
const TIME_CELLS = 8;

const TOKEN_CELLS = 7;

export function teamColumns(
  width: number,
  inline: boolean,
  longestName: number,
  counted: boolean,
): TeamColumns {
  const tokens = counted ? TOKEN_CELLS : 0;
  return {
    width,
    inline,
    tokens,
    stateAt: inline
      ? 6 + Math.min(Math.max(longestName, 8), 16)
      : width - STATE_CELLS - TIME_CELLS - tokens,
  };
}

export function teamHeadRow({ width, tokens }: TeamColumns, title: string): Row {
  return [
    { text: padEnd(`  ${title}`, width - TIME_CELLS - tokens), bold: true },
    { text: padStart("time", TIME_CELLS), tone: "soft" },
    ...(tokens > 0 ? [{ text: padStart("tokens", tokens), tone: "soft" as const }] : []),
  ];
}

/** In front of the chosen row while the keys are somewhere else. */
export const CHOSEN = "• ";

/** The one or two rows of `item`; `mark` when it is the chosen one, `keys` when Up and Down move here. */
export function itemRows(
  board: TeamBoardModel,
  item: TeamItem,
  columns: TeamColumns,
  now: number,
  mark: boolean,
  keys = true,
): readonly Row[] {
  const { width, inline, tokens } = columns;
  const stateAt =
    item.kind === "omega" ? Math.max(columns.stateAt, item.name.length + 3) : columns.stateAt;
  const head: Row = [
    { text: mark ? (keys ? MARKED : CHOSEN) : UNMARKED, tone: "title", bold: true },
    { text: item.rails + item.branch, tone: "line" },
    {
      text: padEnd(item.name, stateAt - 3 - item.rails.length - item.branch.length),
      bold: mark || item.kind === "omega",
    },
    { text: " " },
  ];
  const second = `${item.rails}${item.branch === "├ " ? "│ " : item.branch === "" ? "│ " : "  "}`;
  const under = (text: string, end = ""): Row => {
    const rail = `  ${second}${item.rails === "" ? "  " : ""}`;
    return [
      { text: rail, tone: "line" },
      { text: `${fit(text, width - rail.length - cells(end))}${end}` },
    ];
  };
  if (item.kind === "omega") {
    const [sign, words] = omegaState(board);
    const doing = omegaDoing(board);
    const own = tokens === 0 ? [] : [{ text: padStart(omegaTokens(board), tokens) }];
    return [
      [...head, { text: padEnd(`${sign} ${words}`, width - stateAt - tokens) }, ...own],
      ...(item.two && doing !== undefined ? [under(doing)] : []),
    ];
  }
  if (item.kind === "more") return [[...head.slice(0, 3)]];
  const time =
    item.helper === undefined
      ? groupTime(item, now)
      : hasBegun(item.helper)
        ? teamClock(timeOfHelper(item.helper, now))
        : "–";
  const right: Row = [
    { text: padStart(time, TIME_CELLS) },
    ...(tokens > 0
      ? [
          {
            text: padStart(
              item.helper !== undefined ? tokensOf(item.helper) : tokensOfAll(item.of ?? []),
              tokens,
            ),
          },
        ]
      : []),
  ];
  if (item.of !== undefined && item.kind === "group") {
    const counts = board.counts(item.of);
    const words = item.key.startsWith("before ")
      ? `${counts.done < counts.all ? "✗" : "✓"} ${plainNumber(counts.done)} of ${plainNumber(counts.all)}`
      : `${groupSign(item.key)} ${plainNumber(counts.all)}`;
    return [
      [
        ...head,
        {
          text: padEnd(words, width - stateAt - TIME_CELLS - tokens),
          tone: item.key === "failed" ? "bad" : item.key === "need you" ? "need" : "text",
        },
        ...right,
      ],
    ];
  }
  const [sign, word, tone] = SIGNS[item.state ?? "working"];
  const doing =
    item.helper !== undefined ? doingOf(board, item.helper, now) : teamDoing(board, item);
  const own =
    item.helper?.model !== undefined && differentModels(board)
      ? ` · ${fit(item.helper.model, 20)}`
      : "";
  const said = `${item.lead === undefined ? "" : `${item.lead} · `}${doing}`;
  const state = { text: padEnd(`${sign} ${word}`, STATE_CELLS), tone, bold: tone === "need" };
  if (inline) {
    const room = width - stateAt - STATE_CELLS - 1 - TIME_CELLS - tokens;
    return [
      [
        ...head,
        state,
        { text: " " },
        { text: padEnd(`${fit(said, room - cells(own))}${own}`, Math.max(0, room)) },
        ...right,
      ],
    ];
  }
  const gap = width - stateAt - STATE_CELLS - TIME_CELLS - tokens;
  return [
    [...head, state, ...(gap > 0 ? [{ text: " ".repeat(gap) }] : []), ...right],
    ...(item.two ? [under(said, own)] : []),
  ];
}

/** What no helper sent: planning, choosing the helpers, the chat's own requests. So the column adds up to the number on top. */
function omegaTokens(board: TeamBoardModel): string {
  if (board.tokens === undefined) return "–";
  const helpers = sumOf(board.helpers.values());
  const own = board.tokens.input + board.tokens.output - helpers.input;
  const unknown = board.tokens.unknown - helpers.unknown;
  return own <= 0 && unknown <= 0
    ? "–"
    : countedTokens({ input: Math.max(0, own), output: 0, unknown });
}

function tokensOfAll(of: readonly TeamHelper[]): string {
  const sum = sumOf(of);
  return sum.input === 0 && sum.unknown === 0 ? "" : countedTokens(sum);
}

/** What the helpers used together, in and out as one number. */
function sumOf(helpers: Iterable<TeamHelper>): { input: number; output: 0; unknown: number } {
  const sum = { input: 0, output: 0 as const, unknown: 0 };
  for (const { tokens } of helpers) {
    if (tokens === undefined) continue;
    sum.input += tokens.input + tokens.output;
    sum.unknown += tokens.unknown;
  }
  return sum;
}

export function differentModels(board: TeamBoardModel): boolean {
  let first: string | undefined;
  for (const helper of board.helpers.values()) {
    if (helper.model === undefined) continue;
    first ??= helper.model;
    if (helper.model !== first) return true;
  }
  return false;
}

function groupSign(key: string): string {
  return key === "need you"
    ? "!"
    : key === "failed"
      ? "✗"
      : key === "stopped"
        ? "■"
        : key === "waiting"
          ? "○"
          : key === "not begun"
            ? "–"
            : /^done\b/u.test(key)
              ? "✓"
              : "●";
}

function groupTime(item: TeamItem, now: number): string {
  if (item.key !== "need you" && item.kind !== "team" && !item.key.startsWith("before ")) return "";
  const of = item.of ?? [];
  if (of.length === 0) return item.team === undefined ? "" : teamClock(now - item.team.at);
  const from = Math.min(
    ...of.map((helper) =>
      item.key === "need you" ? (helper.needs?.at ?? helper.handedAt) : helper.handedAt,
    ),
  );
  const open = of.some((helper) => helper.end === undefined);
  return teamClock(
    (open ? now : Math.max(...of.map((helper) => helper.endedAt ?? helper.heardAt))) - from,
  );
}

function teamDoing(board: TeamBoardModel, { team, of = [] }: TeamItem): string {
  if (team !== undefined && team.about !== "") return team.about;
  return `${countOf(of.length, "helper")}: ${countWords(board.counts(of), false).join(", ")}`;
}

/** `1 needs you`, `2 work`, `3 done`: only what there is; with `tasks` how many of them are done. */
export function countWords(counts: TeamCounts, soFar: boolean, tasks?: number): string[] {
  const say = (count: number, one: string, many: string): string[] =>
    count === 0 ? [] : [`${plainNumber(count)} ${count === 1 ? one : many}`];
  return [
    ...say(counts.needsYou, "needs you", "need you"),
    ...(tasks !== undefined
      ? [`${plainNumber(counts.done)} of ${plainNumber(tasks)} done`]
      : counts.done > 0 || soFar
        ? [`${plainNumber(counts.done)} done${soFar ? " so far" : ""}`]
        : []),
    ...say(counts.working, "works", "work"),
    ...say(counts.waiting, "waits", "wait"),
    ...say(counts.failed, "failed", "failed"),
    ...say(counts.stopped, "stopped", "stopped"),
    ...say(counts.notBegun, "not begun", "not begun"),
  ];
}

function omegaState(board: TeamBoardModel): readonly [sign: string, words: string] {
  if (board.omegaAsks !== undefined) return ["!", "asks you"];
  // Background tasks go on beside the chat: Omega waits for none of them.
  if (board.byHand) return ["○", "is free for you"];
  if (board.over !== undefined)
    return board.over.how === "stopped by you" || board.over.how === "closed"
      ? ["■", "stopped"]
      : board.over.how === "failed"
        ? ["✗", "failed"]
        : ["✓", board.endedAt === undefined ? "has answered" : "done"];
  const counts = board.counts();
  if (counts.all === 0) return ["●", "shares out work"];
  const open = counts.needsYou + counts.working + counts.waiting;
  if (open === 0) return ["●", "working"];
  const teams = board.teamsShown.filter((team) =>
    [...helpersOf(team)].some((helper) => helper.end === undefined),
  ).length;
  if (teams > 1 && board.roots.every((root) => root.helpers.length === 0 || board.roots.length > 1))
    return ["○", `waits for ${teams} teams`];
  if (counts.all === 1) return ["○", "waits for it"];
  return [
    "○",
    counts.all > 12
      ? `waits for ${plainNumber(open)}`
      : open === counts.all
        ? `waits for its ${counts.all}`
        : `waits for ${open} of ${counts.all}`,
  ];
}

function omegaDoing(board: TeamBoardModel): string | undefined {
  // What it said before the work was done is no result of it.
  if (board.answer !== undefined && !board.answeredBefore) return `“${board.answer}”`;
  if (board.over !== undefined) return undefined;
  if (board.held) return "you hold the team: no new task begins";
  const paused = new Set(
    [...board.current()].filter((helper) => helper.paused === true).map((helper) => helper.name),
  );
  if (paused.size === 0) return undefined;
  return paused.size > 2
    ? `${paused.size} tasks are the last ones: you paused their helpers`
    : `no new task for ${[...paused].join(" and ")}: you paused ${paused.size === 1 ? "it" : "them"}`;
}
