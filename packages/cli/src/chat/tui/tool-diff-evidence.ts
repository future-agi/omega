/**
 * tool-diff-evidence — WHEN a tool card may present a diff as a file-change summary, how a diff that
 * merely appears INSIDE command output is tinted instead, and how inline diff cards wrap lines cleanly
 * at word boundaries with aligned line-number gutters and crisp header badges.
 *
 * F28 — the card used to decide from the output's SHAPE alone: anything that looked like a unified diff
 * became an edit card ("N files changed · • Edited <file>"). Measured on gpt-6-luna in the real TUI, the
 * model ran `npm test && printf '\n--- final diff ---\n' && git diff HEAD` and the shell card read
 * "3 files changed +5 −1 · • Edited final diff --- +0 −0 · • Edited calc.js · • Edited calc.test.js":
 * the separator became a file, and a command that edited nothing was presented as the agent editing
 * three files. The codebase had already ruled on this for the first-touch hint (GATE-CT-013: "a diff in a
 * tool card is not evidence of a write"); the card now follows the same rule, keyed on the SAME list.
 *
 * Pure; no Ink.
 */

import { cellWidth } from "../cell-width.js";
import { FILE_WRITING_TOOL_NAMES } from "../first-touch-hints.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import {
  highlightLines,
  languageOfFile,
  type SyntaxLine,
  type SyntaxToken,
} from "./syntax-highlight.js";

import {
  annotateDiffLines,
  summarizeDiff,
  type DiffFileState,
  type DiffLineKind,
  type DiffSummary,
} from "./markdown-format.js";

/**
 * The `/diff` slash card (live-controller `showDiff`): Omega's own `git diff` of the working tree, drawn
 * through the edit card on purpose (UI-G4). Its summary describes the working tree, which is exactly what
 * the operator asked to see.
 */
const WORKING_TREE_DIFF_CARD = "diff";

/** A delegated member's tool arrives lane-prefixed (`society:edit_file`); the lane is protocol, not the tool. */
const LANE_PREFIX = /^(?:society|elastic):/u;

function toolKey(name: string): string {
  return name.trim().toLowerCase().replace(LANE_PREFIX, "");
}

/**
 * True when this card's tool WROTE files — the main agent's writer or a helper agent's (`society:edit_file`
 * arrives with the member's own `evidence.diff` as its output). This is what a session's "N files touched"
 * may count. The `/diff` card is not a writer: it shows the working tree, including changes made before the
 * session started.
 */
export function isFileWriterTool(name: string | undefined): boolean {
  return name !== undefined && FILE_WRITING_TOOL_NAMES.includes(toolKey(name));
}

/**
 * True when this tool's diff output IS a record of file changes — a writing tool's own `evidence.diff`,
 * or the `/diff` working-tree view — so the card may summarize it as "Edited / Added / Deleted" files.
 * Every other tool (a shell running `git diff`, a review quoting a patch) printed a diff; it did not make
 * one. An unlisted writer falls back to plain command output: the harmless direction.
 */
export function isFileChangeDiffTool(name: string | undefined): boolean {
  return isFileWriterTool(name) || isWorkingTreeDiffCard(name);
}

/** True for the card of the `/diff` command: an answer to the person, not a step of a reply. */
export function isWorkingTreeDiffCard(name: string | undefined): boolean {
  return name !== undefined && toolKey(name) === WORKING_TREE_DIFF_CARD;
}

/** A tint for one line of command output that sits inside a real diff. */
export type CommandDiffTint = Exclude<DiffLineKind, "file">;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/** git's extended header lines — meta only between `diff --git` and the first hunk. */
const GIT_HEADER_PREFIXES = [
  "index ", "new file mode", "deleted file mode", "old mode", "new mode", "similarity index",
  "dissimilarity index", "rename from", "rename to", "copy from", "copy to", "Binary files", "GIT binary patch"
] as const;

/**
 * Per-line tints for command output that may CONTAIN a diff, or `undefined` for a line that is plain
 * output. Structural, never per-line guessing: a diff opens only at `diff --git` or at an adjacent
 * `--- old` / `+++ new` header PAIR, and a hunk body is exactly as long as its `@@ -a,b +c,d @@` counts
 * say. So a `--- final diff ---` separator, a `- done` bullet printed after the diff, and a lone `@@`
 * line all stay plain — and a removed `-- comment` line inside a hunk is a deletion, not a header.
 */
