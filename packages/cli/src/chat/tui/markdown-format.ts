/**
 * Pure markdown helpers for the richer renderer (B3): GitHub-style pipe tables, a light, language-
 * agnostic syntax tinter for fenced code blocks, and the parity slice (W1-14): list-item parsing
 * (bullet/numbered/task), thematic breaks, and OSC-8-safe link handling. Kept pure + string-only so
 * they're unit-testable without Ink; the `Markdown` component turns these into `<Box>`/`<Text>`.
 */

import { inlineReferenceLinks, normalizeLinkLabel } from "./inline-markdown.js";
import { cellWidth, cutToCells, frameSigns, lettersOf, lineAcross } from "../cell-width.js";
import { partsOfDiff } from "../diff-lines.js";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import { SHORT_TEXT, placeFinder, replaceEach } from "../../forward-match.js";
import { INLINE_MARKS } from "./inline-marks.js";
import { parseBlockMathAt, withPlainFormulas } from "./math-format.js";

export type TableAlign = "left" | "center" | "right";

export interface ParsedTable {
  readonly headers: readonly string[];
  readonly align: readonly TableAlign[];
  readonly rows: readonly (readonly string[])[];
  /** Index of the first line AFTER the table (for the block loop to resume at). */
  readonly next: number;
}

/** A line containing at least one unescaped pipe and some content — a candidate table row.
 *  Exported for the stream holdback (W2-14): stream-format uses it to spot an OPEN table tail. */
export function looksLikeTableRow(line: string): boolean {
  return /\|/.test(line) && line.trim().length > 0;
}

/** The `|---|:--:|` delimiter row: cells of dashes with optional leading/trailing colons.
 *  Exported for the stream holdback (W2-14): header + delimiter confirms a streaming table. */
export function isTableDelimiterRow(line: string): boolean {
  const cells = splitRowCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}

/** Split a pipe row into trimmed cells, tolerating optional leading/trailing pipes. */
function splitRowCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function alignOf(cell: string): TableAlign {
  const c = cell.trim();
  const left = c.startsWith(":");
  const right = c.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  return "left";
}

/**
 * Parse a GitHub pipe table starting at `lines[start]` (a header row immediately followed by a
 * delimiter row). Returns the parsed table + the resume index, or `null` if it isn't a table.
 */
export function parseTableAt(lines: readonly string[], start: number): ParsedTable | null {
  const header = lines[start];
  const delim = lines[start + 1];
  if (header === undefined || delim === undefined) return null;
  if (!looksLikeTableRow(header) || !isTableDelimiterRow(delim)) return null;

  const headers = splitRowCells(header);
  const align = splitRowCells(delim).map(alignOf);
  const rows: string[][] = [];
  let i = start + 2;
  while (i < lines.length && looksLikeTableRow(lines[i] ?? "") && !isTableDelimiterRow(lines[i] ?? "")) {
    rows.push(splitRowCells(lines[i] ?? ""));
    i += 1;
  }
  return { headers, align, rows, next: i };
}

