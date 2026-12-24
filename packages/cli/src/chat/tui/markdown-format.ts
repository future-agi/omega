/**
 * Pure markdown helpers for the richer renderer (B3): GitHub-style pipe tables, a light, language-
 * agnostic syntax tinter for fenced code blocks, and the parity slice (W1-14): list-item parsing
 * (bullet/numbered/task), thematic breaks, and OSC-8-safe link handling. Kept pure + string-only so
 * they're unit-testable without Ink; the `Markdown` component turns these into `<Box>`/`<Text>`.
 */

import { encodeInline, inlineReferenceLinks, normalizeLinkLabel, paintedInlineText, paintedSpanText, parseInline, type InlineSpan } from "./inline-markdown.js";
import { scanInlineMath, type MathSourceSegment } from "./math-format.js";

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

/** Strip inline markdown markers (code, emphasis, escapes; links as `label (url)`) so table column widths match rendered cells. */
export function visibleInlineText(s: string): string {
  return paintedInlineText(s);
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
const GRAPHEME_SEGMENTER = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : undefined;
const EMOJI_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const ZERO_WIDTH_CLUSTER_RE = /^[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]+$/u;
const COMBINING_ONLY_RE = /^\p{Mark}+$/u;

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x3247) ||
    (cp >= 0x3250 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4c6) ||
    (cp >= 0xa960 && cp <= 0xa97c) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6b) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1b000 && cp <= 0x1b001) ||
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function splitGraphemes(text: string): string[] {
  if (text.length === 0) return [];
  if (GRAPHEME_SEGMENTER === undefined) return [...text];
  const out: string[] = [];
  for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

function graphemeDisplayWidth(cluster: string): number {
  if (cluster.length === 0 || ZERO_WIDTH_CLUSTER_RE.test(cluster) || COMBINING_ONLY_RE.test(cluster)) {
    return 0;
  }
  // Emoji presentation / ZWJ sequences / regional indicator flags render 2 columns wide in Unicode 11 terminals.
  if (cluster.includes("\u200d") || cluster.includes("\ufe0f") || EMOJI_PICTOGRAPHIC_RE.test(cluster)) {
    // Text presentation selector (FE0E) narrows emoji to 1 cell.
    if (cluster.includes("\ufe0e") && !cluster.includes("\ufe0f")) return 1;
    return 2;
  }
  const cp = cluster.codePointAt(0) ?? 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;
  if (isWideCodePoint(cp)) return 2;
  return 1;
}

/** Terminal display column width of `text` (CJK/Fullwidth = 2, Emoji/ZWJ clusters = 2, combining/ANSI = 0). */
export function terminalDisplayWidth(text: string): number {
  if (text.length === 0) return 0;
  const clean = text.includes("\u001b") || text.includes("\u009b") ? text.replace(ANSI_STRIP_RE, "") : text;
  // Fast ASCII path.
  let ascii = true;
  for (let i = 0; i < clean.length; i += 1) {
    const c = clean.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) { ascii = false; break; }
  }
  if (ascii) return clean.length;
  let width = 0;
  for (const cluster of splitGraphemes(clean)) {
    width += graphemeDisplayWidth(cluster);
  }
  return width;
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

/** Column widths = max display cell width across header + body, per column. */
export function tableColumnWidths(table: ParsedTable): number[] {
  const cols = table.headers.length;
  const widths = table.headers.map((h) => terminalDisplayWidth(visibleInlineText(h)));
  for (const row of table.rows) {
    for (let c = 0; c < cols; c += 1) {
      widths[c] = Math.max(widths[c] ?? 0, terminalDisplayWidth(visibleInlineText(row[c] ?? "")));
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
 * headers/hunks/meta carry no numbers. Pure + testable.
 */
export function annotateDiffLines(lines: readonly string[]): DiffAnnotatedLine[] {
  // Line numbers are unknown until a hunk header gives them; rows before it get a blank gutter.
  let numbered = false;
  let oldNo = 0;
  let newNo = 0;
  const out: DiffAnnotatedLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i]!;
    const kind = diffLineKindAt(lines, i);
    if (kind === "hunk") {
      const m = HUNK_RE.exec(text);
      if (m) { oldNo = Number.parseInt(m[1]!, 10); newNo = Number.parseInt(m[2]!, 10); numbered = true; }
      out.push({ text, kind });
      continue;
    }
    if ((kind === "add" || kind === "del" || kind === "context") && !numbered) {
      out.push({ text, kind });
    } else if (kind === "add") {
      out.push({ text, kind, newNo });
      newNo += 1;
    } else if (kind === "del") {
      out.push({ text, kind, oldNo });
      oldNo += 1;
    } else if (kind === "context") {
      out.push({ text, kind, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    } else {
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
function stripDiffPath(raw: string): string {
  return raw.trim().replace(/^"(.*)"$/, "$1").replace(/^[ab]\//, "");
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
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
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
  /** Display marker, e.g. `• `, `3. `, `☑ `, `☐ `. */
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

const WRAP_LEAD_RE = /^((?:\u001B\[[0-9;]*m|\u001B\]8;;[^\u0007]*\u0007)*) /;

/**
 * An Ink `<Transform>` callback for wrapped prose: Ink wraps with `trim: false`, so the space a row
 * broke at starts the next row. Drop it on every row but the first, past any leading style codes.
 */
export function trimWrapLead(line: string, index: number): string {
  return index > 0 ? line.replace(WRAP_LEAD_RE, "$1") : line;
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

/**
 * Word-wrap one cell's text to `width` terminal columns; wide CJK/emoji tokens break cleanly on grapheme
 * boundaries. Never drops content. Inline markdown is wrapped on its painted text and each line is
 * re-encoded, so a style cut by a line break is closed and re-opened rather than split raw.
 */
export function wrapCellText(text: string, width: number): string[] {
  const segs = scanInlineMath(text);
  if (segs.every((s) => s.kind === "text") && paintedInlineText(text) === text) return wrapPlainCellText(text, width);
  return wrapStyledCellText(segs, width);
}

/** One wrap unit: a parsed inline span of a prose segment, or an inline `$…$` formula kept verbatim. */
type CellUnit =
  | { readonly kind: "text"; readonly seg: number; readonly span: InlineSpan }
  | { readonly kind: "math"; readonly seg: number; readonly source: string };

interface CellAtom {
  readonly g: string;
  readonly w: number;
  /** Index of the unit the atom belongs to. */
  readonly span: number;
  readonly breakable: boolean;
}

/**
 * Math is split out first (as the renderer does) so formulas are never parsed as emphasis or escaped;
 * each formula is one unbreakable atom re-emitted as its source.
 */
function wrapStyledCellText(segs: readonly MathSourceSegment[], width: number): string[] {
  const w = Math.max(1, width);
  const units: CellUnit[] = [];
  segs.forEach((seg, k) => {
    if (seg.kind === "math") units.push({ kind: "math", seg: k, source: seg.source });
    else for (const span of parseInline(seg.value)) units.push({ kind: "text", seg: k, span });
  });
  const atoms: CellAtom[] = [];
  units.forEach((unit, si) => {
    if (unit.kind === "math") {
      atoms.push({ g: unit.source, w: terminalDisplayWidth(unit.source), span: si, breakable: false });
      return;
    }
    const span = unit.span;
    const painted = paintedSpanText(span);
    // A link that fits one line stays whole; a longer one may break at its spaces.
    const glued = span.link !== undefined && terminalDisplayWidth(painted) <= w;
    for (const g of splitGraphemes(painted)) {
      atoms.push({ g, w: graphemeDisplayWidth(g), span: si, breakable: !glued && /^\s+$/u.test(g) });
    }
  });
  const words: { readonly gap: number; readonly atoms: CellAtom[] }[] = [];
  let gap = -1;
  let word: CellAtom[] = [];
  for (const a of atoms) {
    if (!a.breakable) { word.push(a); continue; }
    if (word.length > 0) { words.push({ gap, atoms: word }); word = []; gap = -1; }
    if (gap < 0) gap = a.span;
  }
  if (word.length > 0) words.push({ gap, atoms: word });
  const widthOf = (xs: readonly CellAtom[]): number => xs.reduce((n, a) => n + a.w, 0);
  const lines: CellAtom[][] = [];
  let line: CellAtom[] = [];
  let lineWidth = 0;
  for (const wd of words) {
    let tok = wd.atoms;
    while (widthOf(tok) > w) {
      if (line.length > 0) { lines.push(line); line = []; lineWidth = 0; }
      let sliceW = 0;
      let taken = 0;
      for (const a of tok) {
        if (taken > 0 && sliceW + a.w > w) break;
        sliceW += a.w;
        taken += 1;
        if (sliceW >= w) break;
      }
      lines.push(tok.slice(0, Math.max(1, taken)));
      tok = tok.slice(Math.max(1, taken));
    }
    const tokW = widthOf(tok);
    if (line.length === 0) { line = tok; lineWidth = tokW; }
    else if (lineWidth + 1 + tokW <= w) {
      line = [...line, { g: " ", w: 1, span: wd.gap < 0 ? (tok[0]?.span ?? 0) : wd.gap, breakable: true }, ...tok];
      lineWidth += 1 + tokW;
    } else { lines.push(line); line = tok; lineWidth = tokW; }
  }
  if (line.length > 0) lines.push(line);
  if (lines.length === 0) return [""];
  return lines.map((ln) => {
    let encoded = "";
    let out: InlineSpan[] = [];
    let outSeg = -1;
    const flushText = (): void => { encoded += encodeInline(out); out = []; };
    let k = 0;
    while (k < ln.length) {
      const si = ln[k]!.span;
      let piece = "";
      while (k < ln.length && ln[k]!.span === si) { piece += ln[k]!.g; k += 1; }
      const unit = units[si]!;
      if (unit.kind === "math") {
        flushText();
        encoded += piece === unit.source ? piece : encodeInline([{ text: piece }]);
        continue;
      }
      if (unit.seg !== outSeg) { flushText(); outSeg = unit.seg; }
      const span = unit.span;
      if (span.link === undefined || piece === paintedSpanText(span)) out.push(span.link === undefined ? { ...span, text: piece } : span);
      else out.push({ text: piece, ...(span.bold ? { bold: true } : {}), ...(span.italic ? { italic: true } : {}), ...(span.strike ? { strike: true } : {}) });
    }
    flushText();
    return encoded;
  });
}

function wrapPlainCellText(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const out: string[] = [];
  let line = "";
  let lineWidth = 0;
  for (const word of text.split(/\s+/).filter((t) => t.length > 0)) {
    let tok = word;
    while (terminalDisplayWidth(tok) > w) {
      if (line.length > 0) { out.push(line); line = ""; lineWidth = 0; }
      const clusters = splitGraphemes(tok);
      let slice = "";
      let sliceW = 0;
      let taken = 0;
      for (const cl of clusters) {
        const cw = graphemeDisplayWidth(cl);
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

/** Clip a label to `width` terminal columns with an ellipsis (transpose KEY column only — data cells never truncate). */
function clipLabel(s: string, width: number): string {
  if (terminalDisplayWidth(s) <= width) return s;
  if (width <= 1) return "…";
  const target = width - 1;
  let out = "";
  let used = 0;
  for (const cl of splitGraphemes(s)) {
    const cw = graphemeDisplayWidth(cl);
    if (used + cw > target) break;
    out += cl;
    used += cw;
  }
  return `${out}…`;
}

/** Pick the width strategy: natural fits → compact separators fit → wrapped columns fit → transpose. */
function pickTableStrategy(table: ParsedTable, maxWidth: number): { strategy: TableLayoutStrategy; widths: number[] } {
  const natural = tableColumnWidths(table);
  const n = natural.length;
  const sum = natural.reduce((a, b) => a + b, 0);
  if (sum + WIDE_SEP.length * (n - 1) <= maxWidth) return { strategy: "natural", widths: natural };
  if (sum + SLIM_SEP.length * (n - 1) <= maxWidth) return { strategy: "shrink", widths: natural };
  if (n * MIN_WRAP_COL + SLIM_SEP.length * (n - 1) <= maxWidth) {
    // Greedily take width from the widest column until the grid fits; cells wrap inside their column.
    const budget = maxWidth - SLIM_SEP.length * (n - 1);
    const widths = [...natural];
    let total = sum;
    while (total > budget) {
      let widest = 0;
      for (let i = 1; i < n; i += 1) { if ((widths[i] ?? 0) > (widths[widest] ?? 0)) widest = i; }
      if ((widths[widest] ?? 0) <= MIN_WRAP_COL) break;
      widths[widest] = (widths[widest] ?? 0) - 1;
      total -= 1;
    }
    return { strategy: "wrap", widths };
  }
  return { strategy: "transpose", widths: natural };
}

/** Lay out the header/rule/rows grid (natural, shrink and wrap share this; wrap wraps cell text). */
function gridTableLines(table: ParsedTable, widths: readonly number[], sep: string, junction: string, wrap: boolean): TableLine[] {
  const emitRow = (cells: readonly string[], kind: TableSegmentKind): TableLine[] => {
    const cellLines = widths.map((w, c) => (wrap ? wrapCellText(cells[c] ?? "", w) : [cells[c] ?? ""]));
    const height = cellLines.reduce((m, ls) => Math.max(m, ls.length), 1);
    const out: TableLine[] = [];
    for (let k = 0; k < height; k += 1) {
      const segments: TableSegment[] = [];
      widths.forEach((w, c) => {
        if (c > 0) segments.push({ text: sep, kind: "border" });
        segments.push({ text: padCell(cellLines[c]?.[k] ?? "", w, table.align[c] ?? "left"), kind });
      });
      out.push({ segments });
    }
    return out;
  };
  const lines: TableLine[] = emitRow(table.headers, "header");
  lines.push({ segments: [{ text: widths.map((w) => "─".repeat(w)).join(junction), kind: "border" }] });
  for (const row of table.rows) lines.push(...emitRow(row, "cell"));
  return lines;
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
    if (ri > 0) lines.push({ segments: [{ text: "─".repeat(ruleWidth), kind: "border" }] });
    table.headers.forEach((header, c) => {
      const valueLines = wrapCellText(row[c] ?? "", valueWidth);
      valueLines.forEach((value, k) => {
        lines.push({
          segments: [
            { text: k === 0 ? padCell(clipLabel(header, keyWidth), keyWidth, "left") : " ".repeat(keyWidth), kind: "header" },
            { text: WIDE_SEP, kind: "border" },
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
export function renderTableLines(table: ParsedTable, maxWidth: number): TableLayoutResult {
  const w = Math.max(20, Math.floor(maxWidth));
  const { strategy, widths } = pickTableStrategy(table, w);
  if (strategy === "natural") return { strategy, lines: gridTableLines(table, widths, WIDE_SEP, "─┼─", false) };
  if (strategy === "shrink") return { strategy, lines: gridTableLines(table, widths, SLIM_SEP, "┼", false) };
  if (strategy === "wrap") return { strategy, lines: gridTableLines(table, widths, SLIM_SEP, "┼", true) };
  return { strategy, lines: transposeTableLines(table, w) };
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
