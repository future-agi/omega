/**
 * A small, dependency-free unified-diff generator (UI-G5). The chat's edit tools (`file_write`, `str_replace`)
 * call this with the file's old + new content so the result carries an `evidence.diff` that the TUI renders as a
 * clean diff card (see `markdown-format.ts:prepareToolDiff`) instead of a `{path,bytes}` JSON blob. Output is
 * git-style so it round-trips through `summarizeDiff`/`looksLikeDiff` (correct Added/Deleted/Edited states).
 *
 * The diff is line-based via an LCS backtrack — correct and simple. To stay bounded on huge files it caps the LCS
 * table size; past the cap it returns "" (the caller falls back to its normal JSON output — no crash, no giant diff).
 * Pure + testable; never throws.
 */

export interface UnifiedDiffOptions {
  /** Context lines kept around each change (git default 3). */
  readonly context?: number;
  /** Path shown in the headers (defaults to `path`). */
  readonly path?: string;
  /** Planner UTF-16 [beforeStart, beforeEnd, afterStart, afterEnd] ranges enable bounded LF-only fallback. */
  readonly editRanges?: readonly (readonly [number, number, number, number])[];
  /**
   * Past the size budget, and without `editRanges`: diff only the lines between those both texts begin and end with,
   * instead of returning "". Still "" when that middle is past the budget too.
   * @default false
   */
  readonly changedMiddle?: boolean;
}

/** Max LCS table cells (oldLines × newLines). ~1M ≈ a 1000×1000 file pair — beyond this we bail to "". */
const MAX_LCS_CELLS = 1_000_000;

type Op = { readonly kind: "eq" | "del" | "add"; readonly line: string };

/** Split into lines, dropping a single trailing newline's empty segment so "a\nb\n" === "a\nb" for diffing. */
function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** LCS-backtrack line ops (eq/del/add) turning `a` into `b`. */
function diffOps(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = LCS length of a[i:] and b[j:].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ kind: "eq", line: a[i]! }); i += 1; j += 1; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) { ops.push({ kind: "del", line: a[i]! }); i += 1; }
    else { ops.push({ kind: "add", line: b[j]! }); j += 1; }
  }
  while (i < n) { ops.push({ kind: "del", line: a[i]! }); i += 1; }
  while (j < m) { ops.push({ kind: "add", line: b[j]! }); j += 1; }
  return ops;
}

/** Past the table budget: the lines both files begin and end with are equal, and only the changed middle is diffed, when it fits. */
function changedMiddleOps(a: readonly string[], b: readonly string[]): Op[] | undefined {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  if ((a.length - start - end) * (b.length - start - end) > MAX_LCS_CELLS) return undefined;
  return [
    ...a.slice(0, start).map((line): Op => ({ kind: "eq", line })),
    ...diffOps(a.slice(start, a.length - end), b.slice(start, b.length - end)),
    ...a.slice(a.length - end).map((line): Op => ({ kind: "eq", line })),
  ];
}

/**
 * Build a git-style unified diff from `oldText`→`newText`. Returns "" when identical (or when the file pair is
 * too large to diff cheaply). New file ⇒ `new file mode` + `--- /dev/null`; deletion ⇒ `deleted file mode` +
 * `+++ /dev/null` (so `summarizeDiff` reports Added/Deleted).
 */
