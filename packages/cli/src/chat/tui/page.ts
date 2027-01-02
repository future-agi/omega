import { regExpTest } from "../../own-fields.js";
import { cellWidth } from "../cell-width.js";
import type { TuiMessage } from "./types.js";

/**
 * The page that the chat is written on: one left edge for what the person, Omega and the notices say, and lines that an eye can follow,
 * also in a window of 240 columns. This is the greatest width of everything on it, from edge to edge of a surface: cards, code, what the
 * person said, the message box, the rows below it. Words end {@link surfacePad} columns before that, on a surface and beside it. Every
 * part takes its width from here.
 */
export const PAGE_COLUMNS = 120;
/** Sentences are shorter: so many letters one reads without losing the row. */
const READ_COLUMNS = 104;
/** From this width of the window on a step has four columns, and the groups of a list stand at its left. */
const WIDE_FROM = 100;
/** One free column at each side, from 80 columns on. Nobody's name stands there: `❯` and the star stand inside the page, two columns before the words. */
const EDGE = 1;
let hasFrames = false;
/** Where no surfaces can be drawn there are frames. Whoever draws a whole screen says so before anything is laid out (use-own-ground.ts). */
export function pageHasFrames(on: boolean): void {
  hasFrames = on;
}
let hasRightSide = false;
/** True while the right-side jobs panel actually renders beside the chat on wide windows (>= 200 cols). */
export function pageHasRightSide(on: boolean): void {
  hasRightSide = on;
}
let hasWideOverlay = false;
/** True while a wide side-by-side overlay (e.g. split `/diff`) renders, allowing up to 180 centered columns. */
export function pageHasWideOverlay(on: boolean): void {
  hasWideOverlay = on;
}
/** No name hangs beside the chat at any width: a sign says who speaks. Kept for whoever still asks. */
export const namesHang = (_columns: number): boolean => false;

/** Standard max surface width on mid-wide terminals (< 180 cols), preserving original margins at 140..160 cols. */
const STANDARD_WIDE_COLUMNS = 148;
/** Broad-terminal width threshold where the centered 128-col canvas takes over. */
const BROAD_CENTER_FROM = 180;
/** Calm centered max width of the main chat canvas on broad / ultra-wide terminals (180..260+ cols). */
export const WIDE_PAGE_COLUMNS = 128;
/** Centered max width for wide split overlays (split `/diff` or chat + right-side panel duo). */
export const WIDEST_CHAT_COLUMNS = 180;
/** Free gap (3) + max right-side panel (48) + trailing empty column (1). */
const RIGHT_SIDE_BAND = 52;

/**
 * The free columns at the left and at the right of every surface.
 * On wide/ultra-wide terminals (`> 130` cols), the main chat canvas centers symmetrically at
 * {@link WIDE_PAGE_COLUMNS} (`128` cols) instead of slamming hard-left or stretching bands across 180+ cols.
 * Only when the right-side jobs panel is actually visible does the combined `(chat + panel)` duo center together.
 */
function marginsOf(columns: number): readonly [number, number] {
  if (!hasFrames && hasWideOverlay) {
    const least = columns >= 80 ? EDGE : 0;
    const width = Math.min(WIDEST_CHAT_COLUMNS, columns - 2 * least);
    const rest = Math.max(0, columns - width);
    const left = Math.floor(rest / 2);
    return [left, rest - left];
  }
  if (!hasFrames && hasRightSide && columns >= FROM_COLUMNS.rightSide) {
    const least = EDGE + 1;
    const chat = Math.min(WIDE_PAGE_COLUMNS, columns - least - RIGHT_SIDE_BAND);
    const spread = chat + RIGHT_SIDE_BAND - EDGE;
    const left = Math.max(least, Math.floor((columns - spread) / 2));
    return [left, columns - left - chat];
  }
  const least = columns >= 80 ? EDGE : 0;
  const maxWidth = hasFrames ? PAGE_COLUMNS : columns >= BROAD_CENTER_FROM ? WIDE_PAGE_COLUMNS : STANDARD_WIDE_COLUMNS;
  const width = Math.min(maxWidth, columns - 2 * least);
  const rest = columns - width;
  const centeredLeft = Math.floor(rest / 2);
  // From 200 cols on, reserve room for the 48-col right-side panel so it never overlaps the chat
  // or shifts the chat when jobs appear; for >= 232 cols (240, 260, ...) centeredLeft already fits.
  const left = !hasFrames && columns >= FROM_COLUMNS.rightSide
    ? Math.max(least, Math.min(centeredLeft, columns - RIGHT_SIDE_BAND - width))
    : centeredLeft;
  return [left, columns - left - width];
}

