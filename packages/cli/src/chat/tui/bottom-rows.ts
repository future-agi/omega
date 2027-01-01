/**
 * The row at the bottom of the chat: at the left what Omega may do, what runs and where the chat works, at the right the model with its
 * effort, how much context is left and the money. No commands stand in it, and one key: the one that changes what Omega may do. With
 * `/verbose`, whose figures need the room, there are two rows. This file finds the words and what gives way in a narrow window;
 * StatusBar.tsx draws them, on the first screen and in the chat.
 *
 *   asks first (shift+tab) · npm run dev, 12m · shop · main              Opus 5.6 · high  62% left ━━━━━━────  $1.84
 */
import { LEVEL_NAMES } from "../plain-mode-words.js";
import { cellWidth, cutToCells } from "../cell-width.js";
import { withoutPartHiddenFront } from "../terminal-text-sanitizer.js";
import { formatActivityElapsed } from "./elapsed-words.js";
import { contextLeft, contextShare } from "../context-left.js";
import { goesOnRow } from "../limit-wait.js";
import type { JobNumbers, SumWords } from "./agent-groups.js"; // only the types: the first screen loads this file
import type { TrayEntry, TrayState } from "./background-tray.js";
import type { TuiStatus } from "./types.js";

/**
 * How strong a part is. Most of the rows is quiet. `strong` is said in the strength of the chat itself, `good` when Omega asks
 * before it does something, `runs` for what runs, `warn` when it needs the person, `danger` for what failed and for a level that
 * asks nearly nothing; `context` gets its colour from how much is left.
 */
export type BottomTone = "strong" | "quiet" | "good" | "runs" | "warn" | "danger" | "context";

export interface BottomPart {
  readonly id: string;
  readonly tone: BottomTone;
  readonly bold?: boolean;
  /** What stands between it and the part before it, in place of the dot. */
  readonly before?: string;
  /** It stands at the right end of the row. */
  readonly right?: boolean;
  /**
   * The words, the longest first, each with the place at which it gives way when the row is too narrow: the lowest goes
   * first. Behind the last one the part is gone. `STAYS` never goes.
   */
  readonly forms: readonly (readonly [text: string, givesWay: number])[];
}

export const STAYS = Number.POSITIVE_INFINITY;
export const BETWEEN = " · ";

/** The last part of the row, and the first that gives way: how the list of use-bottom-list.tsx opens. */
export const LIST_BELOW: BottomPart = {
  id: "more",
  tone: "quiet",
  forms: [["Down: more", 0]],
};
/** The same when the first line of the list opens what the last answer is about: a file by its name. */
export const opensBelow = (file: string): BottomPart => ({
  ...LIST_BELOW,
  forms: [[`Down: open ${oneLine(file, 24)}`, 5], ...LIST_BELOW.forms],
});
/** Who opened the list this often knows it, and the words go for good. */
export const LIST_KNOWN_AFTER = 3;

/** Below this height of the window nothing takes a second row: the rest of the screen needs it more. */
export const TWO_ROWS_FROM = 22;

/** In fewer columns one row has no room for the level, what runs, the model and the context together. */
export const ONE_ROW_FROM_COLUMNS = 60;

/** So many rows stand at the bottom: one, and a second one for the figures of `/verbose` and in a window too narrow for all of it. */
export const bottomRowCount = (rows: number | undefined, columns: number, details = false): 1 | 2 =>
  (details || columns < ONE_ROW_FROM_COLUMNS) && (rows === undefined || rows >= TWO_ROWS_FROM) ? 2 : 1;

/** The parts of the left end, then those of the right end; each in the order it had. */
export const leftThenRight = (parts: readonly BottomPart[]): readonly BottomPart[] => [
  ...parts.filter(({ right }) => right !== true),
  ...parts.filter(({ right }) => right === true),
];

