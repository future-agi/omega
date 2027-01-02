/**
 * salience-output-compressor.ts — Information-theoretic structured compression for verbose command streams.
 *
 * Grounded in Shannon (1948) surprisal / redundancy removal and compiler diagnostic extraction:
 *   1. Resolves carriage-return (`\r`) progress-bar overwrite frames so multi-kilobyte progress bars
 *      collapse cleanly to their final visual frame.
 *   2. Joins lines that are exactly the same and directly behind each other into one with their count. Lines that differ
 *      in anything, a digit too, are never joined: a table, a log or a list of commits is not repetitive.
 *   3. Extracts high-salience diagnostic hunks (errors, stack frames, assertion diffs, compiler
 *      `file:line:col` pointers, failing test summaries) with original 1-based line numbers from any
 *      omitted middle span so mid-log failures are surfaced immediately without extra paging turns.
 *
 * Pure and deterministic: zero clock, zero I/O, zero model calls. `spillCommandOutput` uses it only for an
 * output over its budget, and then saves the full raw output.
 */

import { runAtOnce, type Steps } from "./run-in-steps.js";

/** Limits for what is kept of a long output: how many lines around an error, and how many characters in all. */
export interface SalienceCompressionOptions {
  /** How many lines that are exactly the same, directly behind each other, are joined into one. Default 5. */
  readonly minRepeatRun?: number;
  /** Maximum characters for extracted mid-span diagnostic hunks. Default 3200. */
  readonly maxSalienceChars?: number;
  /** Context lines kept before and after each high-salience anchor. Default 2. */
  readonly contextRadius?: number;
}

export interface CollapsedStreamResult {
  /** The text, with a mark in the place of each thing that was left out: how much, and which lines. */
  readonly text: string;
  /** Number of carriage-return overwrite frames discarded. */
  readonly progressFramesCollapsed: number;
  /** Number of lines left out because they are exactly the one above them. */
  readonly repetitiveLinesCollapsed: number;
}

export interface SalientHunkExtraction {
  /** Formatted diagnostic hunks with 1-based original line numbers, or empty string when none found. */
  readonly text: string;
  /** Number of high-salience anchor lines surfaced. */
  readonly anchorCount: number;
}

const HIGH_SALIENCE_PATTERNS: readonly RegExp[] = [
  /\b(?:fatal|error|err!|exception|traceback|panic|segfault|segmentation fault|assertionerror|syntaxerror|typeerror|nameerror|importerror|modulenotfounderror|valueerror|keyerror|attributeerror|indexerror|runtimeerror|referenceerror|rangeerror|undefined reference|unresolved external|cannot find|no such file|permission denied|command not found|not found|failed|fail:|eacces|enoent|eaddrinuse|oom|killed)\b/iu,
  /^(?:E\s+|FAILED\s+|FAIL\s+|\s*>\s+assert\b|@@ -\d+)/u,
  /\bexit(?:ed with)?\s+(?:code|status)\s+[1-9]\d*\b/iu,
  /\b(?:expected|actual)\s*:/iu,
  /^diff --git\s/u,
];

const MEDIUM_SALIENCE_PATTERNS: readonly RegExp[] = [
  /^\s+File "[^"]+", line \d+/u,
  /^\s+at\s+\S+\s*\([^)]+:\d+(?::\d+)?\)/u,
  /[A-Za-z0-9_./-]\.[A-Za-z0-9]+:\d+(?::\d+)?:/u,
  /\b(?:warning:|warn:|test result:|tests?:|passed|failures?:|errors?:)\b/iu,
  /^(?:---|\+\+\+)\s+\S+/u,
];

/** A count of failures that is not zero. It decides also for a line that ends with "passed". */
const FAILURE_COUNT = /\b[1-9]\d*\s+(?:failed|failures?|failing|errors?)\b|\b(?:failed|failures?|errors?)\s?[:=]\s?[1-9]/iu;

/** A line that says something went well, whatever the name of the test in it says. */
const PASSING_LINE = /^(?:ok\b|PASS(?:ED)?\b|[✓✔√]|\[\s{0,12}(?:ok|OK|pass(?:ed)?|PASS(?:ED)?)\s{0,12}\])|(?:^|[\s.…:])(?:ok|pass|passed|PASS|PASSED|OK)$/u;

