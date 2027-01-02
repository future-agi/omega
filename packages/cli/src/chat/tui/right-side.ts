import { regExpTest } from "../../own-fields.js";
/**
 * The right side of a wide window: every swarm, workflow, plan, agent and command of the chat by name, with who needs you,
 * live activity, elapsed time and token usage. It is to look at, arrow through, and click.
 *
 * It is painted into the finished picture as the very last thing, each row put to its own column: a part of the layout
 * beside the chat would be wiped by the rows that are painted over the chat (scroll-rows.ts), and laid out again for every
 * row that one scrolls. A painted row is kept until its words change, so for a scrolled row two strings are joined.
 */
import { stripVTControlCharacters } from "node:util";
import {
  cellWidth,
  cutToCells,
  frameSigns,
  headOf as headCells,
  widthMayVary,
} from "../cell-width.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import {
  type AgentState,
  agentStateOf,
  type Job,
  type JobNumbers,
  type JobPage,
  type JobStep,
  type JobsNow,
  jobStateWords,
  shortName,
  sumWords,
} from "./agent-groups.js";
import {
  agentDoes,
  helperElapsed,
  helperTokens,
  humanAgentName,
  humanAgentNames,
} from "./agent-rows.js";
import { bidiVisualText } from "./bidi.js";
import type { MouseButtonEvent } from "./mouse.js";
import { FROM_COLUMNS, FROM_ROWS, surfaceEdge, surfaceWidth, withoutMark } from "./page.js";
import { inColour } from "./scroll-rows.js";
import {
  boardEntryMatchesAgent,
  classifyBoardPostTag,
  formatModelEffortPill,
  stripBoardTagPrefix,
  SWARM_BOARD_RING_CAPACITY,
  type BoardHandoffEntry,
  type BoardPostTag,
} from "./team-feed.js";
import type { TeamGroup, TeamHelper } from "./team-rows.js";
import { AGENT, countOf, plainNumber, teamClock } from "./team-words.js";
import { rolesOf, type TuiTheme } from "./theme.js";

// ---- Where it stands

/** Free columns between the surfaces of the chat and this one. The scroll bar stands in the middle one. */
const APART = 3;
/** It grows with the window up to this width. */
const MOST_COLUMNS = 48;
/** Between its edges and its words. */
const PAD = 2;

/** The place of the right side in a window: its first column, counted from 0, and how wide it is. */
export interface SideRoom {
  readonly from: number;
  readonly columns: number;
}

/** Undefined in a window that has no room for it. The last column of the window stays empty. */
export function sideRoom(columns: number, rows: number): SideRoom | undefined {
  if (columns < FROM_COLUMNS.rightSide || rows < FROM_ROWS.airy) return undefined;
  const rawFrom = surfaceEdge(columns) + surfaceWidth(columns) + APART;
  const available = columns - 1 - rawFrom;
  if (available >= MOST_COLUMNS) return { from: rawFrom, columns: MOST_COLUMNS };
  // When chat is centered alone at 200..231 cols, place the side panel cleanly beside a centered duo.
  const chatWidth = Math.min(surfaceWidth(columns), columns - 2 - (APART + MOST_COLUMNS + 1));
  const duoLeft = Math.max(2, Math.floor((columns - (chatWidth + APART + MOST_COLUMNS)) / 2));
  const from = Math.max(rawFrom, duoLeft + chatWidth + APART);
  const clampedFrom = Math.min(from, columns - 1 - MOST_COLUMNS);
  return { from: clampedFrom, columns: Math.min(columns - 1 - clampedFrom, MOST_COLUMNS) };
}

/** Whether there is anything to list here. A command alone is named in the bottom row and opens nothing at the right. */
export const hasSideJobs = ({ jobs }: Pick<JobsNow, "jobs">): boolean =>
  jobs.some(({ kind }) => kind !== "command");

// ---- What stands in it

/** What a piece of text is, for its colour. */
type Look =
  | "job"
  | "agent"
  | "soft"
  | "text"
  | "barDone"
  | "barRest"
  | "mark"
  | "rail"
  | "chevron"
  | "pill"
  | "badge"
  | "sender"
  | "recipient"
  | "pillDone"
  | "pillFinding"
  | "pillStall"
  | "pillError"
  | AgentState;

interface Words {
  readonly text: string;
  readonly look: Look;
}

export type SideBoardAction =
  { readonly kind: "toggle-filter" } | { readonly kind: "toggle-post"; readonly seq: number };

export interface SideRow {
  /** Empty for a row that only keeps two things apart. */
  readonly left: readonly Words[];
  /** So many columns before `left`. */
  readonly setIn?: number;
  /** What it does now, behind the name. */
  readonly does?: Words;
  /** At the right edge. */
  readonly right?: Words | readonly Words[];
  /** What a click on it opens. */
  readonly opens?: JobPage;
  /** True when the keyboard cursor or open page stands on this row. */
  readonly marked?: boolean;
  /** Parent tree node key toggled when clicking the chevron or pressing Enter/Space. */
  readonly toggleKey?: string;
  /** Column span `[start, end)` relative to sidebar left where the dropdown chevron sits. */
  readonly chevronSpan?: readonly [start: number, end: number];
  /** Stable tree node key for selection and Message Board filtering. */
  readonly nodeKey?: string;
  /** Display label for `[@agent]` filter pill. */
  readonly agentLabel?: string;
  /** Normalized agent refs (self + descendants) used when filtering the docked Message Board. */
  readonly filterNames?: readonly string[];
  /** Click action when this row belongs to the docked bottom Message Board. */
  readonly boardAction?: SideBoardAction;
}

const EMPTY: SideRow = { left: [] };
/** Agents and steps stand below their job, set in by so much. */
const SET_IN = 2;
/** Up to 24 agents stand individually by name; from 25 on, waiting and done are lumped when short on room. */
const PARTS_FROM = 25;

/** How long a name may be, and in which column what the agent does begins; a longer name pushes that along. */
const namesIn = (
  room: number,
): { readonly most: number; readonly agentMost: number; readonly column: number } =>
  room >= 40 ? { most: 19, agentMost: 13, column: 17 } : { most: 14, agentMost: 10, column: 14 };

/** Nothing here goes through Ink, which leaves such signs out: no escape sequence, no line break, no mark of the person's words. */
const clean = (text: string): string =>
  withoutMark(sanitizeExternalTerminalText(text).replace(/\s+/gu, " ").trim());

/** Whole words, as many as have room. */
function fitted(text: string, room: number): string {
  if (room <= 0) return "";
  if (cellWidth(text) <= room) return text;
  const short = shortName(text, room);
  return cellWidth(short) <= room ? short : cutToCells(short, room);
}

/** The same for a name. A number at its end tells it from its neighbours, so that stays: `price check 12`, never twice `price check`. */
export function fittedName(name: string, room: number): string {
  const text = clean(name);
  const number = / \d+$/u.exec(text)?.[0];
  if (cellWidth(text) <= room || number === undefined || number.length >= room / 2)
    return fitted(text, room);
  return `${fitted(text.slice(0, -number.length), room - number.length)}${number}`;
}

const FILE_STEP =
  /^((?:Reading|Writing|Changing|Deleting|Moving|Listing|Wrote|Read|Changed) )(?!\S*:\/\/).*[\\/](?=[^\\/])/u;
/** `Reading src/text/de.json` without the folders; a command, a search and an address stay as they are. */
const withoutFolders = (does: string): string => does.replace(FILE_STEP, "$1");

const lengthPrefixed = (value: string): string => `${value.length}:${value}`;
const optionalLengthPrefixed = (value: string | undefined): string =>
  value === undefined ? "-" : `+${lengthPrefixed(value)}`;

function pageKey(page: JobPage | undefined): string {
  if (page === undefined) return "";
  if ("task" in page) return `t:${lengthPrefixed(page.task)}`;
  if ("all" in page) return "all";
  return `b:${page.board}:${optionalLengthPrefixed(page.group)}:${optionalLengthPrefixed(page.agent)}`;
}

function samePage(one: JobPage | undefined, other: JobPage | undefined): boolean {
  if (one === other) return true;
  if (one === undefined || other === undefined) return false;
  if ("task" in one || "task" in other)
    return "task" in one && "task" in other && one.task === other.task;
  if ("all" in one || "all" in other) return "all" in one && "all" in other;
  return one.board === other.board && one.group === other.group && one.agent === other.agent;
}

function sameStrings(
  one: readonly string[] | undefined,
  other: readonly string[] | undefined,
): boolean {
  if (one === other) return true;
  if (one === undefined || other === undefined || one.length !== other.length) return false;
  for (let i = 0; i < one.length; i += 1) {
    if (one[i] !== other[i]) return false;
  }
  return true;
}

/** Elapsed time and token usage of one agent, for the right side. */
function metaOf(
  helper: TeamHelper,
  now?: number,
): { readonly full: string; readonly compact: string } | undefined {
  const elapsed = helperElapsed(helper, now);
  const tokens = helperTokens(helper);
  if (elapsed !== undefined && tokens !== undefined)
    return { full: `${elapsed} · ${tokens}`, compact: `${elapsed} ${tokens}` };
  const one = elapsed ?? tokens;
  return one === undefined ? undefined : { full: one, compact: one };
}