/** Between the three things at the right end: the model, the context, the money. Inside each of them stands the dot. */
const APART = "  ";
/** The bar beside the context left, shorter where the row has less room. StatusBar.tsx fills it. */
const BAR_CELLS = [10, 6] as const;
export const CONTEXT_BAR: BottomPart = {
  id: "bar",
  tone: "context",
  before: " ",
  right: true,
  forms: [[" ".repeat(BAR_CELLS[0]), -3], [" ".repeat(BAR_CELLS[1]), 1.5]],
};

/** Behind the level, until the row needs the cells: how one changes it. */
const LEVEL_KEY: BottomPart = { id: "level-key", tone: "quiet", before: " ", forms: [["(shift+tab)", 1]] };

/**
 * When a part of the second row gives way where both share one: before anything that the first one says of what Omega may do, what runs and
 * what has just ended. How the level changes goes first, then how the list opens, the bar of the context, the folder, which the first row
 * of the chat says too, the effort, the branch and the money. The model is the last.
 */
const GIVES_WAY_IN_ONE: Readonly<Record<string, readonly number[]>> = {
  more: [1.4, 1.2],
  context: [2, STAYS],
  place: [2.6, 3.5],
  folder: [2.6],
  effort: [3],
  fast: [3.2],
  branch: [3.5],
  model: [5.8, 63, 67],
};
/** A long name of a model has at least so many cells before the row gives it up. */
const LEAST_OF_MODEL = 16;
/** These stand at the left, behind what runs; the others of the second row at the right, before the context. */
const LEFT_IN_ONE: ReadonlySet<string> = new Set(["sentence", "label", "settle"]);
const PLACE: ReadonlySet<string> = new Set(["folder", "branch"]);

/** The folder and the branch as one part, `shop · main`: when the folder gives way the branch stands alone, and not behind what is before it. */
function withPlace(parts: readonly BottomPart[]): readonly BottomPart[] {
  const [folder, branch] = ["folder", "branch"].map((name) => parts.find(({ id }) => id === name)?.forms[0]?.[0]);
  if (folder === undefined || branch === undefined) return parts;
  return parts.flatMap((part): readonly BottomPart[] =>
    part.id === "branch"
      ? []
      : part.id === "folder"
        ? [{ ...part, id: "place", forms: [[`${folder}${BETWEEN}${branch}`, 0], [branch, 0]] }]
        : [part],
  );
}

/** Both rows in one. `last`: how the list behind it opens. */
export function inOneRow(
  first: readonly BottomPart[],
  second: readonly BottomPart[],
  last: readonly BottomPart[],
): readonly BottomPart[] {
  const own = (part: BottomPart): BottomPart => {
    const goes = GIVES_WAY_IN_ONE[part.id];
    const { forms } = part;
    if (goes === undefined)
      return { ...part, forms: forms.map(([text, givesWay]) => [text, givesWay / 10] as const) };
    const shortest = forms.at(-1)![0];
    const all = part.id === "model" ? [...forms.map(([text]) => text), cutToCells(shortest, LEAST_OF_MODEL)] : forms.map(([text]) => text);
    // The last form has the last number.
    return { ...part, forms: all.map((text, at) => [text, goes[Math.max(0, goes.length - all.length + at)]!] as const) };
  };
  const isContext = ({ id }: BottomPart): boolean => id === "context" || id === "bar";
  const isMoney = ({ id }: BottomPart): boolean => id === "money";
  const atRight = second.filter(({ id }) => !LEFT_IN_ONE.has(id) && !PLACE.has(id));
  return [
    ...first.filter((part) => !isContext(part)),
    ...second.filter(({ id }) => LEFT_IN_ONE.has(id)),
    ...withPlace(second.filter(({ id }) => PLACE.has(id))).map(own),
    ...last.map(own),
    ...[
      ...atRight.filter((part) => !isMoney(part)).map(own),
      ...first.filter(isContext).map((part) => (part.id === "bar" ? part : own(part))),
      ...atRight.filter(isMoney).map((part) => ({ ...own(part), before: APART })),
    ].map((part) => ({ ...part, right: true })),
  ];
}