/** The text of bold or italic words with code in them, as in **`/cost`**: the backticks are markers there, too. */
export function withoutCodeMarks(text: string): string {
  return text.replace(/`([^`]+)`/g, "$1");
}

/** Strip inline markdown markers (`code`, **bold**, *italic*) so table column widths match rendered cells. */
export function visibleInlineText(s: string): string {
  return s.replace(INLINE_MARKS, (_m, code, bold, italic, struck) => code ?? withoutCodeMarks(bold ?? italic ?? struck ?? ""));
}

const LINK_DEF_RE = /^ {0,3}\[((?:[^\]\\]|\\.)+)\]:\s*(?:<([^>\s]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
/** A destination that looks like a link (scheme, path or fragment), so `[Note]: important` stays prose. */
const LINK_DEST_RE = /^(?:[a-z][a-z0-9+.-]*:|\/|#|\.\.?\/)\S*$/i;

/**
 * Resolve reference-style links: collect `[id]: url` definitions outside code fences, rewrite
 * `[text][id]` / `[text][]` / `[id]` uses into inline links, and drop the definition lines that were
 * used. Unused definitions and undefined references stay literal, so no text silently disappears.
 */
export function resolveLinkReferences(lines: readonly string[]): string[] {
  if (!lines.some((l) => LINK_DEF_RE.test(l))) return [...lines];
  const refs = new Map<string, string>();
  const defs = new Map<number, string>();
  const outsideFence: boolean[] = [];
  let fence: FenceOpener | null = null;
  lines.forEach((line, i) => {
    if (fence !== null) {
      if (isMatchingFenceClose(line, fence)) fence = null;
      outsideFence.push(false);
      return;
    }
    const opened = parseFenceOpen(line);
    outsideFence.push(opened === null);
    if (opened !== null) { fence = opened; return; }
    const m = LINK_DEF_RE.exec(line);
    if (m === null) return;
    const key = normalizeLinkLabel(m[1] ?? "");
    const url = m[2] ?? m[3] ?? "";
    if (key.length === 0 || !LINK_DEST_RE.test(url)) return;
    if (!refs.has(key)) refs.set(key, url);
    defs.set(i, key);
  });
  if (defs.size === 0) return [...lines];
  const used = new Set<string>();
  const rewritten = lines.map((line, i) => (outsideFence[i] && !defs.has(i) ? inlineReferenceLinks(line, refs, used) : line));
  return rewritten.filter((_line, i) => { const key = defs.get(i); return key === undefined || !used.has(key); });
}

const ANSI_STRIP_RE = /(?:\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u009b[0-?]*[ -/]*[@-~])/g;

/** Whether the escape sequence at a place can end: a terminal link needs its end mark. */
function escapeCheck(text: string): (start: number) => boolean {
  const linkEnd = placeFinder(text, /\u0007|\u001b\\/g);
  return (start) => !text.startsWith("\u001b]", start) || linkEnd(start + 2) < text.length;
}

/** `text.replace(ANSI_STRIP_RE, "")` for a long text with terminal links. */
function stripLongAnsi(text: string): string {
  return replaceEach(text, ANSI_STRIP_RE, /\u001b[[\]]|\u009b/g, escapeCheck, "");
}

/** Terminal columns of `text`, by the one measure of the chat (cell-width.ts); escape sequences take none. */
export function terminalDisplayWidth(text: string): number {
  if (text.length === 0) return 0;
  let clean = text;
  if (text.includes("\u001b") || text.includes("\u009b")) {
    clean = text.length < SHORT_TEXT || !text.includes("\u001b]")
      ? text.replace(ANSI_STRIP_RE, "")
      : stripLongAnsi(text);
  }
  // Fast ASCII path.
  let ascii = true;
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) { ascii = false; break; }
  }
  // An escape sequence without an end is text, but string-width would look for that end again at each of them.
  if (ascii) return clean.length;
  return cellWidth(/[\u001b\u009b]/u.test(clean) ? clean.replace(/[\u001b\u009b]/gu, "") : clean);
}

/** Pad `s` to `width` terminal columns per alignment (used by the component to lay out cells). */
export function padCell(s: string, width: number, align: TableAlign): string {
  const len = terminalDisplayWidth(visibleInlineText(s));
  if (len >= width) return s;
  const pad = width - len;
  if (align === "right") return " ".repeat(pad) + s;
  if (align === "center") {
    const l = Math.floor(pad / 2);
    return " ".repeat(l) + s + " ".repeat(pad - l);
  }
  return s + " ".repeat(pad);
}

const CELL_BREAK_RE = /[ \t]*<br\s*\/?>[ \t]*/giu;
const hasCellBreak = (s: string): boolean => /<br\s*\/?>/iu.test(s);

/** Natural display width of one table cell, measuring each `<br>`-separated sub-line separately. */
function cellDisplayWidth(cell: string): number {
  if (!hasCellBreak(cell)) return terminalDisplayWidth(visibleInlineText(cell));
  return cellMarkers(cell).text.split("\n").reduce((most, line) => Math.max(most, terminalDisplayWidth(line)), 0);
}

/** Column widths = max display cell width across header + body, per column. */
export function tableColumnWidths(table: ParsedTable): number[] {
  const cols = table.headers.length;
  const widths = table.headers.map(cellDisplayWidth);
  for (const row of table.rows) {
    for (let c = 0; c < cols; c += 1) {
      widths[c] = Math.max(widths[c] ?? 0, cellDisplayWidth(row[c] ?? ""));
    }
  }
  return widths;
}

// ── Syntax tinting ──────────────────────────────────────────────────────────

export type TintKind = "plain" | "keyword" | "string" | "number" | "comment";
export interface TintSpan {
  readonly text: string;
  readonly kind: TintKind;
}

/** A small, language-agnostic keyword set — the common control/decl words across TS/JS/Py/Go/Rust/sh. */
const KEYWORDS = new Set([
  "const", "let", "var", "function", "fn", "def", "return", "if", "else", "elif", "for", "while", "do",
  "switch", "case", "match", "break", "continue", "import", "from", "export", "package", "use", "class",
  "struct", "enum", "interface", "type", "trait", "impl", "pub", "public", "private", "protected", "static",
  "async", "await", "new", "try", "catch", "except", "finally", "throw", "raise", "with", "yield", "in",
  "of", "as", "and", "or", "not", "is", "None", "True", "False", "null", "true", "false", "void", "this",
  "self", "super", "extends", "implements", "go", "defer", "func", "echo", "then", "fi", "done"
]);

export type DiffLineKind = "header" | "hunk" | "meta" | "add" | "del" | "context" | "file";

/** Extract a clean path from a `--- a/foo` / `+++ b/foo` header (drops `a/`/`b/` + a trailing tab-timestamp);
 *  `/dev/null` (the absent side of an add/delete) → undefined so the caller falls back to the other side. */
export function diffHeaderPath(line: string): string | undefined {
  const m = /^(?:---|\+\+\+) (.*)$/.exec(line);
  if (m === null) return undefined;
  const p = (m[1] ?? "").split("\t")[0]!.trim();
  if (p === "/dev/null" || p.length === 0) return undefined;
  return p.replace(/^[ab]\//, "");
}

/**
 * Classify one line of a unified diff for coloring (ST9): file headers (`--- a/ +++ b/`), hunk markers
 * (`@@ … @@`), git meta (`diff --git`, `index …`), added (`+`), removed (`-`), else context. Headers are
 * checked before +/- so `+++`/`---` aren't mistaken for add/del lines. Pure + testable.
 */
export function diffLineKind(line: string): DiffLineKind {
  if (line.startsWith("+++") || line.startsWith("---")) return "header";
  if (line.startsWith("@@")) return "hunk";
  // git extended headers + plain-diff meta — none of these are part of the change body.
  if (
    line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("rename ") || line.startsWith("similarity ") ||
    line.startsWith("dissimilarity ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") ||
    line.startsWith("old mode") || line.startsWith("new mode") || line.startsWith("copy from") || line.startsWith("copy to") ||
    line.startsWith("Binary files") || line.startsWith("GIT binary patch") || line.startsWith("\\ No newline")
  ) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

export interface DiffAnnotatedLine {
  readonly text: string;
  readonly kind: DiffLineKind;
  /** Old-file line number (context + deletions). */
  readonly oldNo?: number;
  /** New-file line number (context + additions). */
  readonly newNo?: number;
}

/** Heuristic: does this text look like a unified diff (so a tool card can render it colored, ST9c)? */
export function looksLikeDiff(text: string): boolean {
  if (text.length === 0) return false;
  const lines = text.split("\n");
  const hasHunk = lines.some((l) => /^@@ -\d/.test(l));
  const hasFileHeader = lines.some((l) => l.startsWith("--- ") || l.startsWith("+++ ") || l.startsWith("diff --git"));
  return hasHunk && hasFileHeader;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * F28 — a `---` / `+++` line is a FILE HEADER only as the adjacent `--- old` / `+++ new` pair (the rule
 * `summarizeDiff` uses). Alone it is a change line: a removed `-- comment` is `--- comment`, an added
 * `++i;` is `+++i;`. Taking every such line for a header dropped the row and drifted the gutter.
 */
function diffLineKindAt(lines: readonly string[], i: number): DiffLineKind {
  const text = lines[i]!;
  const kind = diffLineKind(text);
  if (kind !== "header") return kind;
  const paired = text.startsWith("--- ") ? (lines[i + 1] ?? "").startsWith("+++ ")
    : text.startsWith("+++ ") && (lines[i - 1] ?? "").startsWith("--- ");
  return paired ? "header" : text.startsWith("+") ? "add" : "del";
}

/**
 * Annotate unified-diff lines with old/new gutter line numbers (ST9b), tracking the counters across
 * `@@` hunk headers: context lines advance both, additions advance new, deletions advance old, and
 * headers/hunks/meta carry no numbers. Only a hunk header says where the lines stand in their file: lines without one
 * in front of them, as a model writes them, get no numbers. Pure + testable.
 */
export function annotateDiffLines(lines: readonly string[]): DiffAnnotatedLine[] {
  // Until a hunk says where it stands no number is known: a diff in an answer often has none.
  let oldNo: number | undefined;
  let newNo: number | undefined;
  const next = (number: number | undefined): number | undefined => (number === undefined ? undefined : number + 1);
  const numbered = (row: DiffAnnotatedLine, numbers: { readonly oldNo?: number | undefined; readonly newNo?: number | undefined }): DiffAnnotatedLine => ({
    ...row,
    ...(numbers.oldNo === undefined ? {} : { oldNo: numbers.oldNo }),
    ...(numbers.newNo === undefined ? {} : { newNo: numbers.newNo })
  });
  const out: DiffAnnotatedLine[] = [];
  const parts = partsOfDiff(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]!;
    const part = parts[i]!;
    const kind = part === "outside" ? diffLineKindAt(lines, i) : part === "end" ? "meta" : part;
    if (kind === "hunk") {
      const m = HUNK_RE.exec(text);
      oldNo = m === null ? undefined : Number.parseInt(m[1]!, 10);
      newNo = m === null ? undefined : Number.parseInt(m[2]!, 10);
      out.push({ text, kind });
      continue;
    }
    if (kind === "add") {
      out.push(numbered({ text, kind }, { newNo }));
      newNo = next(newNo);
    } else if (kind === "del") {
      out.push(numbered({ text, kind }, { oldNo }));
      oldNo = next(oldNo);
    } else if (kind === "context") {
      out.push(numbered({ text, kind }, { oldNo, newNo }));
      oldNo = next(oldNo);
      newNo = next(newNo);
    } else {
      if (kind === "header") oldNo = newNo = undefined; // another file begins
      out.push({ text, kind }); // header / meta — no line numbers
    }
  }
  return out;
}

/**
 * A display-ready tool-card diff (ST12): the same annotated lines as `annotateDiffLines`, but with the
 * file-header (`--- a/`, `+++ b/`) and git-meta (`diff --git`, `index …`, mode/rename) rows DROPPED — the
 * `DiffSummaryHeader` already states file + state + counts, so the card body shows only the actual change
 * (hunks + ± code) with a line-number gutter. This is what makes the card read like Codex's clean diff
 * instead of a raw `git diff` dump. Pure + testable; truncates to a content-line budget.
 */
export interface PreparedToolDiff {
  readonly rows: readonly DiffAnnotatedLine[];
  readonly omitted: number;
  readonly gutterWidth: number;
}

export function prepareToolDiff(text: string, maxRows: number): PreparedToolDiff {
  // A final newline leaves one empty element that is not a line of the diff.
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const annotated = annotateDiffLines(lines);
  // S5 — a MULTI-file diff body otherwise runs the files together (the `--- / +++` headers are dropped). When there
  // is more than one file, keep a compact `file` separator at each boundary so you can tell where one file's change
  // ends and the next begins; a single-file diff drops all headers (the `DiffSummaryHeader` already names the file).
  const multiFile = annotated.filter((a) => a.kind === "header" && a.text.startsWith("+++")).length > 1;
  const display: DiffAnnotatedLine[] = [];
  let lastMinusPath: string | undefined;
  for (const a of annotated) {
    if (a.kind === "header") {
      if (a.text.startsWith("---")) { lastMinusPath = diffHeaderPath(a.text); continue; }
      if (multiFile) { display.push({ text: diffHeaderPath(a.text) ?? lastMinusPath ?? "file", kind: "file" }); }
      continue; // the `+++` header itself is replaced (multi-file) or dropped (single-file)
    }
    if (a.kind !== "meta") { display.push(a); }
  }
  const maxNo = display.reduce((m, a) => Math.max(m, a.oldNo ?? 0, a.newNo ?? 0), 0);
  const gutterWidth = Math.max(2, String(maxNo).length);
  if (maxRows <= 0 || display.length <= maxRows) {
    return { rows: display, omitted: 0, gutterWidth };
  }
  // UI-G3 — collapse long hunks instead of a flat cut, so changed regions stay visible (the flat slice showed
  // only the first hunk on a big multi-hunk diff). Split into hunk segments; show the first `maxRows` hunks
  // (a header each), split the remaining budget across them, and roll everything else into `omitted`. HARD
  // INVARIANT: rows.length ≤ maxRows — so a huge diff (e.g. `/diff` on a 96-file tree) never floods the scrollback.
  const segments: { header?: DiffAnnotatedLine; content: DiffAnnotatedLine[] }[] = [];
  for (const row of display) {
    // A hunk header OR a multi-file `file` separator starts a new segment (both are always-shown separators).
    if (row.kind === "hunk" || row.kind === "file") { segments.push({ header: row, content: [] }); continue; }
    if (segments.length === 0) { segments.push({ content: [] }); }
    segments[segments.length - 1]!.content.push(row);
  }
  const shownHunks = Math.min(segments.length, maxRows); // ≥1 row (the header) per shown hunk → never exceed budget
  const shown = segments.slice(0, shownHunks);
  const contentBudget = Math.max(0, maxRows - shown.length);
  const perHunk = shown.length > 0 ? Math.floor(contentBudget / shown.length) : 0;
  const rows: DiffAnnotatedLine[] = [];
  let omitted = 0;
  for (const seg of shown) {
    if (seg.header !== undefined) { rows.push(seg.header); }
    if (seg.content.length <= perHunk) { rows.push(...seg.content); }
    else { rows.push(...seg.content.slice(0, perHunk)); omitted += seg.content.length - perHunk; }
  }
  // Hunks that didn't fit at all → their header + content count toward omitted (the card shows "+N more lines").
  for (const seg of segments.slice(shownHunks)) { omitted += (seg.header !== undefined ? 1 : 0) + seg.content.length; }
  return { rows, omitted, gutterWidth };
}

/** A file's change-state in a (possibly multi-file) unified diff — mined from Codex's diff_render.rs. */
export type DiffFileState = "added" | "deleted" | "renamed" | "edited";

export interface DiffFileSummary {
  readonly path: string;
  /** Source path for a rename (`oldPath → path`). */
  readonly oldPath?: string;
  readonly state: DiffFileState;
  readonly added: number;
  readonly removed: number;
}

export interface DiffSummary {
  readonly files: readonly DiffFileSummary[];
  readonly totalAdded: number;
  readonly totalRemoved: number;
}

/** Strip a `a/` or `b/` prefix and surrounding quotes from a diff path. */
function detachShortString(value: string): string {
  const len = value.length;
  if (len < 13) return value;
  if (len <= 512) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i += 1) codes[i] = value.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  return Buffer.from(value, "utf16le").toString("utf16le");
}

function stripDiffPath(raw: string): string {
  return detachShortString(raw.trim().replace(/^"(.*)"$/, "$1").replace(/^[ab]\//, ""));
}

/**
 * Summarize a unified diff into per-file STATES + line counts (ST10/ST11) — the headline affordance Codex
 * has and Omega lacked: "N files changed (+X −Y)" with each file marked Added / Deleted / Renamed / Edited.
 * Handles git-style (`diff --git`, `new file mode`, `deleted file mode`, `rename from/to`) and plain
 * unified (`--- a/… +++ b/…`, with `/dev/null` ⇒ add/delete). Pure + testable; never throws.
 */
export function summarizeDiff(text: string): DiffSummary {
  type Mut = { path: string; oldPath?: string; state: DiffFileState; added: number; removed: number };
  const files: Mut[] = [];
  let cur: Mut | undefined;
  const start = (path: string): Mut => { const f: Mut = { path, state: "edited", added: 0, removed: 0 }; files.push(f); return f; };

  const lines = text.split("\n");
  const parts = partsOfDiff(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (parts[i] !== "outside") {
      if (cur !== undefined && parts[i] === "add") cur.added += 1;
      if (cur !== undefined && parts[i] === "del") cur.removed += 1;
      continue;
    }
    if (line.startsWith("diff --git")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      cur = start(m !== null ? stripDiffPath(m[2]!) : "");
      continue;
    }
    if (line.startsWith("new file mode")) { if (cur !== undefined) cur.state = "added"; continue; }
    if (line.startsWith("deleted file mode")) { if (cur !== undefined) cur.state = "deleted"; continue; }
    if (line.startsWith("rename from ")) { if (cur === undefined) cur = start(""); cur.oldPath = stripDiffPath(line.slice(12)); cur.state = "renamed"; continue; }
    if (line.startsWith("rename to ")) { if (cur === undefined) cur = start(""); cur.path = stripDiffPath(line.slice(10)); cur.state = "renamed"; continue; }
    // F28 — a file header is the `--- old` / `+++ new` PAIR, never a lone `--- …` line. The lone form is a
    // removed `-- comment` line inside a hunk (counted as a removal below), or a separator that command
    // output printed (`printf '--- final diff ---'`), which opened a phantom "Edited final diff ---" file.
    if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      const p = line.slice(4).trim();
      // A plain unified diff with no `diff --git` header opens a new file here.
      if (cur === undefined || cur.added > 0 || cur.removed > 0) cur = start("");
      if (p !== "/dev/null" && cur.oldPath === undefined) cur.oldPath = stripDiffPath(p);
      continue;
    }
    if (line.startsWith("+++ ") && (lines[i - 1] ?? "").startsWith("--- ")) {
      if (cur === undefined) cur = start("");
      const p = line.slice(4).trim();
      if (p === "/dev/null") { cur.state = "deleted"; if (cur.oldPath !== undefined) cur.path = cur.oldPath; }
      else { const sp = stripDiffPath(p); if (sp.length > 0) cur.path = sp; }
      continue;
    }
    if (line.startsWith("@@") || line.startsWith("index ") || line.startsWith("similarity ")) continue;
    if (line.startsWith("+")) { if (cur !== undefined) cur.added += 1; continue; }
    if (line.startsWith("-")) { if (cur !== undefined) cur.removed += 1; continue; }
  }

  const norm = files
    .filter((f) => f.path.length > 0 || f.oldPath !== undefined || f.added > 0 || f.removed > 0)
    .map((f) => {
      const path = f.path.length > 0 ? f.path : (f.oldPath ?? "");
      const base: DiffFileSummary = { path, state: f.state, added: f.added, removed: f.removed };
      return f.state === "renamed" && f.oldPath !== undefined && f.oldPath !== path ? { ...base, oldPath: f.oldPath } : base;
    });
  return {
    files: norm,
    totalAdded: norm.reduce((s, f) => s + f.added, 0),
    totalRemoved: norm.reduce((s, f) => s + f.removed, 0)
  };
}

/** The verb + glyph shown per file state (mirrors Codex's "Added/Deleted/Edited" verbs). */
export function diffFileStateLabel(state: DiffFileState): { readonly glyph: string; readonly verb: string } {
  switch (state) {
    case "added": return { glyph: "✚", verb: "Added" };
    case "deleted": return { glyph: "✖", verb: "Deleted" };
    case "renamed": return { glyph: "→", verb: "Renamed" };
    default: return { glyph: "•", verb: "Edited" };
  }
}

// ── Markdown parity slice (W1-14): list items, task lists, rules, links ────

export type ListItemKind = "bullet" | "numbered" | "task";

export interface ParsedListItem {
  readonly kind: ListItemKind;
  /** Leading indent in columns (tabs count as 2) — drives nesting under the parent item. */
  readonly indent: number;
  /** Display marker, e.g. `• `, `3  `, `10 `, `☑ `, `☐ `. The words after 9 and after 10 begin in the same column, also while the list is being written. */
  readonly marker: string;
  /** Only present for `kind === "task"`. */
  readonly checked?: boolean;
  readonly text: string;
}

const TASK_ITEM_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const BULLET_ITEM_RE = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED_ITEM_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;

const indentColumns = (raw: string): number => raw.replace(/\t/g, "  ").length;

/**
 * Parse one line as a list item — task (`- [x]`/`- [ ]`), bullet (`-`/`*`/`+`), or numbered
 * (`1.`/`1)`) — with its indent in columns, or `null` when the line isn't a list item. Task is
 * checked first because a task line also matches the bullet shape.
 */
export function parseListItem(line: string): ParsedListItem | null {
  const task = TASK_ITEM_RE.exec(line);
  if (task !== null) {
    const checked = (task[2] ?? " ") !== " ";
    return { kind: "task", indent: indentColumns(task[1] ?? ""), marker: checked ? "☑ " : "☐ ", checked, text: task[3] ?? "" };
  }
  const bullet = BULLET_ITEM_RE.exec(line);
  if (bullet !== null) {
    return { kind: "bullet", indent: indentColumns(bullet[1] ?? ""), marker: "• ", text: bullet[2] ?? "" };
  }
  const numbered = NUMBERED_ITEM_RE.exec(line);
  if (numbered !== null) {
    return { kind: "numbered", indent: indentColumns(numbered[1] ?? ""), marker: `${numbered[2] ?? ""}. `, text: numbered[3] ?? "" };
  }
  return null;
}

/** A thematic break (`---` / `***` / `___`, 3+ of one marker, optional spaces) → hairline rule. */
export function isThematicBreak(line: string): boolean {
  return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

/** Longest URL we'll embed in an OSC-8 sequence — beyond this, terminals start truncating. */
const MAX_OSC8_URL_LENGTH = 2048;

/**
 * Admit a URL into an OSC-8 hyperlink: http/https ONLY (never `javascript:`/`file:`/`data:`),
 * every control character stripped (nothing can terminate or escape the OSC sequence), spaces
 * %-encoded. Returns `null` when the URL must not be linked — the caller falls back to the plain
 * styled label so nothing is lost.
 */
export function sanitizeLinkUrl(raw: string): string | null {
  let url = "";
  for (const ch of raw.trim()) {
    const code = ch.codePointAt(0) ?? 0;
    // C0 controls, DEL, C1 controls — the characters that could break out of an OSC sequence.
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
    url += ch === " " ? "%20" : ch;
  }
  if (!/^https?:\/\/./i.test(url)) return null;
  if (url.length > MAX_OSC8_URL_LENGTH) return null;
  return url;
}

/** False on a terminal that declares no escape support (`TERM=dumb`), where OSC-8 would print raw. */
export function supportsHyperlinks(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.TERM !== "dumb";
}

/**
 * Wrap `label` in an OSC-8 hyperlink to `url` (BEL-terminated — the widely supported form).
 * Supporting terminals make the label clickable; others ignore the zero-width sequence, which is
 * why the renderer keeps the muted ` (url)` suffix next to it. A dumb terminal gets the plain label.
 * `url` must come from `sanitizeLinkUrl` — this function does not validate.
 */
export function osc8Link(label: string, url: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (!supportsHyperlinks(env)) return label;
  return `\u001B]8;;${url}\u0007${label}\u001B]8;;\u0007`;
}

const QUOTE_MARK_RE = /^\s*>\s?/;

/** A blockquote line: how many `>` levels it opens and the text after them. */
export function parseQuote(line: string): { readonly depth: number; readonly text: string } | null {
  let depth = 0;
  let rest = line;
  for (let m = QUOTE_MARK_RE.exec(rest); m !== null; m = QUOTE_MARK_RE.exec(rest)) {
    depth += 1;
    rest = rest.slice(m[0].length);
  }
  return depth > 0 ? { depth, text: rest } : null;
}

// ── Pictures in an answer ───────────────────────────────────────────────────

/** Part of a line that holds a picture: prose as written, or a picture as its one line of text. */
export interface PictureSegment {
  readonly kind: "text" | "picture";
  readonly text: string;
  /** Where the picture is, as the answer says it. */
  readonly source?: string;
}

// A picture's path, with one level of brackets as in `plot (1).png`.
const PICTURE_PATH = String.raw`((?:[^()]|\([^()]*\))+)`;
// In order: inline code (a picture in backticks stays code), a picture that is a link's label, a picture, and a
// `data:` picture whose closing bracket has not arrived.
const PICTURE_RE = new RegExp([
  "`[^`]+`",
  String.raw`\[!\[([^\]]*)\]\(${PICTURE_PATH}\)\]\(([^)]+)\)`,
  String.raw`!\[([^\]]*)\]\(${PICTURE_PATH}\)`,
  String.raw`!\[([^\]]*)\]\((data:[^)]*)$`,
].join("|"), "giu");
/** A longer description or path keeps this much of its start and end; no terminal row is as wide. */
const PICTURE_SOURCE_KEEP = 1024;
/** Below this many cells for both, only the path is shown; below the second number, without the word `image`. */
const PICTURE_BOTH_MIN = 12;
const PICTURE_WORD_MIN = 16;