export function commandDiffTints(lines: readonly string[]): readonly (CommandDiffTint | undefined)[] {
  const tints: (CommandDiffTint | undefined)[] = lines.map(() => undefined);
  let oldLeft = 0;
  let newLeft = 0;
  let inDiff = false; // inside one file's diff: hunks may follow
  let inHeader = false; // between `diff --git` and the first hunk: git's extended headers may follow
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.replace(/\r$/u, "");
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+") && newLeft > 0) { tints[i] = "add"; newLeft -= 1; continue; }
      if (line.startsWith("-") && oldLeft > 0) { tints[i] = "del"; oldLeft -= 1; continue; }
      // git writes an empty context line as " "; a trailing-whitespace strip leaves "".
      if ((line.startsWith(" ") || line.length === 0) && oldLeft > 0 && newLeft > 0) {
        tints[i] = "context"; oldLeft -= 1; newLeft -= 1; continue;
      }
      if (line.startsWith("\\")) { tints[i] = "meta"; continue; }
      // The body broke off before its counts ran out: whatever this is, the diff is over.
      oldLeft = 0; newLeft = 0; inDiff = false; inHeader = false;
    }
    if (line.startsWith("diff --git ")) { tints[i] = "meta"; inDiff = true; inHeader = true; continue; }
    if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      tints[i] = "header"; tints[i + 1] = "header"; i += 1; inDiff = true; inHeader = false; continue;
    }
    if (inDiff) {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk !== null) {
        tints[i] = "hunk";
        oldLeft = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10);
        newLeft = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
        inHeader = false;
        continue;
      }
      if (line.startsWith("\\ ")) { tints[i] = "meta"; continue; } // "\ No newline at end of file"
      if (inHeader && GIT_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))) { tints[i] = "meta"; continue; }
    }
    // Plain command output; a later header re-opens a diff.
    inDiff = false; inHeader = false;
  }
  return tints;
}

// ── Word-boundary diff line wrapping & inline diff card preview ──────────────────────────────────────────────────────

const HARD_SEPARATORS = new Set(["/", "\\", "-", "_", ".", ",", ";", ":", ")", "]", "}"]);

