import { regExpTest } from "../../own-fields.js";
import { cellWidth } from "../cell-width.js";
import type { TuiMessage } from "./types.js";

/**
 * The page that the chat is written on: one left edge for what the person, Omega and the notices say, and lines that an eye can follow,
 * also in a window of 240 columns. Code, tables and what is copied as a whole may be as wide as the window.
 */
const PAGE_COLUMNS = 100;

/**
 * For Ink's `<Transform>` round a text that wraps: where a row was exactly full, Ink puts the space between the two words at the start of
 * the next row. It belongs to nobody there, and the left edge is straight without it.
 */
export const withoutLooseSpace = (row: string, index: number): string =>
  index === 0 ? row : row.replace(/^((?:\x1b\[[\d;:]*m)*) (?=[^ ])/u, "$1");

export const pageColumns = (columns: number): number =>
  Math.max(1, Math.min(PAGE_COLUMNS, columns));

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

const unmarkedTool = <Tool extends ToolWords>(tool: Tool): Tool => ({
  ...tool,
  ...(tool.detail === undefined ? {} : { detail: withoutMark(tool.detail) }),
  ...(tool.output === undefined ? {} : { output: linesWithoutMark(tool.output) }),
  ...(tool.raw === undefined ? {} : { raw: linesWithoutMark(tool.raw) }),
  ...(tool.summary === undefined ? {} : { summary: withoutMark(tool.summary) }),
});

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