/**
 * Splits a line of an answer at its pictures, or returns undefined when it holds none. A picture becomes one line
 * of text, at most `width` cells wide, with its description and its path as written. The path is only text: no
 * file is opened or looked at. The chat window gives its own `words` for a picture (picture-row.ts); the line chat and scripts keep these.
 */
export function splitPictures(source: string, width: number, words: PictureWords = pictureText): readonly PictureSegment[] | undefined {
  if (!source.includes("![")) return undefined;
  const line = sanitizeExternalTerminalText(source); // an escape sequence can hold a bracket
  const segments: PictureSegment[] = [];
  let last = 0;
  let pictures = 0;
  const prose = (text: string): void => {
    if (text.trim().length > 0) segments.push({ kind: "text", text: text.trim() });
  };
  for (const match of line.matchAll(PICTURE_RE)) {
    const written = match[2] ?? match[5] ?? match[7];
    if (written === undefined) continue; // inline code
    prose(line.slice(last, match.index));
    segments.push({ kind: "picture", text: words(match[1] ?? match[4] ?? match[6] ?? "", written, width), source: written });
    const link = match[3];
    if (link !== undefined) prose(`[${link}](${link})`);
    last = match.index + match[0].length;
    pictures += 1;
  }
  if (pictures === 0) return undefined;
  prose(line.slice(last));
  return segments;
}