/** One agent row: human name, live activity or outcome, elapsed time and tokens, semantic state. */
function agentRowOf(
  helper: TeamHelper,
  job: Job,
  room: number,
  now: number | undefined,
  marked: boolean,
  displayName?: string,
): SideRow {
  const { agentMost, column } = namesIn(room);
  const words = fittedName(displayName ?? humanAgentName(helper.name), agentMost);
  const state = agentStateOf(helper);
  const opens = pageOf(job, helper);
  const modelPill =
    helper.model !== undefined || helper.effort !== undefined
      ? formatModelEffortPill(helper.model, helper.effort, room < 44)
      : undefined;
  const pillBudget = room - (SET_IN + cellWidth(words) + 2) - 10;
  const leftPieces: Words[] = [{ text: words, look: "agent" as const }];
  let leftWidth = SET_IN + cellWidth(words);
  if (modelPill !== undefined && pillBudget >= 6) {
    const fittedPill = fitted(modelPill, Math.min(pillBudget, 18));
    if (fittedPill !== "") {
      leftPieces.push({ text: ` ${fittedPill}`, look: "pill" });
      leftWidth += 1 + cellWidth(fittedPill);
    }
  }
  const base = {
    left: leftPieces,
    setIn: SET_IN,
    opens,
    nodeKey: helper.id,
    agentLabel: displayName ?? humanAgentName(helper.name),
    filterNames: collectHelperRefs(helper),
    ...(marked ? { marked: true as const } : {}),
  };
  const at = Math.max(column, leftWidth + 2);
  const rawDoes = agentDoes(helper, now)[0];
  const compactRaw =
    rawDoes === undefined || rawDoes === ""
      ? undefined
      : /^Waits for the model\b/u.test(rawDoes)
        ? "Thinking"
        : /^Waits for /u.test(rawDoes)
          ? "Waiting"
          : rawDoes;
  const doesClean = compactRaw === undefined ? undefined : withoutFolders(clean(compactRaw));
  const meta = metaOf(helper, now);

  if (state === "working") {
    const right: Words | undefined =
      meta !== undefined && room - at >= cellWidth(meta.full) + 6
        ? { text: meta.full, look: "soft" }
        : meta !== undefined && room - at >= cellWidth(meta.compact) + 6
          ? { text: meta.compact, look: "soft" }
          : undefined;
    const avail = room - at - (right !== undefined ? cellWidth(right.text) + 2 : 0);
    const said = doesClean !== undefined && avail >= 4 ? fitted(doesClean, avail) : undefined;
    const does: Words | undefined =
      said !== undefined && said !== ""
        ? { text: said, look: "soft" }
        : right === undefined
          ? { text: "working", look: "soft" }
          : undefined;
    return {
      ...base,
      ...(does !== undefined ? { does } : {}),
      ...(right !== undefined ? { right } : {}),
    };
  }

  const right: Words = { text: state, look: state };
  const avail = room - at - cellWidth(state) - 2;

  if (state === "done") {
    const shortDoes = doesClean?.startsWith("Wrote ") ? doesClean.slice(6) : doesClean;
    let mid: string | undefined;
    if (doesClean !== undefined && meta !== undefined) {
      const candidates = [
        `${doesClean} · ${meta.full}`,
        `${doesClean} · ${meta.compact}`,
        ...(shortDoes !== undefined && shortDoes !== doesClean
          ? [
              `${shortDoes} · ${meta.full}`,
              `${shortDoes} · ${meta.compact}`,
              `${shortDoes} ${meta.compact}`,
            ]
          : []),
      ];
      mid = candidates.find((candidate) => cellWidth(candidate) <= avail);
      if (mid === undefined && shortDoes !== undefined && avail >= cellWidth(meta.compact) + 10) {
        const clipped = fitted(shortDoes, avail - cellWidth(meta.compact) - 3);
        if (clipped !== "" && clipped !== "Wrote") mid = `${clipped} · ${meta.compact}`;
      }
      if (mid === undefined && cellWidth(meta.full) <= avail) mid = meta.full;
      if (mid === undefined && cellWidth(meta.compact) <= avail) mid = meta.compact;
      if (mid === undefined && shortDoes !== undefined && avail >= 4)
        mid = fitted(shortDoes, avail);
    } else if (doesClean !== undefined && avail >= 4) {
      const preferred = cellWidth(doesClean) <= avail ? doesClean : (shortDoes ?? doesClean);
      mid = fitted(preferred, avail);
    } else if (meta !== undefined && cellWidth(meta.full) <= avail) {
      mid = meta.full;
    } else if (meta !== undefined && cellWidth(meta.compact) <= avail) {
      mid = meta.compact;
    }
    return {
      ...base,
      ...(mid !== undefined && mid !== "" ? { does: { text: mid, look: "soft" } } : {}),
      right,
    };
  }

  if (state === "stopping" && doesClean !== undefined && avail >= 4) {
    return { ...base, does: { text: fitted(doesClean, avail), look: "soft" }, right };
  }
  if (state !== "waiting" && meta !== undefined) {
    const picked =
      cellWidth(meta.full) <= avail
        ? meta.full
        : cellWidth(meta.compact) <= avail
          ? meta.compact
          : undefined;
    if (picked !== undefined) return { ...base, does: { text: picked, look: "soft" }, right };
  }
  return { ...base, right };
}

/** One workflow or plan step. */
function stepRowOf(
  name: string,
  state: AgentState,
  does: string | undefined,
  room: number,
  opens: JobPage,
  marked: boolean,
): SideRow {
  const { most, column } = namesIn(room);
  const words = fittedName(name, most);
  const row = {
    left: [{ text: words, look: "agent" as const }],
    setIn: SET_IN,
    opens,
    ...(marked ? { marked: true as const } : {}),
  };
  if (state !== "working") return { ...row, right: { text: state, look: state } };
  const at = Math.max(column, SET_IN + cellWidth(words) + 2);
  const said = does === undefined ? state : fitted(withoutFolders(clean(does)), room - at);
  return { ...row, does: { text: said, look: "soft" } };
}

/** Quiet reason line tucked directly under a failed agent when vertical room allows. */
function failedReasonRow(
  helper: TeamHelper,
  job: Job,
  room: number,
  now?: number,
): SideRow | undefined {
  const raw = agentDoes(helper, now)[0];
  if (raw === undefined) return undefined;
  const text = fitted(clean(raw), room - SET_IN - 2);
  if (text === "") return undefined;
  return { left: [{ text, look: "soft" }], setIn: SET_IN + 2, opens: pageOf(job, helper) };
}

/** Rows that stand for more than one: `3 waiting`. */
const lump = (count: number, word: string, look: Look, opens: JobPage): SideRow => ({
  left: [{ text: `${plainNumber(count)} ${word}`, look }],
  setIn: SET_IN,
  opens,
});

/** Who needs you and who failed stand before the others. */
const FIRST: Partial<Record<AgentState, number>> = { "needs you": 0, failed: 1 };
const placeOf = (state: AgentState): number => FIRST[state] ?? 2;

const begunAt = ({ begunAt: at, handedAt, queued }: TeamHelper): number =>
  at ?? (queued === true ? Number.POSITIVE_INFINITY : handedAt);

/**
 * Of those who work the ones that stood here before, each in the row it had, and in the rows that came free those who
 * began last: they stay longest. So one that ends moves nobody else.
 */
function inTheirRows(
  working: readonly TeamHelper[],
  count: number,
  before: readonly string[],
): readonly TeamHelper[] {
  const byId = new Map(working.map((helper) => [helper.id, helper]));
  const rows = before.slice(0, count).map((id) => byId.get(id));
  for (const helper of rows) if (helper !== undefined) byId.delete(helper.id);
  const free = count - rows.filter((helper) => helper !== undefined).length;
  // `working` has the newest first. New ones come in the order in which they began.
  const next = [...byId.values()].slice(0, free).reverse();
  const filled = rows.map((helper) => helper ?? next.shift());
  return [...filled, ...next].filter((helper) => helper !== undefined);
}

interface Body {
  readonly rows: readonly SideRow[];
  /** Whose rows those who work have. */
  readonly working?: readonly string[];
}

/** Everybody who works, also at a part that has a result already (`JobNumbers.again`). */
const atWork = ({ working, again = 0 }: JobNumbers): number => working + again;

/** Every agent by name up to 24; from 25 on (or when short on rows), waiting and done are counted in one row each. */
function agentRows(
  job: Job,
  room: number,
  most: number,
  before: readonly string[],
  now: number | undefined,
  activeMark: JobPage | undefined,
): Body {
  const { numbers, open } = job;
  const row = (helper: TeamHelper, labels?: ReadonlyMap<string, string>): SideRow =>
    agentRowOf(
      helper,
      job,
      room,
      now,
      samePage(pageOf(job, helper), activeMark),
      labels?.get(helper.name),
    );

  if (numbers.all < PARTS_FROM && numbers.all <= most) {
    const all = [...job.agents()];
    const workingNewFirst = all.filter((helper) => agentStateOf(helper) === "working");
    const workingStable =
      before.length > 0
        ? inTheirRows(workingNewFirst, workingNewFirst.length, before)
        : [...workingNewFirst].reverse().sort((a, b) => begunAt(a) - begunAt(b));
    const others = all
      .filter((helper) => agentStateOf(helper) !== "working")
      .reverse()
      .sort((a, b) => begunAt(a) - begunAt(b));
    const urgent = others.filter((helper) => placeOf(agentStateOf(helper)) < 2);
    const rest = others.filter((helper) => placeOf(agentStateOf(helper)) >= 2);
    const urgentStates = new Map(urgent.map((helper) => [helper, placeOf(agentStateOf(helper))]));
    urgent.sort((a, b) => urgentStates.get(a)! - urgentStates.get(b)!);
    // Keep stable slots when rows were already placed; otherwise keep natural start order behind urgent items.
    const body =
      before.length > 0
        ? [...workingStable, ...rest]
        : [...workingStable, ...rest].sort((a, b) => begunAt(a) - begunAt(b));
    const ordered = [...urgent, ...body];
    const doneSeen = ordered.filter((helper) => agentStateOf(helper) === "done").length;
    const waitingSeen = ordered.filter((helper) => agentStateOf(helper) === "waiting").length;
    const missingWaiting = Math.max(0, numbers.waiting - waitingSeen);
    const missingDone = Math.max(0, numbers.done - doneSeen);
    const extraLumps = (missingWaiting > 0 ? 1 : 0) + (missingDone > 0 ? 1 : 0);
    let spare = Math.max(0, most - ordered.length - extraLumps);
    const labels = humanAgentNames(ordered.map((helper) => helper.name));
    const out: SideRow[] = [];
    for (const helper of ordered) {
      out.push(row(helper, labels));
      if (spare > 0 && agentStateOf(helper) === "failed") {
        const why = failedReasonRow(helper, job, room, now);
        if (why !== undefined) {
          out.push(why);
          spare -= 1;
        }
      }
    }
    if (missingWaiting > 0) out.push(lump(missingWaiting, "waiting", "soft", open));
    if (missingDone > 0) out.push(lump(missingDone, "done", "soft", open));
    return { rows: out, working: workingStable.map(({ id }) => id) };
  }

  const of: Partial<Record<AgentState, TeamHelper[]>> = {};
  // Those that wait and those that are done are only counted, and the newest come first: a thousand are not all looked at.
  let left =
    numbers.needsYou + numbers.failed + numbers.stopped + numbers.stopping + atWork(numbers);
  for (const helper of job.agents()) {
    if (left <= 0) break;
    const state = agentStateOf(helper);
    if (state === "waiting" || state === "done") continue;
    (of[state] ??= []).push(helper);
    left -= 1;
  }
  const { "needs you": needsYou = [], failed = [], stopped = [], stopping = [] } = of;
  const working = of.working ?? [];
  const lumps: SideRow[] = [];
  if (numbers.waiting > 0) lumps.push(lump(numbers.waiting, "waiting", "soft", open));
  const named = needsYou.length + failed.length + stopped.length + stopping.length;
  const isShort = (): boolean =>
    named + working.length + lumps.length + (numbers.done > 0 ? 1 : 0) > most;
  const isLumped = { stopped: isShort() && stopped.length > 1, failed: false };
  if (isLumped.stopped) lumps.push(lump(stopped.length, "stopped", "soft", open));
  if (numbers.done > 0) lumps.push(lump(numbers.done, "done", "soft", open));
  const urgent = [...needsYou, ...stopping, ...(isLumped.stopped ? [] : stopped)];
  isLumped.failed = failed.length > 1 && urgent.length + failed.length + lumps.length + 1 > most;
  const failedList = isLumped.failed ? [] : [...failed].reverse();
  const stoppedShown = isLumped.stopped ? [] : [...stopped].reverse();
  const fixedCount =
    needsYou.length +
    (isLumped.failed ? 1 : failedList.length) +
    stopping.length +
    stoppedShown.length;
  const free = Math.max(0, most - fixedCount - lumps.length);
  const shown = working.length <= free ? working.length : Math.max(0, free - 1);
  const seen = inTheirRows(working, shown, before);
  const rest = working.length - seen.length;
  const totalBase = fixedCount + seen.length + (rest > 0 ? 1 : 0) + lumps.length;
  let spare = Math.max(0, most - totalBase);
  const visibleHelpers = [...needsYou, ...failedList, ...stopping, ...stoppedShown, ...seen];
  const labels = humanAgentNames(visibleHelpers.map((helper) => helper.name));
  const rowNamed = (helper: TeamHelper): SideRow => row(helper, labels);
  const expandedFixed: SideRow[] = [
    ...needsYou.map(rowNamed),
    ...(isLumped.failed
      ? [lump(failed.length, "failed", "failed", open)]
      : failedList.flatMap((helper) => {
          const item = rowNamed(helper);
          if (spare > 0) {
            const why = failedReasonRow(helper, job, room, now);
            if (why !== undefined) {
              spare -= 1;
              return [item, why];
            }
          }
          return [item];
        })),
    ...stopping.map(rowNamed),
    ...stoppedShown.map(rowNamed),
  ];
  return {
    rows: [
      ...expandedFixed,
      ...seen.map(rowNamed),
      ...(rest > 0 ? [lump(rest, seen.length > 0 ? "more working" : "working", "soft", open)] : []),
      ...lumps,
    ],
    working: seen.map(({ id }) => id),
  };
}

