/** A diff as the person sees it: its files, each with its own part of the text, and the rows they take in a window. */
import { nameOnScreen } from "../terminal-text-sanitizer.js";
import {
  annotateDiffLines,
  summarizeDiff,
  type DiffFileState,
  type DiffFileSummary,
  type DiffLineKind,
} from "./markdown-format.js";
import { count, plural, wrapped } from "./step-words.js";
import type { TuiTheme } from "./theme.js";

export interface ChangedFile extends DiffFileSummary {
  /** This file's part of the diff. */
  readonly text: string;
}

export interface DiffRow {
  readonly kind: DiffLineKind;
  /** The old and the new number of the line; blank in the rows that a long line goes on in. */
  readonly numbers: string;
  readonly text: string;
}

export function changedFiles(diff: string): readonly ChangedFile[] {
  return diff
    .split(/^(?=diff --git )/mu)
    .filter((text) => text.trim() !== "")
    .map((text) => {
      const file = summarizeDiff(text).files[0] ?? nameless(text);
      const from = file.oldPath === undefined ? {} : { oldPath: readable(file.oldPath) };
      return { ...file, ...from, path: readable(file.path), text };
    });
}

/** A file without changed lines whose name git quotes: only the first row says how it is called. */
function nameless(text: string): DiffFileSummary {
  const quoted = /^diff --git .* "b\/(.+)"$/mu.exec(text)?.[1];
  const state = /^new file mode/mu.test(text)
    ? "added"
    : /^deleted file mode/mu.test(text)
      ? "deleted"
      : "edited";
  return { path: quoted ?? "a file", state, added: 0, removed: 0 };
}

/** git writes the letters of most scripts as numbers: `\340\244\256`. */
function readable(path: string): string {
  return path.replace(/(?:\\[0-3][0-7]{2})+/gu, (bytes) =>
    Buffer.from(
      bytes
        .split("\\")
        .slice(1)
        .map((byte) => Number.parseInt(byte, 8)),
    ).toString("utf8"),
  );
}

/** How many digits the largest line number of these files has. */
function digitsOf(files: readonly ChangedFile[]): number {
  let largest = 0;
  for (const { text } of files) {
    for (const [, from, , to, more] of text.matchAll(
      /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu,
    )) {
      largest = Math.max(largest, Number(from), Number(to) + Number(more ?? 1));
    }
  }
  return Math.max(2, String(largest).length);
}

/**
 * Every changed line of the files, long ones broken at the edge. With more than one file each begins with its name.
 * `withoutNumbers`: they are not those of the file as it is now, so none is said.
 */
export function diffRows(
  files: readonly ChangedFile[],
  width: number,
  withoutNumbers = false,
): readonly DiffRow[] {
  const digits = withoutNumbers ? 0 : digitsOf(files);
  const blank = withoutNumbers ? "" : " ".repeat(2 * digits + 1);
  const room = Math.max(8, width - blank.length - 3);
  const number = (n: number | undefined): string => String(n ?? "").padStart(digits);
  return files.flatMap((file) => {
    const lines = annotateDiffLines(file.text.replace(/\n+$/u, "").split("\n")).filter(
      ({ kind }) => kind !== "header" && kind !== "meta",
    );
    const rows = lines.flatMap(({ kind, text, oldNo, newNo }): DiffRow[] =>
      wrapped(text, room).map((part, index) => ({
        kind,
        numbers:
          index === 0 && kind !== "hunk" && !withoutNumbers
            ? `${number(oldNo)} ${number(newNo)}`
            : blank,
        text: part,
      })),
    );
    if (rows.length === 0) rows.push({ kind: "meta", numbers: blank, text: withoutLines(file) });
    return files.length === 1
      ? rows
      : [{ kind: "file" as const, numbers: "", text: nameOnScreen(file.path) }, ...rows];
  });
}

/** The same without the marks of a diff: the numbers say where a stretch stands, and `…` that lines lie between two of them. */
export function plainRows(rows: readonly DiffRow[]): readonly DiffRow[] {
  return rows
    .map((row) => (row.kind === "hunk" ? { ...row, text: "…" } : row))
    .filter((row, at) => at > 0 || row.kind !== "hunk");
}

function withoutLines(file: ChangedFile): string {
  if (/^(?:Binary files |GIT binary patch)/mu.test(file.text)) return "This is not a text file.";
  if (file.state === "renamed") return "Only the name is new.";
  if (file.state !== "edited") return "The file is empty.";
  const [, before, after] = /^old mode (\d+)\nnew mode (\d+)$/mu.exec(file.text) ?? [];
  if (before === "100644" && after === "100755") return "Now it can be run as a program.";
  if (before === "100755" && after === "100644") return "It can no longer be run as a program.";
  return "Nothing in the text changed.";
}

export function stateColor(theme: TuiTheme, state: DiffFileState): string {
  switch (state) {
    case "added":
      return theme.success;
    case "deleted":
      return theme.danger;
    case "renamed":
      return theme.accent;
    default:
      return theme.muted;
  }
}

/** What stays in the chat of a diff that was shown over it. */
export function changesInWords(diff: string, label: string): string {
  const { files, totalAdded, totalRemoved } = summarizeDiff(diff);
  return `${plural(files.length, "file")} changed, +${count(totalAdded)} −${count(totalRemoved)} · ${label}`;
}

/** The longest diff that stands in the chat; the chat keeps no more of a tool's output. */
const MOST_CHARS = 16_000;
/** The card's border and its first rows. */
const CARD_ROWS = 4;
/** The command above the card, and the input line below it. */
const OTHER_ROWS = 9;
/** Border, padding and indent of the card. */
export const CARD_SIDES = 6;

/** Whether the whole diff can stand in the chat, in a window of this size. */
export function fitsWindow(diff: string, columns: number, rows: number): boolean {
  if (diff.length > MOST_CHARS) return false;
  const files = changedFiles(diff);
  const names = files.length > 1 ? files.length + 1 : files.length;
  return CARD_ROWS + names + diffRows(files, columns - CARD_SIDES).length + OTHER_ROWS <= rows;
}