export interface FittedPart {
  readonly id: string;
  readonly tone: BottomTone;
  readonly bold: boolean;
  /** What stands before it; empty for the first one. */
  readonly before: string;
  readonly text: string;
}

/** At least so many free columns between the left end and the right one: two groups, never one sentence. */
const ENDS_APART = 4;

/** What of the parts stands in a row of this many columns, in their order. */
export function fitBottomRow(parts: readonly BottomPart[], columns: number): readonly FittedPart[] {
  const at = parts.map(() => 0);
  const text = (index: number): string | undefined => parts[index]!.forms[at[index]!]?.[0];
  const width = (): number => {
    let sum = 0;
    let isLeft = true;
    for (const [index, part] of parts.entries()) {
      const words = text(index);
      if (words === undefined) continue;
      const isFirstRight = isLeft && part.right === true;
      if (sum > 0) sum += Math.max(cellWidth(part.before ?? BETWEEN), isFirstRight ? ENDS_APART : 0);
      if (isFirstRight) isLeft = false;
      sum += cellWidth(words);
    }
    return sum;
  };
  while (width() > columns) {
    let next = -1;
    let lowest = STAYS;
    parts.forEach((part, index) => {
      const givesWay = part.forms[at[index]!]?.[1] ?? STAYS;
      if (givesWay < lowest) {
        lowest = givesWay;
        next = index;
      }
    });
    if (next < 0) break;
    at[next]! += 1;
  }
  // What is free in the row stands before the first part of the right end.
  const gap = Math.max(0, columns - width());
  const atRight = parts.findIndex((part, index) => part.right === true && text(index) !== undefined);
  let first = true;
  return parts.flatMap(({ id, tone, bold, before }, index) => {
    const words = text(index);
    if (words === undefined) return [];
    const isFirst = first;
    first = false;
    const between = before ?? BETWEEN;
    const isFar = index === atRight && (gap > 0 || !isFirst);
    return [
      {
        id,
        tone,
        bold: bold === true,
        before: isFar
          ? " ".repeat(gap + (isFirst ? 0 : Math.max(cellWidth(between), ENDS_APART)))
          : isFirst ? "" : between,
        text: words,
      },
    ];
  });
}

/** A permission level as the row says it, in the colour that `❯` and the hairlines of the box have (WriteBox.tsx). */
const LEVELS: Readonly<Record<string, readonly [words: string, tone: BottomTone]>> = {
  default: [LEVEL_NAMES.default, "good"],
  "on-request": [LEVEL_NAMES.default, "good"],
  "auto-edit": ["⏵⏵ accept edits", "runs"],
  plan: ["plan mode", "warn"],
  "read-only": ["read only", "warn"],
  "full-access": [`⏵⏵ ${LEVEL_NAMES["full-access"]}`, "danger"],
};

/** The words of a level, for a sentence. */
export function levelWords(mode: string): string {
  return Object.hasOwn(LEVEL_NAMES, mode)
    ? LEVEL_NAMES[mode as keyof typeof LEVEL_NAMES]
    : mode === "on-request" ? LEVEL_NAMES.default : mode === "read-only" ? "read only" : mode;
}

/** Said when the level was changed. The highest one names what goes without a question: a file can be gone by it. */
export const levelChanged = (mode: string): string =>
  `Omega now ${levelWords(mode)}.${mode === "full-access" ? " It changes files and runs nearly every command without a question. Files can be lost that way." : ""}`;

/** `ended`: the chat could not start. Otherwise what a start that takes long waits for. */
export type StartState = "ended" | { readonly waitsFor: string } | LongLoad;

/** The chat's code has been loading for so many seconds. */
export interface LongLoad {
  readonly loadsFor: number;
  /** The first start of a newly installed version on Windows, whose virus scanner looks at each new file once. */
  readonly checksNewFiles: boolean;
}

/** It is said only when the loading takes this long. */
const LONG_FROM_S = 3;
/** How long the look at the new files takes at most, as far as it was seen. */
const CHECK_AT_MOST_S = 30;