/** The parts of a large swarm; before them who needs you, and behind them how many failed. */
function partRows(
  job: Job,
  room: number,
  most: number,
  now: number | undefined,
  activeMark: JobPage | undefined,
): Body {
  const { parts = [], numbers, open } = job;
  const asking: SideRow[] = [];
  if (numbers.needsYou > 0)
    for (const helper of job.agents()) {
      if (agentStateOf(helper) !== "needs you") continue;
      asking.push(agentRowOf(helper, job, room, now, samePage(pageOf(job, helper), activeMark)));
      if (asking.length === numbers.needsYou) break;
    }
  const failed = numbers.failed > 0 ? [lump(numbers.failed, "failed", "failed", open)] : [];
  const free = most - asking.length - failed.length;
  const shown = parts.length <= free ? parts : parts.slice(0, Math.max(0, free - 1));
  const { most: longest } = namesIn(room);
  return {
    rows: [
      ...asking,
      ...shown.map(({ name, numbers: { done, all } }): SideRow => {
        const far = `${plainNumber(done)} of ${plainNumber(all)} done`;
        const left = [{ text: fittedName(name, longest), look: "agent" }] as const;
        return { left, setIn: SET_IN, right: { text: far, look: "soft" }, opens: open };
      }),
      ...(shown.length < parts.length
        ? [lump(parts.length - shown.length, "more parts", "soft", open)]
        : []),
      ...failed,
    ],
  };
}

/** All steps by name. Where they have no room those that are done go first, then the last ones that wait. */
function stepRows(
  job: Job,
  steps: readonly JobStep[],
  room: number,
  most: number,
  activeMark: JobPage | undefined,
): Body {
  const { open } = job;
  const row = (step: JobStep): SideRow => {
    const opens =
      step.agent !== undefined && "board" in open ? { ...open, agent: step.agent } : open;
    return stepRowOf(step.name, step.state, step.now, room, opens, samePage(opens, activeMark));
  };
  if (steps.length <= most) return { rows: steps.map(row) };
  const done = steps.filter(({ state }) => state === "done").length;
  const others = steps.filter(({ state }) => state !== "done");
  const above = done > 0 ? [lump(done, "done", "soft", open)] : [];
  const free = most - above.length;
  const shown = others.length <= free ? others : others.slice(0, Math.max(0, free - 1));
  const rest = others.length - shown.length;
  return {
    rows: [
      ...above,
      ...shown.map(row),
      ...(rest > 0 ? [lump(rest, "more steps", "soft", open)] : []),
    ],
  };
}

const pageOf = ({ open }: Job, { id }: TeamHelper): JobPage =>
  "board" in open ? { ...open, agent: id } : open;

// ---- Recursive Agent -> Sub-agent -> Sub-sub-agent Dropdown Tree & Docked Message Board

export interface SideTreeNode {
  readonly key: string;
  readonly id: string;
  readonly helper?: TeamHelper;
  readonly group?: TeamGroup;
  readonly name: string;
  readonly state: AgentState;
  readonly depth: number;
  readonly model?: string;
  readonly effort?: string;
  readonly children: readonly SideTreeNode[];
  /** Total recursive descendants across all depths below this node. */
  readonly descendantCount: number;
  readonly urgentDescendant?: "needs you" | "failed";
  readonly opens: JobPage;
  /** Normalized refs of this node and all its descendants for `[@agent]` board filtering. */
  readonly filterNames: readonly string[];
}

/** Stable key for the collapsible `▸ Previous agents · N` section at the bottom of the right-side Agent Tree. */
export const SIDE_PREVIOUS_AGENTS_KEY = "__previous_agents__";

const SIDE_TERMINAL_STATES: ReadonlySet<AgentState> = new Set(["done", "failed", "stopped"]);

/** True when a right-side tree node and its entire subtree are terminal (`done`, `failed`, `stopped`). */
export function isSideSubtreeTerminal(node: SideTreeNode): boolean {
  if (!SIDE_TERMINAL_STATES.has(node.state)) return false;
  return node.children.every((child) => isSideSubtreeTerminal(child));
}

function sideSubtreeEndedAt(node: SideTreeNode): number {
  let latest = node.helper?.endedAt ?? node.helper?.heardAt ?? node.helper?.handedAt ?? 0;
  for (const child of node.children) {
    latest = Math.max(latest, sideSubtreeEndedAt(child));
  }
  return latest;
}

/** Partition top-level right-side tree roots into active subtrees (top) and terminal previous subtrees (bottom, most-recently-finished first). */
export function partitionSideTreeRoots(roots: readonly SideTreeNode[]): {
  readonly active: readonly SideTreeNode[];
  readonly previous: readonly SideTreeNode[];
  readonly previousFailedCount: number;
} {
  const active: SideTreeNode[] = [];
  const prevIndexed: { readonly node: SideTreeNode; readonly idx: number; readonly fin: number }[] =
    [];
  roots.forEach((node, idx) => {
    if (isSideSubtreeTerminal(node)) {
      prevIndexed.push({ node, idx, fin: sideSubtreeEndedAt(node) });
    } else {
      active.push(node);
    }
  });
  prevIndexed.sort((a, b) => (b.fin !== a.fin ? b.fin - a.fin : b.idx - a.idx));
  const previous = prevIndexed.map((entry) => entry.node);
  const hasFailed = (n: SideTreeNode): boolean =>
    n.state === "failed" || n.children.some((c) => hasFailed(c));
  return { active, previous, previousFailedCount: previous.filter(hasFailed).length };
}

export interface SideLayoutOptions {
  /** Keys of parent tree nodes currently collapsed (`▸`). */
  readonly collapsed?: ReadonlySet<string>;
  /** Whether the collapsible `▸ Previous agents · N` section is expanded (default false = collapsed). */
  readonly previousExpanded?: boolean;
  /** Sequence numbers of long Message Board posts currently expanded. */
  readonly expandedPosts?: ReadonlySet<number>;
  /** Keyboard focus region: top Agent Tree or bottom Message Board (`Tab` toggles). */
  readonly focus?: "tree" | "board";
  /** When true, filter the bottom Message Board to the selected agent (and its subtree). */
  readonly filterBySelected?: boolean;
  /** Currently selected tree node key. */
  readonly selectedNodeKey?: string;
  /** Currently selected board post sequence number (when focus === "board"). */
  readonly selectedPostSeq?: number;
  /** Lines scrolled upward from the bottom of the Message Board (0 = pinned at bottom). */
  readonly boardScrollOffset?: number;
  /** Auto-follow newest Message Board posts when pinned at bottom (default true). */
  readonly boardAutoFollow?: boolean;
  /** Additional or explicit Message Board posts (bounded to 200). */
  readonly messages?: readonly BoardHandoffEntry[];
  /** Force rendering the recursive dropdown tree even for flat jobs. */
  readonly treeMode?: boolean;
  /** Force rendering the docked Message Board section even when empty. */
  readonly showBoard?: boolean;
}

const normalizeRef = (value: string | undefined): string =>
  typeof value === "string" ? value.trim().replace(/^@+/u, "").toLowerCase() : "";

function collectHelperRefs(helper: TeamHelper): readonly string[] {
  const refs = new Set<string>();
  for (const raw of [
    helper.id,
    helper.memberId,
    helper.name,
    typeof helper.name === "string" ? humanAgentName(helper.name) : undefined,
  ]) {
    const n = normalizeRef(raw);
    if (n !== "") refs.add(n);
  }
  return [...refs];
}

function stateGlyph(state: AgentState): { readonly glyph: string; readonly look: Look } {
  switch (state) {
    case "needs you":
      return { glyph: "!", look: "needs you" };
    case "failed":
      return { glyph: "✗", look: "failed" };
    case "done":
      return { glyph: "✓", look: "done" };
    case "waiting":
      return { glyph: "○", look: "waiting" };
    case "stopped":
      return { glyph: "–", look: "stopped" };
    case "stopping":
      return { glyph: "●", look: "stopping" };
    default:
      return { glyph: "●", look: "barDone" };
  }
}

function collectOrderedHelpers(job: Job): readonly TeamHelper[] {
  const ordered: TeamHelper[] = [];
  const seen = new Set<string>();
  const addHelper = (helper: TeamHelper): void => {
    if (seen.has(helper.id)) return;
    seen.add(helper.id);
    ordered.push(helper);
    if (Array.isArray(helper.teams)) for (const sub of helper.teams) walkGroup(sub);
  };
  const walkGroup = (group: TeamGroup): void => {
    for (const helper of group.helpers) addHelper(helper);
    for (const sub of group.teams) walkGroup(sub);
  };
  if (job.groups !== undefined && job.groups.length > 0) {
    for (const group of job.groups) walkGroup(group);
  }
  for (const helper of [...job.agents()].reverse()) {
    if (!seen.has(helper.id)) {
      seen.add(helper.id);
      ordered.push(helper);
    }
  }
  return ordered;
}

/** True when a job carries multi-level agent hierarchy (`helper.teams`, `group.teams`, or `helper.parentId`). */
export function hasNestedHierarchy(job: Job): boolean {
  if (job.groups !== undefined) {
    for (const group of job.groups) {
      if (group.teams.length > 0) return true;
      for (const helper of group.helpers) {
        if (
          (Array.isArray(helper.teams) && helper.teams.length > 0) ||
          helper.parentId !== undefined
        )
          return true;
      }
    }
  }
  for (const helper of job.agents()) {
    if ((Array.isArray(helper.teams) && helper.teams.length > 0) || helper.parentId !== undefined)
      return true;
  }
  return false;
}

