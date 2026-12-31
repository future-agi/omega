/**
 * file-edit-apply.ts — locate and apply surgical string edits against a file body.
 *
 * Two defects this exists to kill:
 *  1. A CRLF file was uneditable. Matching was `content.split(oldString)` on the raw string, and a
 *     model emits `\n`, so every Windows-authored file answered `oldString not found` forever.
 *  2. `not found` was the entire error. The model had nothing to correct against, so it retried the
 *     same patch.
 *
 * So: match in ONE canonical shape (BOM-stripped, LF), and match with GRADUATED strictness — exact
 * first, then ignoring trailing whitespace, then ignoring indentation (re-anchoring the replacement
 * to the file's own indentation), then folding curly quotes / dashes / non-breaking spaces to ASCII.
 * A patch authored against slightly-drifted source lands instead of failing. Exact still wins first,
 * so nothing about the normal case changes. Where indentation is ignored, the lines must still be nested
 * in the file as they are in the patch (edit-indentation.ts); otherwise the edit is refused, not guessed.
 *
 * Every edit in a batch is matched against the ORIGINAL body and the whole batch is all-or-nothing:
 * a six-hunk refactor is one call, one approval, one diff, and it never half-applies. A refusal names
 * every hunk that cannot be applied, so that one more call can correct them all.
 */
import { assertFileEditText, canonicalEditText as canonicalizeFilePattern, fileEditTextMap } from "./file-edit-text.js";

export interface FileEditRequest {
  readonly oldString: string;
  readonly newString: string;
  /** Replace every occurrence instead of requiring a unique one. */
  readonly replaceAll?: boolean;
}

/** How hard we had to look. Reported back so a loose match is never invisible. */
export type FileEditStrictness = "exact" | "trailing-whitespace" | "indentation" | "unicode-punctuation" | "quote-escape";

export interface AppliedFileEdit {
  readonly index: number;
  readonly replacements: number;
  readonly strictness: FileEditStrictness;
  /** 1-based line where each replacement landed. */
  readonly lines: readonly number[];
}

export type FileEditOutcome =
  | { readonly ok: true; readonly updated: string; readonly applied: readonly AppliedFileEdit[]; readonly editRanges?: readonly (readonly [number, number, number, number])[]; readonly skipped?: readonly number[] }
  | { readonly ok: false; readonly error: string; readonly editIndex: number; readonly missingEdits?: readonly number[] }; // missingEdits: every edit that found no match, 0-based

interface MatchRange {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly line: number;
  /** The lines are there but nested differently, so the replacement's indentation has no certain place. */
  readonly isNestedDifferently?: true;
}

const PUNCTUATION_FOLD: Readonly<Record<string, string>> = {
  "\u{2018}": "'", "\u{2019}": "'", "\u{201A}": "'", "\u{201B}": "'",
  "\u{201C}": '"', "\u{201D}": '"', "\u{201E}": '"', "\u{201F}": '"',
  "\u{2010}": "-", "\u{2011}": "-", "\u{2012}": "-", "\u{2013}": "-", "\u{2014}": "-", "\u{2015}": "-", "\u{2212}": "-",
  "\u{00A0}": " ", "\u{2007}": " ", "\u{202F}": " ", "\u{2009}": " "
};

function foldPunctuation(text: string): string {
  return text.replace(/[\u{2018}-\u{201F}\u{2010}-\u{2015}\u{2212}\u{00A0}\u{2007}\u{2009}\u{202F}]/gu, (ch) => PUNCTUATION_FOLD[ch] ?? ch);
}

function stripTrailing(line: string): string {
  return line.replace(/(?<![ \t])[ \t]+$/u, "");
}

const COMPARATORS: Readonly<Record<Exclude<FileEditStrictness, "exact" | "quote-escape">, (line: string) => string>> = {
  "trailing-whitespace": stripTrailing,
  indentation: (line) => line.trim(),
  "unicode-punctuation": (line) => foldPunctuation(line).trim()
};

/** Levels where indentation was ignored, so the replacement must be re-anchored to the file's. */
const REINDENTING_LEVELS: ReadonlySet<FileEditStrictness> = new Set<FileEditStrictness>(["indentation", "unicode-punctuation"]);

function lineStartOffsets(body: string): number[] {
  const starts = [0];
  for (let index = body.indexOf("\n"); index !== -1; index = body.indexOf("\n", index + 1)) starts.push(index + 1);
  return starts;
}