/** Why the first screen stands there and nothing happens; undefined as long as that is no question. */
export function longLoadWords({ loadsFor, checksNewFiles }: LongLoad): string | undefined {
  if (loadsFor < LONG_FROM_S) return undefined;
  if (!checksNewFiles) return `still loading, ${loadsFor} s`;
  const time = loadsFor > CHECK_AT_MOST_S ? `${loadsFor} s` : `${loadsFor} s of up to ${CHECK_AT_MOST_S}`;
  return `First start: Windows checks the new files, ${time}`;
}

/** The same for the row under the box: in a narrow window the reason and the seconds stay longer than the rest. */
function longLoadForms(load: LongLoad): BottomPart["forms"] {
  const words = longLoadWords(load), seconds = `, ${load.loadsFor} s`;
  if (words === undefined) return [["reading your settings", 60], ["starting", STAYS]];
  if (!load.checksNewFiles) return [[words, STAYS]];
  return [
    [words, 60],
    [`First start: Windows checks new files${seconds}`, 61],
    [`Windows checks new files${seconds}`, 62],
    [`still loading${seconds}`, STAYS],
  ];
}

export interface LevelFacts {
  readonly start?: StartState | undefined;
  /** Undefined until the chat has read its settings: the first screen does not guess. */
  readonly mode?: string | undefined;
  readonly temporaryPermissionMode?:
    | { readonly mode: string; readonly restoreTo: string }
    | undefined;
  readonly folderTrusted?: boolean | undefined;
  /** No level holds then but "only plans". */
  readonly checkMissing?: boolean | undefined;
  /** A yes to all edits for this chat: from then on the level alone would say too much. */
  readonly editsAllowed?: boolean | undefined;
  /** How many answers of this chat stand, the one to all edits among them. */
  readonly allowedInChat?: number | undefined;
}

export function levelPart({
  mode,
  start,
  temporaryPermissionMode: task,
  folderTrusted,
  checkMissing,
  editsAllowed,
  allowedInChat = 0,
}: LevelFacts): BottomPart {
  const part = (tone: BottomTone, forms: BottomPart["forms"]): BottomPart => ({
    id: "level",
    tone,
    // Also without colours it is seen that Omega asks nearly nothing.
    bold: tone === "danger",
    forms,
  });
  if (checkMissing === true && mode !== undefined && mode !== "plan")
    return part("warn", [
      ["asks first, a check is missing", 60],
      ["asks first, check gone", 63],
      ["asks first", STAYS],
    ]);
  if (task !== undefined) {
    const now = levelWords(task.mode);
    return part(LEVELS[task.mode]?.[1] === "danger" ? "danger" : "warn", [
      [`${now} for this task, then ${levelWords(task.restoreTo)}`, 60],
      [now, STAYS],
    ]);
  }
  if (mode === undefined)
    return part(
      "quiet",
      start === undefined
        ? [
            ["reading your settings", 60],
            ["starting", STAYS],
          ]
        : start === "ended"
          ? [
              ["not started, /model chooses a model", 60],
              ["not started", STAYS],
            ]
          : "loadsFor" in start
          ? longLoadForms(start)
          : [
              [`still starting, waits for ${start.waitsFor}`, 60],
              ["still starting", STAYS],
            ],
    );
  const level = LEVELS[mode] ?? ([mode, "strong"] as const);
  const editsAnyway = editsAllowed === true && level[0] === LEVEL_NAMES.default;
  const [long, short] = editsAnyway ? (["asks before commands", "edits freely"] as const) : ([level[0], level[0]] as const);
  const tone = editsAnyway ? "runs" : level[1];
  if (tone === "danger") return part(tone, [[long, STAYS]]);
  // The level alone would say too much once something was allowed; Enter on it lists each yes. The words of the level stay longer.
  const others = level[0] === LEVEL_NAMES.default ? allowedInChat - (editsAnyway ? 1 : 0) : 0;
  // Who has not said yes to the folder is asked about more than the level says.
  if (folderTrusted === false)
    return part("warn", [
      ...(others > 0 ? [[`${long}, ${others} allowed, folder not trusted: /trust`, 10] as const, [`${long}, ${others} allowed, folder not trusted`, 20] as const] : []),
      [`${long}, folder not trusted: /trust`, 30], [`${long}, folder not trusted`, 60],
      [`${short}, untrusted`, 63],
      ["untrusted", STAYS],
    ]);
  return part(tone, [
    ...(others > 0 ? [[`${long}, ${others} allowed`, 20] as const] : []),
    [long, 60],
    [short, STAYS],
  ]);
}