/** Build an arbitrary-depth recursive `Agent -> Sub-agent -> Sub-sub-agent` tree for a job. */
export function buildSideTree(job: Job): readonly SideTreeNode[] {
  const helpers = collectOrderedHelpers(job);
  if (helpers.length === 0) return [];

  const byId = new Map<string, TeamHelper>();
  const byRef = new Map<string, TeamHelper>();
  for (const helper of helpers) {
    byId.set(helper.id, helper);
    for (const ref of [helper.id, helper.memberId, helper.name]) {
      const k = normalizeRef(ref);
      if (k !== "" && !byRef.has(k)) byRef.set(k, helper);
    }
  }

  // Group-to-leader lookup: when a TeamGroup has a single leader helper (or one matching nodeId),
  // sub-groups inside `group.teams` nest cleanly beneath that leader helper.
  const leaderOfGroup = new Map<TeamGroup, TeamHelper>();
  const registerLeaders = (group: TeamGroup): void => {
    const exact = group.helpers.find(
      (h) => normalizeRef(h.memberId) === normalizeRef(group.nodeId),
    );
    const leader = exact ?? (group.helpers.length === 1 ? group.helpers[0] : undefined);
    if (leader !== undefined) leaderOfGroup.set(group, leader);
    for (const h of group.helpers)
      if (Array.isArray(h.teams)) for (const sub of h.teams) registerLeaders(sub);
    for (const sub of group.teams) registerLeaders(sub);
  };
  if (job.groups !== undefined) {
    for (const group of job.groups) registerLeaders(group);
  }

  const parentOf = new Map<string, TeamHelper>();
  for (const helper of helpers) {
    let parent: TeamHelper | undefined;
    if (helper.parentId !== undefined) {
      const found = byId.get(helper.parentId) ?? byRef.get(normalizeRef(helper.parentId));
      if (found !== undefined && found.id !== helper.id) parent = found;
    }
    if (parent === undefined && helper.team?.of !== undefined && byId.has(helper.team.of.id)) {
      if (helper.team.of.id !== helper.id) parent = helper.team.of;
    }
    if (parent === undefined && helper.team?.parent !== undefined) {
      const parentLeader = leaderOfGroup.get(helper.team.parent);
      if (parentLeader !== undefined && parentLeader.id !== helper.id) parent = parentLeader;
    }
    if (parent !== undefined) {
      // Guard against cycles before committing edge.
      let walk: TeamHelper | undefined = parent;
      let cyclic = false;
      const seen = new Set<string>([helper.id]);
      while (walk !== undefined) {
        if (seen.has(walk.id)) {
          cyclic = true;
          break;
        }
        seen.add(walk.id);
        walk = parentOf.get(walk.id);
      }
      if (!cyclic) parentOf.set(helper.id, parent);
    }
  }

  const childrenOf = new Map<string, TeamHelper[]>();
  const roots: TeamHelper[] = [];
  for (const helper of helpers) {
    const parent = parentOf.get(helper.id);
    if (parent === undefined) {
      roots.push(helper);
    } else {
      const list = childrenOf.get(parent.id);
      if (list === undefined) childrenOf.set(parent.id, [helper]);
      else list.push(helper);
    }
  }

  const labels = humanAgentNames(helpers.map((h) => h.name));

  const toNode = (helper: TeamHelper, depth: number, trail: ReadonlySet<string>): SideTreeNode => {
    const nextTrail = new Set(trail);
    nextTrail.add(helper.id);
    const directChildren = (childrenOf.get(helper.id) ?? []).filter((c) => !nextTrail.has(c.id));
    const children = directChildren.map((child) => toNode(child, depth + 1, nextTrail));
    let descendantCount = 0;
    let urgentDescendant: "needs you" | "failed" | undefined;
    const refs = new Set<string>(collectHelperRefs(helper));
    for (const child of children) {
      descendantCount += 1 + child.descendantCount;
      for (const ref of child.filterNames) refs.add(ref);
      if (child.state === "needs you" || child.urgentDescendant === "needs you") {
        urgentDescendant = "needs you";
      } else if (
        urgentDescendant === undefined &&
        (child.state === "failed" || child.urgentDescendant === "failed")
      ) {
        urgentDescendant = "failed";
      }
    }
    const memberId = typeof helper.memberId === "string" ? helper.memberId.trim() : "";
    const isReadableHandle =
      memberId.length >= 2 &&
      memberId.length <= 32 &&
      regExpTest(/^[a-zA-Z][a-zA-Z0-9._-]*$/u, memberId) &&
      !regExpTest(/^[a-f0-9]{16,}$/iu, memberId);
    const rawName = isReadableHandle
      ? memberId
      : (labels.get(helper.name) ?? humanAgentName(helper.name));
    return {
      key: helper.id,
      id: helper.id,
      helper,
      name: clean(rawName) || clean(helper.name),
      state: agentStateOf(helper),
      depth,
      ...(helper.model !== undefined ? { model: helper.model } : {}),
      ...(helper.effort !== undefined ? { effort: helper.effort } : {}),
      children,
      descendantCount,
      ...(urgentDescendant !== undefined ? { urgentDescendant } : {}),
      opens: pageOf(job, helper),
      filterNames: [...refs],
    };
  };

  return roots.map((root) => toNode(root, 0, new Set()));
}

/** Flatten visible recursive tree nodes respecting `collapsed` set. */
export function flattenSideTree(
  roots: readonly SideTreeNode[],
  collapsed: ReadonlySet<string> = new Set(),
): readonly {
  readonly node: SideTreeNode;
  readonly rails: string;
  readonly branch: string;
  readonly isCollapsed: boolean;
}[] {
  const out: {
    readonly node: SideTreeNode;
    readonly rails: string;
    readonly branch: string;
    readonly isCollapsed: boolean;
  }[] = [];

  const visit = (nodes: readonly SideTreeNode[], rails: string, isRootLevel: boolean): void => {
    nodes.forEach((node, index) => {
      const isLast = index === nodes.length - 1;
      const branch = isRootLevel ? "" : isLast ? "└ " : "├ ";
      const hasKids = node.children.length > 0;
      const isCollapsed = hasKids && collapsed.has(node.key);
      out.push({ node, rails, branch, isCollapsed });
      if (hasKids && !isCollapsed) {
        const nextRails = isRootLevel ? rails : rails + (isLast ? "  " : "│ ");
        visit(node.children, nextRails, false);
      }
    });
  };

  visit(roots, "", true);
  return out;
}

/** Render one recursive tree node row with Menlo-safe chevrons, rails, status dot, `@name`, `+N` badge, `model · effort` pill, action, and elapsed time. */
function treeNodeRow(
  entry: {
    readonly node: SideTreeNode;
    readonly rails: string;
    readonly branch: string;
    readonly isCollapsed: boolean;
  },
  room: number,
  now: number | undefined,
  marked: boolean,
): SideRow {
  const { node, rails, branch, isCollapsed } = entry;
  const hasKids = node.children.length > 0;
  // Cap deep indentation gracefully on narrow widths so @name + status always stay readable.
  const maxRailCells = Math.max(0, Math.min(12, Math.floor(room * 0.35)));
  const rawPrefix = `${rails}${branch}`;
  const prefix =
    cellWidth(rawPrefix) <= maxRailCells
      ? rawPrefix
      : rawPrefix.slice(Math.max(0, rawPrefix.length - maxRailCells));

  const left: Words[] = [];
  let used = 0;
  if (prefix !== "") {
    left.push({ text: frameSigns(prefix), look: "rail" });
    used += cellWidth(prefix);
  }

  let chevronSpan: readonly [number, number] | undefined;
  if (hasKids) {
    const start = PAD + used;
    const chev = isCollapsed ? "▸ " : "▾ ";
    left.push({ text: chev, look: "chevron" });
    used += cellWidth(chev);
    chevronSpan = [start, PAD + used];
  }

  const { glyph, look: glyphLook } = stateGlyph(node.state);
  left.push({ text: `${glyph} `, look: glyphLook });
  used += 2;

  const badgeText =
    isCollapsed && node.descendantCount > 0 ? ` +${plainNumber(node.descendantCount)}` : "";
  const badgeLook: Look =
    node.urgentDescendant === "failed"
      ? "failed"
      : node.urgentDescendant === "needs you"
        ? "needs you"
        : "badge";

  const elapsed = node.helper !== undefined ? helperElapsed(node.helper, now) : undefined;
  const rightText =
    elapsed !== undefined ? elapsed : node.state !== "working" ? node.state : undefined;
  const rightLook: Look =
    elapsed !== undefined
      ? node.state === "failed"
        ? "failed"
        : node.state === "needs you"
          ? "needs you"
          : "soft"
      : node.state;
  const rightWords: Words | undefined =
    rightText !== undefined ? { text: rightText, look: rightLook } : undefined;
  const rightReserve = rightWords !== undefined ? cellWidth(rightWords.text) + 1 : 0;

  const rawPill = formatModelEffortPill(node.model, node.effort, room < 52);
  const availForNameAndExtras = Math.max(4, room - used - rightReserve);

  const nameBudget = Math.max(
    4,
    Math.min(
      room >= 52 ? 20 : 15,
      availForNameAndExtras - cellWidth(badgeText) - (rawPill !== undefined && room >= 38 ? 9 : 0),
    ),
  );
  const rawLabel = node.name.startsWith("@") ? node.name : `@${node.name}`;
  const fittedLabel = fittedName(rawLabel, nameBudget);
  left.push({ text: fittedLabel, look: node.depth === 0 ? "job" : "agent" });
  used += cellWidth(fittedLabel);

  if (badgeText !== "" && used + cellWidth(badgeText) <= room - rightReserve) {
    left.push({ text: badgeText, look: badgeLook });
    used += cellWidth(badgeText);
  }

  // Model · effort pill right beside the agent name when room allows
  if (rawPill !== undefined) {
    const pillAvail = room - used - rightReserve - 1;
    if (pillAvail >= 5) {
      const pillShown = fitted(rawPill, Math.min(pillAvail, room >= 52 ? 18 : 13));
      if (pillShown !== "") {
        left.push({ text: ` ${pillShown}`, look: "pill" });
        used += 1 + cellWidth(pillShown);
      }
    }
  }

  // Concise live action if remaining space allows
  let does: Words | undefined;
  const actionAvail = room - used - rightReserve - 2;
  if (actionAvail >= 6 && node.helper !== undefined) {
    const rawDoes = agentDoes(node.helper, now)[0];
    const compactRaw =
      rawDoes === undefined || rawDoes === ""
        ? undefined
        : /^Waits for the model\b/u.test(rawDoes)
          ? "Thinking"
          : /^Waits for /u.test(rawDoes)
            ? "Waiting"
            : rawDoes;
    if (compactRaw !== undefined) {
      const action = fitted(withoutFolders(clean(compactRaw)), actionAvail);
      if (action !== "") does = { text: action, look: "soft" };
    }
  }

  return {
    left,
    setIn: 0,
    ...(does !== undefined ? { does } : {}),
    ...(rightWords !== undefined ? { right: rightWords } : {}),
    opens: node.opens,
    ...(marked ? { marked: true as const } : {}),
    ...(hasKids ? { toggleKey: node.key } : {}),
    ...(chevronSpan !== undefined ? { chevronSpan } : {}),
    nodeKey: node.key,
    agentLabel: node.name,
    filterNames: node.filterNames,
  };
}

