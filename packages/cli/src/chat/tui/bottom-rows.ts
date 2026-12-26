/**
 * The two rows at the bottom of the chat: what Omega may do, what runs and how much context is left; below it where the chat
 * works, the model and the money. No commands stand in them, and one key only: how the list behind them opens, until the
 * person knows it. This file finds the words and what gives way in a narrow window; StatusBar.tsx draws them, on the first
 * screen and in the chat.
 *
 *   asks first · npm run dev, 12m · 62% context left · Down: more
 *   shop, main · Opus 5.6 · $1.84
 */
import { LEVEL_NAMES } from "../plain-mode-words.js";
import { cellWidth, cutToCells } from "../cell-width.js";
import { formatActivityElapsed } from "./live-activity.js";
import { contextLeft, contextShare } from "../context-left.js";
import type { TrayEntry, TrayState } from "./background-tray.js";
import type { TuiStatus } from "./types.js";

/**
 * How strong a part is. Most of the rows is quiet. `strong` is said in the strength of the chat itself, `warn` when Omega needs
 * the person, `danger` for what failed; `context` gets its colour from how much is left.
 */
export type BottomTone = "strong" | "quiet" | "warn" | "danger" | "context";

export interface BottomPart {
  readonly id: string;
  readonly tone: BottomTone;
  readonly bold?: boolean;
  /** What stands between it and the part before it, in place of the dot. */
  readonly before?: string;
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

/** Below this height of the window the two rows are one: the rest of the screen needs the row more. */
export const TWO_ROWS_FROM = 22;

export interface FittedPart {
  readonly id: string;
  readonly tone: BottomTone;
  readonly bold: boolean;
  /** What stands before it; empty for the first one. */
  readonly before: string;
  readonly text: string;
}

/** What of the parts stands in a row of this many columns, in their order. */
export function fitBottomRow(parts: readonly BottomPart[], columns: number): readonly FittedPart[] {
  const at = parts.map(() => 0);
  const text = (index: number): string | undefined => parts[index]!.forms[at[index]!]?.[0];
  const width = (): number =>
    parts.reduce((sum, part, index) => {
      const words = text(index);
      return words === undefined
        ? sum
        : sum + (sum === 0 ? 0 : cellWidth(part.before ?? BETWEEN)) + cellWidth(words);
    }, 0);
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
  const shown = parts.flatMap(({ id, tone, bold, before }, index) => {
    const words = text(index);
    return words === undefined
      ? []
      : [{ id, tone, bold: bold === true, before: before ?? BETWEEN, text: words }];
  });
  return shown.map((part, index) => (index === 0 ? { ...part, before: "" } : part));
}

/** A permission level in plain words: with room, and in a narrow window. */
const LEVELS: Readonly<Record<string, readonly [long: string, short: string, tone: BottomTone]>> = {
  default: [LEVEL_NAMES.default, LEVEL_NAMES.default, "strong"],
  "on-request": [LEVEL_NAMES.default, LEVEL_NAMES.default, "strong"],
  "auto-edit": [LEVEL_NAMES["auto-edit"], "edits freely", "strong"],
  plan: [LEVEL_NAMES.plan, LEVEL_NAMES.plan, "strong"],
  "read-only": ["read only", "read only", "strong"],
  "full-access": [LEVEL_NAMES["full-access"], LEVEL_NAMES["full-access"], "warn"],
};

/** The words of a level, for a sentence. */
export function levelWords(mode: string): string {
  return LEVELS[mode]?.[0] ?? mode;
}

/** Said when the level was changed. The highest one names what goes without a question: a file can be gone by it. */
export const levelChanged = (mode: string): string =>
  `Omega now ${levelWords(mode)}${mode === "full-access" ? ": it changes files and runs nearly every command without a question. Files can be lost that way" : ""}.`;

/** `ended`: the chat could not start. Otherwise what a start that takes long waits for. */
export type StartState = "ended" | { readonly waitsFor: string } | LongLoad;

/** The chat's code has been loading for so many seconds. */
export interface LongLoad {
  readonly loadsFor: number;
  /** The first start of a newly installed version on Windows, whose virus scanner looks at each new file once. */
  readonly checksNewFiles: boolean;
}

/** Without `checksNewFiles` it is said only when the loading takes this long. */
const LONG_FROM_S = 3;
/** How long the look at the new files takes at most, as far as it was seen. */
const CHECK_AT_MOST_S = 30;

/** Why the first screen stands there and nothing happens; undefined as long as that is no question. */
export function longLoadWords({ loadsFor, checksNewFiles }: LongLoad): string | undefined {
  if (!checksNewFiles) return loadsFor < LONG_FROM_S ? undefined : `still loading, ${loadsFor} s`;
  const time = loadsFor === 0 ? `up to ${CHECK_AT_MOST_S} s` : loadsFor > CHECK_AT_MOST_S ? `${loadsFor} s` : `${loadsFor} s of up to ${CHECK_AT_MOST_S}`;
  return `First start: Windows checks the new files, ${time}`;
}

/** The same for the row under the box: in a narrow window the reason and the seconds stay longer than the rest. */
function longLoadForms(load: LongLoad): BottomPart["forms"] {
  const words = longLoadWords(load), seconds = load.loadsFor === 0 ? "" : `, ${load.loadsFor} s`;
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
    bold: tone === "warn",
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
    return part("warn", [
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
              ["not started, / and Enter choose a model", 60],
              ["not started", STAYS],
            ]
          : "loadsFor" in start
          ? longLoadForms(start)
          : [
              [`still starting, waits for ${start.waitsFor}`, 60],
              ["still starting", STAYS],
            ],
    );
  const level = LEVELS[mode] ?? ([mode, mode, "strong"] as const);
  const editsAnyway = editsAllowed === true && level[0] === "asks first";
  const [long, short, tone] = editsAnyway
    ? (["asks before commands", "edits freely", "strong"] as const)
    : level;
  if (tone === "warn") return part(tone, [[long, STAYS]]);
  // The level alone would say too much once something was allowed; Enter on it lists each yes. The words of the level stay longer.
  const others = level[0] === "asks first" ? allowedInChat - (editsAnyway ? 1 : 0) : 0;
  // Who has not said yes to the folder is asked about more than the level says.
  if (folderTrusted === false)
    return part("warn", [
      ...(others > 0 ? [[`${long}, ${others} allowed, folder not trusted`, 20] as const] : []),
      [`${long}, folder not trusted`, 60],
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
  /** Helpers that work, of every team of the chat. */
  readonly helpers: number;
  /** The name of the one, when it is only one. */
  readonly helper?: string | undefined;
  /** Background tasks, commands and connections, the oldest first. */
  readonly works: readonly { readonly label: string; readonly since: number }[];
  /** What ended a moment ago. */
  readonly ended?:
    | { readonly label: string; readonly words: string; readonly tone: "danger" | "quiet" }
    | undefined;
  /** Questions that are not on the screen. */
  readonly needsYou: number;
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
  readonly helpers: number;
  readonly helper?: string | undefined;
  /** When each team began of which no helper works at the moment. */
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
  helpers,
  helper,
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
    helpers,
    helper,
    works: [
      ...rest
        .filter((entry) => entry.status === "running")
        .map(({ label, since }) => ({ label, since })),
      ...teams.map((since) => ({ label: "team", since })),
    ].sort((a, b) => a.since - b.since),
    ...(ended === undefined ? {} : { ended: endOf(ended) }),
    needsYou: Math.max(cardsHidden, (tray.attention?.needsYou ?? 0) - (cardShown ? 1 : 0), 0),
    toLookAt: tray.attention?.readyToReview ?? 0,
    scheduled,
    broken,
  };
}

/** The longest name of something that runs. */
const LONGEST_LABEL = 28;
const oneLine = (label: string, longest = LONGEST_LABEL): string => {
  // A line with `;` or `|` in it runs in a shell of its own; the person typed only the line.
  const words = label
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:ba|z|da)?sh -l?c /u, "");
  return cutToCells(words, longest);
};

