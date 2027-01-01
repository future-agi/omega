/** A diff as the person sees it: its files, each with its own part of the text, and the rows they take in a window. */
import { nameOnScreen, sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { changedWords, spanInPiece, type Span } from "./components/changed-words.js";
import {
  annotateDiffLines,
  summarizeDiff,
  type DiffFileState,
  type DiffFileSummary,
  type DiffLineKind,
} from "./markdown-format.js";
import { cells, countsInWords, plural } from "./step-words.js";
import {
  highlightLines,
  languageOfFile,
  type SyntaxLine,
  type SyntaxToken,
} from "./syntax-highlight.js";
import type { TuiTheme } from "./theme.js";

/** Minimum terminal columns for automatic side-by-side split diff layout. */
export const MIN_SPLIT_DIFF_WIDTH = 100;

/** Upper bounds for hunk-level syntax highlighting so huge diffs never stall the event loop. */
export const DIFF_HIGHLIGHT_MAX_BYTES = 64 * 1024;
export const DIFF_HIGHLIGHT_MAX_LINES = 1_000;

export interface ChangedFile extends DiffFileSummary {
  /** This file's part of the diff. */
  readonly text: string;
}

export interface DiffRow {
  readonly kind: DiffLineKind;
  /** The number of the line: in the new file, or in the old one for a line that goes. Blank where a long line goes on. */
  readonly numbers: string;
  readonly text: string;
  /** The rest of a long line. */
  readonly goesOn?: true;
  /** The file is new, or it is gone. */
  readonly isWholeFile?: true;
  /** 0-based hunk index for hunk-to-hunk navigation (`[` / `]`). */
  readonly hunkIndex?: number;
  /** Pre-computed hunk-level syntax tokens for the code content of this row (without its diff sign). */
  readonly tokens?: SyntaxLine;
}

/** One side (left = old, right = new) of a side-by-side split diff row. */
export interface SplitDiffCell {
  readonly kind: DiffLineKind;
  /** Right-aligned line number, or blank on continuation/empty rows. */
  readonly lineNumber: string;
  /** Code text WITHOUT the leading `+`/`-`/` ` diff sign. */
  readonly text: string;
  /** Continuation piece of a wrapped logical line. */
  readonly goesOn?: true;
  /** The file is added or deleted as a whole. */
  readonly isWholeFile?: true;
  /** Hunk-level syntax tokens sliced to this wrapped piece. */
  readonly tokens?: SyntaxLine;
  /** Intra-line word-diff span within `text` (without diff sign). */
  readonly changed?: Span;
}

/** One visual row in side-by-side split diff mode. */
export interface SplitDiffRow {
  readonly kind: "hunk" | "pair" | "meta" | "file";
  /** 0-based hunk index (`-1` for file/meta rows outside any hunk). */
  readonly hunkIndex: number;
  /** Text for `hunk`, `meta`, or `file` banner rows. */
  readonly headerText?: string;
  readonly left?: SplitDiffCell;
  readonly right?: SplitDiffCell;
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

/** Every line of such a file comes or goes. */
export const isWholeFile = (state: DiffFileState | undefined): boolean =>
  state === "added" || state === "deleted";

/** Single-letter git status badge (`M`/`A`/`D`/`R`) for file trees. */
export function statusLetter(state: DiffFileState): "M" | "A" | "D" | "R" {
  switch (state) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "M";
  }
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

/** Indivisible tokens for code wrapping: identifiers stay whole; whitespace and punctuation are wrap points. */
const WRAP_TOKENS = /[\p{L}\p{N}_$]+|\s+|[^]/gu;

/**
 * Losslessly wrap one line of code on word/punctuation boundaries — never mid-identifier unless a
 * single identifier token itself exceeds the column width. Every returned piece fits within its
 * width budget and `pieces.join("")` equals the sanitized, tab-expanded input.
 */
export function wrapCodeLine(
  raw: string,
  firstWidth: number,
  continuationWidth = firstWidth,
): readonly string[] {
  const line = sanitizeExternalTerminalText(raw).replaceAll("\t", "  ");
  const firstCap = Math.max(1, Math.floor(firstWidth));
  const contCap = Math.max(1, Math.floor(continuationWidth));
  if (line.length === 0 || (line.length <= firstCap && cells(line) <= firstCap)) return [line];

  const tokens = line.match(WRAP_TOKENS) ?? [line];
  const out: string[] = [];
  let part = "";
  let used = 0;
  let cap = firstCap;

  const flush = (): void => {
    out.push(part);
    part = "";
    used = 0;
    cap = contCap;
  };

  for (const token of tokens) {
    const wide = cells(token);
    if (used + wide <= cap) {
      part += token;
      used += wide;
      continue;
    }
    // Fits whole on a fresh line: wrap cleanly BEFORE this identifier/token rather than splitting it.
    if (wide <= contCap && used > 0) {
      flush();
      part = token;
      used = wide;
      continue;
    }
    // Single token wider than the column width (e.g. a 100-char hash or string): break by character.
    for (const ch of token) {
      const chWide = cells(ch);
      if (used > 0 && used + chWide > cap) flush();
      part += ch;
      used += chWide;
    }
  }
  out.push(part);
  return out;
}

/**
 * Slice a logical line's {@link SyntaxLine} tokens to the character range `[start, start + length)`.
 * Preserves token kinds across wrapped line pieces with lossless text reconstruction.
 */
export function sliceSyntaxLine(
  tokens: SyntaxLine | undefined,
  start: number,
  length: number,
): SyntaxLine | undefined {
  if (tokens === undefined) return undefined;
  const end = start + length;
  const sliced: SyntaxToken[] = [];
  let cursor = 0;
  for (const token of tokens) {
    const tokStart = cursor;
    const tokEnd = cursor + token.text.length;
    cursor = tokEnd;
    if (tokEnd <= start) continue;
    if (tokStart >= end) break;
    const from = Math.max(0, start - tokStart);
    const to = Math.min(token.text.length, end - tokStart);
    if (to > from) {
      sliced.push({ text: token.text.slice(from, to), kind: token.kind });
    }
  }
  return sliced;
}

interface IndexedDiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
  readonly code: string;
  readonly sign: string;
  readonly oldNo?: number;
  readonly newNo?: number;
  readonly hunkIndex: number;
  readonly tokens?: SyntaxLine;
}

/**
 * Annotate a file's diff lines with 0-based `hunkIndex` and run hunk-level syntax highlighting once
 * per hunk (dual-stream: old-side `context+del` and new-side `context+add`) so multi-line block
 * comments and template literals retain accurate lexer state across diff lines. Bounded to
 * {@link DIFF_HIGHLIGHT_MAX_BYTES} / {@link DIFF_HIGHLIGHT_MAX_LINES}.
 */
function prepareFileLines(file: ChangedFile): readonly IndexedDiffLine[] {
  const annotated = annotateDiffLines(file.text.replace(/\n+$/u, "").split("\n")).filter(
    ({ kind }) => kind !== "header" && kind !== "meta",
  );
  let currentHunk = -1;
  const items: {
    kind: DiffLineKind;
    text: string;
    code: string;
    sign: string;
    oldNo?: number;
    newNo?: number;
    hunkIndex: number;
    tokens?: SyntaxLine;
  }[] = [];

  let totalBytes = 0;
  let totalCodeLines = 0;

  for (const entry of annotated) {
    if (entry.kind === "hunk") currentHunk += 1;
    const hasSign = entry.kind === "add" || entry.kind === "del" || entry.kind === "context";
    const sign = hasSign ? entry.text.slice(0, 1) : "";
    const rawCode = hasSign ? entry.text.slice(1) : entry.text;
    const code = sanitizeExternalTerminalText(rawCode).replaceAll("\t", "  ");
    if (hasSign) {
      totalBytes += code.length + 1;
      totalCodeLines += 1;
    }
    items.push({
      kind: entry.kind,
      text: entry.text,
      code,
      sign,
      ...(entry.oldNo !== undefined ? { oldNo: entry.oldNo } : {}),
      ...(entry.newNo !== undefined ? { newNo: entry.newNo } : {}),
      hunkIndex: Math.max(0, currentHunk),
    });
  }

  const language = languageOfFile(file.path);
  if (
    language === undefined ||
    totalCodeLines === 0 ||
    totalCodeLines > DIFF_HIGHLIGHT_MAX_LINES ||
    totalBytes > DIFF_HIGHLIGHT_MAX_BYTES
  ) {
    return items;
  }

  // Group indices by hunk and highlight old-side (context + del) and new-side (context + add) once per hunk.
  let pos = 0;
  while (pos < items.length) {
    const hunkId = items[pos]!.hunkIndex;
    const hunkStart = pos;
    while (pos < items.length && items[pos]!.hunkIndex === hunkId) pos += 1;

    const oldIndices: number[] = [];
    const oldCodes: string[] = [];
    const newIndices: number[] = [];
    const newCodes: string[] = [];

    for (let idx = hunkStart; idx < pos; idx += 1) {
      const item = items[idx]!;
      if (item.kind === "del") {
        oldIndices.push(idx);
        oldCodes.push(item.code);
      } else if (item.kind === "add") {
        newIndices.push(idx);
        newCodes.push(item.code);
      } else if (item.kind === "context") {
        oldIndices.push(idx);
        oldCodes.push(item.code);
        newIndices.push(idx);
        newCodes.push(item.code);
      }
    }

    if (oldCodes.length > 0) {
      const oldHighlighted = highlightLines(oldCodes, language);
      for (let i = 0; i < oldIndices.length; i += 1) {
        const item = items[oldIndices[i]!]!;
        const lineTokens = oldHighlighted[i];
        if (item.kind === "del" && lineTokens !== undefined) {
          item.tokens = lineTokens;
        }
      }
    }
    if (newCodes.length > 0) {
      const newHighlighted = highlightLines(newCodes, language);
      for (let i = 0; i < newIndices.length; i += 1) {
        const item = items[newIndices[i]!]!;
        const lineTokens = newHighlighted[i];
        if ((item.kind === "add" || item.kind === "context") && lineTokens !== undefined) {
          item.tokens = lineTokens;
        }
      }
    }
  }

  return items;
}

/**
 * Every changed line of the files, long ones broken cleanly on word/punctuation boundaries.
 * With more than one file each begins with its name.
 * `withoutNumbers`: they are not those of the file as it is now, so none is said.
 */
export function diffRows(
  files: readonly ChangedFile[],
  width: number,
  withoutNumbers = false,
): readonly DiffRow[] {
  const digits = withoutNumbers ? 0 : digitsOf(files);
  const blank = " ".repeat(digits);
  // Behind the number stands an empty cell, and the rest of a long line stands one cell further in, under its text.
  const room = Math.max(8, width - digits - 2);
  const number = (n: number | undefined): string => String(n ?? "").padStart(digits);
  return files.flatMap((file) => {
    const lines = prepareFileLines(file);
    const whole = isWholeFile(file.state) ? { isWholeFile: true as const } : {};
    const rows = lines.flatMap(({ kind, text, code, sign, oldNo, newNo, hunkIndex, tokens }): DiffRow[] => {
      if (kind === "hunk") {
        return wrapCodeLine(text, room).map((part, index) =>
          index === 0
            ? { kind, numbers: withoutNumbers ? "" : blank, text: part, hunkIndex, ...whole }
            : { kind, numbers: blank, text: ` ${part}`, goesOn: true, hunkIndex, ...whole },
        );
      }
      const codeRoom = Math.max(1, room - sign.length);
      const pieces = wrapCodeLine(code, codeRoom, codeRoom);
      let offset = 0;
      return pieces.map((part, index) => {
        const pieceTokens = sliceSyntaxLine(tokens, offset, part.length);
        offset += part.length;
        return index === 0
          ? {
              kind,
              numbers: withoutNumbers ? "" : number(newNo ?? oldNo),
              text: `${sign}${part}`,
              hunkIndex,
              ...(pieceTokens !== undefined ? { tokens: pieceTokens } : {}),
              ...whole,
            }
          : {
              kind,
              numbers: blank,
              text: ` ${part}`,
              goesOn: true,
              hunkIndex,
              ...(pieceTokens !== undefined ? { tokens: pieceTokens } : {}),
              ...whole,
            };
      });
    });
    if (rows.length === 0) rows.push({ kind: "meta", numbers: blank, text: withoutLines(file) });
    return files.length === 1
      ? rows
      : [{ kind: "file" as const, numbers: "", text: nameOnScreen(file.path) }, ...rows];
  });
}

/**
 * Side-by-side split diff rows with paired deletions/additions, intra-line word-diff spans,
 * hunk-level syntax highlighting, and word-boundary code wrapping (never mid-identifier).
 */
export function splitDiffRows(
  files: readonly ChangedFile[],
  paneWidth: number,
  options: { readonly withoutNumbers?: boolean; readonly plain?: boolean } = {},
): readonly SplitDiffRow[] {
  const withoutNumbers = options.withoutNumbers === true;
  const plain = options.plain === true;
  const digits = withoutNumbers ? 0 : digitsOf(files);
  const blank = " ".repeat(digits);
  const number = (n: number | undefined): string =>
    withoutNumbers ? "" : String(n ?? "").padStart(digits);
  // Each pane displays: [lineNumber + " "] + [sign ("+"|"-"|" ")] + code
  const gutterCells = (withoutNumbers ? 0 : digits + 1) + 1;
  const codeWidth = Math.max(8, Math.floor(paneWidth) - gutterCells);

  const buildCellPieces = (
    item: IndexedDiffLine,
    whole: { readonly isWholeFile?: true },
    lineNo: number | undefined,
    changedSpan: Span | undefined,
  ): readonly SplitDiffCell[] => {
    const pieces = wrapCodeLine(item.code, codeWidth);
    let offset = 0;
    return pieces.map((part, index) => {
      const pieceTokens = sliceSyntaxLine(item.tokens, offset, part.length);
      const pieceChanged = spanInPiece(changedSpan, offset, part.length);
      offset += part.length;
      return {
        kind: item.kind,
        lineNumber: index === 0 ? number(lineNo) : blank,
        text: part,
        ...(index > 0 ? { goesOn: true as const } : {}),
        ...(pieceTokens !== undefined ? { tokens: pieceTokens } : {}),
        ...(pieceChanged !== undefined ? { changed: pieceChanged } : {}),
        ...whole,
      };
    });
  };

  return files.flatMap((file) => {
    const lines = prepareFileLines(file);
    const whole = isWholeFile(file.state) ? { isWholeFile: true as const } : {};
    const out: SplitDiffRow[] = [];

    if (files.length > 1) {
      out.push({ kind: "file", hunkIndex: -1, headerText: nameOnScreen(file.path) });
    }
    if (lines.length === 0) {
      out.push({ kind: "meta", hunkIndex: -1, headerText: withoutLines(file) });
      return out;
    }

    let i = 0;
    let seenFirstHunk = false;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.kind === "hunk") {
        if (!plain || seenFirstHunk) {
          out.push({
            kind: "hunk",
            hunkIndex: cur.hunkIndex,
            headerText: plain ? "⋯" : cur.text,
          });
        }
        seenFirstHunk = true;
        i += 1;
        continue;
      }

      if (cur.kind === "context") {
        const leftPieces = buildCellPieces(cur, whole, cur.oldNo, undefined);
        const rightPieces = buildCellPieces(cur, whole, cur.newNo, undefined);
        const count = Math.max(leftPieces.length, rightPieces.length);
        for (let p = 0; p < count; p += 1) {
          out.push({
            kind: "pair",
            hunkIndex: cur.hunkIndex,
            ...(leftPieces[p] !== undefined ? { left: leftPieces[p] } : {}),
            ...(rightPieces[p] !== undefined ? { right: rightPieces[p] } : {}),
          });
        }
        i += 1;
        continue;
      }

      if (cur.kind === "del" || cur.kind === "add") {
        const hunkIndex = cur.hunkIndex;
        const dels: IndexedDiffLine[] = [];
        const adds: IndexedDiffLine[] = [];
        while (i < lines.length && lines[i]!.kind === "del") {
          dels.push(lines[i]!);
          i += 1;
        }
        while (i < lines.length && lines[i]!.kind === "add") {
          adds.push(lines[i]!);
          i += 1;
        }
        // Compute intra-line changed-word spans across this contiguous del/add block.
        const combinedForWords = [
          ...dels.map((d) => `-${d.code}`),
          ...adds.map((a) => `+${a.code}`),
        ];
        const rawSpans = whole.isWholeFile === true ? [] : changedWords(combinedForWords);
        const stripSignSpan = (span: Span | undefined): Span | undefined =>
          span === undefined ? undefined : [Math.max(0, span[0] - 1), Math.max(0, span[1] - 1)];

        const pairCount = Math.max(dels.length, adds.length);
        for (let k = 0; k < pairCount; k += 1) {
          const delItem = dels[k];
          const addItem = adds[k];
          const leftPieces =
            delItem === undefined
              ? []
              : buildCellPieces(delItem, whole, delItem.oldNo, stripSignSpan(rawSpans[k]));
          const rightPieces =
            addItem === undefined
              ? []
              : buildCellPieces(
                  addItem,
                  whole,
                  addItem.newNo,
                  stripSignSpan(rawSpans[dels.length + k]),
                );
          const height = Math.max(leftPieces.length, rightPieces.length, 1);
          for (let p = 0; p < height; p += 1) {
            out.push({
              kind: "pair",
              hunkIndex,
              ...(leftPieces[p] !== undefined ? { left: leftPieces[p] } : {}),
              ...(rightPieces[p] !== undefined ? { right: rightPieces[p] } : {}),
            });
          }
        }
        continue;
      }

      // Any other row kind (e.g. meta)
      out.push({ kind: "meta", hunkIndex: cur.hunkIndex, headerText: cur.text });
      i += 1;
    }

    return out;
  });
}