/** What runs beside the answer, and what waits for the person. */
export interface RunningNow {
  /** Agents that have not ended, of every job of the chat. */
  readonly helpers: number;
  /** `2 swarms, 1 workflow, 13 agents working`: all jobs, as the rows below the message box say them. */
  readonly sum?: SumWords | undefined;
  /** When true, the right-side live panel already carries swarm identity and ended summaries. */
  readonly hasRightSide?: boolean | undefined;
  /** Background tasks, commands and connections, the oldest first. */
  readonly works: readonly { readonly label: string; readonly since: number; readonly isCommand?: true }[];
  /** What ended a moment ago. */
  readonly ended?:
    | { readonly label: string; readonly words: string; readonly tone: "danger" | "quiet" }
    | undefined;
  /** Questions that are not on the screen. */
  readonly needsYou: number;
  /** One stands on the screen and waits. */
  readonly isAsked?: boolean;
  readonly toLookAt: number;
  readonly scheduled: number;
  /** Connected tools that do not answer. */
  readonly broken: readonly string[];
}

export const NOTHING_RUNS: RunningNow = {
  helpers: 0,
  works: [],
  needsYou: 0,
  toLookAt: 0,
  scheduled: 0,
  broken: [],
};

export interface RunningSources {
  readonly tray: TrayState;
  /** Whether a background task stands on the board of a team, where its helpers are counted. */
  readonly onBoard: (task: string) => boolean;
  /** All agents of all jobs, and the same in words: the one picture of rows-below.ts. */
  readonly numbers: JobNumbers;
  readonly sum: SumWords;
  /** Whether the wide right-side live panel is showing the swarm details. */
  readonly hasRightSide?: boolean | undefined;
  /** When each team began that is still being put together: none of its agents is there yet. */
  readonly teams: readonly number[];
  /** Cards that wait and are not on the screen. */
  readonly cardsHidden: number;
  /** A card stands on the screen. */
  readonly cardShown: boolean;
  readonly scheduled: number;
  readonly broken: readonly string[];
}

/** How a row of the tray ended. Of a command that is only gone nobody knows whether it did its work: it has ended. */
function endOf({
  kind,
  label,
  status,
  noResult,
  since,
  endedAt = since,
}: TrayEntry): NonNullable<RunningNow["ended"]> {
  const how =
    status === "failed"
      ? "failed"
      : status === "stale"
        ? "stopped"
        : kind === "shell"
          ? "ended"
          : "done";
  return {
    label,
    words: noResult ?? `${how} after ${formatActivityElapsed(endedAt - since)}`,
    tone: how === "failed" ? "danger" : "quiet",
  };
}