/** `12s`, `12m`, `3h 05m`: how long something runs, as long as a person cares about. */
function runsFor(ms: number): string {
  const words = formatActivityElapsed(ms);
  return ms >= 60_000 && ms < 3_600_000 ? words.replace(/ .*$/u, "") : words;
}

export function runningParts(running: RunningNow, now: number): readonly BottomPart[] {
  const { helpers, helper, works, ended, needsYou, toLookAt, scheduled } = running;
  const parts: BottomPart[] = [];
  const add = (id: string, tone: BottomTone, forms: BottomPart["forms"], bold = false): void => {
    parts.push({ id, tone, forms, bold });
  };
  if (needsYou > 0) add("needs", "warn", [[needsYouWords(needsYou), STAYS]], true);
  const total = helpers + works.length;
  // One thing by its name, more of them as a number.
  const one = total !== 1 ? undefined : works[0];
  const name =
    one !== undefined
      ? `${oneLine(one.label)}, ${runsFor(now - one.since)}`
      : total === 1 && helper !== undefined && /^\p{L}+$/u.test(helper)
        ? `${helper} works`
        : undefined;
  if (total > 0)
    add("running", "strong", [
      ...(name === undefined ? [] : [[name, 55] as const]),
      [`${total} running`, STAYS],
    ]);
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
  /** How much context is left; undefined where there is no model. */
  readonly context?: BottomPart | undefined;
  readonly now: number;
}

