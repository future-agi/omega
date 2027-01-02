/**
 * The left half of the team board (pure): who works for whom, folded until it fits. The numbers count everybody, also
 * those that are not drawn.
 */
import { frameSigns } from "../cell-width.js";
import { cells, fit, fitPath, padEnd, padStart, type Row, type Tone } from "./team-cells.js";
import { formatModelEffortPill } from "./team-feed.js";
import { foldersIn, roleName } from "./team-names.js";
import {
  countedTokens,
  doingOf,
  filesOf,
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
import { AGENT, countOf, money, plainNumber, teamClock } from "./team-words.js";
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
/** Stable key for the collapsible `▸ Previous agents · N` group at the bottom of the TeamBoard tree. */
export const TEAM_PREVIOUS_AGENTS_KEY = "__previous_agents__";

export interface TeamListChoice {
  /** Groups and teams the person opened. */
  readonly open: ReadonlySet<string>;
  /** Parent helpers or teams explicitly collapsed (`▸`) by the user. */
  readonly collapsed?: ReadonlySet<string>;
  /** Force grouping terminal top-level subtrees under `▸ Previous agents · N` (automatic for nested swarms). */
  readonly groupPrevious?: boolean;
  readonly sort: TeamSort;
  readonly filter: TeamFilter;
  readonly search: string;
}

/** What a line that can be chosen does: below the list, below an open helper, or for the whole team. */
export type TeamAct = "write" | "stop" | "stop all" | "messages" | "files" | "other team" | "back";

export interface TeamItem {
  readonly key: string;
  readonly kind: "omega" | "helper" | "team" | "group" | "more" | "act";
  readonly act?: TeamAct;
  readonly helper?: TeamHelper;
  readonly team?: TeamGroup;
  /** The helpers a closed row stands for. */
  readonly of?: readonly TeamHelper[];
  /** They work on the same thing, in different states: the row says how many of them are done. */
  readonly sums?: true;
  readonly name: string;
  readonly state?: HelperState;
  /** The rails of the levels above, and the branch of this one. */
  readonly rails: string;
  readonly branch: string;
  /** Whether it has a second row. */
  readonly two: boolean;
  /** Said in the second row in front of what it does. */
  readonly lead?: string;
  /** True when this node owns sub-agents or sub-teams and can expand/collapse. */
  readonly hasChildren?: boolean;
  /** True when its children are currently collapsed behind a `▸` chevron. */
  readonly isCollapsed?: boolean;
  /** Total recursive descendant agents beneath this node. */
  readonly descendantCount?: number;
}

/** Folded so far: 0 nothing, 1 done ones in one row each, 2 done ones together, 3 the others in one row each, 4 teams closed, 5 to 7 grouped by what they work on with ever fewer of them by name, or by state. */
export const FOLD_LEVELS = 7;
/** How many of a group stand by name on the levels 5 to 7. */
const NAMED_OF_GROUP: Readonly<Record<number, number>> = { 5: 3, 6: 1 };
/** With more groups than this they are no overview; and in the middle each has at least so many helpers. */
const MOST_GROUPS = 24;
const GROUP_AT_LEAST = 3;
/** In "working" these many stand by name: whom nothing was heard of for longest, then who works longest. */
const NAMED_WORKING = 3;

const SIGNS: Readonly<Record<HelperState, readonly [sign: string, word: string, tone: Tone]>> = {
  "needs you": ["!", "needs you", "need"],
  working: ["●", "working", "text"],
  waiting: ["○", "waiting", "text"],
  done: ["✓", "done", "text"],
  unconfirmed: ["?", "done", "text"],
  "could not": ["✗", "could not", "held"],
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
  "could not",
  "no end",
  "stopped",
  "not begun",
  "working",
  "waiting",
  "unconfirmed",
  "done",
];

/** What the filter "failed" shows. */
const NO_RESULT: ReadonlySet<HelperState> = new Set([
  "failed",
  "could not",
  "stopped",
  "no end",
  "not begun",
]);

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
  if (level > 4) {
    const all = [...board.current()];
    const groups = workGroups(board, all, only);
    if (groups === undefined) addGroups(items, all, choice, now);
    else
      addEntries(
        items,
        groups.map(([name, of]) => workEntry(name, of, choice, items, level)),
        "",
      );
  } else addBranch(items, helpers, teams, only?.before, choice, level, "", "done");
  return items;
}