export function unifiedDiff(filePath: string, oldText: string, newText: string, options: UnifiedDiffOptions = {}): string {
  if (oldText === newText) return "";
  const path = options.path ?? filePath;
  const ctx = options.context ?? 3;
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let ops = a.length * b.length <= MAX_LCS_CELLS ? diffOps(a, b) : options.changedMiddle === true && !options.editRanges?.length ? changedMiddleOps(a, b) : undefined;
  if (ops === undefined) {
    const ranges = options.editRanges;
    if (!ranges?.length || ranges.length * (oldText.length + newText.length) * 4 > MAX_REVIEW_UNITS
      || a.length + b.length > MAX_REVIEW_LINES || /\r/u.test(oldText + newText) || !oldText.endsWith("\n") || !newText.endsWith("\n")
      || !Number.isSafeInteger(ctx) || ctx < 0 || !completeScalars(oldText) || !completeScalars(newText)) return "";
    const line = (text: string, offset: number): number => text.slice(0, offset).split("\n").length - 1;
    const windows: [number, number, number, number][] = [];
    for (const r of ranges) {
      if (r.length !== 4 || !r.every((v, k) => Number.isSafeInteger(v) && v >= 0 && v <= (k < 2 ? oldText : newText).length) || r[0] > r[1] || r[2] > r[3]) return "";
      const window: [number, number, number, number] = [line(oldText, r[0]), Math.min(a.length, line(oldText, r[1]) + 1), line(newText, r[2]), Math.min(b.length, line(newText, r[3]) + 1)];
      const last = windows[windows.length - 1];
      if (last && (window[0] < last[0] || window[2] < last[2])) return "";
      if (last && (window[0] <= last[1] || window[2] <= last[3])) { last[1] = Math.max(last[1], window[1]); last[3] = Math.max(last[3], window[3]); }
      else windows.push(window);
    }
    ops = [];
    let i = 0, j = 0, cells = 0;
    for (const [s, e, t, u] of [...windows, [a.length, a.length, b.length, b.length] as const]) {
      if (s < i || t < j || s - i !== t - j) return "";
      while (i < s) { if (a[i] !== b[j++]) return ""; ops.push({ kind: "eq", line: a[i++]! }); }
      cells += (e - s + 1) * (u - t + 1);
      if (cells > MAX_LCS_CELLS) return "";
      for (const op of diffOps(a.slice(s, e), b.slice(t, u))) ops.push(op);
      i = e; j = u;
    }
  }
  const oldMissingNl = oldText.length > 0 && !oldText.endsWith("\n");
  const newMissingNl = newText.length > 0 && !newText.endsWith("\n");
  // Normalize any `eq` op at an EOF boundary where one side lacks a trailing newline and the other has one
  // (e.g. appending lines to a no-newline file, or adding/removing only the trailing newline).
  if (oldMissingNl || newMissingNl) {
    const normalized: Op[] = [];
    let oi = 0;
    let ni = 0;
    for (const op of ops) {
      if (op.kind === "eq") {
        const oldEndsWithoutNl = oi === a.length - 1 && oldMissingNl;
        const newEndsWithoutNl = ni === b.length - 1 && newMissingNl;
        if (oldEndsWithoutNl !== newEndsWithoutNl) {
          normalized.push({ kind: "del", line: op.line }, { kind: "add", line: op.line });
        } else {
          normalized.push(op);
        }
        oi += 1;
        ni += 1;
      } else {
        normalized.push(op);
        if (op.kind === "del") oi += 1;
        else ni += 1;
      }
    }
    ops = normalized;
  }
  // Prefix counts of old/new lines consumed before each op index (for hunk line numbers).
  const oldBefore = new Array<number>(ops.length + 1).fill(0);
  const newBefore = new Array<number>(ops.length + 1).fill(0);
  for (let k = 0; k < ops.length; k += 1) {
    oldBefore[k + 1] = oldBefore[k]! + (ops[k]!.kind !== "add" ? 1 : 0);
    newBefore[k + 1] = newBefore[k]! + (ops[k]!.kind !== "del" ? 1 : 0);
  }

  // Group changed ops into hunks, each padded by `ctx` context lines and merged when they overlap.
  const hunks: { start: number; end: number }[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k]!.kind === "eq") continue;
    const s = Math.max(0, k - ctx);
    const e = Math.min(ops.length - 1, k + ctx);
    const last = hunks[hunks.length - 1];
    if (last !== undefined && s <= last.end + 1) last.end = Math.max(last.end, e);
    else hunks.push({ start: s, end: e });
  }
  if (hunks.length === 0) return "";

  const isNew = a.length === 0;
  const isDeleted = b.length === 0;
  const lines: string[] = [`diff --git a/${path} b/${path}`];
  if (isNew) lines.push("new file mode 100644");
  else if (isDeleted) lines.push("deleted file mode 100644");
  lines.push(isNew ? "--- /dev/null" : `--- a/${path}`);
  lines.push(isDeleted ? "+++ /dev/null" : `+++ b/${path}`);

  for (const h of hunks) {
    const oldCount = oldBefore[h.end + 1]! - oldBefore[h.start]!;
    const newCount = newBefore[h.end + 1]! - newBefore[h.start]!;
    const oldStart = oldCount === 0 ? oldBefore[h.start]! : oldBefore[h.start]! + 1;
    const newStart = newCount === 0 ? newBefore[h.start]! : newBefore[h.start]! + 1;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = h.start; k <= h.end; k += 1) {
      const op = ops[k]!;
      lines.push(`${op.kind === "add" ? "+" : op.kind === "del" ? "-" : " "}${op.line}`);
      const isLastOld = op.kind !== "add" && oldBefore[k + 1] === a.length && oldMissingNl;
      const isLastNew = op.kind !== "del" && newBefore[k + 1] === b.length && newMissingNl;
      if ((op.kind === "del" && isLastOld) || (op.kind === "add" && isLastNew) || (op.kind === "eq" && isLastOld && isLastNew)) {
        lines.push("\\ No newline at end of file");
      }
    }
  }
  return lines.join("\n");
}

