import { createContext } from "react";
import { DEFAULT_SKIN_MARK, DEFAULT_SKIN_WORDMARK, resolveSkin } from "./skin.js";
import { launchMotionOverride, type MotionLevel } from "./motion.js";
import type { StarLook, StarSize } from "./start-star.js";
import { detectColorCapability, measuredGround } from "./theme.js";
import type { ColourDepth } from "./readable-palette.js";
import { isLowWindow } from "./page.js";
import { cellWidth } from "../cell-width.js";

/**
 * Which star stands beside the first words of a chat, if any. The first screen (fast-boot.tsx) and the chat that takes its place ask
 * here with the same answers, so the picture does not change between them. The first screen loads this file: nothing heavy here.
 */

/** `arrives`: a person's first start, and the first one after each update. `stands`: any other. The star moves on both. */
export type StartShow = "arrives" | "stands";

/** Whether something is new to this person at this start. */
export function showFor(startedVersion: string | undefined, version: string): StartShow {
  return startedVersion === version ? "stands" : "arrives";
}

/** How the star is drawn: in colour, or with NO_COLOR and on 16 colours as a line drawing in the terminal's own. */
export type StartLook = Omit<StarLook, "size"> | "drawing";

export interface StartLookInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly depth: ColourDepth;
  readonly skin: string | undefined;
  /** `/access on`, or `--plain`: the words alone. */
  readonly isPlain: boolean;
  readonly isTTY: boolean;
}

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value !== "" && value !== "0" && value !== "false";

/** Terminals that draw the signs of 2 x 3 points themselves. Elsewhere a font would have to have them. */
function drawsSixths(env: StartLookInput["env"]): boolean {
  const since = (major: number, minor: number): boolean => {
    const [a = 0, b = 0] = (env["TERM_PROGRAM_VERSION"] ?? "").split(".").map(Number);
    return a > major || (a === major && b >= minor);
  };
  const term = env["TERM"] ?? "";
  return (
    (env["TERM_PROGRAM"] === "iTerm.app" && since(3, 5)) ||
    env["TERM_PROGRAM"] === "ghostty" ||
    term === "xterm-ghostty" ||
    term === "xterm-kitty" ||
    env["TERM_PROGRAM"] === "WezTerm"
  );
}

/** Undefined: the words stand alone. */
export function startLook({
  env,
  depth,
  skin,
  isPlain,
  isTTY,
}: StartLookInput): StartLook | undefined {
  if (isPlain || !isTTY || isSet(env["CI"]) || env["TERM"] === "dumb") return undefined;
  if (cellWidth("▀") > 1) return undefined; // its rows would come out twice as long
  const { mark = DEFAULT_SKIN_MARK, wordmark = DEFAULT_SKIN_WORDMARK } =
    (skin === undefined ? undefined : resolveSkin(skin)) ?? {};
  if (mark !== DEFAULT_SKIN_MARK || wordmark !== DEFAULT_SKIN_WORDMARK) return undefined; // a skin with a mark of its own is no place for ours
  const locale = env["LC_ALL"] || env["LC_CTYPE"] || env["LANG"];
  if (locale !== undefined && locale !== "" && !/utf-?8/iu.test(locale)) return undefined;
  if (detectColorCapability(env as NodeJS.ProcessEnv) === "mono" || depth === "ansi16")
    return "drawing";
  const { background, colour } = measuredGround();
  const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(colour ?? "");
  return {
    isLight: background === "light",
    signs: drawsSixths(env) ? "sixths" : "quarters",
    colours: depth === "truecolor" ? "all" : "256",
    ...(rgb === null
      ? {}
      : { ground: [parseInt(rgb[1]!, 16), parseInt(rgb[2]!, 16), parseInt(rgb[3]!, 16)] as const }),
  };
}

/**
 * Terminals that show a frame only when it is whole (mode 2026). Ink writes all rows of a frame again for one that has changed: elsewhere
 * a moving picture would flicker. Inside tmux nobody knows what the outer terminal gets.
 */