/** Where every surface begins: the message box, a card, code, what the person said. */
export const surfaceEdge = (columns: number): number => marginsOf(columns)[0];

/**
 * The columns between the edge of a surface and its words. The words of the page stand in the same column, so all begin at one edge. The
 * sign of the marked row stands two columns before them. The permission cards count their rows with it: another number here is another card.
 */
export const surfacePad = (columns: number): number => (columns >= 60 ? 3 : columns >= 40 ? 2 : 0);

/** The empty columns at the left of every word in the chat; a very narrow window needs them for the words. */
export const marginOf = (columns: number | undefined): number =>
  columns === undefined ? 0 : surfaceEdge(columns) + surfacePad(columns);

/** For the box round a column of words. */
export const wordMargins = (columns: number | undefined): { readonly paddingLeft: number; readonly paddingRight: number } => ({
  paddingLeft: marginOf(columns),
  paddingRight: columns === undefined ? 0 : marginsOf(columns)[1] + surfacePad(columns),
});

/** Below this height a card and the person's message have no empty rows inside. */
export const AIRY_FROM_ROWS = 30;
export const isLowWindow = (rows: number | undefined): boolean => rows !== undefined && rows < AIRY_FROM_ROWS;

/** From edge to edge of a surface in a window of so many columns. */
export const surfaceWidth = (columns: number): number => {
  if (columns === Infinity) return PAGE_COLUMNS; // the greatest width there is
  const [left, right] = marginsOf(columns);
  return Math.max(1, columns - left - right);
};

/** The columns for words: inside a surface, and on the page between its margins. */
export const insideMargins = (columns: number): number => Math.max(1, surfaceWidth(columns) - 2 * surfacePad(columns));

/** The columns an answer is laid out in, given so many: in a very wide window the page is wider than its lines may be. */
export const answerColumns = (columns: number): number => Math.min(insideMargins(Infinity), Math.max(1, Math.floor(columns)));

/** The window whose words have so many columns: for parts that stand in a column of their own, beside a picture. */
export function windowAround(words: number): number {
  for (let columns = words; columns <= words + 2 * EDGE + 2 * surfacePad(Infinity); columns += 1)
    if (insideMargins(columns) === words) return columns;
  return words;
}

/** From these columns of the window on. A part that has only a width asks here, never with a number of its own. */
export const FROM_COLUMNS = {
  /** What runs in the chat, listed beside it (right-side.ts). */
  rightSide: 200,
  largeStar: 150,
  /** Four columns of a step, groups at the left of a list. */
  wide: WIDE_FROM,
  /** The bar of context, and whole sentences in the rows that stand while one scrolls. */
  barAndSentences: 90,
  secondColumn: 80,
  /** Two bottom rows, a key in the row at the top, the result of a step beside it. */
  twoRows: 50,
  /** The name of the person before the words of the message box. */
  nameInBox: 40,
} as const;
/**
 * The column of the scroll bar, counted from 0. In a wide window it stands beside the chat, also when nothing is listed at the right: so it
 * never moves. Else it is the last column.
 */
export const barColumn = (columns: number): number =>
  columns >= FROM_COLUMNS.rightSide ? surfaceEdge(columns) + surfaceWidth(columns) + 1 : columns - 1;
/** And from these rows on. */
export const FROM_ROWS = { full: 40, airy: 30, medium: 24, twoRows: 16 } as const;

/** What a window of one size shows. */
export interface Sizes {
  /** The large star on the first screen. */
  readonly hasLargeStar: boolean;
  /** A step has four columns, the groups of a list stand at its left. */
  readonly isWide: boolean;
  /** What a thing of a list does, and what a way leads to, stands behind its name. */
  readonly hasSecondColumn: boolean;
  /** Context left has its bar. */
  readonly hasContextBar: boolean;
  readonly hasMoney: boolean;
  readonly bottomRows: 1 | 2;
  /** The way to the own message, at the right of the row at the top: `Shift+Up: go to it`, `Shift+Up`, or nothing. */
  readonly topHint: "sentence" | "key" | "none";
  /** Cards and messages have empty rows inside; half a row at their edges they have at every height. */
  readonly isAiry: boolean;
  /** For each agent of a team: what it does, and below that what it said last. */
  readonly rowsOfAgent: 1 | 2;
  /** The most rows of finished steps above the live row. */
  readonly rowsOfWork: 2 | 5 | 8 | 12;
  /** A question may show the unchanged lines around a change. They are the first that it gives up; from 40 rows on they have room as a rule. */
  readonly hasLinesAround: boolean;
  /** A list takes the place of the chat. */
  readonly listHidesChat: boolean;
}