function treeRowsOf(
  job: Job,
  room: number,
  most: number,
  now: number | undefined,
  activeMark: JobPage | undefined,
  options?: SideLayoutOptions,
): Body {
  const roots = buildSideTree(job);
  if (roots.length === 0) return { rows: [] };
  const collapsed = options?.collapsed ?? new Set<string>();
  const selectedKey = options?.selectedNodeKey;
  const { active, previous, previousFailedCount } = partitionSideTreeRoots(roots);
  const previousExpanded = options?.previousExpanded === true;

  const allRows: SideRow[] = [];
  for (const entry of flattenSideTree(active, collapsed)) {
    const isMarked =
      options?.focus !== "board" &&
      (selectedKey !== undefined
        ? entry.node.key === selectedKey
        : samePage(entry.node.opens, activeMark));
    allRows.push(treeNodeRow(entry, room, now, isMarked));
  }

  if (previous.length > 0) {
    const prevRefs = new Set<string>();
    for (const prev of previous) {
      for (const ref of prev.filterNames) prevRefs.add(ref);
    }
    const chev = previousExpanded ? "▾ " : "▸ ";
    const label = `Previous agents · ${plainNumber(previous.length)}`;
    const failSuffix =
      previousFailedCount > 0 ? ` · ${plainNumber(previousFailedCount)} failed` : "";
    const left: Words[] = [
      { text: chev, look: previousFailedCount > 0 ? "failed" : "chevron" },
      { text: fitted(label, Math.max(8, room - cellWidth(failSuffix) - 3)), look: "soft" },
      ...(failSuffix !== "" ? [{ text: failSuffix, look: "failed" as const }] : []),
    ];
    allRows.push({
      left,
      setIn: 0,
      toggleKey: SIDE_PREVIOUS_AGENTS_KEY,
      chevronSpan: [PAD, PAD + room],
      nodeKey: SIDE_PREVIOUS_AGENTS_KEY,
      agentLabel: "Previous",
      filterNames: [...prevRefs],
      ...(options?.focus !== "board" && selectedKey === SIDE_PREVIOUS_AGENTS_KEY
        ? { marked: true as const }
        : {}),
    });
    if (previousExpanded) {
      const prevFlat = flattenSideTree(previous, collapsed);
      const lastPrevRoot = previous.at(-1);
      let seenLastRoot = false;
      for (const entry of prevFlat) {
        const isPrevRoot = entry.node.depth === 0;
        if (isPrevRoot && entry.node === lastPrevRoot) seenLastRoot = true;
        const indented = isPrevRoot
          ? { ...entry, rails: "", branch: entry.node === lastPrevRoot ? "└ " : "├ " }
          : { ...entry, rails: `${seenLastRoot ? "  " : "│ "}${entry.rails}` };
        const isMarked =
          options?.focus !== "board" &&
          (selectedKey !== undefined
            ? entry.node.key === selectedKey
            : samePage(entry.node.opens, activeMark));
        allRows.push(treeNodeRow(indented, room, now, isMarked));
      }
    }
  }

  const shown = allRows.length <= most ? allRows : allRows.slice(0, Math.max(1, most - 1));
  const hidden = allRows.length - shown.length;
  const rows: SideRow[] = [...shown];
  if (hidden > 0) {
    rows.push({
      left: [{ text: `+${plainNumber(hidden)} more agents`, look: "soft" }],
      setIn: SET_IN,
      opens: job.open,
    });
  }
  return { rows };
}

/** Collect deduplicated, chronologically ordered board messages capped to `SWARM_BOARD_RING_CAPACITY` (200). */
export function collectSideBoardMessages(
  jobs: readonly Job[],
  extra?: readonly BoardHandoffEntry[],
): readonly BoardHandoffEntry[] {
  const merged: BoardHandoffEntry[] = [];
  const seen = new Set<string>();
  let fallbackSeq = 0;
  const add = (entry: BoardHandoffEntry): void => {
    const content = clean(entry.content);
    if (content === "") return;
    const from = clean(entry.from) || "agent";
    const to = clean(entry.to) || "board";
    const key = `${entry.no}\u0000${from}\u0000${to}\u0000${content}\u0000${entry.at}`;
    if (seen.has(key)) return;
    seen.add(key);
    fallbackSeq += 1;
    const tag = classifyBoardPostTag({
      kind: entry.kind,
      content,
      ...(entry.tag !== undefined ? { tag: entry.tag } : {}),
    });
    merged.push({
      ...entry,
      no: entry.no > 0 ? entry.no : fallbackSeq,
      from,
      to,
      content,
      ...(tag !== undefined ? { tag } : {}),
    });
  };
  for (const job of jobs) {
    const feed = job.boardFeed?.();
    if (feed !== undefined) {
      for (const entry of feed) add(entry);
    }
  }
  if (extra !== undefined) {
    for (const entry of extra) add(entry);
  }
  merged.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.no - b.no));
  return merged.length > SWARM_BOARD_RING_CAPACITY
    ? merged.slice(-SWARM_BOARD_RING_CAPACITY)
    : merged;
}

function wrapBoardText(text: string, width: number): readonly string[] {
  const cleanText = clean(text);
  if (cleanText === "" || width <= 0) return [];
  const words = cleanText.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current === "") {
      if (cellWidth(word) <= width) {
        current = word;
      } else {
        let rest = word;
        while (cellWidth(rest) > width) {
          const piece = headCells(rest, width);
          if (piece === "") break;
          lines.push(piece);
          rest = rest.slice(piece.length);
        }
        current = rest;
      }
      continue;
    }
    const candidate = `${current} ${word}`;
    if (cellWidth(candidate) <= width) {
      current = candidate;
    } else {
      lines.push(current);
      if (cellWidth(word) <= width) {
        current = word;
      } else {
        let rest = word;
        while (cellWidth(rest) > width) {
          const piece = headCells(rest, width);
          if (piece === "") break;
          lines.push(piece);
          rest = rest.slice(piece.length);
        }
        current = rest;
      }
    }
  }
  if (current !== "") lines.push(current);
  return lines;
}

function tagLookOf(tag: BoardPostTag): Look {
  switch (tag) {
    case "done":
      return "pillDone";
    case "finding":
      return "pillFinding";
    case "stall":
      return "pillStall";
    case "error":
      return "pillError";
    default:
      return "pill";
  }
}

function buildBoardSectionRows(
  allMessages: readonly BoardHandoffEntry[],
  room: number,
  height: number,
  options: SideLayoutOptions | undefined,
  selectedLabel: string | undefined,
  selectedFilterNames: ReadonlySet<string> | undefined,
): readonly SideRow[] {
  if (height < 2) return [];
  const isFiltered =
    options?.filterBySelected === true &&
    selectedFilterNames !== undefined &&
    selectedFilterNames.size > 0;
  const shownMessages = isFiltered
    ? allMessages.filter((entry) => boardEntryMatchesAgent(entry, selectedFilterNames))
    : allMessages;

  const isBoardFocused = options?.focus === "board";
  const filterPill =
    isFiltered && selectedLabel !== undefined
      ? `[@${fittedName(selectedLabel.replace(/^@+/u, ""), Math.max(4, Math.min(14, Math.floor(room * 0.35))))}]`
      : "[All]";
  const titleText = ` Message Board · ${plainNumber(shownMessages.length)} `;
  const rulePrefix = "───";
  const fillWidth = Math.max(
    1,
    room - cellWidth(rulePrefix) - cellWidth(titleText) - cellWidth(filterPill) - 1,
  );

  const headerRow: SideRow = {
    left: [
      { text: frameSigns(rulePrefix), look: isBoardFocused ? "chevron" : "rail" },
      { text: titleText, look: isBoardFocused ? "mark" : "job" },
      { text: frameSigns("─".repeat(fillWidth)), look: isBoardFocused ? "chevron" : "rail" },
    ],
    right: { text: filterPill, look: isFiltered ? "badge" : "pill" },
    boardAction: { kind: "toggle-filter" },
  };

  const bodyBudget = height - 1;
  if (shownMessages.length === 0) {
    const emptyText =
      isFiltered && selectedLabel !== undefined
        ? `No posts for @${selectedLabel.replace(/^@+/u, "")}`
        : "No board messages yet";
    return [headerRow, { left: [{ text: fitted(emptyText, room), look: "soft" }] }];
  }

  const expanded = options?.expandedPosts ?? new Set<number>();
  const selectedSeq = options?.selectedPostSeq ?? shownMessages.at(-1)?.no;
  const previewMaxLines = room >= 40 ? 2 : 1;
  const bodyWrapWidth = Math.max(8, room - 2);

  const rendered: SideRow[] = [];
  for (const post of shownMessages) {
    const isSelected = isBoardFocused && post.no === selectedSeq;
    const isExpanded = expanded.has(post.no);
    const fromLabel = post.from.startsWith("@") ? post.from : `@${post.from}`;
    const toLabel = post.to.startsWith("@") ? post.to : `@${post.to}`;
    const tag = classifyBoardPostTag(post);
    const headerLeft: Words[] = [
      { text: `#${plainNumber(post.no)} `, look: "soft" },
      { text: fittedName(fromLabel, Math.max(6, Math.floor(room * 0.3))), look: "sender" },
      { text: " → ", look: "soft" },
      { text: fittedName(toLabel, Math.max(6, Math.floor(room * 0.3))), look: "recipient" },
    ];
    const headerRight: Words | undefined =
      tag !== undefined ? { text: `[${tag}]`, look: tagLookOf(tag) } : undefined;
    const action: SideBoardAction = { kind: "toggle-post", seq: post.no };
    rendered.push({
      left: headerLeft,
      ...(headerRight !== undefined ? { right: headerRight } : {}),
      ...(isSelected ? { marked: true as const } : {}),
      boardAction: action,
    });

    const bodyText = stripBoardTagPrefix(post.content) || post.content;
    const wrapped = wrapBoardText(bodyText, bodyWrapWidth);
    const linesToShow = isExpanded ? wrapped : wrapped.slice(0, previewMaxLines);
    const truncated = !isExpanded && wrapped.length > previewMaxLines;
    linesToShow.forEach((line, idx) => {
      const suffix = truncated && idx === linesToShow.length - 1 ? "…" : "";
      const text =
        suffix === "" ? line : `${fitted(line, Math.max(1, bodyWrapWidth - 1))}${suffix}`;
      rendered.push({
        left: [{ text: `  ${text}`, look: "text" }],
        boardAction: action,
      });
    });
  }

  const autoFollow = options?.boardAutoFollow !== false;
  const maxOffset = Math.max(0, rendered.length - bodyBudget);
  const offset = autoFollow ? 0 : Math.min(maxOffset, Math.max(0, options?.boardScrollOffset ?? 0));
  const end = rendered.length - offset;
  const start = Math.max(0, end - bodyBudget);
  const visible = rendered.slice(start, end);

  if (!autoFollow && offset > 0 && visible.length >= 2) {
    visible[visible.length - 1] = {
      left: [{ text: `↓ ${plainNumber(offset)} more lines below · End to follow`, look: "badge" }],
    };
  }

  return [headerRow, ...visible];
}

const bodyOf = (
  job: Job,
  room: number,
  most: number,
  before: readonly string[],
  now: number | undefined,
  activeMark: JobPage | undefined,
  options?: SideLayoutOptions,
): Body => {
  if (most <= 0 || job.kind === "command") return { rows: [] };
  if (job.steps !== undefined) return stepRows(job, job.steps, room, most, activeMark);
  if (job.parts !== undefined && job.parts.length > 0 && options?.treeMode !== true)
    return partRows(job, room, most, now, activeMark);
  if (options?.treeMode === true || hasNestedHierarchy(job)) {
    return treeRowsOf(job, room, most, now, activeMark, options);
  }
  if (job.kind !== "agent") return agentRows(job, room, most, before, now, activeMark);
  const does = atWork(job.numbers) > 0 ? job.now?.does : undefined;
  if (does === undefined) return { rows: [] };
  const text = fitted(withoutFolders(clean(does)), room - SET_IN);
  return { rows: [{ left: [{ text, look: "soft" }], setIn: SET_IN, opens: job.open }] };
};

/** Whole objective clause for a single-job header when it begins with the job name and fits cleanly. */
function singleTitle(job: Job, room: number): string {
  const name = clean(job.name);
  const clause =
    clean(job.about)
      .split(/[.;!?](?:\s|$)/u, 1)[0]
      ?.trim() ?? "";
  if (
    clause !== "" &&
    clause.toLowerCase().startsWith(name.toLowerCase()) &&
    cellWidth(clause) <= room
  )
    return clause;
  return fittedName(job.name, room);
}