/** A picture in one row of at most `width` cells. */
export type PictureWords = (description: string, source: string, width: number) => string;

/** `[image: description · path]` on one line, at most `width` cells; the path keeps its start and its end. */
function pictureText(description: string, source: string, width: number): string {
  const room = Math.max(1, Math.floor(width));
  const name = pictureWords(description).replace(/\s+/gu, " ").trim() || "untitled";
  const written = pictureWords(source).trim();
  const data = /^data:[^,]*/iu.exec(written);
  const where = data === null ? written : `${elideMiddle(data[0], 40)},…`;
  if (room < PICTURE_WORD_MIN) return clipLabel(`[${elideMiddle(where, Math.max(1, room - 2))}]`, room);
  const free = room - terminalDisplayWidth("[image:  · ]");
  if (free < PICTURE_BOTH_MIN) {
    return `[image: ${elideMiddle(where, room - terminalDisplayWidth("[image: ]"))}]`;
  }
  const shownName = clipLabel(name, Math.max(Math.floor(free / 2), free - terminalDisplayWidth(where)));
  return `[image: ${shownName} · ${elideMiddle(where, free - terminalDisplayWidth(shownName))}]`;
}

/** Text without control, formatting or unpaired characters, on one line. */
function pictureWords(text: string): string {
  const kept = text.length <= 2 * PICTURE_SOURCE_KEEP
    ? text
    : `${text.slice(0, PICTURE_SOURCE_KEEP)}…${text.slice(-PICTURE_SOURCE_KEEP)}`;
  return sanitizeExternalTerminalText(kept).replace(/[\t\n]/gu, " ").replace(/[\p{Cf}\p{Cs}]/gu, "");
}

/** `text` in at most `width` cells, cut in the middle: a third for its start, the rest for its end. */
function elideMiddle(text: string, width: number): string {
  if (terminalDisplayWidth(text) <= width) return text;
  if (width <= 1) return "…";
  const clusters = lettersOf(text);
  const take = (from: readonly string[], cells: number): string[] => {
    const out: string[] = [];
    let used = 0;
    for (const cluster of from) {
      used += cellWidth(cluster);
      if (used > cells) break;
      out.push(cluster);
    }
    return out;
  };
  const head = take(clusters, Math.floor((width - 1) / 3)).join("");
  const tail = take([...clusters].reverse(), width - 1 - terminalDisplayWidth(head)).reverse().join("");
  return `${head}…${tail}`;
}

/**
 * The table with its formulas in plain signs and each picture as its one line of text, no wider than an equal share of the table, so the layout
 * below never has to wrap it. A cell's text is still read as inline markdown, so markers that would restyle the
 * picture's text are left out.
 */
function tableWithPictureText(table: ParsedTable, width: number, words?: PictureWords): ParsedTable {
  const columns = Math.max(1, table.headers.length);
  const share = Math.max(MIN_WRAP_COL, Math.floor((width - SLIM_SEP.length * (columns - 1)) / columns));
  const literal = (text: string): string =>
    visibleInlineText(text) === text && !/\$.*\$|\]\(/u.test(text) ? text : text.replace(/[*`$]/gu, "").replaceAll("](", "] (");
  const cell = (text: string): string => splitPictures(text, share, words)
    ?.map((segment) => segment.kind === "picture" ? literal(segment.text) : withPlainFormulas(segment.text)).join(" ") ?? withPlainFormulas(text);
  return { ...table, headers: table.headers.map(cell), rows: table.rows.map((row) => row.map(cell)) };
}

// ── CommonMark fenced code block helpers ─────────────────────────────────────

export interface FenceOpener {
  readonly marker: "`" | "~";
  readonly length: number;
  readonly info: string;
  /** Columns of whitespace before the opener (e.g. 2 for a fence nested under a list item). */
  readonly indent: number;
}

const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;

/** Parse a fenced code block opener line (3+ backticks or 3+ tildes). Backtick info strings may not contain backticks. */
export function parseFenceOpen(line: string): FenceOpener | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const run = match[2]!;
  const marker = run[0] as "`" | "~";
  const info = (match[3] ?? "").trim();
  // CommonMark: backtick fence info strings cannot contain backticks (inline code like ```a``` is not a fence).
  if (marker === "`" && info.includes("`")) return null;
  return { marker, length: run.length, info, indent: match[1]!.length };
}

/** Remove up to `indent` leading spaces from a fence body line (CommonMark: the opener's indent). */
export function stripFenceIndent(line: string, indent: number): string {
  let n = 0;
  while (n < indent && line[n] === " ") n += 1;
  return line.slice(n);
}

/** True only when `line` closes `opener`: same marker char, length >= opener.length, and NO trailing info string. */
export function isMatchingFenceClose(line: string, opener: Pick<FenceOpener, "marker" | "length">): boolean {
  const trimmed = line.trim();
  if (trimmed.length < opener.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== opener.marker) return false;
  }
  return true;
}