/** Everything that runs, counted once. */
export function runningNow({
  tray,
  onBoard,
  numbers,
  sum,
  hasRightSide = false,
  teams,
  cardsHidden,
  cardShown,
  scheduled,
  broken,
}: RunningSources): RunningNow {
  const rest = tray.entries.filter(({ id }) => !onBoard(id.replace(/^task:/u, "")));
  const ended = rest
    .filter((entry) => entry.status !== "running")
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
  return {
    helpers: numbers.needsYou + numbers.working + numbers.stopping + numbers.waiting,
    ...(numbers.all === 0 ? {} : { sum }),
    ...(hasRightSide ? { hasRightSide: true } : {}),
    works: [
      ...rest
        .filter((entry) => entry.status === "running")
        .map(({ label, since, kind }) => ({ label, since, ...(kind === "shell" ? { isCommand: true as const } : {}) })),
      ...teams.map((since) => ({ label: "team", since })),
    ].sort((a, b) => a.since - b.since),
    ...(ended === undefined ? {} : { ended: endOf(ended) }),
    needsYou: Math.max(cardsHidden, Math.max(tray.attention?.needsYou ?? 0, numbers.needsYou) - (cardShown ? 1 : 0), 0),
    isAsked: cardShown,
    toLookAt: tray.attention?.readyToReview ?? 0,
    scheduled,
    broken,
  };
}

/** The longest name of something that runs. */
const LONGEST_LABEL = 28;
const oneLine = (label: string, longest = LONGEST_LABEL): string => {
  // A line with `;` or `|` in it runs in a shell of its own; the person typed only the line.
  const words = withoutPartHiddenFront(label)
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:ba|z|da)?sh -l?c /u, "");
  return cutToCells(words, longest);
};

/** What a label says in front of the name: a part of the command is hidden. */
const frontOf = (label: string): string =>
  label.slice(0, label.length - withoutPartHiddenFront(label).length);

/** `12s`, `12m`, `3h 05m`: how long something runs, as long as a person cares about. */
function runsFor(ms: number): string {
  const words = formatActivityElapsed(ms);
  return ms >= 60_000 && ms < 3_600_000 ? words.replace(/ .*$/u, "") : words;
}

export function runningParts(running: RunningNow, now: number): readonly BottomPart[] {
  const { sum, works, ended, needsYou, isAsked = false, toLookAt, scheduled } = running;
  const isOver = running.helpers === 0;
  const parts: BottomPart[] = [];
  const add = (id: string, tone: BottomTone, forms: BottomPart["forms"], bold = false): void => {
    parts.push({ id, tone, forms, bold });
  };
  // The question itself stands above, so in a very narrow window these words can go.
  if (isAsked) add("asked", "warn", [["waiting for your answer", 68], [needsYouWords(1), 69]], true);
  if (needsYou > 0) add("needs", "warn", [[isAsked ? `${needsYou} more` : needsYouWords(needsYou), STAYS]], true);
  // Each command by its name as long as there is room for it, else how many there are.
  const named = works.map(({ label, since }) => `${oneLine(label)}, ${runsFor(now - since)}`);
  // Of one alone it also says that a part of it is hidden, where there is room.
  const front = works.length === 1 && isOver ? frontOf(works[0]!.label) : "";
  const commands: BottomPart["forms"] =
    works.length === 0
      ? []
      : [
          ...(front === "" ? [] : [[`${front}${named[0]}`, 25] as const]),
          ...(works.length > 2 ? [] : [[named.join(BETWEEN), works.length === 1 ? 55 : 53] as const]),
          ...(works.length === 1 ? [] : [[`${oneLine(works[0]!.label)} and ${works.length - 1} more`, 54] as const]),
          [`${works.length} running`, STAYS],
        ];
  // What the rows below the box say, in one sentence. On wide windows with the right panel: show only the crisp active count (and drop ended clutter once all finish).
  if (sum !== undefined && sum.forms.length > 0) {
    const showEnded = !(running.hasRightSide === true && isOver);
    if (showEnded) {
      const forms =
        running.hasRightSide === true && !isOver && sum.agents !== ""
          ? [sum.agents, sum.forms.at(-1)!].filter((value, index, arr) => arr.indexOf(value) === index)
          : sum.forms;
      const last = forms.length - 1;
      add("jobs", "runs", forms.map((words, at) => [words, at === last ? STAYS : 64 + at / 10] as const), true);
      if (sum.failed !== undefined) add("failed", "danger", [[sum.failed, STAYS]]);
      if (sum.stopped !== undefined) add("stopped", "quiet", [[sum.stopped, 40]]);
    }
  }
  // While agents work the commands are only counted: each has a row of its own, or stands in the list behind the rows.
  if (works.length > 0 && !isOver)
    add("running", "strong", [
      [works.every(({ isCommand }) => isCommand === true) ? `${works.length} command${works.length === 1 ? "" : "s"}` : works.length === 1 ? named[0]! : `${works.length} more running`, 22],
    ]);
  else if (works.length > 0) add("running", "runs", commands, true);
  if (ended !== undefined)
    add("ended", ended.tone, [[`${oneLine(ended.label)} ${ended.words}`, 30]]);
  if (toLookAt > 0)
    add("look", "strong", [[`${toLookAt} result${toLookAt === 1 ? "" : "s"} to look at`, 35]]);
  if (scheduled > 0) add("scheduled", "quiet", [[`${scheduled} scheduled`, 34]]);
  return parts;
}