/** Calm bar (`━━━───`) + count for a single job head. */
function progressRow(job: Job, room: number, now?: number): SideRow {
  const { kind, steps, numbers, open } = job;
  if (kind === "agent" && steps === undefined) {
    const state = jobStateWords(job);
    const first = [...job.agents()][0];
    const meta = first !== undefined ? metaOf(first, now)?.full : undefined;
    const elapsed =
      meta === undefined && now !== undefined && (job.endedAt ?? now) - job.startedAt >= 1_000
        ? teamClock((job.endedAt ?? now) - job.startedAt)
        : undefined;
    const detail = meta ?? elapsed;
    const text = detail !== undefined ? `${state.words} · ${detail}` : state.words;
    return {
      left: [{ text: fitted(text, room), look: state.is === "working" ? "text" : state.is }],
      opens: open,
    };
  }
  const done = steps !== undefined ? steps.filter((s) => s.state === "done").length : numbers.done;
  const total = steps !== undefined ? steps.length : numbers.all;
  const failed =
    steps !== undefined ? steps.filter((s) => s.state === "failed").length : numbers.failed;
  const allGood = total > 0 && done === total && failed === 0;
  let countText =
    steps !== undefined
      ? `${plainNumber(done)} of ${plainNumber(total)} steps`
      : failed > 0
        ? `${plainNumber(done)}/${plainNumber(total)} done · ${plainNumber(failed)} failed`
        : `${plainNumber(done)} of ${plainNumber(total)} done`;
  if (room - cellWidth(countText) - 2 < 8 && failed > 0) {
    countText = `${plainNumber(done)}/${plainNumber(total)} done`;
  }
  const fittedCount = fitted(countText, Math.max(0, room - 10));
  const barWidth = Math.max(0, Math.min(18, room - cellWidth(fittedCount) - 2));
  const filled =
    barWidth > 0 && total > 0
      ? Math.min(barWidth, Math.max(done > 0 ? 1 : 0, Math.round((done / total) * barWidth)))
      : 0;
  const rest = barWidth - filled;
  const bar: Words[] = [
    ...(filled > 0
      ? [{ text: frameSigns("━".repeat(filled)), look: (allGood ? "done" : "barDone") as Look }]
      : []),
    ...(rest > 0 ? [{ text: frameSigns("━".repeat(rest)), look: "barRest" as const }] : []),
  ];
  return {
    left: [{ text: fittedCount, look: allGood ? "done" : "soft" }],
    ...(bar.length > 0 ? { right: bar } : {}),
    opens: open,
  };
}

function headOf(job: Job, room: number, isMarked: boolean): SideRow {
  const { kind, steps, numbers, open } = job;
  const state = jobStateWords(job);
  const right: Words =
    steps !== undefined
      ? {
          text: `${plainNumber(steps.filter((s) => s.state === "done").length)}/${plainNumber(steps.length)} steps`,
          look: "soft",
        }
      : kind === "agent" || kind === "command"
        ? {
            text: state.words,
            look: kind === "command" && state.is === "working" ? "soft" : state.is,
          }
        : numbers.done > 0 || numbers.failed > 0
          ? {
              text: `${plainNumber(numbers.done)}/${plainNumber(numbers.all)} done`,
              look: numbers.done === numbers.all && numbers.failed === 0 ? "done" : "soft",
            }
          : { text: countOf(numbers.all, AGENT), look: "soft" };
  const text = fittedName(job.name, room - cellWidth(right.text) - 2 - (isMarked ? 2 : 0));
  return {
    left: [{ text, look: "job" }],
    right,
    opens: open,
    ...(isMarked ? { marked: true as const } : {}),
  };
}

/** So many rows for each, as even as can be: what one does not need goes to the others. Who asks for you has one in any case. */
function shares(wanted: readonly number[], asks: readonly boolean[], rows: number): number[] {
  const given = wanted.map(() => 0);
  let left = rows;
  for (const [at, want] of wanted.entries())
    if (asks[at] === true && want > 0 && left > 0) [given[at], left] = [1, left - 1];
  while (left > 0) {
    // The one that has least gets the next row: nobody is given ten while another has two.
    let next = -1;
    for (const [at, want] of wanted.entries())
      if (given[at]! < want && (next < 0 || given[at]! < given[next]!)) next = at;
    if (next < 0) break;
    given[next]! += 1;
    left -= 1;
  }
  return given;
}

export interface SideLayout {
  /** From the first row of the window on; the rows below stay empty. */
  readonly rows: readonly SideRow[];
  /** For {@link layOutSide} the next time: whose rows the agents of each job have. */
  readonly kept: ReadonlyMap<string, readonly string[]>;
}

/** Rows that stand before the first job (or before the agents of a lone job): an empty one, two head rows, and an empty one. */
const HEAD_ROWS = 4;

/**
 * What stands at the right of a window with so many `rows`. The jobs stand in the order in which they are given: whoever
 * draws the rows below the message box gives both the same.
 */
export function layOutSide(
  { jobs, sum }: JobsNow,
  { columns, rows: high }: { readonly columns: number; readonly rows: number },
  open?: JobPage,
  before: SideLayout["kept"] = new Map(),
  now?: number,
  marked?: JobPage,
  options?: SideLayoutOptions,
): SideLayout {
  const room = columns - 2 * PAD;
  const activeMark = marked ?? open;
  const keptOf = ({ id }: Job): readonly string[] => before.get(id) ?? [];
  const free = Math.max(0, high - HEAD_ROWS - 1);
  const boardMessages = collectSideBoardMessages(jobs, options?.messages);
  const hasBoard = (boardMessages.length > 0 || options?.showBoard === true) && free >= 7;
  const minBoardRows = hasBoard
    ? Math.min(Math.max(6, Math.floor(free * 0.44)), Math.max(4, free - 4))
    : 0;
  const treeBudget = hasBoard ? Math.max(3, free - minBoardRows - 1) : free;

  const appendBoard = (topRows: SideRow[], kept: Map<string, readonly string[]>): SideLayout => {
    if (!hasBoard) return { rows: topRows, kept };
    const selectedRow =
      options?.selectedNodeKey !== undefined
        ? topRows.find((r) => r.nodeKey === options.selectedNodeKey)
        : topRows.find((r) => r.marked === true && r.agentLabel !== undefined);
    const selectedLabel = selectedRow?.agentLabel;
    const selectedFilterNames =
      selectedRow?.filterNames !== undefined ? new Set(selectedRow.filterNames) : undefined;
    const usedTop = topRows.length;
    const boardHeight = Math.max(2, high - 1 - usedTop - 1);
    const boardRows = buildBoardSectionRows(
      boardMessages,
      room,
      boardHeight,
      options,
      selectedLabel,
      selectedFilterNames,
    );
    return {
      rows: [...topRows, EMPTY, ...boardRows].slice(0, Math.max(0, high - 1)),
      kept,
    };
  };

  // Single job: objective title + calm progress bar on rows 1-2, agents directly below — no duplicate header.
  if (jobs.length === 1 && jobs[0]!.kind !== "command") {
    const job = jobs[0]!;
    const isMarked = samePage(job.open, activeMark) && options?.focus !== "board";
    const title = singleTitle(job, room - (isMarked ? 2 : 0));
    const body = bodyOf(job, room, treeBudget, keptOf(job), now, activeMark, options);
    const kept = new Map<string, readonly string[]>();
    if (body.working !== undefined) kept.set(job.id, body.working);
    const topRows: SideRow[] = [
      EMPTY,
      {
        left: [{ text: title, look: "job" }],
        opens: job.open,
        ...(isMarked ? { marked: true as const } : {}),
      },
      progressRow(job, room, now),
      EMPTY,
      ...body.rows,
    ];
    return appendBoard(topRows, kept);
  }

  const { kinds, agents } = sumWords(sum);
  const rows: SideRow[] = [
    EMPTY,
    {
      left: [
        { text: fitted(kinds === "" ? countOf(sum.agents, AGENT) : kinds, room), look: "job" },
      ],
    },
    {
      left: [
        {
          text: agents === "ended" ? "all ended" : agents,
          look: agents === "ended" ? "soft" : "text",
        },
      ],
    },
    EMPTY,
  ];
  // The last row of the window stays empty, as the first one does.
  const isAiry = jobs.length * 2 - 1 <= treeBudget;
  const shown = jobs.length <= treeBudget ? jobs : jobs.slice(0, Math.max(1, treeBudget - 1));
  const whole = shown.map((job) =>
    bodyOf(job, room, treeBudget, keptOf(job), now, activeMark, options),
  );
  const given = shares(
    whole.map(({ rows: { length } }) => length),
    shown.map(({ numbers }) => numbers.needsYou > 0),
    Math.max(
      0,
      treeBudget -
        shown.length -
        (isAiry ? jobs.length - 1 : 0) -
        (shown.length < jobs.length ? 1 : 0),
    ),
  );
  const kept = new Map<string, readonly string[]>();
  for (const [at, job] of shown.entries()) {
    if (at > 0 && isAiry) rows.push(EMPTY);
    const body =
      whole[at]!.rows.length <= given[at]!
        ? whole[at]!
        : bodyOf(job, room, given[at]!, keptOf(job), now, activeMark, options);
    if (body.working !== undefined) kept.set(job.id, body.working);
    rows.push(
      headOf(job, room, samePage(job.open, activeMark) && options?.focus !== "board"),
      ...body.rows,
    );
  }
  if (shown.length < jobs.length) {
    const text = `and ${countOf(jobs.length - shown.length, "more", "more")}`;
    rows.push({ left: [{ text, look: "soft" }] });
  }
  return appendBoard(rows, kept);
}

// ---- Painting

const RESET = "\u001B[0m";
const BOLD = "\u001B[1m";
const NOT_BOLD = "\u001B[22m";
const DEFAULT_COLOUR = "\u001B[39m";
const toColumn = (column: number): string => `\u001B[${column + 1}G`;

/**
 * Each row of the right side as it is written behind a row of the picture, for a window with so many rows. All of it is
 * written again with every row that one scrolls, so a colour stands there only where it changes.
 */