/** How tools name a failure itself, not only talk about one. */
const FAILURE_PATTERNS: readonly RegExp[] = [
  /^Traceback \(most recent call last\)/u,
  /^(?:[A-Za-z_]\w{0,80}\.){0,12}[A-Z]\w{0,80}(?:Error|Exception)(?::|$)/u,
  /\b(?:error|fatal)(?:\[\w{1,20}\])?(?:\s[A-Z]{1,6}\d{1,6})?:/iu,
  /^(?:E\s{2,}|FAILED\b|FAIL\b|--- FAIL|[✗✘×]|not ok\b|npm (?:ERR!|error)\s)/u,
  /\b(?:panicked at|assertion failed|undefined reference to|segmentation fault|core dumped)\b/iu,
];

/** "0 errors" and "failed: 0" name no failure. */
const NO_FAILURES = /\b(?:0|no|zero|without)\s(?:errors?|failed|failures?|failing|exceptions?)\b|\b(?:errors?|failed|failures?)\s?[:=]\s?0\b/giu;

/** Characters of a line that are looked at; a longer line is data. */
const SCORED_CHARS = 2_000;
const FAILURE_SCORE = 20;
const ANCHOR_SCORE = 10;

/**
 * Resolve terminal carriage-return (`\r`) overwrites inside each newline-delimited line so progress
 * bars (e.g., curl, pip, wget, docker pull) keep only their final visible text.
 */
export function resolveCarriageReturnFrames(text: string): { readonly text: string; readonly framesCollapsed: number } {
  if (!text.includes("\r")) return { text, framesCollapsed: 0 };
  // Normalize CRLF first so legitimate Windows line endings are untouched.
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.includes("\r")) return { text: normalized, framesCollapsed: 0 };
  const lines = normalized.split("\n");
  let framesCollapsed = 0;
  const out: string[] = [];
  for (const line of lines) {
    if (!line.includes("\r")) {
      out.push(line);
      continue;
    }
    const frames = line.split("\r");
    // Keep the last non-empty frame, falling back to the final empty frame if all were empty.
    let kept = frames[frames.length - 1] ?? "";
    if (kept.length === 0) {
      for (let i = frames.length - 2; i >= 0; i -= 1) {
        if ((frames[i]?.length ?? 0) > 0) {
          kept = frames[i]!;
          break;
        }
      }
    }
    framesCollapsed += Math.max(0, frames.length - 1);
    out.push(kept);
  }
  return { text: out.join("\n"), framesCollapsed };
}

/**
 * Join what repeats exactly: a line that comes again and again, unchanged, and the states of a line that a program wrote
 * over with a carriage return (`\r`), of which the last one stays. A mark says how much is left out in its place. Every
 * other line stays as it is, and so does a text without any line end: its carriage returns can be the line ends of a file.
 */
export function collapseTerminalProgressAndRepeats(
  text: string,
  options: SalienceCompressionOptions = {}
): CollapsedStreamResult {
  return runAtOnce(collapsingTerminalProgressAndRepeats(text, options));
}

/** {@link collapseTerminalProgressAndRepeats} for `runInSteps`. */
export function* collapsingTerminalProgressAndRepeats(
  text: string,
  options: SalienceCompressionOptions = {}
): Steps<CollapsedStreamResult> {
  if (!text.includes("\n")) return { text, progressFramesCollapsed: 0, repetitiveLinesCollapsed: 0 };
  const minRepeatRun = Math.max(3, Math.floor(options.minRepeatRun ?? 5));
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const out: string[] = [];
  let progressFramesCollapsed = 0;
  let repetitiveLinesCollapsed = 0;
  let next = 0;
  for (let i = 0; i < lines.length; ) {
    if (i >= next) {
      yield;
      next = i + SHORT_LINES_A_STEP;
    }
    const line = lines[i]!;
    let j = i + 1;
    while (j < lines.length && line.length > 0 && lines[j] === line) j += 1;
    const again = j - i - 1;
    const shown = resolveCarriageReturnFrames(line);
    const states = shown.framesCollapsed > 0
      ? `[… ${shown.framesCollapsed} earlier ${shown.framesCollapsed === 1 ? "state" : "states"} of line ${i + 1}, written over with a carriage return, left out …]`
      : undefined;
    if (again + 1 >= minRepeatRun) {
      out.push(shown.text, ...(states === undefined ? [] : [states]), `[… the line above ${again} times more, lines ${i + 2}-${j} …]`);
      progressFramesCollapsed += shown.framesCollapsed * (again + 1);
      repetitiveLinesCollapsed += again;
      i = j;
      continue;
    }
    out.push(shown.text, ...(states === undefined ? [] : [states]));
    progressFramesCollapsed += shown.framesCollapsed;
    i += 1;
  }
  return progressFramesCollapsed + repetitiveLinesCollapsed === 0
    ? { text, progressFramesCollapsed, repetitiveLinesCollapsed }
    : { text: out.join("\n"), progressFramesCollapsed, repetitiveLinesCollapsed };
}