// K1 source-review data contract; implementations belong to the following Core phase.
/**
 * A range of one review source's original text: UTF-16 offsets from `start` (inclusive) to `end` (exclusive) in
 * the source named by `fieldId`.
 */
export interface CoreReviewSpan {
  readonly fieldId: string;
  readonly start: number;
  readonly end: number;
}
/**
 * One original text a diff review quotes (the file path, the text before or after, or an edit's old or new
 * string), named by `fieldId`; `derivedFrom` lists the spans an edited text was assembled from.
 */
export interface CoreReviewSource {
  readonly fieldId: string;
  readonly original: string;
  readonly role: "path" | "before" | "after" | "edit-old" | "edit-new";
  readonly derivedFrom?: readonly CoreReviewSpan[];
}
/** One piece of a review row: literal text the review adds, or a span quoted from a source as is or JSON-quoted. */
export type CoreReviewPart =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "source"; readonly span: CoreReviewSpan; readonly quote: "none" | "json" };
/**
 * One line of a diff review (a header, a hunk header, a context, added or deleted line, or a diagnostic), built
 * from literal and quoted parts.
 */
export interface CoreReviewRow {
  readonly rowId: string;
  readonly kind: "header" | "hunk" | "context" | "add" | "del" | "diagnostic";
  readonly parts: readonly CoreReviewPart[];
  readonly required: boolean;
}
/**
 * A diff review that quotes its sources exactly: the original texts, the rows built from them, and the source
 * spans a faithful rendering must show.
 */
export interface CoreReviewDocument {
  readonly sources: readonly CoreReviewSource[];
  readonly rows: readonly CoreReviewRow[];
  readonly required: readonly CoreReviewSpan[];
}
/**
 * What `structuredUnifiedDiff` returns: a complete review, an unchanged one when the old and new text are equal,
 * or the reason no exact review could be built.
 */
export type CoreDiffReview =
  | { readonly status: "complete"; readonly document: CoreReviewDocument }
  | { readonly status: "unchanged"; readonly document: CoreReviewDocument }
  | { readonly status: "unavailable"; readonly reason: "budget" | "invalid-input" | "source-map" | "unrepresented-change"; readonly sources: readonly CoreReviewSource[] };

// Review-only bounds: the legacy formatter and its empty-string fallback are unchanged.
const MAX_REVIEW_UNITS = 1_000_000;
const MAX_REVIEW_LINES = 100_000;

function completeScalars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** LF belongs to its source span even though a renderer uses it as row structure. */
function reviewLineSpans(text: string, fieldId: string, lines: readonly string[]): CoreReviewSpan[] {
  let cursor = 0;
  return lines.map((line) => {
    const start = cursor;
    cursor += line.length;
    if (text[cursor] === "\n") cursor += 1;
    return { fieldId, start, end: cursor };
  });
}

/**
 * Original-source companion to unifiedDiff. No projection, clipping, redaction or semantic rewriting.
 * Unlike the legacy string API, an empty/unmappable preview is never evidence of equality.
 */