function lineNumberOf(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((starts[mid] ?? 0) <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

function exactMatches(body: string, pattern: string, newString: string, starts: readonly number[]): MatchRange[] {
  const found: MatchRange[] = [];
  let index = body.indexOf(pattern);
  while (index !== -1) {
    found.push({ start: index, end: index + pattern.length, replacement: newString, line: lineNumberOf(starts, index) });
    index = body.indexOf(pattern, index + pattern.length);
  }
  return found;
}

interface LinePattern {
  readonly lines: readonly string[];
  readonly consumesNewline: boolean;
}

function toLinePattern(pattern: string, newString: string): LinePattern | undefined {
  const endsWithNewline = pattern.endsWith("\n");
  const lines = pattern.split("\n");
  if (endsWithNewline) lines.pop();
  if (lines.length === 0) return undefined;
  // Consume the body's line terminator only when the replacement supplies its own, so a fuzzy
  // whole-line replacement can never weld two lines together.
  const consumesNewline = endsWithNewline && (newString.length === 0 || newString.endsWith("\n"));
  return { lines, consumesNewline };
}

function lineSequenceMatches(
  bodyLines: readonly string[],
  starts: readonly number[],
  bodyLength: number,
  pattern: LinePattern,
  newString: string,
  level: Exclude<FileEditStrictness, "exact" | "quote-escape">
): MatchRange[] {
  const compare = COMPARATORS[level];
  const normalizedPattern = pattern.lines.map(compare);
  const found: MatchRange[] = [];
  const span = normalizedPattern.length;
  for (let first = 0; first + span <= bodyLines.length; first += 1) {
    let matched = true;
    for (let offset = 0; offset < span; offset += 1) {
      if (compare(bodyLines[first + offset] ?? "") !== normalizedPattern[offset]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    const lastIndex = first + span - 1;
    const start = starts[first] ?? 0;
    const contentEnd = (starts[lastIndex] ?? 0) + (bodyLines[lastIndex] ?? "").length;
    const end = pattern.consumesNewline && contentEnd < bodyLength ? contentEnd + 1 : contentEnd;
    const replacement = REINDENTING_LEVELS.has(level)
      ? reindentToFile(newString, pattern.lines, bodyLines, first)
      : newString;
    found.push(replacement === undefined
      ? { start, end, replacement: "", line: first + 1, isNestedDifferently: true }
      : { start, end, replacement, line: first + 1 });
    first = lastIndex;
  }
  return found;
}

/** Cheap 0..1 similarity: shared prefix + shared suffix over the longer string. */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  return (prefix + suffix) / longest;
}

/** Turn "not found" into a correctable message by naming the closest line in the file. */
function describeMiss(bodyLines: readonly string[], patternLines: readonly string[], onNearest?: (line: number) => void): string {
  const anchor = patternLines.find((line) => line.trim().length > 0)?.trim();
  if (anchor === undefined) return "";
  let bestScore = 0;
  let bestLine = 0;
  for (let index = 0; index < bodyLines.length; index += 1) {
    const score = similarity(anchor, (bodyLines[index] ?? "").trim());
    if (score > bestScore) {
      bestScore = score;
      bestLine = index + 1;
    }
  }
  if (bestScore < 0.5 || bestLine === 0) return "";
  onNearest?.(bestLine); // Capture the selection before trim/clip/JSON encoding.
  const nearest = (bodyLines[bestLine - 1] ?? "").trim();
  const shown = nearest.length > 160 ? `${textStart(nearest, 160)}…` : nearest;
  return ` Closest text in the file is line ${bestLine}: ${JSON.stringify(shown)}.`;
}

function locate(
  body: string,
  bodyLines: readonly string[],
  starts: readonly number[],
  edit: FileEditRequest
): { readonly matches: readonly MatchRange[]; readonly strictness: FileEditStrictness } | undefined {
  const pattern = canonicalizeFilePattern(edit.oldString);
  const newString = canonicalizeFilePattern(edit.newString);
  const exact = exactMatches(body, pattern, newString, starts);
  if (exact.length > 0) return { matches: exact, strictness: "exact" };
  const linePattern = toLinePattern(pattern, newString);
  if (linePattern !== undefined) for (const level of ["trailing-whitespace", "indentation", "unicode-punctuation"] as const) {
    const matches = lineSequenceMatches(bodyLines, starts, body.length, linePattern, newString, level);
    if (matches.length > 0) return { matches, strictness: level };
  }
  // Only uniform extra double-quote escapes; never decode the replacement or combine loose tiers.
  const quotes = pattern.match(/\\"/gu);
  const remainder = pattern.replace(/\\"/gu, "");
  if (quotes && quotes.length >= 2 && quotes.length % 2 === 0 &&
    !/["\\]/u.test(remainder) && !newString.includes("\\")) {
    const repaired = pattern.replace(/\\"/gu, '"');
    const first = body.indexOf(repaired);
    if (first >= 0 && first === body.lastIndexOf(repaired) &&
      body[first - 1] !== "\\" && repaired !== newString) {
      return { matches: exactMatches(body, repaired, newString, starts), strictness: "quote-escape" };
    }
  }
  return undefined;
}

/**
 * Apply `edits` to `raw`, all-or-nothing. Preserves original text outside each replacement (including BOM
 * and mixed line endings) or a single actionable error naming the offending edit.
 */
export function applyFileEdits(raw: string, edits: readonly FileEditRequest[]): FileEditOutcome {
  return planFileEdits(raw, edits);
}

/** One semantic planner for both APIs; the optional observer never decides matching or output bytes. */
function planFileEdits(raw: string, edits: readonly FileEditRequest[], review?: EditReviewCapture): FileEditOutcome {
  const fail = (outcome: Extract<FileEditOutcome, { ok: false }>, parts?: CoreReviewPart[]): FileEditOutcome => {
    // All default messages here are fixed code/numeric prose, never source text. The miss branch
    // supplies its own recipe at selection time instead of parsing its flattened error later.
    if (review) review.diagnostic = parts ?? [{ kind: "literal", text: outcome.error }];
    return outcome;
  };
  if (edits.length === 0) return fail({ ok: false, error: "no edits were supplied", editIndex: 0 });
  try {
    assertFileEditText(raw);
    for (const edit of edits) { assertFileEditText(edit.oldString); assertFileEditText(edit.newString); }
  } catch (error) {
    if (review) review.invalidInput = true;
    return fail({ ok: false, error: error instanceof Error ? error.message : String(error), editIndex: 0 });
  }
  const shape = fileEditTextMap(raw);
  const body = shape.body;
  const starts = lineStartOffsets(body);
  const bodyLines = body.split("\n");

  const planned: { readonly range: MatchRange; readonly editIndex: number; readonly strictness: FileEditStrictness }[] = [];
  const applied: AppliedFileEdit[] = [], skipped: number[] = []; // skipped: indexes of no-op edits
  const missingDiagnostics: { readonly index: number; readonly error: string; readonly parts: CoreReviewPart[] }[] = [];
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] as FileEditRequest;
    if (canonicalizeFilePattern(edit.oldString).length === 0) {
      return fail({ ok: false, error: `edit ${index + 1}: oldString is empty; give the exact text to replace`, editIndex: index });
    }
    if (canonicalizeFilePattern(edit.oldString) === canonicalizeFilePattern(edit.newString)) {
      if (skipped.push(index) < edits.length) continue; // a no-op beside real edits is reported, not fatal
      return fail({ ok: false, error: `edit ${index + 1}: oldString and newString are identical, so it would change nothing`, editIndex: index });
    }
    const located = locate(body, bodyLines, starts, edit);
    if (located === undefined) {
      let nearestLine = 0;
      const canonicalOld = canonicalizeFilePattern(edit.oldString);
      const hint = describeMiss(bodyLines, canonicalOld.split("\n"), review ? (line) => { nearestLine = line; } : undefined);
      const closestWindow = closestLineWindow(bodyLines, canonicalOld);
      const prefix = `edit ${index + 1}: oldString not found. Tried exact, trailing-whitespace-insensitive, ` +
        `indentation-insensitive, punctuation-folded and constrained quote-escape matching against ${bodyLines.length} lines.`;
      const parts: CoreReviewPart[] = [{ kind: "literal", text: prefix }];
      if (review && nearestLine > 0) {
        const start = starts[nearestLine - 1]!, end = starts[nearestLine] ?? body.length;
        const span = mappedBeforeSpan(raw, shape, start, end, review);
        // The first raw line includes its BOM; canonical matching must not hide that original leaf.
        const fullLine = nearestLine === 1 ? { ...span, start: 0 } : span;
        parts.push({ kind: "literal", text: ` Closest text in the file is line ${nearestLine}: ` },
          { kind: "source", span: fullLine, quote: "json" }, { kind: "literal", text: "." });
      }
      missingDiagnostics.push({
        index,
        error: `${prefix}${hint}${closestWindow !== undefined ? `\n${closestWindow}` : ""}`,
        parts
      });
      continue;
    }
    const { matches, strictness } = located;
    const refusal = refuseMatches(index, edit, matches, bodyLines);
    if (refusal !== undefined) {
      missingDiagnostics.push(refusal);
      continue;
    }
    const chosen = declaredField(edit, "replaceAll") === true ? matches : [matches[0] as MatchRange];
    for (const range of chosen) planned.push({ range, editIndex: index, strictness });
    applied.push({ index, replacements: chosen.length, strictness, lines: chosen.map((match) => match.line) });
  }
  if (missingDiagnostics.length > 0) {
    const first = missingDiagnostics[0]!;
    const bodyText = missingDiagnostics.map((d) => d.error).join("\n");
    const combinedError = bodyText.includes("\n") ? `${bodyText}\nNo edit was applied; the file is unchanged.` : `${bodyText} No edit was applied; the file is unchanged.`;
    return fail({ ok: false, error: combinedError, editIndex: first.index, missingEdits: missingDiagnostics.map(({ index }) => index) }, first.parts);
  }

  planned.sort((a, b) => a.range.start - b.range.start);
  for (let index = 1; index < planned.length; index += 1) {
    const previous = planned[index - 1];
    const current = planned[index];
    if (previous === undefined || current === undefined) continue;
    if (current.range.start < previous.range.end) {
      return fail({
        ok: false,
        error:
          `edit ${previous.editIndex + 1} and edit ${current.editIndex + 1} overlap at line ${current.range.line}; ` +
          `merge them into one edit`,
        editIndex: current.editIndex
      });
    }
  }

  let updated = "";
  const editRanges: [number, number, number, number][] = [];
  let previousEditable = false;
  const append = (text: string, editable: boolean): boolean => {
    if (text.length === 0) return true;
    // Independent CR and LF terminators must not become one CRLF at a splice boundary.
    // Extend only an edited terminator to CRLF; never change an untouched byte.
    if (updated.endsWith("\r") && text.startsWith("\n")) {
      if (previousEditable) {
        updated += "\n";
        if (review) extendEditedTerminator(review);
      } else if (editable) updated += "\r";
      else return false;
    }
    updated += text;
    previousEditable = editable;
    if (review && !editable) review.editableIndex = undefined;
    return true;
  };
  const boundaryError = (editIndex: number): FileEditOutcome => fail({
    ok: false, editIndex,
    error: `edit ${editIndex + 1}: cannot preserve line endings at a splice boundary; include both line endings in one edit`
  });
  let cursor = 0;
  let previousEditIndex = 0;
  for (const { range, editIndex, strictness } of planned) {
    if (!append(raw.slice(cursor, shape.offset(range.start)), false)) return boundaryError(previousEditIndex);
    const replacement = range.replacement.replace(/\n/gu, shape.ending(range.start, range.end));
    // An editable chunk can always repair its boundary by extending its own first newline.
    // When the *previous* edit is extended, the current edit starts after that extra unit.
    const afterStart = updated.length + (previousEditable && updated.endsWith("\r") && replacement.startsWith("\n") ? 1 : 0);
    append(replacement, true);
    if (planned.length * raw.length * 4 <= MAX_EDIT_REVIEW_UNITS) editRanges.push([shape.offset(range.start), shape.offset(range.end), afterStart, updated.length]);
    if (review) {
      const before = mappedBeforeSpan(raw, shape, range.start, range.end, review);
      if (cursor < before.start) review.parents.push({ fieldId: "f1", start: cursor, end: before.start });
      const input = { fieldId: `f${4 + editIndex * 2}`, start: 0, end: edits[editIndex]!.newString.length };
      review.parents.push(before, { fieldId: `f${3 + editIndex * 2}`, start: 0, end: edits[editIndex]!.oldString.length }, input);
      review.replacements.push({ editIndex, before, after: { fieldId: "f2", start: afterStart, end: updated.length }, input, strictness });
      if (replacement.length > 0) review.editableIndex = review.replacements.length - 1;
    }
    cursor = shape.offset(range.end);
    previousEditIndex = editIndex;
  }
  if (!append(raw.slice(cursor), false)) return boundaryError(previousEditIndex);
  if (review && cursor < raw.length) review.parents.push({ fieldId: "f1", start: cursor, end: raw.length });
  return { ok: true, updated, applied, editRanges: raw.includes("\r") || updated.includes("\r") ? [] : editRanges, ...(skipped.length > 0 ? { skipped } : {}) };
}

/** Why the places an edit matched cannot be used, or undefined when they can: more than one, or nested differently. */
function refuseMatches(
  index: number,
  edit: FileEditRequest,
  matches: readonly MatchRange[],
  bodyLines: readonly string[]
): { readonly index: number; readonly error: string; readonly parts: CoreReviewPart[] } | undefined {
  const isReplaceAll = declaredField(edit, "replaceAll") === true; // the edit's flag: one only Object.prototype holds is not set
  // The review shows text of the file only as a mapped span, so its part of the message holds none.
  const refusal = (text: string, fromFile: string) => ({ index, error: `${text}\n${fromFile}`, parts: [{ kind: "literal" as const, text }] });
  if (matches.length > 1 && !isReplaceAll) {
    const shown = matches.slice(0, MAX_PLACES_SHOWN);
    const lines = shown.map((match) => match.line).join(", ");
    return refusal(
      `edit ${index + 1}: oldString matches ${matches.length} times (lines ${lines}${matches.length > MAX_PLACES_SHOWN ? ", …" : ""}). ` +
        `Include surrounding context to make it unique, or pass replaceAll:true.`,
      shown.map(({ line }) => `  line ${line}, ${placeOf(line, bodyLines)}`).join("\n")
    );
  }
  const nested = matches.find((match) => match.isNestedDifferently === true);
  if (nested === undefined) return undefined;
  return refusal(
    `edit ${index + 1}: the lines of oldString are at line ${nested.line}, but the file nests them differently, so the ` +
      `indentation of newString has no certain place. Copy the lines exactly as they are in the file.`,
    numberedLines(bodyLines, nested.line - 1, canonicalizeFilePattern(edit.oldString).replace(/\n$/u, "").split("\n").length)
  );
}

const MAX_PLACES_SHOWN = 8;
const MAX_LINES_SHOWN = 12;

/** What tells one match from another: the line that encloses it, else the line above it. */
function placeOf(line: number, bodyLines: readonly string[]): string {
  const depth = leadingWhitespace(bodyLines[line - 1] ?? "").length;
  let above: string | undefined;
  for (let at = line - 2; at >= 0; at -= 1) {
    const text = bodyLines[at] ?? "";
    if (text.trim() === "") continue;
    above ??= text;
    if (depth === 0) break;
    if (leadingWhitespace(text).length < depth) return `inside ${quoted(text)}`;
  }
  return above === undefined ? "the first line with text" : `below ${quoted(above)}`;
}

function quoted(line: string): string {
  const text = line.trim();
  return JSON.stringify(text.length > 120 ? `${textStart(text, 120)}…` : text);
}

/** Up to {@link MAX_LINES_SHOWN} lines of the file with their numbers; a tab is shown as an arrow. */
function numberedLines(bodyLines: readonly string[], from: number, count: number): string {
  const to = Math.min(bodyLines.length, from + Math.min(count, MAX_LINES_SHOWN));
  const width = String(to).length;
  return bodyLines
    .slice(from, to)
    .map((line, k) => `${String(from + k + 1).padStart(width, " ")}| ${line.replace(/\t/gu, "→\t")}`)
    .join("\n");
}

function closestLineWindow(bodyLines: readonly string[], oldText: string): string | undefined {
  const lineKey = (line: string): string => line.trim().replace(/\s+/gu, " ");
  const want = oldText.replace(/\n$/u, "").split("\n");
  const keys = want.map(lineKey);
  const anchor = keys.findIndex((k) => k.length >= 3);
  if (anchor === -1) return undefined;
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < bodyLines.length; i += 1) {
    if (lineKey(bodyLines[i] ?? "") !== keys[anchor]) continue;
    const start = i - anchor;
    let score = 0;
    for (let j = 0; j < keys.length; j += 1) {
      if (start + j >= 0 && start + j < bodyLines.length && lineKey(bodyLines[start + j] ?? "") === keys[j]) score += 1;
    }
    if (score > bestScore) {
      best = start;
      bestScore = score;
    }
  }
  if (best === -1) {
    const needle = keys[anchor]!.slice(0, 40);
    const at = bodyLines.findIndex((line) => lineKey(line).includes(needle));
    if (at === -1) return undefined;
    best = Math.max(0, at - anchor);
  }
  const from = Math.max(0, best);
  const lineCount = Math.max(want.length, 3);
  const to = Math.min(bodyLines.length, from + Math.min(lineCount, MAX_LINES_SHOWN));
  const sameOnTrim = bestScore === keys.length && bestScore > 0;
  const why = sameOnTrim
    ? "The same lines exist with different indentation or spacing"
    : `Closest lines (${bestScore}/${keys.length} lines match ignoring whitespace)`;
  return `${why}, lines ${from + 1}-${to} (tabs shown as →):\n${numberedLines(bodyLines, from, lineCount)}`;
}

// The read that never takes a field from Object.prototype (PPOLL-RUNTIME). At the end so that no line above it moves (the docs cite this file by line number).
import { declaredField } from "./declared-field.js";

// K1 source-review data contract; implementations belong to the following Core phase.
import { structuredUnifiedDiff } from "./unified-diff.js";
import type { CoreReviewSpan, CoreDiffReview, CoreReviewSource, CoreReviewPart, CoreReviewRow } from "./unified-diff.js";

/**
 * Where one applied edit landed: the span it replaced in the original text, the span it produced in the edited
 * text, and the new-string span it came from, with the edit's index and the strictness it matched with.
 */
export interface CoreEditReplacement {
  readonly editIndex: number;
  readonly before: CoreReviewSpan;
  readonly after: CoreReviewSpan;
  readonly input: CoreReviewSpan;
  readonly strictness: FileEditStrictness;
}
/**
 * What `applyFileEditsForReview` returns: the edit outcome, planned as `applyFileEdits` plans it; a diff review
 * of the change that quotes its sources exactly, or the reason none could be built; and where each edit landed.
 */
export interface CoreFileEditReview {
  readonly outcome: FileEditOutcome;
  readonly display: CoreDiffReview;
  readonly replacements: readonly CoreEditReplacement[];
}

interface EditReviewCapture {
  diagnostic: CoreReviewPart[];
  replacements: CoreEditReplacement[];
  parents: CoreReviewSpan[];
  editableIndex: number | undefined;
  invalidInput: boolean;
  sourceMapFailed: boolean;
  budget: boolean;
  mappingUnits: number;
}

const MAX_EDIT_REVIEW_UNITS = 1_000_000;

/** Check the planner's offset mapping, not a second approximate match of the edit text. */
function mappedBeforeSpan(raw: string, shape: ReturnType<typeof fileEditTextMap>, start: number, end: number, review: EditReviewCapture): CoreReviewSpan {
  const from = shape.offset(start), to = shape.offset(end);
  const span = { fieldId: "f1", start: from, end: to };
  if (![start, end, from, to].every(Number.isSafeInteger) || start < 0 || end < start || end > shape.body.length
    || from < 0 || to < from || to > raw.length) {
    review.sourceMapFailed = true;
    return span;
  }
  review.mappingUnits += from + to;
  if (review.mappingUnits > MAX_EDIT_REVIEW_UNITS) { review.budget = true; return span; }
  if (canonicalizeFilePattern(raw.slice(0, from)) !== shape.body.slice(0, start)
    || canonicalizeFilePattern(raw.slice(0, to)) !== shape.body.slice(0, end)) review.sourceMapFailed = true;
  return span;
}

/** A repaired LF belongs to the preceding edited terminator, even across zero-length deletions. */
function extendEditedTerminator(review: EditReviewCapture): void {
  const index = review.editableIndex;
  const replacement = index === undefined ? undefined : review.replacements[index];
  if (index === undefined || replacement === undefined) { review.sourceMapFailed = true; return; }
  review.replacements[index] = { ...replacement, after: { ...replacement.after, end: replacement.after.end + 1 } };
  for (let i = index + 1; i < review.replacements.length; i += 1) {
    const empty = review.replacements[i]!;
    if (empty.after.start !== empty.after.end) { review.sourceMapFailed = true; return; }
    review.replacements[i] = { ...empty, after: { ...empty.after, start: empty.after.start + 1, end: empty.after.end + 1 } };
  }
}

function validReviewSpan(sources: readonly CoreReviewSource[], span: CoreReviewSpan): boolean {
  const original = sources.find((source) => source.fieldId === span.fieldId)?.original;
  if (original === undefined || !Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)
    || span.start < 0 || span.end < span.start || span.end > original.length) return false;
  return [span.start, span.end].every((offset) => {
    const high = original.charCodeAt(offset - 1), low = original.charCodeAt(offset);
    return !(high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff);
  });
}

/**
 * Observe the same all-or-nothing plan as applyFileEdits. Originals precede canonicalization;
 * the semantic after boundary is explicitly derived, not a copy of a replacement input leaf.
 */
export function applyFileEditsForReview(raw: string, edits: readonly FileEditRequest[]): CoreFileEditReview {
  const sources: CoreReviewSource[] = [
    { fieldId: "f0", original: "", role: "path" },
    { fieldId: "f1", original: raw, role: "before" }
  ];
  const capture: EditReviewCapture = { diagnostic: [], replacements: [], parents: [], editableIndex: undefined,
    invalidInput: false, sourceMapFailed: false, budget: false, mappingUnits: 0 };
  let outcome: FileEditOutcome | undefined;
  const unavailable = (reason: Extract<CoreDiffReview, { status: "unavailable" }>["reason"]): CoreFileEditReview => ({
    outcome: outcome!, display: { status: "unavailable", reason, sources }, replacements: []
  });
  try {
    for (let index = 0; index < edits.length; index += 1) {
      sources.push({ fieldId: `f${3 + index * 2}`, original: edits[index]!.oldString, role: "edit-old" },
        { fieldId: `f${4 + index * 2}`, original: edits[index]!.newString, role: "edit-new" });
    }
    try { for (const source of sources) assertFileEditText(source.original); }
    catch { capture.invalidInput = true; }
    capture.budget = sources.reduce((sum, source) => sum + source.original.length, 0) > MAX_EDIT_REVIEW_UNITS || edits.length > 10_000;
    outcome = planFileEdits(raw, edits, capture.invalidInput || capture.budget ? undefined : capture);
    if (outcome.ok) sources.splice(2, 0, { fieldId: "f2", original: outcome.updated, role: "after", derivedFrom: capture.parents });
    if (capture.invalidInput) return unavailable("invalid-input");
    if (capture.sourceMapFailed) return unavailable("source-map");
    if (capture.budget || sources.reduce((sum, source) => sum + source.original.length, 0) > MAX_EDIT_REVIEW_UNITS) return unavailable("budget");

    const leafRows: CoreReviewRow[] = [];
    const leaves: CoreReviewSpan[] = [];
    for (const source of sources) {
      if (source.role !== "edit-old" && source.role !== "edit-new") continue;
      const span = { fieldId: source.fieldId, start: 0, end: source.original.length };
      const kind = source.role === "edit-old" ? "del" : "add";
      leaves.push(span);
      leafRows.push({ rowId: `e${leafRows.length}`, kind, required: true, parts: [
        { kind: "literal", text: kind === "del" ? "-" : "+" }, { kind: "source", span, quote: "none" }
      ] });
    }
    if (!outcome.ok) {
      if (capture.diagnostic.length === 0) return unavailable("source-map");
      const diagnosticSpans = capture.diagnostic.flatMap((part) => part.kind === "source" ? [part.span] : []);
      if (!diagnosticSpans.every((span) => validReviewSpan(sources, span))) return unavailable("source-map");
      return { outcome, replacements: [], display: { status: "complete", document: { sources,
        rows: [{ rowId: "d0", kind: "diagnostic", parts: capture.diagnostic, required: true }, ...leafRows],
        required: [...diagnosticSpans, ...leaves] } } };
    }

    const result = structuredUnifiedDiff("", raw, outcome.updated);
    if (result.status === "unavailable") return unavailable(result.reason);
    const mapped = [...capture.parents, ...capture.replacements.flatMap((r) => [r.before, r.after, r.input])];
    if (!mapped.every((span) => validReviewSpan(sources, span))) return unavailable("source-map");
    // Source order is semantic splice order, not request order; every unchanged run is exact.
    // Transformed spans deliberately name full before/old/new inputs rather than guessed characters.
    return { outcome, replacements: capture.replacements, display: { status: result.status, document: { sources,
      rows: [...result.document.rows, ...leafRows], required: [...result.document.required, ...leaves] } } };
  } catch (error) {
    // Well-typed callers receive a typed failure even if an internal mapping operation fails.
    outcome ??= { ok: false, error: error instanceof Error ? error.message : "", editIndex: 0 };
    return unavailable("source-map");
  }
}
import { textStart } from "./society-text-cut.js";


/**
 * Puts the replacement of an edit at the indentation of the file, when the edit was matched without looking at
 * indentation. The matched lines say how: line by line, the indentation the patch uses stands for the one the file has.
 *
 * That works only while both nest the lines alike. A line that is inside a block in the patch and beside it in the file
 * would come back in the wrong block, in some languages without any error. Then there is no answer, and the edit is
 * refused.
 */

/** The spaces and tabs a line starts with. */
export function leadingWhitespace(line: string): string {
  return /^[ \t]*/u.exec(line)?.[0] ?? "";
}

/** One depth of the matched lines: its indentation in the patch and in the file, as text and in columns. */
interface Level {
  readonly from: string;
  readonly to: string;
  readonly fromColumns: number;
  readonly toColumns: number;
}

const TAB_COLUMNS = 8;

/** The column the text of a line starts in. */
function columnsOf(indent: string): number {
  let columns = 0;
  for (const char of indent) columns += char === "\t" ? TAB_COLUMNS - (columns % TAB_COLUMNS) : 1;
  return columns;
}

/**
 * `newString` with the indentation of the file, for a match of `patternLines` at `fileLines[first]`; undefined when the
 * file nests the matched lines differently, or when a new line stands at a depth that cannot be placed.
 */
export function reindentToFile(
  newString: string,
  patternLines: readonly string[],
  fileLines: readonly string[],
  first: number,
): string | undefined {
  const pairs = patternLines.flatMap((line, index): Pair[] =>
    line.trim() === ""
      ? []
      : [{ from: leadingWhitespace(line), to: leadingWhitespace(fileLines[first + index] ?? "") }],
  );
  if (pairs.every(isSame)) return newString;
  const style = styleOf(
    newString,
    patternLines,
    fileLines.slice(first, first + patternLines.length),
  );
  if (style !== "patch") return style === "file" ? newString : undefined;

  const lines = newString.split("\n");
  const place = placer(
    pairs,
    lines.filter((line) => line.trim() !== "").map(leadingWhitespace),
    fileLines,
  );
  if (place === undefined) return undefined;
  const placed: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      placed.push(line);
      continue;
    }
    const indent = leadingWhitespace(line);
    const target = place(indent);
    if (target === undefined) return undefined;
    placed.push(`${target}${line.slice(indent.length)}`);
  }
  return placed.join("\n");
}

/**
 * Whose indentation `newString` is written in. It is the patch's, unless its first line stands where the file has the
 * first matched line and the patch does not. Then the lines it keeps tell, and without one nothing does.
 */
function styleOf(
  newString: string,
  patternLines: readonly string[],
  fileLines: readonly string[],
): "patch" | "file" | undefined {
  const hasText = (line: string) => line.trim() !== "";
  const lines = newString.split("\n").filter(hasText);
  const start = (from: readonly string[]) => leadingWhitespace(from.find(hasText) ?? "");
  if (
    lines.length === 0 ||
    start(lines) === start(patternLines) ||
    start(lines) !== start(fileLines)
  )
    return "patch";
  const inPatch = new Set(patternLines.map((line) => line.trimEnd()));
  const inFile = new Set(fileLines.map((line) => line.trimEnd()));
  const kept = lines
    .map((line) => line.trimEnd())
    .filter((line) => inPatch.has(line) || inFile.has(line));
  return kept.some((line) => !inPatch.has(line)) && kept.every((line) => inFile.has(line))
    ? "file"
    : undefined;
}

/** The indentation of one matched line in the patch and in the file. */
interface Pair {
  readonly from: string;
  readonly to: string;
}

const isSame = ({ from, to }: Pair): boolean => from === to;

/** The depths of the matched lines, shallowest first, or undefined when patch and file do not nest them alike. */
function levelsOf(pairs: readonly Pair[]): Level[] | undefined {
  const known = new Map<string, string>();
  for (const { from, to } of pairs) {
    if ((known.get(from) ?? to) !== to) return undefined;
    known.set(from, to);
  }
  const levels = [...known]
    .map(([from, to]) => ({ from, to, fromColumns: columnsOf(from), toColumns: columnsOf(to) }))
    .sort((a, b) => a.fromColumns - b.fromColumns);
  const isDeeper = (level: Level, index: number) => {
    const above = levels[index - 1];
    return (
      above === undefined ||
      (level.fromColumns > above.fromColumns && level.toColumns > above.toColumns)
    );
  };
  return levels.every(isDeeper) ? levels : undefined;
}

/** Says for an indentation of the patch which one it is in the file; undefined when the two nest differently. */
function placer(
  pairs: readonly Pair[],
  newIndents: readonly string[],
  fileLines: readonly string[],
): ((indent: string) => string | undefined) | undefined {
  const [head, ...others] = pairs;
  // Copied from where its text starts, the first line lost its indentation and the others kept theirs.
  if (head?.from === "" && others.every(isSame) && others.some(({ from }) => from !== ""))
    return (indent) => (indent === "" ? head.to : indent);

  const levels = levelsOf(pairs);
  const top = levels?.[0];
  if (levels === undefined || top === undefined) return undefined;
  const known = new Map(levels.map(({ from, to }) => [from, to]));
  const shift = top.toColumns - top.fromColumns;
  const isPlainShift =
    levels.every((level) => level.toColumns - level.fromColumns === shift) &&
    [...newIndents, ...levels.flatMap(({ from, to }) => [from, to])].every(
      (indent) => !indent.includes("\t"),
    );
  const step = isPlainShift ? undefined : stepOf(levels, newIndents, fileLines);

  return (indent) => {
    const exact = known.get(indent);
    if (exact !== undefined) return exact;
    const columns = columnsOf(indent);
    if (isPlainShift) return columns + shift >= 0 ? " ".repeat(columns + shift) : undefined;
    if (step === undefined) return undefined;
    const shallower = levels.filter(({ fromColumns }) => fromColumns < columns).at(-1);
    if (shallower !== undefined) {
      const extra = columns - shallower.fromColumns;
      // What is left of a whole step lines text up, and is spaces in every style.
      return (
        shallower.to +
        step.to.repeat(Math.floor(extra / step.fromColumns)) +
        " ".repeat(extra % step.fromColumns)
      );
    }
    const steps = (top.fromColumns - columns) / step.fromColumns;
    if (!Number.isInteger(steps)) return undefined;
    const removed = step.to.repeat(steps);
    return top.to.endsWith(removed) ? top.to.slice(0, top.to.length - removed.length) : undefined;
  };
}

/** One step of depth: its columns in the patch, and its text in the file. */
function stepOf(
  levels: readonly Level[],
  newIndents: readonly string[],
  fileLines: readonly string[],
): { readonly fromColumns: number; readonly to: string } | undefined {
  const top = levels[0];
  if (top === undefined) return undefined;
  const distances = [...levels.map(({ fromColumns }) => fromColumns), ...newIndents.map(columnsOf)]
    .map((width) => Math.abs(width - top.fromColumns))
    .filter((distance) => distance > 0);
  const common = distances.reduce((a, b) => greatestCommonDivisor(a, b), 0);
  // One column is no step: a line is lined up with the text above it. The even distances are left.
  const fromColumns =
    common === 1
      ? distances
          .filter((distance) => distance % 2 === 0)
          .reduce((a, b) => greatestCommonDivisor(a, b), 0)
      : common;
  if (fromColumns === 0) return undefined;
  const next = levels[1];
  if (next === undefined) {
    const to = top.to.includes("\t") ? "\t" : stepOfFile(fileLines);
    return to === undefined ? undefined : { fromColumns, to };
  }
  const steps = (next.fromColumns - top.fromColumns) / fromColumns;
  const added = next.to.startsWith(top.to) ? next.to.slice(top.to.length) : "";
  const to = added.slice(0, added.length / steps);
  return to !== "" && to.repeat(steps) === added ? { fromColumns, to } : undefined;
}

/** The least indentation in the file: a tab, or two or more spaces. */
function stepOfFile(fileLines: readonly string[]): string | undefined {
  let least: string | undefined;
  for (const line of fileLines) {
    if (line.trim() === "") continue;
    const indent = leadingWhitespace(line);
    if (indent.startsWith("\t")) return "\t";
    if (indent.length > 1 && indent.length < (least?.length ?? Number.POSITIVE_INFINITY))
      least = indent;
  }
  return least;
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}