/** What Omega may do, what runs, and how much context is left. */
export function firstBottomRow(facts: FirstRow): readonly BottomPart[] {
  return [
    levelPart(facts),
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
    ...runningParts(facts.running, facts.now),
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
  /** `62% context left`, or why there is no number. */
  readonly words: string;
  /** The same with fewer words, for a row that has no room for all of them. */
  readonly brief?: string;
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
  const estimated = parts?.estimated === true;
  if (estimated && parts.system + parts.toolSchemas + parts.pins > max * OWN_SHARE_AT_MOST)
    return none("context not counted yet", "context not counted");
  const spent = estimated ? parts.history : used;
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
    words: `${count} tokens of context used`,
    brief: `${count} context used`,
    short: `${count} used`,
    spent,
  };
}

/** The same for the row; `figures` with `/verbose`. */
export function contextPart(now: ContextNow, figures: boolean): BottomPart {
  const { words, brief, short, spent, max, counted } = now;
  return {
    id: "context",
    tone: "context",
    forms: [
      ...(figures && counted
        ? [
            [
              `${words} (${shortCount(Math.max(0, max - spent))} of ${shortCount(max)})`,
              61,
            ] as const,
          ]
        : []),
      // Its longer words go before everything else in the row, `Down: more` too.
      ...(brief === undefined ? [[words, 62] as const] : [[words, -1] as const, [brief, 62] as const]),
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
 * One sentence at the beginning of the second row, when something waits for the person: a question they do not see, a
 * connected tool that does not answer, or credit that is nearly gone.
 */
export function needsSentence(
  running: RunningNow,
  credit: string | undefined,
): BottomPart | undefined {
  const { needsYou, broken } = running;
  const part = (forms: BottomPart["forms"], bold: boolean): BottomPart => ({
    id: "sentence",
    tone: "warn",
    bold,
    forms,
  });
  if (needsYou > 0)
    return part(
      [
        [
          `${needsYou === 1 ? "1 question waits" : `${needsYou} questions wait`} for your answer`,
          70,
        ],
        [needsYouWords(needsYou), 72],
      ],
      true,
    );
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
  return `${oneLine(label, 60)} · ${runsFor(now - since)}`;
}

/** The level in one piece, for a line of its own. */
export function levelNow(facts: LevelFacts): string {
  return levelPart(facts).forms[0]?.[0] ?? "";
}