/** Box-drawing and block characters: a line of a diagram. */
export const BOX_DRAWING_RE = /[─-▟]/u;

/**
 * The empty rows of a fenced block in the place of its two fence lines: one where the text stands right against it, none where the source
 * has an empty line there already. Nothing else marks a block of code, so that it is copied as it is.
 */
export function codeBlockGaps(lines: readonly string[], start: number, end: number): { readonly before: 0 | 1; readonly after: 0 | 1 } {
  const isText = (line: string | undefined): boolean => line !== undefined && line.trim() !== "";
  return { before: start > 0 && isText(lines[start - 1]) ? 1 : 0, after: end < lines.length && isText(lines[end]) ? 1 : 0 };
}

/**
 * Whether the long lines of a fenced block wrap. A box-drawing diagram must not tear, so its long lines are cut instead. `Markdown`
 * paints by this rule and the live row budget (live-viewport.ts) counts by it.
 */
export function codeLinesWrap(body: readonly string[]): boolean {
  return !body.some((line) => BOX_DRAWING_RE.test(line));
}

/** A quotation and a formula of its own row stand so many columns further in than the words around them. */
export const SET_IN = 4;

/** Where the rest of a long line of code goes on: two columns further in than the line began, and never past the middle. */
export const codeHang = (line: string, room: number): number =>
  Math.min(line.length - line.trimStart().length + 2, Math.floor(room / 2));

/** A change in a fenced block: its lines with their numbers, and the cells that the numbers take before each line. */
export function numberedDiff(body: readonly string[]): { readonly lines: readonly DiffAnnotatedLine[]; readonly digits: number; readonly cells: number } {
  const lines = annotateDiffLines(body);
  const most = lines.reduce((m, a) => Math.max(m, a.oldNo ?? -1, a.newNo ?? -1), -1);
  const digits = most < 0 ? 0 : Math.max(2, String(most).length); // 0: no line says where it stands
  return { lines, digits, cells: digits === 0 ? 0 : 2 * digits + 3 };
}

export const isDiffFence = (info: string): boolean => info === "diff" || info === "patch";

/** A line of code as it stands in its panel: a tab would leave a hole in the fill. */
export const codeWithoutTabs = (line: string): string => line.replaceAll("\t", "    ");

/**
 * The file that a fenced block belongs to, when the model wrote its name behind the marks: `js src/cart.js`, `ts title="a.ts"`, `src/a.ts`.
 * It stands above the lines. What language it is, one sees.
 */