/**
 * Diagnostic salience score for a single output line: 0 for boilerplate and for a line that reports a success, 10 or more
 * for a line that may name a failure, 20 or more for one that does.
 */
export function scoreLineSalience(line: string): number {
  const trimmed = line.slice(0, SCORED_CHARS).trim();
  if (trimmed.length === 0) return 0;
  const hasFailureCount = FAILURE_COUNT.test(trimmed);
  if (!hasFailureCount && PASSING_LINE.test(trimmed)) return 0;
  const isFailure = hasFailureCount || FAILURE_PATTERNS.some((pattern) => pattern.test(trimmed));
  const isAnchor = isFailure || HIGH_SALIENCE_PATTERNS.some((pattern) => pattern.test(wordsOf(trimmed)));
  const isRelated = MEDIUM_SALIENCE_PATTERNS.some((pattern) => pattern.test(trimmed));
  return (isFailure ? FAILURE_SCORE : isAnchor ? ANCHOR_SCORE : 0) + (isRelated ? 4 : 0);
}

/** The line without counts of zero and without file names: `src/error.ts` is no error. */
function wordsOf(line: string): string {
  return line
    .replace(NO_FAILURES, " ")
    .split(" ")
    .filter((word) => !/[/\\]|\.[A-Za-z]{1,5}$/u.test(word))
    .join(" ");
}

/**
 * Extract high-salience diagnostic hunks (with original 1-based line numbers) from an omitted middle
 * span of `fullText` (`[omittedStart, omittedEnd)`), so compiler/runtime/test failures buried in the
 * middle of a large log are surfaced immediately inline.
 *
 * When not all of them fit, lines that name a failure go before lines that only may, and in each group the first and
 * the last before the ones between them: the first is most often the cause, the last the summary. Between the hunks
 * stand the exact numbers of lines and bytes that are still not shown.
 */
export function extractSalientDiagnosticHunks(
  fullText: string,
  omittedStart: number,
  omittedEnd: number,
  options: SalienceCompressionOptions = {}
): SalientHunkExtraction {
  return runAtOnce(extractingSalientHunks(fullText, omittedStart, omittedEnd, options));
}

/** After how many lines of a text that is only compared line by line it may pause. */
const SHORT_LINES_A_STEP = 50_000;
/** After how many lines the search may pause. */
const LINES_A_STEP = 2_000;

/** {@link extractSalientDiagnosticHunks} for `runInSteps`: it tries several patterns on each line of the span. */
export function* extractingSalientHunks(
  fullText: string,
  omittedStart: number,
  omittedEnd: number,
  options: SalienceCompressionOptions = {}
): Steps<SalientHunkExtraction> {
  const maxChars = Math.max(0, Math.floor(options.maxSalienceChars ?? 3_200));
  const radius = Math.max(0, Math.min(4, Math.floor(options.contextRadius ?? 2)));
  const nothing = { text: "", anchorCount: 0 };
  if (maxChars < 120 || omittedEnd <= omittedStart) return nothing;

  const omitted = fullText.slice(omittedStart, omittedEnd);
  const lines = omitted.split("\n");
  // After a last line break no line begins here: the next one is already in the tail.
  const endsWithBreak = lines.at(-1) === "";
  if (endsWithBreak) lines.pop();
  const failures: number[] = [];
  const others: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (index % LINES_A_STEP === LINES_A_STEP - 1) yield;
    const score = scoreLineSalience(line);
    if (score >= FAILURE_SCORE) failures.push(index);
    else if (score >= ANCHOR_SCORE) others.push(index);
  }
  const anchors = [...fromBothEnds(failures), ...fromBothEnds(others)].slice(0, MAX_ANCHORS);
  if (anchors.length === 0) return nothing;

  const span: OmittedSpan = {
    lines,
    firstLine: countLineBreaks(fullText, omittedStart) + 1,
    bytes: Buffer.byteLength(omitted, "utf8"),
    endsWithBreak,
    maxLineChars: Math.min(260, Math.floor(maxChars / 3)),
  };
  let shown: ReadonlySet<number> = new Set();
  for (const anchor of anchors) {
    const around = range(Math.max(0, anchor - radius), endOfReport(lines, anchor, radius));
    for (const wanted of [around, [anchor]]) {
      const more = new Set([...shown, ...wanted]);
      if (more.size === shown.size) break;
      if (renderHunks(span, more, "longest").length > maxChars) continue;
      shown = more;
      break;
    }
  }
  if (shown.size === 0) {
    const [first = 0] = anchors;
    return { text: textStart(`${HUNKS_HEADER}\n${numberedLine(span, first)}`, maxChars), anchorCount: 1 };
  }
  const all = new Set([...failures, ...others]);
  return { text: renderHunks(span, shown, "exact"), anchorCount: [...shown].filter((index) => all.has(index)).length };
}

