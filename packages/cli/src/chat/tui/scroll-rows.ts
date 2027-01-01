/**
 * The rows that stand while one scrolls through the chat: at its top the person's own message to which the text below it belongs, and above the
 * message box a word when something new was said further down. At the right of the chat a thin bar shows where in the whole chat that is. Their words and their look are in this file and nowhere else. They are painted into the finished picture (use-fullscreen-transcript.ts): for a scrolled row nothing is laid
 * out or drawn again.
 */
import { bidiVisualText } from "./bidi.js";
import { cellWidth, cutToCells } from "../cell-width.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import {
  FROM_COLUMNS,
  FROM_ROWS,
  insideMargins,
  surfaceEdge,
  surfacePad,
  surfaceWidth,
} from "./page.js";
import { PERSON_MARK } from "./components/surface/marks.js";
import { rolesOf, tuiColourDepth, type TuiTheme } from "./theme.js";

/** The key that goes to the own message, as its row names it. */
export const OWN_MESSAGE_KEY = "Shift+Up";
/** Fewer rows of the chat are needed for the text itself. */
export const OWN_MESSAGE_FROM_ROWS = 5;
/** From so many rows on, an empty one may keep the second row apart from the chat. */
export const APART_FROM_ROWS = 8;
/** So long the message that one went to is lighter than the others. */
export const LANDING_MS = 250;
/** In so many steps it becomes the ordinary one again. */
export const LANDING_STEPS = 3;

/** From this height of the window on an empty row stands below the own message. */
export const AIR_BELOW_OWN_FROM = FROM_ROWS.medium;

/** The mark of the person stands so many columns before the words, as in components/surface/Row.tsx. */
const SIGN_BEFORE = 2;

const RESET = "\u001B[0m";
const BOLD = "\u001B[1m";

/** The colours that a palette of sixteen has for words (readable-palette.ts). */
const NAMED: Readonly<Record<string, number>> = {
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  redBright: 91,
  magentaBright: 95,
};

/** The code that writes in this colour, or on it. Undefined where the terminal has no such colour. */
export function inColour(colour: string | undefined, isGround: boolean): string | undefined {
  const depth = tuiColourDepth();
  const code = isGround ? 48 : 38;
  if (colour === undefined || colour === "") return undefined;
  if (depth === "ansi16" && !isGround && NAMED[colour] !== undefined)
    return `\u001B[${NAMED[colour]}m`;
  if (depth === "truecolor" && /^#[0-9a-f]{6}$/iu.test(colour))
    return `\u001B[${code};2;${[1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16)).join(";")}m`;
  // The palette is made for this terminal already (readable-palette.ts): what has no such name here cannot be drawn.
  const fixed = /^ansi256\((\d+)\)$/u.exec(colour)?.[1];
  return fixed === undefined || depth === "ansi16" ? undefined : `\u001B[${code};5;${fixed}m`;
}

/** Without such a colour under them the bold words are what tells a row from the text below it. */
const hasBand = (ground: string | undefined): boolean => inColour(ground, true) !== undefined;

interface Part {
  readonly text: string;
  readonly colour: string;
  readonly isBold?: boolean;
}

/**
 * One row exactly as wide as the window: a band from edge to edge of the page with a sign two columns before its words. Without such a colour
 * bold words are enough: reversed is only the row that Enter takes.
 */
function band(
  columns: number,
  ground: string | undefined,
  sign: Part,
  words: Part,
): string {
  const on = inColour(ground, true) ?? "";
  const write = ({ text, colour, isBold = false }: Part, fill: string): string =>
    `${RESET}${fill}${isBold ? BOLD : ""}${inColour(colour, false) ?? ""}${text}`;
  const blank = (cells: number): Part => ({ text: " ".repeat(Math.max(0, cells)), colour: "" });
  const edge = surfaceEdge(columns);
  const pad = surfacePad(columns);
  // Where no column before the words is free the sign takes two of theirs.
  const before = Math.max(pad, SIGN_BEFORE);
  const end = surfaceWidth(columns) - before - cellWidth(words.text);
  return [
    write(blank(edge), ""),
    ...[
      blank(before - SIGN_BEFORE),
      sign,
      blank(SIGN_BEFORE - cellWidth(sign.text)),
      words,
      blank(end),
    ].map((part) => write(part, on)),
    write(blank(columns - edge - surfaceWidth(columns)), ""),
  ].join("");
}

export interface OwnMessageRow {
  readonly text: string;
  readonly columns: number;
  readonly theme: TuiTheme;
  /** The mouse is reported, so a click goes there too. */
  readonly hasMouse: boolean;
  /** False while a list, a question or the search of words has the keys: then the row says nothing of a way there. */
  readonly hasKeys?: boolean;
}

/** `❯ why is the checkout so slow?`: as the message itself looks, one step lighter. It ends with "…" where the message goes on. */
export function drawOwnMessage({ text, columns, theme }: OwnMessageRow): string {
  const { youLanding, accent, bright } = rolesOf(theme);
  // This row is not drawn by Ink, which leaves such signs out of the chat: no escape sequence, and nothing that turns the direction round.
  const lines = sanitizeExternalTerminalText(text)
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "");
  const first = lines[0] ?? "";
  const words = lines.length > 1 ? `${first} \u2026` : first;
  const room = Math.max(1, insideMargins(columns) - Math.max(0, SIGN_BEFORE - surfacePad(columns)));
  return band(
    columns,
    youLanding,
    { text: PERSON_MARK, colour: accent, isBold: true },
    { text: bidiVisualText(cutToCells(words, room)), colour: bright, isBold: !hasBand(youLanding) },
  );
}