export function paintSide(
  rows: readonly SideRow[],
  { from, columns }: SideRoom,
  high: number,
  theme: TuiTheme,
): readonly string[] {
  const roles = rolesOf(theme);
  const ground = inColour(roles.surface, true) ?? "";
  const plate = inColour(roles.plate, true) ?? ground;
  // On a surface the words have the colours that read there; without one they stand on the page.
  const bright = ground === "" ? roles.brightOnPage : roles.bright;
  const text = ground === "" ? theme.text : roles.text;
  const looks: Readonly<Record<Look, readonly [colour: string, isBold?: true]>> = {
    job: [bright, true],
    agent: [bright],
    text: [text],
    soft: [roles.muted],
    barDone: [roles.accent],
    barRest: [roles.rest],
    mark: [roles.accent, true],
    "needs you": [roles.waits, true],
    failed: [roles.bad],
    done: [roles.good],
    working: [text],
    stopping: [text],
    waiting: [roles.muted],
    stopped: [roles.muted],
    rail: [roles.rest],
    chevron: [roles.accent],
    pill: [roles.muted],
    badge: [roles.accent, true],
    sender: [roles.accent, true],
    recipient: [bright],
    pillDone: [roles.good, true],
    pillFinding: [roles.accent, true],
    pillStall: [roles.waits, true],
    pillError: [roles.bad, true],
  };
  const { column } = namesIn(columns - 2 * PAD);
  // Without a surface only words are written.
  const empty =
    ground === "" ? "" : `${RESET}${toColumn(from)}${ground}${" ".repeat(columns)}${RESET}`;
  const restGlyph = !roles.hasColour && cellWidth("·") === 1 ? "·" : ".";
  const isBarLook = (look: Look): boolean =>
    look === "barDone" || look === "barRest" || look === "done";
  const substitutePiece = (piece: Words): Words =>
    piece.look === "barRest" && !roles.hasColour
      ? { ...piece, text: piece.text.replaceAll("━", restGlyph).replaceAll("-", restGlyph) }
      : piece;
  const contentLimit = Math.max(0, columns - PAD);
  const paint = ({ left, setIn = 0, does, right, marked }: SideRow): string => {
    if (left.length === 0) return empty;
    const rowGround = marked === true && ground !== "" ? plate : ground;
    let painted = `${RESET}${toColumn(from)}${rowGround}`;
    let [at, before, isBold, isSure] = [0, "", false, true];
    const write = (
      { text: rawWords, look }: Words,
      targetColumn: number,
      maxEnd = contentLimit,
    ): void => {
      const start = Math.max(at, targetColumn);
      const avail = maxEnd - start;
      if (avail <= 0) return;
      let words = rawWords;
      if (cellWidth(words) > avail) {
        words = isBarLook(look) ? headCells(words, avail) : cutToCells(words, avail);
      }
      const width = cellWidth(words);
      if (width === 0 || width > avail) return;
      const [colour, bold = false] = looks[look];
      const code = inColour(colour, false) ?? DEFAULT_COLOUR;
      painted += " ".repeat(start - at);
      // Behind a sign that the terminal may draw wider or narrower than was counted the column is told, so all stands straight.
      if (!isSure) painted += toColumn(from + start);
      if (bold !== isBold) painted += bold ? BOLD : NOT_BOLD;
      if (code !== before) painted += code;
      painted += bidiVisualText(words);
      [before, isBold, isSure] = [code, bold, isSure && !widthMayVary(words)];
      at = start + width;
    };
    let cursor = PAD + setIn;
    if (marked === true) {
      if (setIn >= 2) write({ text: "❯", look: "mark" }, PAD + setIn - 2);
      else {
        write({ text: "❯ ", look: "mark" }, PAD);
        cursor = at;
      }
    }
    const renderedRight: readonly Words[] =
      right === undefined ? [] : (Array.isArray(right) ? right : [right]).map(substitutePiece);
    const rawRightWidth = renderedRight.reduce((sum, piece) => sum + cellWidth(piece.text), 0);
    for (const piece of left) {
      write(piece, cursor);
      cursor = at;
    }
    if (does !== undefined) {
      const doesStart = PAD + Math.max(column, at - PAD + 2);
      const doesLimit =
        renderedRight.length > 0 && contentLimit - rawRightWidth - 2 >= doesStart
          ? contentLimit - rawRightWidth - 2
          : contentLimit;
      write(does, doesStart, doesLimit);
    }
    if (renderedRight.length > 0) {
      const minRightStart = at > PAD ? at + 1 : PAD;
      const maxRightWidth = Math.max(0, contentLimit - minRightStart);
      let clampedRight: Words[] = [];
      if (rawRightWidth <= maxRightWidth) {
        clampedRight = [...renderedRight];
      } else if (maxRightWidth > 0) {
        const isBar = renderedRight.every((piece) => isBarLook(piece.look));
        let remaining = maxRightWidth;
        for (const piece of renderedRight) {
          if (remaining <= 0) break;
          const width = cellWidth(piece.text);
          if (width <= remaining) {
            clampedRight.push(piece);
            remaining -= width;
          } else {
            const trimmed = isBar
              ? headCells(piece.text, remaining)
              : cutToCells(piece.text, remaining);
            if (trimmed !== "") {
              clampedRight.push({ ...piece, text: trimmed });
              remaining -= cellWidth(trimmed);
            }
            break;
          }
        }
      }
      const rightWidth = clampedRight.reduce((sum, piece) => sum + cellWidth(piece.text), 0);
      let rightAt = Math.max(minRightStart, contentLimit - rightWidth);
      for (const piece of clampedRight) {
        write(piece, rightAt);
        rightAt = at;
      }
    }
    if (rowGround !== "" && at < columns) {
      const pad = columns - at - 1;
      if (pad > 0) painted += " ".repeat(pad);
      // The last cell of the surface is told its column too.
      painted += `${isSure ? "" : toColumn(from + columns - 1)} `;
    }
    return `${painted}${RESET}`;
  };
  return Array.from({ length: high }, (_, at) => paint(rows[at] ?? EMPTY));
}

