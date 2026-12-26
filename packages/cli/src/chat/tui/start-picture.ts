import { DEFAULT_SKIN_MARK, DEFAULT_SKIN_WORDMARK, resolveSkin } from "./skin.js";
import { launchMotionOverride, type MotionLevel } from "./motion.js";
import type { StarLook, StarSize } from "./start-star.js";
import { detectColorCapability, measuredGround } from "./theme.js";
import type { ColourDepth } from "./readable-palette.js";
import { cellWidth } from "../cell-width.js";

/**
 * Which star stands beside the first words of a chat, if any. The first screen (fast-boot.tsx) and the chat that takes its place ask
 * here with the same answers, so the picture does not change between them. The first screen loads this file: nothing heavy here.
 */

/** `arrives`: the whole motion, on a person's first start and once after each update. `stands`: the star is there at once. */
export type StartShow = "arrives" | "stands";

/** The whole motion on the very first start and once after each update; at any other start the star simply stands there. */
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
/** Rows that the start needs below the star: the hint of a first start, the line, the box, and what may be done. */
const ROWS_BELOW = 8;
/** Columns between the star and the words. */
export const STAR_GAP = 3;

/**
 * Whether so many rows more have room below a star that moves. One row stays free: what is as high as the window would push its first
 * row out of it with every picture.
 */
export const hasRoomBelow = (size: StarSize, rows: number, more: number): boolean =>
  rows > STAR_ROWS[size] + ROWS_BELOW + more;

/** The large star only where something new stands beside it; under 60 columns or 21 rows, where the chat takes a row less, there is none. */
export function starSize(show: StartShow, columns: number, rows: number): StarSize | undefined {
  if (show === "arrives" && columns >= 100 && hasRoomBelow("large", rows, 0)) return "large";
  return columns >= 60 && rows >= STAR_ROWS.small + ROWS_BELOW ? "small" : undefined;
}