/** Row indices where each distinct hunk begins (for `[` / `]` hunk navigation). */
export function hunkStartIndices(
  rows: readonly { readonly kind: string; readonly hunkIndex?: number }[],
): readonly number[] {
  const starts: number[] = [];
  let seen = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.hunkIndex === undefined || row.hunkIndex < 0) continue;
    if (row.kind === "hunk" || row.hunkIndex !== seen) {
      if (row.hunkIndex !== seen) {
        starts.push(i);
        seen = row.hunkIndex;
      }
    }
  }
  return starts;
}

/** Target row index when jumping to the next (`1`) or previous (`-1`) hunk from `currentRow`. */
export function nextHunkRowIndex(
  rows: readonly { readonly kind: string; readonly hunkIndex?: number }[],
  currentRow: number,
  direction: 1 | -1,
): number {
  const starts = hunkStartIndices(rows);
  if (starts.length === 0) return currentRow;
  if (direction === 1) {
    const next = starts.find((idx) => idx > currentRow);
    return next ?? starts[starts.length - 1]!;
  }
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    if (starts[i]! < currentRow) return starts[i]!;
  }
  return starts[0]!;
}

/** 1-based current hunk number and total hunk count at `currentRow`. */
export function currentHunkNumber(
  rows: readonly { readonly kind: string; readonly hunkIndex?: number }[],
  currentRow: number,
): { readonly current: number; readonly total: number } {
  const starts = hunkStartIndices(rows);
  if (starts.length === 0) return { current: 0, total: 0 };
  let active = 1;
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i]! <= currentRow) active = i + 1;
    else break;
  }
  return { current: active, total: starts.length };
}

/** The same without the marks of a diff: the numbers say where a stretch stands, and one quiet row that lines lie between two. */
export function plainRows(rows: readonly DiffRow[]): readonly DiffRow[] {
  return rows
    .filter(({ kind }, at) => kind !== "hunk" || (at > 0 && rows[at - 1]!.kind !== "file"))
    .map((row) => (row.kind === "hunk" ? { ...row, text: "⋯" } : row));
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

/** What is compared when nothing else was asked for. */
const USUAL = "working tree";
/** ` since the last commit`, or ` · staged` and ` · main` where the person has said what to compare. */
export const comparedInWords = (label: string): string =>
  label === USUAL ? " since the last commit" : ` · ${label}`;

/** What stays in the chat of a diff that was shown over it. */
export function changesInWords(diff: string, label: string): string {
  const { files, totalAdded, totalRemoved } = summarizeDiff(diff);
  return `${plural(files.length, "file")} changed${comparedInWords(label)}, ${countsInWords(totalAdded, totalRemoved)}`;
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