/** The last cell of a painted row that holds something, counted from 1. Columns that it goes to by itself are followed. */
function reachOf(row: string): number {
  const [first = "", ...pinned] = row.split(/\u001B\[(\d+)G/u);
  const end = (piece: string): number => cellWidth(stripVTControlCharacters(piece).trimEnd());
  let last = end(first);
  for (let at = 0; at < pinned.length; at += 2) {
    const cells = end(pinned[at + 1] ?? "");
    if (cells > 0) last = Math.max(last, Number(pinned[at]) - 1 + cells);
  }
  return last;
}

// ---- When it changes, and what is clicked

/** What the rows below the message box show at this moment. */
export interface SideNow {
  /** The very object that they show, so no two places in one picture differ. */
  readonly jobs: JobsNow;
  /** Jobs that stand before the others there, by their ids: somebody in them needs you. */
  readonly onTop?: readonly string[] | undefined;
  /** The page that stands in the place of the chat. */
  readonly open?: JobPage | undefined;
  /** Clock timestamp (ms) so per-agent elapsed times tick at 1 Hz. */
  readonly at?: number | undefined;
  /** The page marked by keyboard Down/Up navigation. */
  readonly marked?: JobPage | undefined;
}

export interface RightSideInput {
  /** Asked for every picture, so it only gives what is there already. Undefined while the rows below are not there. */
  readonly current: () => SideNow | undefined;
  /** What Enter does on that row. */
  readonly onOpen: (page: JobPage) => void;
  /** Subscribes to calm 1 Hz ticks and urgent job state changes without re-rendering ChatApp. */
  readonly subscribe?: (listener: () => void) => () => void;
  /** Tells the rows below whether the right side actually painted (false when a wide overlay covers it). */
  readonly onDrawn?: (drawn: boolean) => void;
}

/** So long after the last report of a wheel its words stand still (ms). */
const WHEEL_RESTS_MS = 150;

const secondOf = (at: number | undefined): number =>
  at === undefined ? -1 : Math.floor(at / 1000);

const isSame = (one: SideNow | undefined, other: SideNow | undefined): boolean =>
  one?.jobs === other?.jobs &&
  sameStrings(one?.onTop, other?.onTop) &&
  secondOf(one?.at) === secondOf(other?.at) &&
  samePage(one?.open, other?.open) &&
  samePage(one?.marked, other?.marked);

interface Painted {
  readonly of: readonly unknown[];
  readonly onTop: readonly string[] | undefined;
  readonly open: JobPage | undefined;
  readonly marked: JobPage | undefined;
  readonly room: SideRoom;
  readonly rows: readonly SideRow[];
  readonly painted: readonly string[];
}

export interface SidePicture {
  readonly columns: number;
  readonly theme: TuiTheme;
  /** `/access on`: whoever has the screen read aloud would hear a row of the chat and one of this list as one. The rows below say it all. */
  readonly isRead: boolean;
}

/** In the order of the rows below. */
function inOrder({ jobs: now, onTop = [] }: SideNow): JobsNow {
  if (onTop.length === 0) return now;
  const isOnTop = ({ id }: Job): boolean => onTop.includes(id);
  const others = now.jobs.filter((job) => !isOnTop(job));
  return { ...now, jobs: [...now.jobs.filter(isOnTop), ...others] };
}

export class RightSide {
  private input: RightSideInput | undefined;

  private shown: SideNow | undefined;

  private wheelAt = Number.NEGATIVE_INFINITY;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private last: Painted | undefined;

  /** Undefined while nothing of it stands in the picture. */
  private onScreen: Painted | undefined;

  private kept: SideLayout["kept"] = new Map();

  private pressed:
    | {
        readonly row: number;
        readonly col: number;
        readonly opens: JobPage | undefined;
        readonly toggleKey: string | undefined;
        readonly nodeKey: string | undefined;
        readonly hitChevron: boolean;
        readonly boardAction: SideBoardAction | undefined;
      }
    | undefined;

  private readonly collapsed = new Set<string>();

  private previousExpanded = false;

  private readonly expandedPosts = new Set<number>();

  private focus: "tree" | "board" = "tree";

  private filterBySelected = false;

  private selectedNodeKey: string | undefined;

  private selectedPostSeq: number | undefined;

  private boardAutoFollow = true;

  private boardScrollOffset = 0;

  private uiVersion = 0;

  private reaches = new Map<string, number>();

  private subscribedFn: RightSideInput["subscribe"] | undefined;

  private unsubscribe: (() => void) | undefined;

  private lastDrawn: boolean | undefined;

  constructor(
    /** Asks for one more picture of what is there already. */
    private readonly repaint: () => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** From the App, whenever it draws. */
  take(input: RightSideInput | undefined): void {
    this.input = input;
    const sub = input?.subscribe;
    if (sub !== this.subscribedFn) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.subscribedFn = sub;
      if (sub !== undefined) {
        this.unsubscribe = sub(() => this.onTick());
      }
    }
  }

  /** A report of a wheel or of two fingers. */
  wheelCame(): void {
    this.wheelAt = this.now();
  }

  /** The finished picture with the right side in it. */
  paint(picture: string, { columns, theme, isRead }: SidePicture): string {
    this.onScreen = undefined;
    if (columns < FROM_COLUMNS.rightSide || isRead) {
      this.reportDrawn(false);
      return picture;
    }
    this.follow();
    const { shown } = this;
    if (shown === undefined || !hasSideJobs(shown.jobs)) {
      this.reportDrawn(false);
      return picture;
    }
    const lines = picture.split("\n");
    const room = sideRoom(columns, lines.length);
    // A page that is as wide as the window keeps its words.
    if (room === undefined || this.isTaken(lines, room.from)) {
      this.reportDrawn(false);
      return picture;
    }
    const { surface, bright, plate } = rolesOf(theme);
    const of = [
      shown.jobs,
      secondOf(shown.at),
      pageKey(shown.open),
      pageKey(shown.marked),
      columns,
      lines.length,
      theme,
      surface,
      bright,
      plate,
      this.uiVersion,
    ];
    if (
      this.last === undefined ||
      this.last.of.some((part, at) => part !== of[at]) ||
      !sameStrings(this.last.onTop, shown.onTop) ||
      !samePage(this.last.open, shown.open) ||
      !samePage(this.last.marked, shown.marked)
    ) {
      const { rows, kept } = layOutSide(
        inOrder(shown),
        { columns: room.columns, rows: lines.length },
        shown.open,
        this.kept,
        shown.at,
        shown.marked,
        this.layoutOptions(),
      );
      this.kept = kept;
      this.last = {
        of,
        onTop: shown.onTop === undefined ? undefined : [...shown.onTop],
        open: shown.open,
        marked: shown.marked,
        room,
        rows,
        painted: paintSide(rows, room, lines.length, theme),
      };
    }
    this.onScreen = this.last;
    this.reportDrawn(true);
    const { painted } = this.last;
    return lines.map((line, at) => line + painted[at]!).join("\n");
  }

  /**
   * True when this button belongs to the right side: it went down there. A click opens what stood in that row when the
   * button went down, and nothing while a question waits for an answer.
   */
  /** Snapshot of interactive sidebar state (tree collapse, focus, board filter, auto-follow). */
  interactiveState(): {
    readonly focus: "tree" | "board";
    readonly collapsed: ReadonlySet<string>;
    readonly previousExpanded: boolean;
    readonly expandedPosts: ReadonlySet<number>;
    readonly filterBySelected: boolean;
    readonly selectedNodeKey: string | undefined;
    readonly selectedPostSeq: number | undefined;
    readonly boardAutoFollow: boolean;
    readonly boardScrollOffset: number;
  } {
    return {
      focus: this.focus,
      collapsed: new Set(this.collapsed),
      previousExpanded: this.previousExpanded,
      expandedPosts: new Set(this.expandedPosts),
      filterBySelected: this.filterBySelected,
      selectedNodeKey: this.selectedNodeKey,
      selectedPostSeq: this.selectedPostSeq,
      boardAutoFollow: this.boardAutoFollow,
      boardScrollOffset: this.boardScrollOffset,
    };
  }

  private layoutOptions(): SideLayoutOptions {
    return {
      collapsed: this.collapsed,
      previousExpanded: this.previousExpanded,
      expandedPosts: this.expandedPosts,
      focus: this.focus,
      filterBySelected: this.filterBySelected,
      ...(this.selectedNodeKey !== undefined ? { selectedNodeKey: this.selectedNodeKey } : {}),
      ...(this.selectedPostSeq !== undefined ? { selectedPostSeq: this.selectedPostSeq } : {}),
      boardAutoFollow: this.boardAutoFollow,
      boardScrollOffset: this.boardScrollOffset,
    };
  }

  /** Toggle expand/collapse on a parent tree node (or the bottom `Previous agents` group). */
  toggleNode(key: string): void {
    if (key === SIDE_PREVIOUS_AGENTS_KEY) {
      this.previousExpanded = !this.previousExpanded;
    } else if (!this.collapsed.delete(key)) {
      this.collapsed.add(key);
    }
    this.uiVersion += 1;
    this.repaint();
  }

  /** Scroll the docked Message Board by `by` lines (-1 up, +1 down); reaching bottom re-pins auto-follow. */
  scrollBoard(by: number): void {
    if (by < 0) {
      this.boardAutoFollow = false;
      this.boardScrollOffset += Math.abs(by);
    } else if (by > 0) {
      this.boardScrollOffset = Math.max(0, this.boardScrollOffset - by);
      if (this.boardScrollOffset === 0) this.boardAutoFollow = true;
    }
    this.uiVersion += 1;
    this.repaint();
  }

  /** Handle keyboard navigation (`Tab`, `↑/↓`, `Enter`/`Space`, `f`, `End`) inside the sidebar. */
  handleKey(key: {
    readonly tab?: boolean;
    readonly upArrow?: boolean;
    readonly downArrow?: boolean;
    readonly leftArrow?: boolean;
    readonly rightArrow?: boolean;
    readonly return?: boolean;
    readonly end?: boolean;
    readonly ch?: string;
  }): boolean {
    const { onScreen, shown } = this;
    if (onScreen === undefined) return false;
    const rows =
      shown !== undefined && onScreen.of.at(-1) !== this.uiVersion
        ? layOutSide(
            inOrder(shown),
            { columns: onScreen.room.columns, rows: onScreen.painted.length },
            shown.open,
            this.kept,
            shown.at,
            shown.marked,
            this.layoutOptions(),
          ).rows
        : onScreen.rows;
    const treeRows = rows.filter((r) => r.nodeKey !== undefined);
    const hasBoard = rows.some((r) => r.boardAction !== undefined);
    if (key.tab === true) {
      if (!hasBoard) return false;
      this.focus = this.focus === "tree" ? "board" : "tree";
      this.uiVersion += 1;
      this.repaint();
      return true;
    }
    if (key.ch === "f" || key.ch === "F") {
      if (!hasBoard) return false;
      this.filterBySelected = !this.filterBySelected;
      this.boardAutoFollow = true;
      this.boardScrollOffset = 0;
      this.uiVersion += 1;
      this.repaint();
      return true;
    }
    if (this.focus === "board") {
      const postSeqs: number[] = [];
      for (const r of rows) {
        if (r.boardAction?.kind === "toggle-post" && !postSeqs.includes(r.boardAction.seq)) {
          postSeqs.push(r.boardAction.seq);
        }
      }
      if (key.end === true || key.ch === "G") {
        this.boardAutoFollow = true;
        this.boardScrollOffset = 0;
        this.selectedPostSeq = postSeqs.at(-1);
        this.uiVersion += 1;
        this.repaint();
        return true;
      }
      if (key.upArrow === true) {
        this.scrollBoard(-1);
        return true;
      }
      if (key.downArrow === true) {
        this.scrollBoard(1);
        return true;
      }
      if (key.return === true || key.ch === " ") {
        const seq = this.selectedPostSeq ?? postSeqs.at(-1);
        if (seq !== undefined) {
          this.selectedPostSeq = seq;
          if (!this.expandedPosts.delete(seq)) this.expandedPosts.add(seq);
          this.uiVersion += 1;
          this.repaint();
          return true;
        }
      }
      return false;
    }
    // Tree focus
    if (treeRows.length === 0) return false;
    const currentIndex = Math.max(
      0,
      treeRows.findIndex((r) => r.nodeKey === this.selectedNodeKey),
    );
    const current = treeRows[currentIndex]!;
    if (key.upArrow === true) {
      const next = treeRows[Math.max(0, currentIndex - 1)]!;
      this.selectedNodeKey = next.nodeKey;
      this.uiVersion += 1;
      this.repaint();
      return true;
    }
    if (key.downArrow === true) {
      const next = treeRows[Math.min(treeRows.length - 1, currentIndex + 1)]!;
      this.selectedNodeKey = next.nodeKey;
      this.uiVersion += 1;
      this.repaint();
      return true;
    }
    if (key.leftArrow === true && current.toggleKey !== undefined) {
      if (current.toggleKey === SIDE_PREVIOUS_AGENTS_KEY) {
        if (this.previousExpanded) {
          this.previousExpanded = false;
          this.uiVersion += 1;
          this.repaint();
        }
        return true;
      }
      if (!this.collapsed.has(current.toggleKey)) {
        this.collapsed.add(current.toggleKey);
        this.uiVersion += 1;
        this.repaint();
      }
      return true;
    }
    if (key.rightArrow === true && current.toggleKey !== undefined) {
      if (current.toggleKey === SIDE_PREVIOUS_AGENTS_KEY) {
        if (!this.previousExpanded) {
          this.previousExpanded = true;
          this.uiVersion += 1;
          this.repaint();
        }
        return true;
      }
      if (this.collapsed.delete(current.toggleKey)) {
        this.uiVersion += 1;
        this.repaint();
      }
      return true;
    }
    if (key.ch === " " || key.return === true) {
      if (current.toggleKey !== undefined) {
        this.toggleNode(current.toggleKey);
        return true;
      }
      if (key.return === true && current.opens !== undefined) {
        this.input?.onOpen(current.opens);
        return true;
      }
    }
    return false;
  }

  mouse({ kind, button, row, col }: MouseButtonEvent, mayOpen: boolean): boolean {
    const { onScreen } = this;
    if (kind === "press") {
      this.pressed = undefined;
      const isHere = onScreen !== undefined && col - 1 >= onScreen.room.from;
      if (!isHere) return false;
      const isMeant = button === "left" && mayOpen;
      const target = isMeant ? onScreen.rows[row - 1] : undefined;
      const relCol = col - 1 - onScreen.room.from;
      const hitChevron =
        target?.chevronSpan !== undefined &&
        relCol >= target.chevronSpan[0] &&
        relCol < target.chevronSpan[1];
      this.pressed = {
        row,
        col,
        opens: target?.opens,
        toggleKey: target?.toggleKey,
        nodeKey: target?.nodeKey,
        hitChevron,
        boardAction: target?.boardAction,
      };
      return true;
    }
    const { pressed } = this;
    if (pressed === undefined) return false;
    if (kind === "release") {
      this.pressed = undefined;
      const isOver = onScreen !== undefined && col - 1 >= onScreen.room.from && row === pressed.row;
      if (!isOver || !mayOpen) return true;
      if (pressed.boardAction !== undefined) {
        if (pressed.boardAction.kind === "toggle-filter") {
          this.filterBySelected = !this.filterBySelected;
          this.boardAutoFollow = true;
          this.boardScrollOffset = 0;
        } else {
          this.focus = "board";
          this.selectedPostSeq = pressed.boardAction.seq;
          if (!this.expandedPosts.delete(pressed.boardAction.seq)) {
            this.expandedPosts.add(pressed.boardAction.seq);
          }
        }
        this.uiVersion += 1;
        this.repaint();
        return true;
      }
      if (pressed.nodeKey !== undefined) {
        this.focus = "tree";
        this.selectedNodeKey = pressed.nodeKey;
      }
      if (pressed.toggleKey !== undefined && (pressed.hitChevron || pressed.opens === undefined)) {
        this.toggleNode(pressed.toggleKey);
        return true;
      }
      if (pressed.opens !== undefined) this.input?.onOpen(pressed.opens);
    }
    return true;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.subscribedFn = undefined;
  }

  private onTick(): void {
    const next = this.input?.current();
    if (isSame(next, this.shown)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const wait =
      next === undefined || this.shown === undefined
        ? 0
        : this.wheelAt + WHEEL_RESTS_MS - this.now();
    if (wait > 0) this.timer = setTimeout(() => this.repaint(), Math.ceil(wait));
    else this.repaint();
  }

  private reportDrawn(drawn: boolean): void {
    if (drawn === this.lastDrawn) return;
    this.lastDrawn = drawn;
    const notify = this.input?.onDrawn;
    if (notify !== undefined) queueMicrotask(() => notify(drawn));
  }

  /**
   * Takes what the rows below show now, in the same picture: how often that changes is their rule. Only while the wheel turns
   * it waits, and then asks for a picture of its own.
   */
  private follow(): void {
    const next = this.input?.current();
    if (isSame(next, this.shown)) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const wait =
      next === undefined || this.shown === undefined
        ? 0
        : this.wheelAt + WHEEL_RESTS_MS - this.now();
    if (wait > 0) this.timer = setTimeout(() => this.repaint(), Math.ceil(wait));
    else this.shown = next;
  }

  /** Nearly all rows of a picture stood in the last one, so only new ones are measured. */
  private isTaken(lines: readonly string[], from: number): boolean {
    const before = this.reaches;
    this.reaches = new Map();
    let isTaken = false;
    for (const line of lines) {
      const reach = before.get(line) ?? (line.length <= from ? line.length : reachOf(line));
      this.reaches.set(line, reach);
      if (reach > from) isTaken = true;
    }
    return isTaken;
  }
}