/** Hard-split one indivisible token by terminal cell width, preferring path/punctuation separators when present. */
function splitOversizedToken(token: string, width: number): readonly string[] {
  const max = Math.max(1, width);
  if (cellWidth(token) <= max) return [token];
  const out: string[] = [];
  let rest = token;
  while (cellWidth(rest) > max) {
    let used = 0;
    let fitIdx = 0;
    let sepIdx = -1;
    let idx = 0;
    for (const ch of rest) {
      const w = cellWidth(ch);
      if (used + w > max) break;
      used += w;
      idx += ch.length;
      fitIdx = idx;
      if (HARD_SEPARATORS.has(ch) && used >= Math.max(4, Math.floor(max * 0.4))) {
        sepIdx = idx;
      }
    }
    const cut = sepIdx > 0 ? sepIdx : Math.max(1, fitIdx);
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

/**
 * Wrap one plain line cleanly at word boundaries to `width` terminal cells (never splitting an ordinary
 * word like `Hermes` into `Herm` + `es`). Leading indentation is preserved on the first visual row;
 * continuation rows start cleanly at column 0 of the text area (trimmed of wrap-boundary spaces).
 * Only a single token wider than `width` (e.g. a long URL or hash) breaks at path/punctuation boundaries
 * or cell width.
 */
export function wrapTextAtWordBoundary(text: string, width: number): readonly string[] {
  const max = Math.max(4, Math.floor(width));
  return text.split("\n").flatMap((raw) => {
    const clean = sanitizeExternalTerminalText(raw.replace(/\r$/u, "")).replaceAll("\t", "  ");
    if (clean.length === 0 || cellWidth(clean) <= max) return [clean];

    const out: string[] = [];
    const leadingMatch = /^( +)/u.exec(clean);
    const leading = leadingMatch?.[1] ?? "";
    const body = clean.slice(leading.length);
    // Tokenize into alternating non-space words and space runs so internal multi-space alignment stays intact.
    const tokens = body.match(/\S+| +/gu) ?? [];

    let current = cellWidth(leading) < max ? leading : "";
    let currentWidth = cellWidth(current);

    for (const token of tokens) {
      const isSpace = token[0] === " ";
      const tokenWidth = cellWidth(token);

      if (isSpace) {
        if (current.trim().length === 0) {
          if (currentWidth + tokenWidth <= max) {
            current += token;
            currentWidth += tokenWidth;
          }
          continue;
        }
        if (currentWidth + tokenWidth <= max) {
          current += token;
          currentWidth += tokenWidth;
        } else {
          out.push(current.trimEnd());
          current = "";
          currentWidth = 0;
        }
        continue;
      }

      if (currentWidth + tokenWidth <= max) {
        current += token;
        currentWidth += tokenWidth;
        continue;
      }

      if (current.trim().length > 0) {
        out.push(current.trimEnd());
        current = "";
        currentWidth = 0;
      }

      if (tokenWidth <= max) {
        current = token;
        currentWidth = tokenWidth;
      } else {
        const pieces = splitOversizedToken(token, max);
        for (let p = 0; p < pieces.length - 1; p += 1) {
          out.push(pieces[p]!);
        }
        const tail = pieces.at(-1) ?? "";
        current = tail;
        currentWidth = cellWidth(tail);
      }
    }

    if (current.length > 0 || out.length === 0) {
      out.push(current.trimEnd());
    }
    return out;
  });
}

/**
 * Word-boundary wrapper for a unified diff line (`+...`, `-...`, ` ...`).
 * Keeps the 1-cell diff sign on segment 0 (total width `<= width`) and wraps continuation segments cleanly
 * at word boundaries to `width - 1` cells so a 1-cell continuation pad aligns right beneath the first
 * character of the diff content. Drop-in replacement for character-splitting `wrapped(text, room)`.
 */
export function wrapDiffLineAtWords(line: string, width: number): readonly string[] {
  const max = Math.max(6, Math.floor(width));
  const clean = sanitizeExternalTerminalText(line.replace(/\r$/u, "")).replaceAll("\t", "  ");
  if (clean.length === 0 || cellWidth(clean) <= max) return [clean];
  const hasSign = clean[0] === "+" || clean[0] === "-" || clean[0] === " ";
  if (!hasSign) return wrapTextAtWordBoundary(clean, max);
  const sign = clean[0]!;
  const content = clean.slice(1);
  const parts = wrapTextAtWordBoundary(content, Math.max(4, max - 1));
  if (parts.length === 0) return [sign];
  return [`${sign}${parts[0]!}`, ...parts.slice(1)];
}

export interface DiffCardHeaderInput {
  readonly path: string;
  readonly oldPath?: string;
  readonly added: number;
  readonly removed: number;
}

/** Clean header badge string: `+207 -0 · fundraise-forensic-analysis.md` (or rename `a → b`). */
export function formatDiffHeaderBadge(file: DiffCardHeaderInput): string {
  const label = file.oldPath !== undefined && file.oldPath !== file.path
    ? `${file.oldPath} → ${file.path}`
    : file.path;
  return `+${Math.max(0, Math.trunc(file.added))} -${Math.max(0, Math.trunc(file.removed))} · ${label}`;
}

export interface DiffCardRow {
  readonly kind: Exclude<DiffLineKind, "file" | "header">;
  /** Right-aligned line number on the first visual row; blank spaces of identical width on continuation rows. */
  readonly lineNo: string;
  /** `+`, `-`, ` `, or `""` for hunk/meta rows. Continuation rows use `" "` for crisp gutter alignment. */
  readonly sign: "+" | "-" | " " | "";
  /** Word-wrapped line content (without the leading diff sign). */
  readonly text: string;
  readonly continuation: boolean;
  /** Optional hunk-level syntax tokens sliced cleanly to this wrapped row. */
  readonly syntaxTokens?: SyntaxLine;
}

export interface DiffCardFilePreview {
  readonly path: string;
  readonly oldPath?: string;
  readonly state: DiffFileState;
  readonly added: number;
  readonly removed: number;
  /** `+207 -0 · fundraise-forensic-analysis.md`. */
  readonly badge: string;
  readonly digits: number;
  readonly rows: readonly DiffCardRow[];
  readonly totalRows: number;
  readonly hiddenRows: number;
}

export interface DiffCardPreview {
  readonly files: readonly DiffCardFilePreview[];
  readonly totalAdded: number;
  readonly totalRemoved: number;
}

export interface DiffCardPreviewOptions {
  /** Available content width in terminal cells (excluding outer rail/padding). Default 80. */
  readonly width?: number;
  /** Maximum visual rows per file before folding with `hiddenRows`. Default 18. */
  readonly maxLines?: number;
  /** Omit line numbers (e.g. diffs whose line numbers do not match the current file). */
  readonly withoutNumbers?: boolean;
  /** Optional authoritative counts from `TuiToolCard.diffSummary` (when inline output was truncated). */
  readonly diffSummary?: DiffSummary;
}


/** Hunk-level syntax highlight caps (Codex pattern: single pass per hunk, bounded for huge diffs). */
export const DIFF_HIGHLIGHT_MAX_BYTES = 65_536;
export const DIFF_HIGHLIGHT_MAX_LINES = 1_000;

/**
 * ANSI-16-safe subtle diff background tint resolver:
 * Uses subtle theme/truecolor backgrounds (`#213A2B` add / `#4A221D` del dark; `#dafbe1` / `#ffebe9` light)
 * ONLY when terminal color depth supports truecolor or 256-color (`colorDepth >= 256` or hex theme tint).
 * On ANSI-16 terminals (`colorDepth < 256`), returns `undefined` (foreground-only) so saturated 16-color
 * backgrounds never obliterate syntax tokens.
 */
export function diffLineTintBackground(
  kind: "add" | "del",
  theme: { readonly diffAdded?: string | undefined; readonly diffRemoved?: string | undefined; readonly panel?: string | undefined },
  options?: { readonly colorDepth?: number; readonly isLight?: boolean },
): string | undefined {
  const depth = options?.colorDepth ?? 16_777_216;
  if (depth < 256) return undefined;
  const themed = kind === "add" ? theme.diffAdded : theme.diffRemoved;
  if (themed !== undefined && themed.startsWith("#")) return themed;
  if (theme.panel === undefined) return undefined;
  const isLight = options?.isLight === true;
  if (isLight) return kind === "add" ? "#dafbe1" : "#ffebe9";
  return kind === "add" ? "#213A2B" : "#4A221D";
}

/** Slice a `SyntaxLine` to `[start, end)` character offsets cleanly for word-wrapped continuation rows. */
function sliceSyntaxLine(tokens: SyntaxLine, start: number, end: number): SyntaxLine {
  if (end <= start) return [];
  const out: SyntaxToken[] = [];
  let cursor = 0;
  for (const tok of tokens) {
    const tokStart = cursor;
    const tokEnd = cursor + tok.text.length;
    cursor = tokEnd;
    if (tokEnd <= start || tokStart >= end) continue;
    const sliceFrom = Math.max(0, start - tokStart);
    const sliceTo = Math.min(tok.text.length, end - tokStart);
    const piece = tok.text.slice(sliceFrom, sliceTo);
    if (piece.length > 0) out.push({ text: piece, kind: tok.kind });
  }
  return out;
}

/** Highlight a diff hunk in ONE `highlightLines(lines, lang)` pass so multi-line comments & templates stay intact. */
export function highlightDiffHunk(
  hunkLines: readonly string[],
  filePath: string,
): readonly SyntaxLine[] | undefined {
  if (hunkLines.length === 0 || hunkLines.length > DIFF_HIGHLIGHT_MAX_LINES) return undefined;
  const lang = languageOfFile(filePath);
  if (lang === undefined) return undefined;
  let bytes = 0;
  for (const line of hunkLines) {
    bytes += line.length + 1;
    if (bytes > DIFF_HIGHLIGHT_MAX_BYTES) return undefined;
  }
  return highlightLines(hunkLines, lang);
}

function splitDiffByFile(diff: string): readonly string[] {
  const trimmed = diff.replace(/\n+$/u, "");
  if (trimmed.length === 0) return [];
  const chunks = trimmed.split(/^(?=diff --git )/mu).filter((chunk) => chunk.trim().length > 0);
  return chunks.length > 0 ? chunks : [trimmed];
}

function maxDigitsInChunk(chunk: string): number {
  let largest = 0;
  for (const [, oldStart, , newStart, newLen] of chunk.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)) {
    largest = Math.max(largest, Number(oldStart), Number(newStart) + Number(newLen ?? 1));
  }
  return Math.max(2, String(largest).length);
}

/**
 * Build a clean, word-wrapped, gutter-aligned preview model for one or more unified diffs.
 * Pure, total, and Menlo-safe — ready to feed `ToolCallDiffCard` directly.
 */
export function formatDiffCardPreview(
  diff: string,
  options: DiffCardPreviewOptions = {},
): DiffCardPreview {
  const width = Math.max(24, Math.floor(options.width ?? 80));
  const maxLines = Math.max(1, Math.floor(options.maxLines ?? 18));
  const withoutNumbers = options.withoutNumbers === true;
  const chunks = splitDiffByFile(diff);
  const summaryByPath = new Map(
    (options.diffSummary?.files ?? []).map((entry) => [entry.path, entry] as const),
  );

  const files: DiffCardFilePreview[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const chunk of chunks) {
    const parsed = summarizeDiff(chunk).files[0];
    const path = parsed?.path ?? "file";
    const override = summaryByPath.get(path);
    const state: DiffFileState = override?.state ?? parsed?.state ?? "edited";
    const added = override?.added ?? parsed?.added ?? 0;
    const removed = override?.removed ?? parsed?.removed ?? 0;
    const oldPath = override?.oldPath ?? parsed?.oldPath;
    totalAdded += added;
    totalRemoved += removed;

    const digits = withoutNumbers ? 0 : maxDigitsInChunk(chunk);
    const blankNo = " ".repeat(digits);
    // Gutter layout: `<digits><space><sign><space><text>` -> digits + 3 cells (or 2 when withoutNumbers).
    const gutterWidth = withoutNumbers ? 2 : digits + 3;
    const contentWidth = Math.max(12, width - gutterWidth);

    const annotated = annotateDiffLines(chunk.split("\n")).filter(
      (entry) => entry.kind !== "header" && entry.kind !== "meta",
    );

    // Group annotated entries by hunk so each hunk is syntax-highlighted in ONE `highlightLines` pass.
    const hunks: (typeof annotated[number])[][] = [];
    let currentHunk: (typeof annotated[number])[] = [];
    for (const entry of annotated) {
      if (entry.kind === "hunk") {
        if (currentHunk.length > 0) {
          hunks.push(currentHunk);
          currentHunk = [];
        }
        continue;
      }
      currentHunk.push(entry);
    }
    if (currentHunk.length > 0) hunks.push(currentHunk);

    const allRows: DiffCardRow[] = [];
    for (let h = 0; h < hunks.length; h += 1) {
      const hunkEntries = hunks[h]!;
      if (h > 0 && allRows.length > 0) {
        allRows.push({
          kind: "hunk",
          lineNo: blankNo,
          sign: "",
          text: "─ ─ ─",
          continuation: false,
        });
      }
      const cleanedContents = hunkEntries.map((entry) => {
        const rawText = entry.text;
        const stripped =
          rawText.startsWith("+") || rawText.startsWith("-") || rawText.startsWith(" ")
            ? rawText.slice(1)
            : rawText;
        return sanitizeExternalTerminalText(stripped.replace(/\r$/u, "")).replaceAll("\t", "  ");
      });
      const highlightedHunk = highlightDiffHunk(cleanedContents, path);

      for (let i = 0; i < hunkEntries.length; i += 1) {
        const entry = hunkEntries[i]!;
        const content = cleanedContents[i]!;
        const sign: "+" | "-" | " " =
          entry.kind === "add" ? "+" : entry.kind === "del" ? "-" : " ";
        const wrappedParts = wrapTextAtWordBoundary(content, contentWidth);
        const lineTokens = highlightedHunk?.[i];
        const num = entry.newNo ?? entry.oldNo;
        const lineNo = withoutNumbers ? "" : String(num ?? "").padStart(digits, " ");
        let searchFrom = 0;
        wrappedParts.forEach((segment, idx) => {
          let segTokens: SyntaxLine | undefined;
          if (lineTokens !== undefined && segment.length > 0) {
            const foundAt = content.indexOf(segment, searchFrom);
            if (foundAt >= 0) {
              segTokens = sliceSyntaxLine(lineTokens, foundAt, foundAt + segment.length);
              searchFrom = foundAt + segment.length;
            }
          }
          allRows.push({
            kind: entry.kind as "add" | "del" | "context",
            lineNo: idx === 0 ? lineNo : blankNo,
            sign: idx === 0 ? sign : " ",
            text: segment,
            continuation: idx > 0,
            ...(segTokens !== undefined && segTokens.length > 0 ? { syntaxTokens: segTokens } : {}),
          });
        });
      }
    }

    const shownRows = allRows.slice(0, maxLines);
    const hiddenRows = Math.max(0, allRows.length - shownRows.length);
    files.push({
      path,
      ...(oldPath !== undefined ? { oldPath } : {}),
      state,
      added,
      removed,
      badge: formatDiffHeaderBadge({ path, ...(oldPath !== undefined ? { oldPath } : {}), added, removed }),
      digits,
      rows: shownRows,
      totalRows: allRows.length,
      hiddenRows,
    });
  }

  return { files, totalAdded, totalRemoved };
}