function showsWholeFrames(env: StartLookInput["env"]): boolean {
  return (
    !isSet(env["TMUX"]) &&
    !isSet(env["STY"]) &&
    (drawsSixths(env) || env["TERM_PROGRAM"] === "vscode" || isSet(env["WT_SESSION"]))
  );
}

/** The motion only where it can run evenly: not over a connection to another computer, and not against the person's wish. */
export function startMoves(
  env: StartLookInput["env"],
  level: MotionLevel,
  isTTY: boolean,
): boolean {
  return (
    (launchMotionOverride(env, isTTY) ?? level) === "full" &&
    showsWholeFrames(env) &&
    !isSet(env["SSH_CONNECTION"]) &&
    !isSet(env["SSH_TTY"])
  );
}

const STAR_ROWS: Readonly<Record<StarSize, number>> = { large: 21, small: 13 };
/** Rows that the start needs below the star: an empty one, the line over the box, the box between its hairlines, and what may be done. */
const ROWS_BELOW = 8;
/** Rows that a menu over the message box needs: only with so much room below it the star stays there until the first message. */
export const ROWS_OF_A_MENU = 12;
/** Columns between the star and the words. */
export const STAR_GAP = 3;

/**
 * Whether so many rows more have room below a star that moves. One row stays free: what is as high as the window would push its first
 * row out of it with every picture.
 */
export const hasRoomBelow = (size: StarSize, rows: number, more: number): boolean =>
  rows > STAR_ROWS[size] + ROWS_BELOW + more;

/** A window with room for the whole start: the large star, the facts and the last chats beside it, and a question below them. */
export const hasStartPage = (columns: number, rows: number): boolean =>
  columns >= 150 && rows >= 40;

/** Rows that a question or a list needs below the star, so that both stay. */
const ROWS_OF_A_CARD = 18;
/** And the longest list of commands with the box and the row below it. */
const ROWS_OF_THE_LONGEST_LIST = ROWS_OF_A_CARD + 1;

/**
 * So many rows stay empty above the start in the full-screen chat: the star hangs in the middle of what is free above the message box, a
 * little higher where the list of commands would need the rows. It comes from the window alone, so the first screen, the question about the folder,
 * the list of models and the chat all have the start in the same place.
 */
export function rowsAboveStart(size: StarSize | undefined, _columns: number, rows: number): number {
  const least = isLowWindow(rows) ? 0 : 1; // as every chat
  if (size === undefined) return least;
  const free = rows - STAR_ROWS[size];
  return Math.max(rows < 24 ? 0 : 1, Math.min((free - ROWS_BELOW) >> 1, free - ROWS_OF_THE_LONGEST_LIST));
}

/** Rows for the start in the full-screen chat, down to what stands over the message box. */
export const rowsOfStart = (size: StarSize | undefined, columns: number, rows: number): number =>
  rows - rowsAboveStart(size, columns, rows) - ROWS_BELOW;

/** So many rows the list of commands gives away, so that the whole star stays above it. */
export const RowsForStar = createContext(0);
export const rowsForStar = (rows: number): number => Math.min(2, Math.max(0, 52 - rows));

/** Whether a question or a list has room below the star, so that both stay. */
export const cardFitsBelow = (size: StarSize, columns: number, rows: number): boolean =>
  rows - rowsAboveStart(size, columns, rows) - STAR_ROWS[size] >= ROWS_OF_A_CARD;

/** Rows that stay free round the large star, or it would look pressed into the window. */
const AIR_ROUND_THE_LARGE = 4;

/** The large star wherever the window has room for it and for the words beside it, else the small one; under 60 columns or 21 rows none. */
export function starSize(columns: number, rows: number): StarSize | undefined {
  if (columns >= 100 && hasRoomBelow("large", rows, AIR_ROUND_THE_LARGE)) return "large";
  return columns >= 60 && rows >= STAR_ROWS.small + ROWS_BELOW ? "small" : undefined;
}