const sizes = new Map<string, Sizes>();
/** The one table of sizes, asked with the columns and rows of the window. No part asks the window itself, and no number of these stands elsewhere. */
export function sizesOf(columns: number, rows: number): Sizes {
  const name = `${columns} ${rows}`;
  let size = sizes.get(name);
  if (size === undefined) {
    if (sizes.size > 100) sizes.clear();
    size = {
      hasLargeStar: columns >= FROM_COLUMNS.largeStar && rows >= FROM_ROWS.full,
      isWide: columns >= FROM_COLUMNS.wide,
      hasSecondColumn: columns >= FROM_COLUMNS.secondColumn,
      hasContextBar: columns >= FROM_COLUMNS.barAndSentences,
      hasMoney: columns >= FROM_COLUMNS.secondColumn,
      bottomRows: columns < FROM_COLUMNS.twoRows || rows < FROM_ROWS.twoRows ? 1 : 2,
      topHint: columns >= FROM_COLUMNS.barAndSentences ? "sentence" : columns >= FROM_COLUMNS.twoRows ? "key" : "none",
      isAiry: !isLowWindow(rows),
      rowsOfAgent: rows >= FROM_ROWS.full && columns >= FROM_COLUMNS.secondColumn ? 2 : 1,
      rowsOfWork: rows >= FROM_ROWS.full ? 12 : rows >= FROM_ROWS.medium ? 8 : rows >= FROM_ROWS.twoRows ? 5 : 2,
      hasLinesAround: !isLowWindow(rows),
      listHidesChat: rows < FROM_ROWS.twoRows,
    };
    sizes.set(name, size);
  }
  return size;
}

/** The free columns left and right of the box for the message and of the rows below it; none in a narrow window. */
export const boxMargin = (columns: number): number => (columns < 60 ? 0 : 2);

/**
 * The words in the empty message box, in one row: with every part that has room, else with the first one alone. A second row would come
 * and go with them, and the box would move while Omega works.
 */
export const placeholderIn = (words: string, columns: number): string =>
  cellWidth(words) <= columns ? words : words.split(/(?<=…) |, | · | — /u, 1)[0]!;

/**
 * A text in rows of at most `columns` cells, broken between its words; a word that is longer than a row is left to Ink. Ink puts the space
 * between two rows in front of the second one where the first was exactly full, and under a `<Transform>`, which takes it away, a colour or
 * a fill of 24 bit ends with the first row.
 */
export const inRows = (text: string, columns: number): string =>
  text.split("\n").map((line) => {
    let used = 0;
    return line.split(" ").map((word, at) => {
      const width = cellWidth(word), goesOn = at === 0 || used + 1 + width <= columns || width > columns;
      used = (goesOn && at > 0 ? used + 1 : 0) + width;
      if (used > columns) used %= columns;
      return at === 0 ? word : `${goesOn ? " " : "\n"}${word}`;
    }).join("");
  }).join("\n");

/** The colour and the fill of 24 bit that the rows before left open. Ink asks for the rows of one text one after the other. */
let openInk = "", openFill = "";

/**
 * For Ink's `<Transform>` round a text that wraps: where a row was exactly full, Ink puts the space between the two words at the start of
 * the next row. It belongs to nobody there, and the left edge is straight without it. A colour of 24 bit ends with the row it began in, so
 * the next one begins with it again: a link over three rows is blue on all of them.
 */