const HUNKS_HEADER = "[Salience-extracted diagnostics from omitted middle span]";
/** Anchors that are tried. Far fewer fit. */
const MAX_ANCHORS = 64;
/** Lines of one report, such as a compiler's excerpt of the code, that follow its first line. */
const MAX_REPORT_LINES = 8;

interface OmittedSpan {
  readonly lines: readonly string[];
  /** The number of its first line in the whole output. */
  readonly firstLine: number;
  readonly bytes: number;
  readonly endsWithBreak: boolean;
  readonly maxLineChars: number;
}

function countLineBreaks(text: string, end: number): number {
  let count = 0;
  for (let at = text.indexOf("\n"); at !== -1 && at < end; at = text.indexOf("\n", at + 1)) count += 1;
  return count;
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** The first, the last, the second, the last but one, and so on. */
function fromBothEnds(indexes: readonly number[]): number[] {
  const count = Math.min(indexes.length, MAX_ANCHORS);
  return Array.from({ length: count }, (_, step) => {
    const from = Math.floor(step / 2);
    return indexes[step % 2 === 0 ? from : indexes.length - 1 - from] ?? 0;
  });
}

/** The last line that belongs to the anchor: `radius` lines on, and further while lines are indented under it. */
function endOfReport(lines: readonly string[], anchor: number, radius: number): number {
  let end = anchor;
  while (end - anchor < MAX_REPORT_LINES && /^(?:\s+\S|[|^])/u.test(lines[end + 1] ?? "")) end += 1;
  return Math.min(lines.length - 1, Math.max(end, anchor + radius));
}

function numberedLine({ lines, firstLine, maxLineChars }: OmittedSpan, index: number): string {
  const line = lines[index] ?? "";
  return `L${firstLine + index}: ${line.length > maxLineChars ? `${textStart(line, maxLineChars)}…` : line}`;
}

/**
 * The shown lines in the order of the output, with what is missing between them. `"longest"` writes the largest numbers a
 * gap can have, for a length that the exact text never exceeds, without counting bytes each time.
 */
function renderHunks(span: OmittedSpan, shown: ReadonlySet<number>, gaps: "exact" | "longest"): string {
  const { lines, firstLine, endsWithBreak } = span;
  const parts = [HUNKS_HEADER];
  const missing = (from: number, to: number) => {
    if (from > to) return;
    const hasBreak = endsWithBreak || to < lines.length - 1;
    const [count, bytes] =
      gaps === "longest"
        ? [lines.length, span.bytes]
        : [to - from + 1, Buffer.byteLength(lines.slice(from, to + 1).join("\n"), "utf8") + (hasBreak ? 1 : 0)];
    parts.push(`[… ${count} lines, ${bytes} bytes not shown …]`);
  };
  let next = 0;
  const sorted = [...shown].sort((a, b) => a - b);
  for (const [position, index] of sorted.entries()) {
    if (position === 0 || index !== next) {
      missing(next, index - 1);
      let last = index;
      while (shown.has(last + 1)) last += 1;
      parts.push(`--- lines ${firstLine + index}-${firstLine + last} ---`);
    }
    parts.push(numberedLine(span, index));
    next = index + 1;
  }
  missing(next, lines.length - 1);
  return parts.join("\n");
}

import { textStart } from "./society-text-cut.js";