/** Where one reads: the rows of the chat above the window, in it, and all of them. */
export interface PlaceInChat {
  readonly above: number;
  readonly seen: number;
  readonly all: number;
}

/** In fewer rows than these a bar would say nothing. */
const BAR_FROM_ROWS = OWN_MESSAGE_FROM_ROWS;
/** The thumb is never smaller, or the eye would lose it in a long chat. */
const LEAST_THUMB = 2;

/**
 * The rows of the window that the thumb of the scroll bar takes, from the first to before the last one. It touches the upper end only where the
 * chat begins, and the lower one never: at the newest line there is no bar.
 */
export function thumbOf(
  { above, seen, all }: PlaceInChat,
  rows: number,
): { readonly from: number; readonly to: number } | undefined {
  if (rows < BAR_FROM_ROWS) return undefined;
  const size = Math.max(
    LEAST_THUMB,
    Math.min(rows - 2, Math.round((rows * seen) / Math.max(1, all))),
  );
  const last = rows - size - 1;
  const at = Math.round((above / Math.max(1, all - seen)) * (last + 1));
  const from = above <= 0 ? 0 : Math.max(1, Math.min(last, at));
  return { from, to: from + size };
}

/** Half a cell at the edge of the window, or beside the chat where that has room: thin, and apart from the words. */
const BAR = "\u2590";

/**
 * A painted row with its part of the scroll bar in this column, where no words stand. The terminal is told the column, so the bar is
 * straight also beside a sign that it draws wider or narrower than was counted. Where no surface can be drawn only the thumb stands there,
 * in the terminal's own colour: the faint attribute makes of it whatever the terminal likes.
 */
export function withBar(row: string, column: number, theme: TuiTheme, isThumb: boolean): string {
  const { raised, text } = rolesOf(theme);
  const track = inColour(raised, false);
  const colour = isThumb ? ((track && inColour(text, false)) ?? "") : track;
  return colour === undefined ? row : `${row}${RESET}\u001B[${column}G${colour}${BAR}${RESET}`;
}

/** The last column is free of words from this width on. */
export const hasBarColumn = (columns: number): boolean => surfacePad(columns) > 0;

/** What the keys and the mouse do now. */
export interface WaysDown {
  /** False while a question or a list has the keys. */
  readonly hasKeys: boolean;
  /** A list, a page or a question stands below the chat: only whole things stand above it. Not while words are searched in the chat. */
  readonly hasCard?: boolean;
  /** Something runs, and Esc stops it. */
  readonly escStops: boolean;
  readonly hasMouse: boolean;
}

const NEW_MESSAGE = "New message";

/**
 * Said right above the message box when Omega said something new below what one reads; a click on it goes there. In the middle, for in the column
 * of the text it would read as the last line of the answer above it.
 */
export function drawNews(columns: number, theme: TuiTheme): string {
  const width = cellWidth(NEW_MESSAGE);
  const before = surfaceEdge(columns) + Math.max(0, (surfaceWidth(columns) - width) >> 1);
  return `${RESET}${" ".repeat(before)}${BOLD}${inColour(rolesOf(theme).accent, false) ?? ""}${NEW_MESSAGE}${RESET}${" ".repeat(Math.max(0, columns - before - width))}`;
}

/** A colour between two; one of the fixed ones is only the first or the second. */
function between(from: string, to: string, part: number): string {
  const hex = /^#[0-9a-f]{6}$/iu;
  if (!hex.test(from) || !hex.test(to)) return part > 0.5 ? to : from;
  const at = (colour: string, i: number): number => Number.parseInt(colour.slice(i, i + 2), 16);
  return `#${[1, 3, 5]
    .map((i) =>
      Math.round(at(from, i) + (at(to, i) - at(from, i)) * part)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** A painted row of the message that one went to, by so much on the lighter band; an edge of half a row is drawn in the colour of the band. */
export function lighter(painted: string, theme: TuiTheme, part: number): string {
  const { youBand, youLanding } = rolesOf(theme);
  if (youBand === undefined || youLanding === undefined) return painted;
  const colour = between(youBand, youLanding, part);
  return [true, false].reduce((row, isGround) => {
    const [from, to] = [inColour(youBand, isGround), inColour(colour, isGround)];
    return from === undefined || to === undefined ? row : row.replaceAll(from, to);
  }, painted);
}