export const withoutLooseSpace = (row: string, index: number): string => {
  if (index === 0) openInk = openFill = "";
  const straight = index === 0 ? row : `${openInk}${openFill}${row.replace(/^((?:\x1b\[[\d;:]*m)*) (?=[^ ])/u, "$1")}`;
  for (const [code] of row.matchAll(/\x1b\[(?:[34]8[;:][\d;:]*|[34]9)m/gu)) {
    if (code.startsWith("\x1b[3")) openInk = code === "\x1b[39m" ? "" : code;
    else openFill = code === "\x1b[49m" ? "" : code;
  }
  return straight;
};

/** For sentences, in a room of so many columns. */
export const pageColumns = (columns: number): number => Math.max(1, Math.min(READ_COLUMNS, columns));

/**
 * A text of Omega, of a program or of a page as it may be drawn: without the mark that stands in front of the person's words and of the
 * line that Enter takes ("❯", choice-hint.tsx), and without the two signs that look the same. So nothing that Omega writes can look like
 * what the person said, or like a question to them, also where there is no colour. It goes from every place in the text, as a window can
 * break any line in front of it. What stands there instead does no harm when it is pasted into a shell; ">" would empty a file.
 *
 * The mark of earlier versions, "›", is a quotation mark too: it goes only where nothing but signs stands before it in its line.
 */
export const withoutMark = (text: string): string =>
  text.replace(/[❯❱❭]|^([^\p{L}\p{N}\n]*?)[›⟩](?=[\s\p{Z}\p{C}])/gmu, (_, before: string | undefined) =>
    before === undefined ? "»" : `${before.replace(/[❯❱❭]/gu, "»")}»`,
  );

/** Letters that are one cell wide in every terminal, and the marks. */
const PLAIN_LINE = /^[\x20-\x7e❯❱❭›⟩]*$/u;
/** A line of so many cells is one row in a window of 30 columns, also where it is set in by two. */
const ONE_ROW = 28;

/**
 * {@link withoutMark} for a line of code or of a program, where every letter counts: `const MARK = "❯ "` stays as it is. The mark stays
 * behind a letter or a digit of its line; before the first one it goes, whatever blanks, unseen characters and signs stand there. In a line
 * that a window can break it goes everywhere: the window can get narrower after the line was printed.
 */
export const codeWithoutMark = (line: string): string => {
  if ((regExpTest(PLAIN_LINE, line) ? line.length : 2 * cellWidth(line)) > ONE_ROW) return withoutMark(line);
  const letter = line.search(/[\p{L}\p{N}]/u);
  const from = letter < 0 ? line.length : letter;
  return line.slice(0, from).replace(/[❯❱❭›⟩]/gu, "»") + line.slice(from);
};

const linesWithoutMark = (text: string): string => text.split("\n").map(codeWithoutMark).join("\n");

/** The words of a tool that come from outside. */
interface ToolWords {
  readonly detail?: string | undefined;
  readonly output?: string | undefined;
  readonly raw?: string | undefined;
  readonly summary?: string | undefined;
}

const cleanTool = <Tool extends ToolWords>(tool: Tool): Tool => ({
  ...tool,
  ...(tool.detail === undefined ? {} : { detail: withoutMark(tool.detail) }),
  ...(tool.output === undefined ? {} : { output: linesWithoutMark(tool.output) }),
  ...(tool.raw === undefined ? {} : { raw: linesWithoutMark(tool.raw) }),
  ...(tool.summary === undefined ? {} : { summary: withoutMark(tool.summary) }),
});

/** Each step is cleaned once: it never changes, a step that went on is another one. The same step gives the same answer, so its row is not drawn anew. */
const cleaned = new WeakMap<ToolWords, ToolWords>();
const unmarkedTool = <Tool extends ToolWords>(tool: Tool): Tool => {
  const before = cleaned.get(tool) as Tool | undefined;
  if (before !== undefined) return before;
  const clean = cleanTool(tool);
  cleaned.set(tool, clean);
  cleaned.set(clean, clean);
  return clean;
};

/** {@link withoutMark} for the steps of a run. */
export const unmarkedTools = <Tool extends ToolWords>(tools: readonly Tool[]): readonly Tool[] =>
  tools.map((tool) => unmarkedTool(tool));

/** {@link withoutMark} for a whole row of the chat. What the person said stays as they typed it; the text of an answer is cleaned where it is laid out (Markdown.tsx). */
export function unmarked(message: TuiMessage): TuiMessage {
  const { id, role, text, reasoning, tool, toolGroup, compactionSummary } = message;
  if (role === "user") return message;
  return {
    ...message,
    ...(role === "assistant" ? {} : { text: /^(?:sh|cmd)-/u.test(id) ? linesWithoutMark(text) : withoutMark(text) }),
    ...(reasoning === undefined ? {} : { reasoning: withoutMark(reasoning) }),
    ...(tool === undefined ? {} : { tool: unmarkedTool(tool) }),
    ...(toolGroup === undefined ? {} : { toolGroup: unmarkedTools(toolGroup) }),
    ...(compactionSummary === undefined ? {} : { compactionSummary: { ...compactionSummary, text: withoutMark(compactionSummary.text) } }),
  };
}

/** A word, also with characters between its letters that nobody sees or hears. */
const HEARD = (word: string): string => word.split("").join("\\p{Cf}*");
const BEGINS_LIKE_A_NAME = new RegExp(
  `^([^\\p{L}\\p{N}\\n]*)(${HEARD("you")}|${HEARD("omega")})(?=[^\\p{L}\\p{N}\\n]*:)`,
  "gimu",
);

/**
 * For a chat that is read aloud, where "You:" stands before the person's words and "Omega:" before an answer: a line of the answer that
 * begins with either says whose words it is.
 */
export const heardAsAnswer = (text: string): string => text.replace(BEGINS_LIKE_A_NAME, "$1(in the answer) $2");