export function codeFile(info: string): string | undefined {
  const name = /(?:^|[\s"'=:{])((?:[\w.@~-]*\/)*[\w@~-][\w.@~-]*\.[a-z][a-z0-9]{0,9})(?=$|[\s"'},])/iu.exec(info)?.[1];
  return name === undefined ? undefined : cutToCells(name, 64);
}

const CODE_LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  js: "JavaScript", javascript: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  ts: "TypeScript", typescript: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  tsx: "TSX", jsx: "JSX",
  py: "Python", python: "Python", python3: "Python",
  sh: "Command", bash: "Command", zsh: "Command", shell: "Command", fish: "Command", console: "Command",
  json: "JSON", jsonc: "JSON", json5: "JSON",
  go: "Go", golang: "Go", rs: "Rust", rust: "Rust",
  sql: "SQL", postgres: "SQL", postgresql: "SQL", sqlite: "SQL", mysql: "SQL",
  html: "HTML", htm: "HTML", css: "CSS", scss: "SCSS", sass: "SCSS",
  yaml: "YAML", yml: "YAML", toml: "TOML", md: "Markdown", markdown: "Markdown",
  c: "C", cpp: "C++", "c++": "C++", cc: "C++", cxx: "C++", hpp: "C++",
  cs: "C#", csharp: "C#", "c#": "C#",
  java: "Java", kt: "Kotlin", kotlin: "Kotlin", swift: "Swift",
  rb: "Ruby", ruby: "Ruby", php: "PHP", xml: "XML", svg: "XML",
  graphql: "GraphQL", gql: "GraphQL",
  dockerfile: "Dockerfile", docker: "Dockerfile", makefile: "Makefile", make: "Makefile",
  lua: "Lua", zig: "Zig", elixir: "Elixir", ex: "Elixir", r: "R",
  mermaid: "Mermaid",
};

/** Readable label for a fenced code block language (`js` → `JavaScript`, `bash` → `Command`), when no file name stands above it. */
export function codeLanguageLabel(info: string): string | undefined {
  const raw = info.trim().split(/[\s{:]/u, 1)[0]?.toLowerCase() ?? "";
  if (raw === "" || isDiffFence(raw)) return undefined;
  if (/^python3(?:\.\d+)*$/u.test(raw)) return "Python";
  return Object.hasOwn(CODE_LANGUAGE_LABELS, raw) ? CODE_LANGUAGE_LABELS[raw] : undefined;
}

const HEADING_LINE = /^\s{0,3}#{1,6}\s/u;
/** Only the sign of a heading or of a point: without the blank behind it, it would be something else. */
const ONLY_A_SIGN = /^\s*(?:#{1,6}|[-*+>]|\d+[.)])(?:\s+\[[ xX]\])?$/u;
/** A blank at the end of a line that fills its row would be an empty row of its own. */
const withoutLastBlanks = (line: string): string => {
  const words = line.trimEnd();
  return words === line || ONLY_A_SIGN.test(words) ? line : words;
};

/**
 * The lines of an answer with even room between its parts: never two empty lines in a row, none at the start and at the end, one before a
 * heading and round a table, and none between a heading and the words, the list or the table that belong to it. Code stays as it is, and a line of
 * words has no blank at its end. What is written
 * later changes nothing above it, so an answer is laid out alike while it grows and when it is finished. Doing it twice changes nothing.
 */
export function withEvenGaps(lines: readonly string[]): readonly string[] {
  const out: string[] = [];
  const isBlank = (line: string | undefined): boolean => line === undefined || line.trim() === "";
  const isRule = (line: string | undefined): boolean => line !== undefined && isThematicBreak(line);
  const gap = (): void => {
    if (out.length > 0 && !isBlank(out.at(-1)) && !isRule(out.at(-1))) out.push("");
  };
  let fence: FenceOpener | null = null;
  let tableEnds = -1;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (fence !== null) {
      out.push(line);
      if (isMatchingFenceClose(line, fence)) fence = null;
      continue;
    }
    fence = parseFenceOpen(line);
    if (fence !== null) {
      out.push(line);
      continue;
    }
    if (isBlank(line)) {
      if (HEADING_LINE.test(out.at(-1) ?? "")) {
        let next = at + 1;
        while (next < lines.length && isBlank(lines[next])) next += 1;
        const isApart = next >= lines.length || parseFenceOpen(lines[next]!) !== null || HEADING_LINE.test(lines[next]!);
        if (!isApart) continue;
      }
      gap();
      continue;
    }
    const formula = parseBlockMathAt(lines, at);
    if (formula !== null) {
      out.push(...lines.slice(at, formula.next));
      at = formula.next - 1;
      continue;
    }
    if (isRule(line)) {
      // It is one more empty row: after the end of what stands above it.
      if (out.length === 0) continue;
      gap();
      if (!isRule(out.at(-1))) out.push(line);
      continue;
    }
    const table = at < tableEnds ? null : parseTableAt(lines, at);
    if (table !== null) tableEnds = table.next;
    if ((table !== null && !HEADING_LINE.test(out.at(-1) ?? "")) || at === tableEnds || HEADING_LINE.test(line)) gap();
    out.push(withoutLastBlanks(line));
  }
  if (fence === null) while (out.length > 0 && (isBlank(out.at(-1)) || isRule(out.at(-1)))) out.pop();
  return out;
}

// ── ```md fence unwrap (W2-14) ──────────────────────────────────────────────

/** A whole-message wrapper opener: ```md / ```markdown / ~~~markdown on its own line. */
const MD_WRAPPER_OPENER_RE = /^\s*(`{3,}|~{3,})\s*(?:md|markdown)\s*$/i;

/**
 * Wrap a whole-message JSON document in a ```json fence so markdown does not
 * eat it (pipes become tables, braces become paragraphs). Already-fenced text
 * and non-JSON stay untouched. Mid-message JSON is content, not a dump.
 */
export function fenceBareJson(text: string): string {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return text;
  if (/^\s*(?:```|~~~)/.test(text)) return text;
  try {
    JSON.parse(trimmed);
  } catch {
    return text;
  }
  return `\`\`\`json\n${trimmed}\n\`\`\``;
}

/**
 * Unwrap a model answer that arrives wrapped in a whole-message ```md / ```markdown fence, so it
 * renders as markdown instead of one giant code block. Only a wrapper is unwrapped: the opener must
 * be the FIRST non-blank line. The trailing closer is stripped only when it matches the outer
 * wrapper's marker/length AND no inner fence is currently open at that line (respecting nested
 * CommonMark fences like ````markdown containing ```ts).
 */
export function unwrapMarkdownFence(text: string): string {
  if (!text.includes("`") && !text.includes("~")) return text; // fast path: no fence characters at all
  const lines = text.split("\n");
  let first = 0;
  while (first < lines.length && (lines[first] ?? "").trim().length === 0) first += 1;
  if (first >= lines.length || !MD_WRAPPER_OPENER_RE.test(lines[first] ?? "")) return text;
  const wrapperOpener = parseFenceOpen(lines[first] ?? "");
  if (wrapperOpener === null) return text;
  const rest = lines.slice(first + 1);
  let last = rest.length - 1;
  while (last >= 0 && (rest[last] ?? "").trim().length === 0) last -= 1;
  if (last >= 0 && isMatchingFenceClose(rest[last] ?? "", wrapperOpener)) {
    // Verify inner fences in rest[0..last-1] are balanced so rest[last] truly closes the outer wrapper.
    let innerFence: FenceOpener | null = null;
    for (let i = 0; i < last; i += 1) {
      const ln = rest[i] ?? "";
      if (innerFence === null) {
        const opened = parseFenceOpen(ln);
        if (opened !== null) innerFence = opened;
      } else if (isMatchingFenceClose(ln, innerFence)) {
        innerFence = null;
      }
    }
    if (innerFence === null) {
      return [...rest.slice(0, last), ...rest.slice(last + 1)].join("\n");
    }
  }
  return rest.join("\n");
}

// ── Responsive table layout (W2-14): shrink → wrap cells → key/value transpose ─

export type TableLayoutStrategy = "natural" | "shrink" | "wrap" | "transpose";

export type TableSegmentKind = "border" | "header" | "cell";

export interface TableSegment {
  readonly text: string;
  readonly kind: TableSegmentKind;
}

/** One terminal line of a laid-out table, as typed segments the Ink shell colors. */
export interface TableLine {
  readonly segments: readonly TableSegment[];
}

export interface TableLayoutResult {
  readonly strategy: TableLayoutStrategy;
  readonly lines: readonly TableLine[];
}

/** Roomy separator (natural layout — the pre-W2-14 look). */
const WIDE_SEP = " │ ";
/** Compact separator (shrink/wrap layouts — buys 2 columns per gap). */
const SLIM_SEP = "│";
/** Narrowest a wrapped column may get — below this per-word wrapping degenerates. */
const MIN_WRAP_COL = 5;

/** Word-wrap one cell's text to `width` terminal columns; wide CJK/emoji tokens break cleanly on grapheme boundaries. Never drops content. */
export function wrapCellText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  let line = "";
  let lineWidth = 0;
  for (const word of text.split(/\s+/).filter((t) => t.length > 0)) {
    let tok = word;
    while (terminalDisplayWidth(tok) > w) {
      if (line.length > 0) { out.push(line); line = ""; lineWidth = 0; }
      const clusters = lettersOf(tok);
      let slice = "";
      let sliceW = 0;
      let taken = 0;
      for (const cl of clusters) {
        const cw = cellWidth(cl);
        if (taken > 0 && sliceW + cw > w) break;
        slice += cl;
        sliceW += cw;
        taken += 1;
        if (sliceW >= w) break;
      }
      out.push(slice);
      tok = clusters.slice(Math.max(1, taken)).join("");
    }
    const tokW = terminalDisplayWidth(tok);
    if (line.length === 0) { line = tok; lineWidth = tokW; }
    else if (lineWidth + 1 + tokW <= w) { line += ` ${tok}`; lineWidth += 1 + tokW; }
    else { out.push(line); line = tok; lineWidth = tokW; }
  }
  if (line.length > 0) out.push(line);
  return out.length > 0 ? out : [""];
}

/** The text of a cell as {@link visibleInlineText} gives it, with non-code `<br>` tags turned into newlines, and per-character markers. */
function cellMarkers(source: string): { readonly text: string; readonly markers: readonly string[] } {
  let text = "";
  const markers: string[] = [];
  const add = (part: string, marker: string): void => {
    text += part;
    for (let i = 0; i < part.length; i += 1) markers.push(marker);
  };
  const addText = (part: string, marker: string): void =>
    add(hasCellBreak(part) ? part.replace(CELL_BREAK_RE, "\n") : part, marker);
  let last = 0;
  for (const match of source.matchAll(INLINE_MARKS)) {
    addText(source.slice(last, match.index), "");
    if (match[1] !== undefined) add(match[1], "`");
    else {
      const marker = match[2] !== undefined ? "**" : match[3] !== undefined ? "*" : "~~";
      (match[2] ?? match[3] ?? match[4] ?? "").split(/`([^`]+)`/u).forEach((part, k) => {
        if (k % 2 === 0) addText(part, marker);
        else add(part, marker === "*" ? "`" : `${marker}\``);
      });
    }
    last = match.index + match[0].length;
  }
  addText(source.slice(last), "");
  return { text, markers };
}

/** `text` with its markers: `markerAt` names the one of each of its characters. A space at the end of a style is left plain, as a marker has to touch a word. */
function withMarkers(text: string, markerAt: (unit: string, index: number) => string): string {
  const units = text.split("");
  const markers = units.map(markerAt);
  const closed = (marker: string): string => (marker.length > 1 && marker.endsWith("`") ? `\`${marker.slice(0, -1)}` : marker);
  let out = "";
  let open = "";
  units.forEach((unit, index) => {
    const own = markers[index] ?? "";
    const marker = unit === " " && (markers[index - 1] !== own || markers[index + 1] !== own) ? "" : own;
    if (marker !== open) out += closed(open) + marker;
    open = marker;
    out += unit;
  });
  return out + closed(open);
}

/**
 * The lines of a cell, each with its own markers. The text is broken as it reads on screen; bold, italic or code that
 * goes on in the next line is closed at the end of a line and opened again in the next. Half a pair is no marker.
 */
function wrapMarkedSpan(text: string, markers: readonly string[], width: number): string[] {
  let at = 0;
  const skipSpace = (): void => {
    while (at < text.length && /\s/u.test(text[at]!)) at += 1;
  };
  return wrapCellText(text, width).map((line) => {
    skipSpace();
    return withMarkers(line, (unit) => {
      const marker = markers[at] ?? "";
      if (unit === " ") skipSpace();
      else at += 1;
      return marker;
    });
  });
}

function wrapStyledCell(source: string, width: number): string[] {
  const { text, markers } = cellMarkers(source);
  if (!text.includes("\n")) return wrapMarkedSpan(text, markers, width);
  const out: string[] = [];
  let offset = 0;
  for (const part of text.split("\n")) {
    out.push(...wrapMarkedSpan(part, markers.slice(offset, offset + part.length), width));
    offset += part.length + 1;
  }
  return out;
}

/** A table's key clipped to `width` cells; what is left of it keeps its style. */
function clipStyledLabel(source: string, width: number): string {
  const { text, markers } = cellMarkers(source);
  const flat = text.replaceAll("\n", " ");
  const clipped = clipLabel(flat, width);
  return clipped === text ? source : withMarkers(clipped, (_unit, index) => markers[index] ?? "");
}

/** Clip a label to `width` terminal columns with an ellipsis (transpose KEY column only — data cells never truncate). */
function clipLabel(s: string, width: number): string {
  return cutToCells(s, Math.max(1, width));
}

/** Takes width from the widest column until all of them have `budget` cells together; the cells wrap inside their column. */
function squeezed(natural: readonly number[], budget: number): number[] {
  const widths = [...natural];
  let total = widths.reduce((a, b) => a + b, 0);
  while (total > budget) {
    let widest = 0;
    for (let i = 1; i < widths.length; i += 1) { if ((widths[i] ?? 0) > (widths[widest] ?? 0)) widest = i; }
    if ((widths[widest] ?? 0) <= MIN_WRAP_COL) break;
    widths[widest] = (widths[widest] ?? 0) - 1;
    total -= 1;
  }
  return widths;
}

/** A frame round a table whose cells wrap: only in a window with room for it, and with columns that still read. */
const FRAMED_WRAP = { window: 60, column: 12 } as const;

/** Pick the width strategy: natural fits → compact separators fit → wrapped columns fit → transpose. */
function pickTableStrategy(table: ParsedTable, maxWidth: number, mayFrame = true): { strategy: TableLayoutStrategy; widths: number[]; framed?: true } {
  const natural = tableColumnWidths(table);
  const n = natural.length;
  const sum = natural.reduce((a, b) => a + b, 0);
  const inFrame = mayFrame ? maxWidth - WIDE_SEP.length * (n - 1) - 4 : -1;
  if (sum <= inFrame) return { strategy: "natural", widths: natural, framed: true };
  if (sum + WIDE_SEP.length * (n - 1) <= maxWidth) return { strategy: "natural", widths: natural };
  if (sum + SLIM_SEP.length * (n - 1) <= maxWidth) return { strategy: "shrink", widths: natural };
  if (maxWidth >= FRAMED_WRAP.window && inFrame >= n * FRAMED_WRAP.column) return { strategy: "wrap", widths: squeezed(natural, inFrame), framed: true };
  if (n * MIN_WRAP_COL + SLIM_SEP.length * (n - 1) <= maxWidth) return { strategy: "wrap", widths: squeezed(natural, maxWidth - SLIM_SEP.length * (n - 1)) };
  return { strategy: "transpose", widths: natural };
}

/** Lay out the header/rule/rows grid (natural, shrink and wrap share this; wrap wraps cell text). */
function gridTableLines(table: ParsedTable, widths: readonly number[], sep: string, junction: string, wrap: boolean): TableLine[] {
  const emitRow = (cells: readonly string[], kind: TableSegmentKind): TableLine[] => {
    const cellLines = widths.map((w, c) => {
      const raw = cells[c] ?? "";
      return wrap || hasCellBreak(raw) ? wrapStyledCell(raw, w) : [raw];
    });
    const height = cellLines.reduce((m, ls) => Math.max(m, ls.length), 1);
    const out: TableLine[] = [];
    for (let k = 0; k < height; k += 1) {
      const segments: TableSegment[] = [];
      widths.forEach((w, c) => {
        if (c > 0) segments.push({ text: frameSigns(sep), kind: "border" });
        segments.push({ text: padCell(cellLines[c]?.[k] ?? "", w, table.align[c] ?? "left"), kind });
      });
      out.push({ segments });
    }
    return out;
  };
  const lines: TableLine[] = emitRow(table.headers, "header");
  lines.push({ segments: [{ text: frameSigns(widths.map((w) => "─".repeat(w)).join(junction)), kind: "border" }] });
  for (const row of table.rows) lines.push(...emitRow(row, "cell"));
  return lines;
}

/** The grid in a rounded frame. Where a cell goes over more lines, a line stands between the rows too. */
function framedTableLines(table: ParsedTable, widths: readonly number[], wrap: boolean): TableLine[] {
  const rule = (left: string, junction: string, right: string): TableLine =>
    ({ segments: [{ text: frameSigns(left + widths.map((w) => "─".repeat(w + 2)).join(junction) + right), kind: "border" }] });
  const rows = (part: ParsedTable): TableLine[] => gridTableLines(part, widths, WIDE_SEP, "─┼─", wrap)
    .map((line) => ({ segments: [{ text: frameSigns("│ "), kind: "border" }, ...line.segments, { text: frameSigns(" │"), kind: "border" }] }));
  const head = rows({ ...table, rows: [] }).slice(0, -1);
  const body = table.rows.map((row) => rows({ ...table, headers: row, rows: [] }).slice(0, -1)
    .map((line): TableLine => ({ segments: line.segments.map((s) => (s.kind === "header" ? { ...s, kind: "cell" } : s)) })));
  const between = rule("├", "┼", "┤");
  const tall = body.some((lines) => lines.length > 1);
  return [rule("╭", "┬", "╮"), ...head, between, ...body.flatMap((lines, k) => (tall && k > 0 ? [between, ...lines] : lines)), rule("╰", "┴", "╯")];
}

/** Lay out an over-wide table as key/value records: one `header │ value` line per column, per row. */
function transposeTableLines(table: ParsedTable, maxWidth: number): TableLine[] {
  const keyNatural = table.headers.reduce((m, h) => Math.max(m, terminalDisplayWidth(visibleInlineText(h))), 1);
  const keyWidth = Math.max(3, Math.min(keyNatural, maxWidth - WIDE_SEP.length - MIN_WRAP_COL));
  const valueWidth = Math.max(MIN_WRAP_COL, maxWidth - keyWidth - WIDE_SEP.length);
  const ruleWidth = Math.min(maxWidth, keyWidth + WIDE_SEP.length + valueWidth);
  // A header-only table still shows its keys (one empty record) so nothing silently disappears.
  const records = table.rows.length > 0 ? table.rows : [table.headers.map(() => "")];
  const lines: TableLine[] = [];
  records.forEach((row, ri) => {
    if (ri > 0) lines.push({ segments: [{ text: lineAcross(ruleWidth), kind: "border" }] });
    table.headers.forEach((header, c) => {
      const valueLines = wrapStyledCell(row[c] ?? "", valueWidth);
      valueLines.forEach((value, k) => {
        lines.push({
          segments: [
            { text: k === 0 ? padCell(clipStyledLabel(header, keyWidth), keyWidth, "left") : " ".repeat(keyWidth), kind: "header" },
            { text: frameSigns(WIDE_SEP), kind: "border" },
            { text: value, kind: "cell" }
          ]
        });
      });
    });
  });
  return lines;
}

/**
 * Responsive table layout (W2-14): lay a parsed table out for `maxWidth` terminal columns as typed
 * segment lines the Ink shell renders 1:1. Strategy ladder — `natural` (roomy ` │ ` separators, the
 * pre-W2-14 look) when it fits; `shrink` (compact `│` separators, content untouched) when that alone
 * fits; `wrap` (columns squeezed to ≥5 cols each, cell text word-wrapped inside its column) when a
 * grid is still feasible; else `transpose` (each row becomes `header │ value` lines with a rule
 * between records). Data cells are never truncated in any strategy. Pure + testable.
 */
export function renderTableLines(source: ParsedTable, maxWidth: number, words?: PictureWords): TableLayoutResult {
  const w = Math.max(20, Math.floor(maxWidth));
  const table = tableWithPictureText(source, w, words);
  const { strategy, widths, framed } = pickTableStrategy(table, w);
  if (framed) return { strategy, lines: framedTableLines(table, widths, strategy === "wrap") };
  if (strategy === "natural") return { strategy, lines: gridTableLines(table, widths, WIDE_SEP, "─┼─", false) };
  if (strategy === "shrink") return { strategy, lines: gridTableLines(table, widths, SLIM_SEP, "┼", false) };
  if (strategy === "wrap") return { strategy, lines: gridTableLines(table, widths, SLIM_SEP, "┼", true) };
  return { strategy, lines: transposeTableLines(table, w) };
}

/** The table of an answer that is printed: without a frame. */
export function printedTableLines(source: ParsedTable, maxWidth: number): readonly TableLine[] {
  const w = Math.max(20, Math.floor(maxWidth));
  const table = tableWithPictureText(source, w);
  const { strategy, widths } = pickTableStrategy(table, w, false);
  if (strategy === "natural") return gridTableLines(table, widths, WIDE_SEP, "─┼─", false);
  if (strategy === "transpose") return transposeTableLines(table, w);
  return gridTableLines(table, widths, SLIM_SEP, "┼", strategy === "wrap");
}

// ── The table of an answer ──────────────────────────────────────────────────

/** Between two columns. */
const COLUMN_GAP = 3;
/** A column of words is folded down to this many cells and no further. */
const LEAST_COLUMN = 12;
/** With less room a table that does not fit stands as entries at once: folded columns do not read there. */
const FOLDS_FROM = 72;
/** A number with its unit: `9`, `1,840 ms`, `$0.41`, `-12 %`, `3.2x`. */
const NUMBER_CELL = /^[~≈<>≤≥±+\-−–]{0,2}\s?[$€£¥]?\s?\d[\d.,’' ]*\s?(?:%|[a-zµ°]{1,4}(?:\/[a-z]{1,3})?|[$€£¥])?$/iu;

/** One row of the screen. */
export interface LaidRow {
  /** It holds the names of the columns. */
  readonly isHead: boolean;
  /** `title`: what an entry is about. `name`: what one of its values is. `gap`: blanks. `border`: box-drawing grid chrome. */
  readonly pieces: readonly { readonly text: string; readonly kind: "head" | "title" | "name" | "cell" | "gap" | "border" }[];
}
export interface LaidTable {
  readonly rows: readonly LaidRow[];
  /** Of the words, from the first column to the end of the last one; undefined for entries, which take all the room. */
  readonly cells: number | undefined;
}

/** Numbers stand under each other at the right, also where the model did not say so. The first row decides, so that nothing moves with a later one. */
function columnAlign(table: ParsedTable): readonly TableAlign[] {
  return table.headers.map((_, c) => {
    const said = table.align[c] ?? "left";
    return said === "left" && c > 0 && NUMBER_CELL.test(visibleInlineText(table.rows[0]?.[c] ?? "")) ? "right" : said;
  });
}

const blanks = (cells: number): LaidRow["pieces"][number] => ({ text: " ".repeat(Math.max(0, cells)), kind: "gap" });

/**
 * Clean BMP box-drawn table (`┌─┬─┐`, `│ … │`, `├─┼─┤`, `└─┴─┘`), as wide as its content with numbers right-aligned.
 * Where it does not fit, the widest non-numeric column word-wraps cleanly inside its column; where a grid would be
 * too cramped to read, each row falls back to stacked entries so no column or value is ever lost.
 */
export function layTable(source: ParsedTable, room: number, words?: PictureWords): LaidTable {
  const width = Math.max(1, Math.floor(room));
  const table = tableWithPictureText(source, width, words);
  const align = columnAlign(table);
  const natural = tableColumnWidths(table).map((w) => Math.max(1, w));
  // Box borders: `│ ` + cell + ` ` per column + closing `│` = 3 * cols + 1
  const chrome = 3 * natural.length + 1;
  const widths = [...natural];
  const total = (): number => widths.reduce((sum, cells) => sum + cells, chrome);
  // Semantic column classification (Codex markdown_render.rs): TokenHeavy shrinks first, Narrative stays >=12, Compact protected last.
  const colKinds: ("compact" | "tokenHeavy" | "narrative")[] = table.headers.map((_, c) => {
    if (align[c] === "right") return "compact";
    const samples = table.rows.map((r) => visibleInlineText(r[c] ?? "").trim()).filter((s) => s.length > 0);
    if (samples.length === 0) return "compact";
    const avgWords = samples.reduce((sum, s) => sum + s.split(/\s+/u).length, 0) / samples.length;
    const avgWidth = samples.reduce((sum, s) => sum + terminalDisplayWidth(s), 0) / samples.length;
    const maxToken = samples.reduce(
      (m, s) => Math.max(m, ...s.split(/\s+/u).map((t) => terminalDisplayWidth(t))),
      0,
    );
    if (avgWords >= 4 || avgWidth >= 28) return "narrative";
    if (maxToken >= 14 && avgWords < 3) return "tokenHeavy";
    return (natural[c] ?? 0) <= 12 && avgWords <= 1.5 ? "compact" : "narrative";
  });

  const minCol = width >= FOLDS_FROM ? LEAST_COLUMN : 8;
  const shrinkPhase = (kind: "tokenHeavy" | "narrative" | "compact", floor: number): void => {
    while (total() > width) {
      let widest = -1;
      widths.forEach((cells, c) => {
        if ((colKinds[c] === kind || widths.length === 1) && cells > floor && cells > (widths[widest] ?? 0)) widest = c;
      });
      if (widest < 0) break;
      widths[widest] = widths[widest]! - 1;
    }
  };
  if (total() > width && (width >= 48 || widths.length === 1)) {
    shrinkPhase("tokenHeavy", LEAST_COLUMN);
    shrinkPhase("narrative", LEAST_COLUMN);
    shrinkPhase("tokenHeavy", minCol);
    shrinkPhase("narrative", minCol);
    if (widths.length === 1) shrinkPhase("compact", minCol);
  }
  if (total() > width) return { rows: entriesOf(table, width), cells: undefined };
  const folds = total() < natural.reduce((sum, cells) => sum + cells, chrome);
  const borderRow = (left: string, mid: string, right: string): LaidRow => ({
    isHead: false,
    pieces: [{ text: frameSigns(left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right), kind: "border" }],
  });
  const rowsOf = (cells: readonly string[], isHead: boolean): LaidRow[] => {
    const folded = widths.map((cell, c) => {
      const raw = cells[c] ?? "";
      return folds || hasCellBreak(raw) ? wrapStyledCell(raw, cell) : [raw];
    });
    const height = Math.max(...folded.map((lines) => lines.length));
    return Array.from({ length: height }, (_, k) => ({
      isHead,
      pieces: [
        { text: frameSigns("│ "), kind: "border" as const },
        ...widths.flatMap((cell, c) => [
          ...(c === 0 ? [] : [{ text: frameSigns(" │ "), kind: "border" as const }]),
          { text: padCell(folded[c]![k] ?? "", cell, align[c] ?? "left"), kind: isHead ? "head" as const : "cell" as const },
        ]),
        { text: frameSigns(" │"), kind: "border" as const },
      ],
    }));
  };
  const top = borderRow("┌", "┬", "┐");
  const mid = borderRow("├", "┼", "┤");
  const bottom = borderRow("└", "┴", "┘");
  const rows: LaidRow[] = [top, ...rowsOf(table.headers, true), mid];
  let isTall = false;
  let tallest = 1;
  table.rows.forEach((cells, index) => {
    const laid = rowsOf(cells, false);
    if (laid.length > tallest) tallest = laid.length;
    // A row that wraps over multiple lines gets a clean rule separating it from neighbors.
    if (index > 0 && (isTall || laid.length > 1)) rows.push(mid);
    isTall = laid.length > 1;
    rows.push(...laid);
  });
  rows.push(bottom);
  // A multi-column table squeezed so thin that a cell wraps into 3+ rows reads much better as stacked entries.
  if (folds && widths.length > 2 && tallest >= 3) return { rows: entriesOf(table, width), cells: undefined };
  return { rows, cells: total() };
}

/** Each row of a table as an entry. */
function entriesOf(table: ParsedTable, width: number): readonly LaidRow[] {
  const names = table.headers.slice(1);
  if (table.rows.length === 0) return table.headers.flatMap((name) => wrapStyledCell(name, width).map((text) => ({ isHead: true, pieces: [{ text, kind: "head" as const }] })));
  const widest = names.reduce((cells, name) => Math.max(cells, cellDisplayWidth(name)), 1);
  const at = Math.min(widest + COLUMN_GAP, Math.max(COLUMN_GAP + 1, Math.floor(width / 2)));
  return table.rows.flatMap((cells, index) => {
    const title = (cells[0] ?? "").trim() === "" ? table.headers[0] ?? "" : cells[0]!;
    const rows: LaidRow[] = index === 0 ? [] : [{ isHead: false, pieces: [blanks(1)] }];
    rows.push(...wrapStyledCell(title, width).map((text): LaidRow => ({ isHead: false, pieces: [{ text, kind: "title" }] })));
    names.forEach((name, c) => {
      const value = cells[c + 1] ?? "";
      if (value.trim() === "") return;
      const said = wrapStyledCell(name, at - COLUMN_GAP);
      const values = wrapStyledCell(value, width - at);
      for (let k = 0; k < Math.max(said.length, values.length); k += 1)
        rows.push({ isHead: false, pieces: [{ text: padCell(said[k] ?? "", at, "left"), kind: "name" }, { text: values[k] ?? "", kind: "cell" }] });
    });
    return rows;
  });
}

/**
 * Tint one line of code into spans (the whole line is a comment if it starts with `#` / `//`). Generic:
 * recognises strings, numbers, and a common keyword set. Not a full lexer — a pragmatic tint that reads
 * as code without per-language grammars.
 */
export function tintCodeLine(line: string): readonly TintSpan[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
    return [{ text: line, kind: "comment" }];
  }
  const spans: TintSpan[] = [];
  // strings ("…" '…' `…`), numbers, then word tokens; everything else is plain.
  const re = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g;
  let last = 0;
  for (const m of line.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) spans.push({ text: line.slice(last, i), kind: "plain" });
    if (m[1] !== undefined) spans.push({ text: m[1], kind: "string" });
    else if (m[2] !== undefined) spans.push({ text: m[2], kind: "number" });
    else if (m[3] !== undefined) spans.push({ text: m[3], kind: KEYWORDS.has(m[3]) ? "keyword" : "plain" });
    last = i + m[0].length;
  }
  if (last < line.length) spans.push({ text: line.slice(last), kind: "plain" });
  return spans.length > 0 ? spans : [{ text: line, kind: "plain" }];
}