function countHelperDescendants(
  helper: TeamHelper,
  parentChildren: ReadonlyMap<string, readonly TeamHelper[]>,
  seen: Set<string>,
): number {
  let total = 0;
  for (const child of parentChildren.get(helper.id) ?? []) {
    if (seen.has(child.id)) continue;
    seen.add(child.id);
    total += 1 + countHelperDescendants(child, parentChildren, seen);
  }
  for (const sub of helper.teams) {
    for (const h of helpersOf(sub)) {
      if (seen.has(h.id)) continue;
      seen.add(h.id);
      total += 1 + countHelperDescendants(h, parentChildren, seen);
    }
  }
  return total;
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
  // Resolve explicit `parentId` nesting among sibling helpers in this branch (arbitrary depth!).
  const refMap = new Map<string, TeamHelper>();
  for (const h of helpers) {
    refMap.set(h.id, h);
    if (typeof h.memberId === "string" && h.memberId !== "") {
      refMap.set(h.memberId, h);
      refMap.set(h.memberId.toLowerCase(), h);
    }
  }
  const childHelpersOf = new Map<string, TeamHelper[]>();
  const nestedIds = new Set<string>();
  for (const h of helpers) {
    if (h.parentId === undefined) continue;
    const parent = refMap.get(h.parentId) ?? refMap.get(h.parentId.toLowerCase());
    if (parent !== undefined && parent.id !== h.id) {
      nestedIds.add(h.id);
      const bucket = childHelpersOf.get(parent.id);
      if (bucket === undefined) childHelpersOf.set(parent.id, [h]);
      else bucket.push(h);
    }
  }
  const topHelpers = nestedIds.size === 0 ? helpers : helpers.filter((h) => !nestedIds.has(h.id));
  const together = level >= 2 ? topHelpers.filter(isDone) : [];
  const single =
    together.length > 1
      ? inOrder(topHelpers).filter((helper) => !isDone(helper))
      : inOrder(topHelpers);
  type Entry = Omit<TeamItem, "rails" | "branch"> & { readonly below?: (rails: string) => void };
  const makeHelperEntry = (helper: TeamHelper): Entry => {
    const directParentKids = childHelpersOf.get(helper.id) ?? [];
    const teamChildHelpers = helper.teams.flatMap((team) => team.helpers);
    const teamChildTeams = helper.teams.flatMap((team) => team.teams);
    const hasKids =
      directParentKids.length > 0 || teamChildHelpers.length > 0 || teamChildTeams.length > 0;
    const descendantCount = hasKids
      ? countHelperDescendants(helper, childHelpersOf, new Set([helper.id]))
      : 0;
    const isCollapsed = hasKids && choice.collapsed?.has(helper.id) === true;
    return {
      key: helper.id,
      kind: "helper",
      helper,
      name: helper.name,
      state: stateOf(helper),
      two: isDone(helper) ? level < 1 : level < 3,
      ...(hasKids ? { hasChildren: true, isCollapsed, descendantCount } : {}),
      ...(hasKids && !isCollapsed && level < 4
        ? {
            below: (below: string) => {
              if (
                directParentKids.length > 0 &&
                teamChildHelpers.length === 0 &&
                teamChildTeams.length === 0
              ) {
                addEntries(
                  items,
                  inOrder(directParentKids).map((child) => makeHelperEntry(child)),
                  below,
                );
              } else {
                addBranch(
                  items,
                  [...directParentKids, ...teamChildHelpers],
                  teamChildTeams,
                  undefined,
                  choice,
                  level,
                  below,
                  `done ${helper.id}`,
                );
              }
            },
          }
        : {}),
    };
  };
  const isHelperSubtreeTerminal = (h: TeamHelper, seen = new Set<string>()): boolean => {
    if (seen.has(h.id)) return true;
    seen.add(h.id);
    const st = stateOf(h);
    if (st === "working" || st === "waiting" || st === "needs you" || st === "not begun") {
      return false;
    }
    for (const c of childHelpersOf.get(h.id) ?? []) {
      if (!isHelperSubtreeTerminal(c, seen)) return false;
    }
    for (const sub of h.teams) {
      for (const ch of helpersOf(sub)) {
        if (!isHelperSubtreeTerminal(ch, seen)) return false;
      }
    }
    return true;
  };
  const helperSubtreeEndedAt = (h: TeamHelper, seen = new Set<string>()): number => {
    if (seen.has(h.id)) return 0;
    seen.add(h.id);
    let latest = h.endedAt ?? h.heardAt ?? h.handedAt;
    for (const c of childHelpersOf.get(h.id) ?? []) {
      latest = Math.max(latest, helperSubtreeEndedAt(c, seen));
    }
    for (const sub of h.teams) {
      for (const ch of helpersOf(sub)) {
        latest = Math.max(latest, helperSubtreeEndedAt(ch, seen));
      }
    }
    return latest;
  };
  const isTopLevelBranch = rails === "";
  const isNestedSwarm =
    nestedIds.size > 0 || helpers.some((h) => h.teams.length > 0) || choice.groupPrevious === true;
  const splitPrevious = isTopLevelBranch && isNestedSwarm && level < 4;
  const activeTop = splitPrevious ? single.filter((h) => !isHelperSubtreeTerminal(h)) : single;
  const previousTop = splitPrevious
    ? single
        .filter((h) => isHelperSubtreeTerminal(h))
        .sort((a, b) => helperSubtreeEndedAt(b) - helperSubtreeEndedAt(a))
    : [];
  const entries: Entry[] = activeTop.map(makeHelperEntry);
  for (const team of teams) {
    const explicitlyCollapsed = choice.collapsed?.has(team.id) === true;
    const closed = explicitlyCollapsed || (level >= 4 && !choice.open.has(team.id));
    const allMembers = [...helpersOf(team)];
    entries.push({
      key: team.id,
      kind: "team",
      team,
      of: allMembers,
      name: team.name,
      state: teamState(team),
      two: closed || team.about !== "",
      ...(allMembers.length > 0
        ? {
            hasChildren: true,
            isCollapsed: explicitlyCollapsed,
            descendantCount: allMembers.length,
          }
        : {}),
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
  if (previousTop.length > 0) {
    const prevOpen = choice.open.has(TEAM_PREVIOUS_AGENTS_KEY);
    const allPrevMembers: TeamHelper[] = [];
    const seenPrev = new Set<string>();
    const collectPrev = (h: TeamHelper): void => {
      if (seenPrev.has(h.id)) return;
      seenPrev.add(h.id);
      allPrevMembers.push(h);
      for (const c of childHelpersOf.get(h.id) ?? []) collectPrev(c);
      for (const sub of h.teams) for (const ch of helpersOf(sub)) collectPrev(ch);
    };
    for (const h of previousTop) collectPrev(h);
    const failedRoots = previousTop.filter((h) => {
      const members: TeamHelper[] = [];
      const seenOne = new Set<string>();
      const gather = (x: TeamHelper): void => {
        if (seenOne.has(x.id)) return;
        seenOne.add(x.id);
        members.push(x);
        for (const c of childHelpersOf.get(x.id) ?? []) gather(c);
        for (const sub of x.teams) for (const ch of helpersOf(sub)) gather(ch);
      };
      gather(h);
      return members.some((m) => stateOf(m) === "failed");
    }).length;
    const prevTitle = `${prevOpen ? "▾" : "▸"} Previous agents · ${plainNumber(previousTop.length)}${
      failedRoots > 0 ? ` · ${plainNumber(failedRoots)} failed` : ""
    }`;
    entries.push({
      key: TEAM_PREVIOUS_AGENTS_KEY,
      kind: "group",
      of: allPrevMembers,
      name: prevTitle,
      two: false,
      hasChildren: true,
      isCollapsed: !prevOpen,
      descendantCount: allPrevMembers.length,
      ...(prevOpen
        ? {
            below: (below: string) => addEntries(items, previousTop.map(makeHelperEntry), below),
          }
        : {}),
    });
  }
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
    ...groupsOf(
      choice,
      items,
      ["failed", of("failed")],
      ["could not", of("could not")],
      ["stopped", of("stopped", "no end")],
    ),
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

/** The team right below Omega, or right below the only one there is, in which `helper` works. */
function topTeam(helper: TeamHelper, only: TeamGroup | undefined): string | undefined {
  let team: TeamGroup | undefined = helper.team;
  for (;;) {
    const above: TeamGroup | undefined = team.of?.team ?? team.parent;
    if (above === undefined || above === only) break;
    team = above;
  }
  return team === only ? undefined : team.name;
}

const folders = new WeakMap<TeamHelper, ReturnType<typeof foldersIn>>();
/** Its folder, at most `depth` deep. A task never changes, and it is looked through once. */
function folderOf(helper: TeamHelper, depth: number): string | undefined {
  let found = folders.get(helper);
  if (found === undefined) folders.set(helper, (found = foldersIn(helper.task)));
  return found[Math.min(depth, found.length) - 1];
}

type WorkGroups = readonly (readonly [name: string, of: readonly TeamHelper[]])[];

/** The largest ones of too many groups; the small ones are one group together. */
function largestOf(groups: Map<string, TeamHelper[]>, others: TeamHelper[]): void {
  const small = [...groups].sort(([, a], [, b]) => b.length - a.length).slice(MOST_GROUPS - 1);
  for (const [name, of] of small) {
    groups.delete(name);
    for (const helper of of) others.push(helper);
  }
}

/** The parts of a large swarm for its page, also when it works on more folders than there is room for. */
export function workParts(all: readonly TeamHelper[]): WorkGroups | undefined {
  let top: TeamGroup | undefined = all.at(-1)?.team;
  for (let above = top; above !== undefined; above = above.of?.team ?? above.parent) top = above;
  return groupsOfWork(all, top) ?? groupsOfWork(all, top, true);
}

/**
 * A large team by what it works on: its teams, else the roles, else the folders the tasks name, as deep as that still
 * makes groups. Undefined when none of them tells the helpers apart: one group says nothing, and neither do many of two.
 * `joins`: of more groups than that the small ones are put together.
 */
function groupsOfWork(
  all: readonly TeamHelper[],
  only: TeamGroup | undefined,
  joins = false,
): WorkGroups | undefined {
  const kinds: readonly ((helper: TeamHelper) => string | undefined)[] = [
    (helper) => topTeam(helper, only),
    (helper) => roleName(helper.role),
    ...[4, 3, 2, 1].map((depth) => (helper: TeamHelper) => folderOf(helper, depth)),
  ];
  for (const kindOf of kinds) {
    const groups = new Map<string, TeamHelper[]>();
    const others: TeamHelper[] = [];
    for (const helper of all) {
      const name = kindOf(helper);
      const group = name === undefined ? others : groups.get(name);
      if (group === undefined) groups.set(name!, [helper]);
      else group.push(helper);
    }
    if (joins && groups.size > MOST_GROUPS && others.length * 5 <= all.length) {
      largestOf(groups, others);
      // A folder for nearly each of them tells nothing.
      if (groups.values().next().value!.length < GROUP_AT_LEAST) continue;
    } else {
      const many = groups.size;
      if (many < 2 || many > MOST_GROUPS || others.length * 5 > all.length) continue;
      if (all.length < many * GROUP_AT_LEAST) continue;
    }
    if (others.length > 0) groups.set("others", [...(groups.get("others") ?? []), ...others]);
    const asks = (of: readonly TeamHelper[]): boolean =>
      of.some((helper) => stateOf(helper) === "needs you");
    return [...groups].sort(([, a], [, b]) => Number(asks(b)) - Number(asks(a)));
  }
  return undefined;
}

const known = new WeakMap<
  TeamBoardModel,
  { readonly version: number; readonly groups: WorkGroups | undefined }
>();
/** The same for every level and every key as long as nothing changed. */
function workGroups(
  board: TeamBoardModel,
  all: readonly TeamHelper[],
  only: TeamGroup | undefined,
): WorkGroups | undefined {
  const last = known.get(board);
  if (last?.version === board.version) return last.groups;
  const groups = groupsOfWork(all, only);
  known.set(board, { version: board.version, groups });
  return groups;
}

/** One group, and below it who needs you and who works, as many of them as `level` lets stand there. */
function workEntry(
  name: string,
  of: readonly TeamHelper[],
  choice: TeamListChoice,
  items: TeamItem[],
  level: number,
): GroupEntry {
  const inTurn = [...of].sort((a, b) => ORDER.indexOf(stateOf(a)) - ORDER.indexOf(stateOf(b)));
  const named = [
    ...inOrder(of).filter((helper) => stateOf(helper) === "needs you"),
    ...of
      .filter((helper) => stateOf(helper) === "working")
      .sort((a, b) => a.heardAt - b.heardAt || a.handedAt - b.handedAt),
  ].slice(0, NAMED_OF_GROUP[level] ?? 0);
  return {
    ...groupEntry(`work ${name}`, name, inTurn, choice, items, named),
    two: level < FOLD_LEVELS,
    sums: true,
  };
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
  /** Cells of the file beside the state; 0 where it has no place of its own. */
  readonly files: number;
}

/** The widest a file beside the state gets. */
const FILE_CELLS = 46;

/** Less of a path says nothing. */
const LEAST_PATH = 12;

/** The file a helper changes, else the one it has read last, and who else changes it, in at most `room` cells. */
export function fileWords(
  board: TeamBoardModel,
  helper: TeamHelper,
  room = Number.POSITIVE_INFINITY,
): string {
  const { changes, reads } = filesOf(helper);
  const [file = reads[0]] = changes;
  if (file === undefined) return "";
  if (changes.length === 0) {
    const whole = `read ${file}`;
    if (cells(whole) <= room) return whole;
    return room < LEAST_PATH + 5 ? fitPath(file, room) : `read ${fitPath(file, room - 5)}`;
  }
  const more = changes.length > 1 ? ` +${changes.length - 1}` : "";
  const also = othersIn(board, helper, file);
  const named =
    also.length === 0
      ? ""
      : `, also ${also.length === 1 ? also[0]?.name : countOf(also.length, "other")}`;
  // Half a name says nothing: without room for it the list of the files has it.
  const least = Math.min(cells(file), LEAST_PATH);
  const too = least + cells(more) + cells(named) <= room ? named : "";
  const path = fitPath(file, Math.max(LEAST_PATH, room - cells(more) - cells(too)));
  return `${path}${more}${too}`;
}

/** The other helpers that change a file which `helper` changes. */
export function othersIn(
  board: TeamBoardModel,
  helper: TeamHelper,
  file: string,
): readonly TeamHelper[] {
  return [...(board.writers.get(file) ?? [])].filter((one) => one !== helper);
}

const STATE_CELLS = 11;
const TIME_CELLS = 8;

const TOKEN_CELLS = 7;
/** `● 400 of 1,000 done` and a space. */
const DONE_CELLS = 21;

export function teamColumns(
  width: number,
  inline: boolean,
  longestName: number,
  counted: boolean,
  longestFile = 0,
): TeamColumns {
  const tokens = counted ? TOKEN_CELLS : 0;
  return {
    width,
    inline,
    tokens,
    files: longestFile === 0 ? 0 : Math.min(longestFile + 2, FILE_CELLS, Math.floor(width * 0.35)),
    stateAt: inline
      ? 6 + Math.min(Math.max(longestName, 8), 16)
      : width - STATE_CELLS - TIME_CELLS - tokens,
  };
}

export function teamHeadRow({ width, tokens, files, stateAt }: TeamColumns, title: string): Row {
  const fileAt = stateAt + STATE_CELLS + 1;
  return [
    ...(files === 0
      ? [{ text: padEnd(`  ${title}`, width - TIME_CELLS - tokens), bold: true }]
      : [
          { text: padEnd(`  ${title}`, fileAt), bold: true },
          {
            text: padEnd("file it changes", width - fileAt - TIME_CELLS - tokens),
            tone: "soft" as const,
          },
        ]),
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
  const { width, inline, tokens, files } = columns;
  const stateAt =
    item.kind === "omega" ? Math.max(columns.stateAt, item.name.length + 3) : columns.stateAt;
  const showChevron =
    (item.kind === "helper" && item.hasChildren === true) ||
    (item.kind === "team" && item.isCollapsed === true);
  const displayName = showChevron
    ? `${item.isCollapsed === true ? "▸" : "▾"} ${item.name}${
        item.isCollapsed === true && (item.descendantCount ?? 0) > 0
          ? ` +${plainNumber(item.descendantCount!)}`
          : ""
      }`
    : item.name;
  const head: Row = [
    { text: mark ? (keys ? MARKED : CHOSEN) : UNMARKED, tone: "title", bold: true },
    { text: frameSigns(item.rails + item.branch), tone: "line" },
    {
      text: padEnd(displayName, stateAt - 3 - item.rails.length - item.branch.length),
      bold: mark || item.kind === "omega",
    },
    { text: " " },
  ];
  const second = `${item.rails}${item.branch === "├ " ? "│ " : item.branch === "" ? "│ " : "  "}`;
  const under = (text: string, end = ""): Row => {
    const rail = frameSigns(`  ${second}${item.rails === "" ? "  " : ""}`);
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
  if (item.of !== undefined && item.sums === true) {
    const counts = board.counts(item.of);
    const { needsYou, done, all, failed } = counts;
    const how: Tone = needsYou > 0 ? "need" : "text";
    const sign = needsYou > 0 ? "!" : done === all ? "✓" : failed === all ? "✗" : "●";
    const sums = `${sign} ${plainNumber(done)} of ${plainNumber(all)} done`;
    const others = countWords({ ...counts, done: 0 }, false).join(" · ");
    const words = Math.min(DONE_CELLS, width - stateAt - tokens);
    const room = width - stateAt - words - TIME_CELLS - tokens;
    const spent = `${others}${spentOf(board, item.of)}`;
    return inline
      ? [
          [
            ...head,
            { text: padEnd(sums, words), tone: how },
            { text: padEnd(fit(cells(spent) <= room ? spent : others, room), Math.max(0, room)) },
            ...right,
          ],
        ]
      : [
          [...head, { text: padEnd(sums, width - stateAt - tokens), tone: how }, ...right.slice(1)],
          ...(item.two && others !== ""
            ? [under(others)]
            : item.two
              ? [under("all of them are done")]
              : []),
        ];
  }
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
          tone:
            item.key === "failed" || (item.key === TEAM_PREVIOUS_AGENTS_KEY && counts.failed > 0)
              ? "bad"
              : item.key === "could not"
                ? "held"
                : item.key === "need you"
                  ? "need"
                  : "text",
        },
        ...right,
      ],
    ];
  }
  const [sign, word, tone] = SIGNS[item.state ?? "working"];
  const doing =
    item.helper !== undefined ? doingOf(board, item.helper, now) : teamDoing(board, item);
  const modelPill =
    item.helper?.effort !== undefined
      ? formatModelEffortPill(item.helper.model, item.helper.effort)
      : item.helper?.model !== undefined && differentModels(board)
        ? fit(item.helper.model, 20)
        : undefined;
  const own = modelPill !== undefined ? ` · ${modelPill}` : "";
  const words = `${item.lead === undefined ? "" : `${item.lead} · `}${doing}`;
  // While it runs a step the step names the file, and over the whole width that has a place of its own.
  const free =
    (inline ? width - stateAt - STATE_CELLS - 1 - TIME_CELLS - tokens : width - 8) -
    cells(own) -
    cells(words) -
    3;
  const file =
    files > 0 ||
    free < LEAST_PATH ||
    item.helper === undefined ||
    item.state !== "working" ||
    item.helper.steps.some((step) => step.endedAt === undefined)
      ? ""
      : fileWords(board, item.helper, free);
  const said = file === "" ? words : `${words} · ${file}`;
  const state = { text: padEnd(`${sign} ${word}`, STATE_CELLS), tone, bold: tone === "need" };
  if (inline) {
    const room = width - stateAt - STATE_CELLS - 1 - files - TIME_CELLS - tokens;
    return [
      [
        ...head,
        state,
        { text: " " },
        ...(files === 0
          ? []
          : [
              {
                text: padEnd(
                  item.helper === undefined ? "" : fileWords(board, item.helper, files - 2),
                  files,
                ),
              },
            ]),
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

/** ` · $3.10`: what the requests of these helpers cost, once each of them has a price. */
export function spentOf(board: TeamBoardModel, of: readonly TeamHelper[]): string {
  if (board.planPays) return "";
  let usd = 0;
  for (const { tokens } of of) {
    if (tokens === undefined) continue;
    if (tokens.usd === undefined) return "";
    usd += tokens.usd;
  }
  return usd === 0 ? "" : ` · ${money(usd)}`;
}

export function tokensOfAll(of: readonly TeamHelper[]): string {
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
    : key === "failed" || key === "could not"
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
  if (
    item.key !== "need you" &&
    item.kind !== "team" &&
    item.sums !== true &&
    !item.key.startsWith("before ")
  )
    return "";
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
  return `${countOf(of.length, AGENT)}: ${countWords(board.counts(of), false).join(", ")}`;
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
    ...say(counts.couldNot, "could not do all of it", "could not do all of it"),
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
    ? `${paused.size} tasks are the last ones: you paused their agents`
    : `no new task for ${[...paused].join(" and ")}: you paused ${paused.size === 1 ? "it" : "them"}`;
}