const needsYouWords = (many: number): string => `${many} need${many === 1 ? "s" : ""} you`;

export interface FirstRow extends LevelFacts {
  readonly running: RunningNow;
  /** `waiting for ChatGPT browser login · 0:42` */
  readonly signIn?: string | undefined;
  /** When the chat goes on by itself, while it waits for a used-up plan. */
  readonly goesOnAt?: number | undefined;
  /** How much context is left; undefined where there is no model. */
  readonly context?: BottomPart | undefined;
  readonly now: number;
}

/** What Omega may do, what runs, and how much context is left. */
export function firstBottomRow(facts: FirstRow): readonly BottomPart[] {
  const runs = runningParts(facts.running, facts.now);
  // How the level changes is said in a quiet row only: not beside what runs or waits, nor where the level itself has more to say.
  const saysKey = facts.mode !== undefined && LEVELS[facts.mode] !== undefined && runs.length === 0 && facts.signIn === undefined &&
    facts.goesOnAt === undefined && facts.temporaryPermissionMode === undefined && facts.folderTrusted !== false && facts.checkMissing !== true;
  return [
    levelPart(facts),
    ...(saysKey ? [LEVEL_KEY] : []),
    ...(facts.signIn === undefined
      ? []
      : [
          {
            id: "sign-in",
            tone: "strong",
            forms: [
              [facts.signIn, 58],
              ["sign-in waits", STAYS],
            ],
          } satisfies BottomPart,
        ]),
    ...(facts.goesOnAt === undefined
      ? []
      : [
          {
            id: "goes-on",
            tone: "strong",
            forms: [[goesOnRow(facts.goesOnAt, facts.now), STAYS]],
          } satisfies BottomPart,
        ]),
    ...runs,
    ...(facts.context === undefined ? [] : [facts.context]),
  ];
}

/** What Omega sends along by its own count may be this share of the window at most; above it the count says too little. */
const OWN_SHARE_AT_MOST = 0.15;

type ContextStatus = Pick<
  TuiStatus,
  "contextUsed" | "contextMax" | "contextSegments" | "keylessFallback"
>;

export interface ContextNow {
  /** `62% of context left`, or why there is no number: for a sentence. */
  readonly words: string;
  /** `62% left`, for the row. */
  readonly short: string;
  readonly spent: number;
  readonly max: number;
  /** The share is said: the window is known, and what is in it is counted well enough. */
  readonly counted: boolean;
}

/**
 * How much context is left, always and in these words, and no number that is made up. Until the provider has confirmed a
 * count, only what the person and Omega said is counted: Omega's own part is known too badly (it counts every tool, and most
 * are not sent), so the number would jump at the first answer. Where that part would fill much of a small window nothing can
 * be said before. Undefined before the settings are read, and without a model.
 */
