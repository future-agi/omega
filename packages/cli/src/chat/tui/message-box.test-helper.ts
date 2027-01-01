/**
 * The message box as a test finds it in a frame: between two hairlines, `❯` before the first of the person's words. What it says about a key
 * stands at the right end of the last row, or in a row of its own, and is no part of the message.
 */
import { cellWidth } from "../cell-width.js";

/** One of its two hairlines; where the terminal draws them in two cells they are "-". */
const HAIRLINE = /^ *(?:─{8,}|-{8,})\s*$/u;
const NOTE = /^(?:Up: |Enter: |Ctrl\+|Esc |Cleared|The pasted text|It goes out in full|looks like a key)| · (?:Enter|Esc|Ctrl\+)/u;
const HINTS =
  /^(?:Ask anything|First connect a model: \/login|First choose a model: \/model|Finish the sign-in in the browser(?: · Esc stops)?|Your answer|Write here(?:, it goes out after this)?)/u;

const plainRows = (frame: string): readonly string[] =>
  frame.replace(/\u001b\[[0-9;]*m/gu, "").split("\n");
const lastRow = (rows: readonly string[], head: RegExp): number =>
  rows.map((row) => head.test(row)).lastIndexOf(true);

interface Box {
  /** The number of its first row of words in the frame. */
  readonly at: number;
  readonly words: readonly string[];
  readonly note: string;
}

function boxIn(frame: string): Box | undefined {
  const rows = plainRows(frame);
  const end = lastRow(rows, HAIRLINE);
  const begin = lastRow(rows.slice(0, Math.max(0, end)), HAIRLINE);
  if (begin < 0) return undefined;
  const inside = rows.slice(begin + 1, end);
  // `❯` stands two columns before the words, beside the first row of them; the messages that wait stand above it.
  const mark = inside.map((row) => /^( *)❯(?: |$)/u.exec(row)?.[1]?.length).find((at) => at !== undefined);
  if (mark === undefined) return undefined;
  const words = inside.map((row) => row.slice(mark + 2).trimEnd());
  const width = rows[end]!.trim().length;
  const pad = width >= 60 ? 3 : 2;
  return withNote(begin + 1, words, cellWidth(words.at(-1) ?? "") === width - pad - (width >= 40 ? pad : 0));
}

function withNote(at: number, words: readonly string[], reachesTheEdge: boolean): Box {
  const last = words.at(-1) ?? "";
  const beside = reachesTheEdge ? /^(.*?) {3,}(\S.*)$/u.exec(last) : null;
  if (beside !== null) return { at, words: [...words.slice(0, -1), beside[1]!], note: beside[2]! };
  return words.length > 1 && NOTE.test(last) ? { at, words: words.slice(0, -1), note: last } : { at, words, note: "" };
}

/** What a person has typed, without the caret. Empty when there is no box, or only its grey words. */
export function messageBoxText(frame: string): string {
  const rows = boxIn(frame)?.words ?? [];
  // The messages that wait stand above it.
  const waiting = rows.findIndex((row) => !/^(?:goes out next {3}|then {3}|from last time {3}|and \d+ more|\d+ messages wait, next:)/u.test(row));
  const own = waiting > 0 && rows[waiting]?.trim() === "" ? waiting + 1 : Math.max(0, waiting);
  const text = rows
    .slice(own)
    // On a surface a pasted text has blanks where its brackets are.
    .map((row) => row.replaceAll("▍", "").replace(/ (\d[\d,]* pasted (?:lines|letters)(?: #\d+)?)(?: |$)/gu, "[$1]").trimEnd())
    .join("\n")
    .trimEnd();
  return HINTS.test(text.trimStart()) ? "" : text;
}

/** The first row of the words, with the caret in it. */
export const messageBoxRow = (frame: string): string => boxIn(frame)?.words[0]?.trimEnd() ?? "";

/** The same row as it was written, with its colours. */
export const paintedBoxRow = (frame: string): string => frame.split("\n")[boxIn(frame)?.at ?? -1] ?? "";

/** The place of the first row of words among the rows of a screen; -1 without a box. */
export const messageBoxAt = (rows: readonly string[]): number => boxIn(rows.join("\n"))?.at ?? -1;

/** What the last row of the box says. */
export const messageBoxNote = (frame: string): string => boxIn(frame)?.note ?? "";

const WAITING = "(?: *(?:(?:goes out next|then|from last time) {3}.*|and \\d+ more *|\\d+ messages wait, next: .*)\\n)";
const NOTHING = " *❯ ▍? *(?:Write here(?:, it goes out after this)?)? *";
const LINE = " *(?:─{8,}|-{8,}) *";
const BOTTOM_ROWS = " *(?:asks |edits |⏵⏵ |plan mode|read only|reading your|starting)";
/** The message box while Omega works and nothing is typed, also with messages that wait in it. Not the words of an idle chat. */
export const EMPTY_WHILE_IT_WORKS = new RegExp(
  `^${LINE}\\n(?:${WAITING}+(?: *\\n)?)?${NOTHING}(?: {12,}\\S[^\\n]*)? *\\n${LINE}\\n${BOTTOM_ROWS}`,
  "mu",
);