export function structuredUnifiedDiff(filePath: string, oldText: string, newText: string, options: UnifiedDiffOptions = {}): CoreDiffReview {
  const sources: CoreReviewSource[] = [
    { fieldId: "f0", original: filePath, role: "path" },
    { fieldId: "f1", original: oldText, role: "before" },
    { fieldId: "f2", original: newText, role: "after" }
  ];
  const unavailable = (reason: Extract<CoreDiffReview, { status: "unavailable" }>["reason"]): CoreDiffReview => ({ status: "unavailable", reason, sources });
  try {
    const path = options.path ?? filePath;
    const pathId = options.path === undefined ? "f0" : "f3";
    if (pathId === "f3") sources.push({ fieldId: pathId, original: path, role: "path" });
    const ctx = options.context ?? 3;
    if (!Number.isSafeInteger(ctx) || ctx < 0 || sources.some((s) => !completeScalars(s.original))) return unavailable("invalid-input");
    if (sources.reduce((sum, s) => sum + s.original.length, 0) > MAX_REVIEW_UNITS) return unavailable("budget");
    if (oldText === newText) return { status: "unchanged", document: { sources, rows: [], required: [] } };
    const a = splitLines(oldText), b = splitLines(newText);
    // Include sentinel row/column and one-sided diffs in the allocation bound.
    if ((a.length + 1) * (b.length + 1) > MAX_LCS_CELLS || a.length + b.length > MAX_REVIEW_LINES) return unavailable("budget");
    if ((oldText.length > 0 && newText.length > 0 && oldText.endsWith("\n") !== newText.endsWith("\n"))
      || oldText.startsWith("﻿") !== newText.startsWith("﻿")
      || (a.length === 0 && b.every((line) => line.length === 0))
      || (b.length === 0 && a.every((line) => line.length === 0))) return unavailable("unrepresented-change");

    const before = reviewLineSpans(oldText, "f1", a), after = reviewLineSpans(newText, "f2", b);
    const ops = diffOps(a, b);
    const oldBefore = [0], newBefore = [0];
    const spans: CoreReviewSpan[] = [];
    for (const op of ops) {
      const i = oldBefore[oldBefore.length - 1]!, j = newBefore[newBefore.length - 1]!;
      const span = op.kind === "add" ? after[j] : before[i];
      if (span === undefined) return unavailable("source-map");
      const original = op.kind === "add" ? newText : oldText;
      const payload = original.slice(span.start, span.end);
      if (payload.replace(/\n$/u, "") !== op.line) return unavailable("source-map");
      if (op.kind === "eq") {
        const other = after[j];
        // An LCS equality must not erase a terminator change at a moved EOF boundary.
        if (other === undefined) return unavailable("source-map");
        if (payload !== newText.slice(other.start, other.end)) return unavailable("unrepresented-change");
      }
      spans.push(span);
      oldBefore.push(i + (op.kind !== "add" ? 1 : 0));
      newBefore.push(j + (op.kind !== "del" ? 1 : 0));
    }
    if (oldBefore[ops.length] !== a.length || newBefore[ops.length] !== b.length
      || (before[before.length - 1]?.end ?? 0) !== oldText.length
      || (after[after.length - 1]?.end ?? 0) !== newText.length) return unavailable("source-map");

    const hunks: { start: number; end: number }[] = [];
    for (let k = 0; k < ops.length; k += 1) {
      if (ops[k]!.kind === "eq") continue;
      const start = Math.max(0, k - ctx), end = Math.min(ops.length - 1, k + ctx);
      const last = hunks[hunks.length - 1];
      if (last !== undefined && start <= last.end + 1) last.end = Math.max(last.end, end);
      else hunks.push({ start, end });
    }
    if (hunks.length === 0) return unavailable("unrepresented-change");
    const rows: CoreReviewRow[] = [];
    const required: CoreReviewSpan[] = [];
    const literal = (text: string): CoreReviewPart => ({ kind: "literal", text });
    const source = (span: CoreReviewSpan): CoreReviewPart => ({ kind: "source", span, quote: "none" });
    const row = (kind: CoreReviewRow["kind"], parts: CoreReviewPart[], needed: boolean): void => {
      rows.push({ rowId: `r${rows.length}`, kind, parts, required: needed });
    };
    const pathSpan = { fieldId: pathId, start: 0, end: path.length };
    required.push(pathSpan);
    row("header", [literal("diff --git a/"), source(pathSpan), literal(" b/"), source(pathSpan)], true);
    if (a.length === 0) row("header", [literal("new file mode 100644")], true);
    else if (b.length === 0) row("header", [literal("deleted file mode 100644")], true);
    row("header", a.length === 0 ? [literal("--- /dev/null")] : [literal("--- a/"), source(pathSpan)], true);
    row("header", b.length === 0 ? [literal("+++ /dev/null")] : [literal("+++ b/"), source(pathSpan)], true);
    const oldMissingNl = oldText.length > 0 && !oldText.endsWith("\n");
    const newMissingNl = newText.length > 0 && !newText.endsWith("\n");
    const represented = new Set<number>();
    for (const h of hunks) {
      const oldCount = oldBefore[h.end + 1]! - oldBefore[h.start]!;
      const newCount = newBefore[h.end + 1]! - newBefore[h.start]!;
      const oldStart = oldBefore[h.start]! + (oldCount === 0 ? 0 : 1);
      const newStart = newBefore[h.start]! + (newCount === 0 ? 0 : 1);
      row("hunk", [literal(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)], true);
      for (let k = h.start; k <= h.end; k += 1) {
        const op = ops[k]!, span = spans[k]!;
        const needed = op.kind !== "eq";
        row(op.kind === "eq" ? "context" : op.kind, [literal(op.kind === "add" ? "+" : op.kind === "del" ? "-" : " "), source(span)], needed);
        if (needed) { required.push(span); represented.add(k); }
        const isLastOld = op.kind !== "add" && oldBefore[k + 1] === a.length && oldMissingNl;
        const isLastNew = op.kind !== "del" && newBefore[k + 1] === b.length && newMissingNl;
        if ((op.kind === "del" && isLastOld) || (op.kind === "add" && isLastNew) || (op.kind === "eq" && isLastOld && isLastNew)) {
          row("diagnostic", [literal("\\ No newline at end of file")], false);
        }
      }
    }
    if (ops.some((op, k) => op.kind !== "eq" && !represented.has(k))) return unavailable("unrepresented-change");
    return { status: "complete", document: { sources, rows, required } };
  } catch {
    return unavailable("source-map");
  }
}