export function contextNow({
  contextUsed: used,
  contextMax: max,
  contextSegments: parts,
  keylessFallback,
}: ContextStatus): ContextNow | undefined {
  if (keylessFallback === true || used === undefined || max === undefined) return undefined;
  const none = (words: string, short: string): ContextNow => ({
    words,
    short,
    spent: used,
    max,
    counted: false,
  });
  if (max <= 0 || parts?.windowKnown === false)
    return none("context size not known", "context unknown");
  const countedInFlight = parts?.request?.isCounted === true && (parts.request.tokens ?? 0) > 0;
  const estimated = parts?.estimated === true && !countedInFlight;
  if (estimated && parts.system + parts.toolSchemas + parts.pins > max * OWN_SHARE_AT_MOST)
    return none("context not counted yet", "context not counted");
  const spent = estimated ? parts.history : countedInFlight ? Math.max(used, parts!.request!.tokens) : used;
  const sign = estimated && spent > 0 ? "~" : "";
  return {
    words: `${sign}${contextLeft(spent, max)}`,
    short: `${sign}${100 - contextShare(spent, max)}% left`,
    spent,
    max,
    counted: true,
  };
}

/**
 * For what stands on the screen all the time. While nobody can say how large the window of this model is, nobody can say what
 * is left: the row says how much is used, and nothing before the first message. `/context` says why, and how to set the size.
 */
export function contextOnScreen(status: ContextStatus): ContextNow | undefined {
  const now = contextNow(status);
  const { contextMax: max = 0, contextSegments: parts, contextUsed: used = 0 } = status;
  if (now === undefined || (max > 0 && parts?.windowKnown !== false)) return now;
  // What the newest request took along: as the provider counted it, or else by its length.
  const isCounted = parts?.request?.isCounted ?? parts?.estimated !== true;
  const spent = parts?.request?.tokens ?? used;
  if (spent <= 0 || (!isCounted && parts?.history === 0)) return undefined;
  const count = `${isCounted ? "" : "~"}${shortCount(spent)}`;
  return {
    ...now,
    words: `${count} of context used`,
    short: `${count} used`,
    spent,
  };
}

/** The same for the row; `figures` with `/verbose`. */
export function contextPart(now: ContextNow, figures: boolean): BottomPart {
  const { words, short, spent, max, counted } = now;
  return {
    id: "context",
    tone: "context",
    before: APART,
    right: true,
    forms: [
      ...(figures && counted
        ? [
            [
              `${words} (${shortCount(Math.max(0, max - spent))} of ${shortCount(max)})`,
              61,
            ] as const,
          ]
        : []),
      // The bar beside it says of what. Without a number there is no bar, and then the words say it.
      ...(counted ? [] : [[words, 62] as const]),
      [short, STAYS],
    ],
  };
}

const shortCount = (tokens: number): string =>
  tokens >= 1_000_000
    ? `${(tokens / 1_000_000).toFixed(1)}M`
    : tokens >= 1_000
      ? `${Math.round(tokens / 1_000)}k`
      : `${Math.round(tokens)}`;

/**
 * One sentence at the beginning of the second row, when something waits for the person: a connected tool that does not answer, or
 * credit that is nearly gone. Who needs them stands in the first row.
 */
export function needsSentence(
  running: RunningNow,
  credit: string | undefined,
): BottomPart | undefined {
  const { broken } = running;
  const part = (forms: BottomPart["forms"], bold: boolean): BottomPart => ({
    id: "sentence",
    tone: "warn",
    bold,
    forms,
  });
  if (broken.length > 0)
    return part(
      [
        [
          broken.length === 1
            ? `${oneLine(broken[0]!)} does not answer`
            : `${broken.length} connected tools do not answer`,
          45,
        ],
      ],
      false,
    );
  return credit === undefined ? undefined : part([[credit, 57]], true);
}

/** `npm run dev · 12m`: one thing that runs, as a line of the list behind the rows. */
export function workWords(
  { label, since }: Pick<TrayEntry, "label" | "since">,
  now: number,
): string {
  return `${frontOf(label)}${oneLine(label, 60)} · ${runsFor(now - since)}`;
}

/** The level in one piece, for a line of its own. */
export function levelNow(facts: LevelFacts): string {
  return levelPart(facts).forms[0]?.[0] ?? "";
}
