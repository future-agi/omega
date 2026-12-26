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
 * Pure and deterministic: zero clock, zero I/O, zero model calls. The full lossless raw output is
 * always preserved separately by `spillCommandOutput`.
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
  if (!text.includes("\n")) return { text, progressFramesCollapsed: 0, repetitiveLinesCollapsed: 0 };
  const minRepeatRun = Math.max(3, Math.floor(options.minRepeatRun ?? 5));
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  const out: string[] = [];
  let progressFramesCollapsed = 0;
  let repetitiveLinesCollapsed = 0;
  for (let i = 0; i < lines.length; ) {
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

const isHighlySalient = (trimmed: string): boolean => HIGH_SALIENCE_PATTERNS.some((pattern) => pattern.test(trimmed));

/** Diagnostic salience score for a single output line (0 = boilerplate, >=10 = primary diagnostic anchor). */
export function scoreLineSalience(line: string): number {
  const trimmed = line.trim();
  if (trimmed.length === 0) return 0;
  let score = 0;
  if (isHighlySalient(trimmed)) score += 10;
  for (const pattern of MEDIUM_SALIENCE_PATTERNS) {
    if (pattern.test(trimmed)) {
      score += 4;
      break;
    }
  }
  return score;
}

/**
 * Extract high-salience diagnostic hunks (with original 1-based line numbers) from an omitted middle
 * span of `fullText` (`[omittedStart, omittedEnd)`), so compiler/runtime/test failures buried in the
 * middle of a large log are surfaced immediately inline.
 */
export function extractSalientDiagnosticHunks(
  fullText: string,
  omittedStart: number,
  omittedEnd: number,
  options: SalienceCompressionOptions = {}
): SalientHunkExtraction {
  return runAtOnce(extractingSalientHunks(fullText, omittedStart, omittedEnd, options));
}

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
  if (maxChars < 120 || omittedEnd <= omittedStart) {
    return { text: "", anchorCount: 0 };
  }

  // Count 1-based line number of `omittedStart` in `fullText`.
  let baseLine = 1;
  for (let idx = fullText.indexOf("\n", 0); idx !== -1 && idx < omittedStart; idx = fullText.indexOf("\n", idx + 1)) {
    baseLine += 1;
  }

  const omittedSlice = fullText.slice(omittedStart, omittedEnd);
  const rawLines = omittedSlice.split("\n");
  if (rawLines.length === 0) return { text: "", anchorCount: 0 };

  const anchors: Array<{ readonly index: number; readonly score: number }> = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (idx % LINES_A_STEP === LINES_A_STEP - 1) yield;
    const line = rawLines[idx]!;
    // Only a pattern of high salience makes an anchor.
    if (isHighlySalient(line.trim())) anchors.push({ index: idx, score: scoreLineSalience(line) });
  }
  if (anchors.length === 0) return { text: "", anchorCount: 0 };

  // Prioritize earliest + latest + highest-score anchors (first root error + final summary error).
  const selectedIndexes = new Set<number>();
  const priorityOrder: number[] = [];
  const pushUnique = (idx: number): void => {
    if (!selectedIndexes.has(idx)) {
      selectedIndexes.add(idx);
      priorityOrder.push(idx);
    }
  };
  // First 3 anchors (root cause), last 3 anchors (cascading summary), then highest-score remaining.
  for (const a of anchors.slice(0, 3)) pushUnique(a.index);
  for (const a of anchors.slice(-3)) pushUnique(a.index);
  const byScore = [...anchors].sort((a, b) => b.score - a.score || a.index - b.index);
  for (const a of byScore) {
    if (priorityOrder.length >= 16) break;
    pushUnique(a.index);
  }

  // Build merged line-index ranges around selected anchors.
  const intervals: Array<{ start: number; end: number }> = [...selectedIndexes]
    .sort((a, b) => a - b)
    .map((idx) => ({
      start: Math.max(0, idx - radius),
      end: Math.min(rawLines.length - 1, idx + radius)
    }));

  const merged: Array<{ start: number; end: number }> = [];
  for (const interval of intervals) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && interval.start <= prev.end + 1) {
      prev.end = Math.max(prev.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }

  const parts: string[] = [];
  let usedChars = 0;
  let renderedAnchors = 0;
  const header = "[Salience-extracted diagnostics from omitted middle span]";
  usedChars += header.length + 1;
  parts.push(header);

  for (const range of merged) {
    const lineStart = baseLine + range.start;
    const lineEnd = baseLine + range.end;
    const blockLines: string[] = [];
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const text = rawLines[idx]!;
      const clipped = text.length > 260 ? `${text.slice(0, 260)}…` : text;
      blockLines.push(`L${baseLine + idx}: ${clipped}`);
      if (selectedIndexes.has(idx)) renderedAnchors += 1;
    }
    const block = `--- lines ${lineStart}-${lineEnd} ---\n${blockLines.join("\n")}`;
    if (usedChars + block.length + 1 > maxChars) {
      if (parts.length === 1) {
        const room = Math.max(0, maxChars - usedChars - 1);
        if (room > 40) parts.push(`${block.slice(0, room - 1)}…`);
      }
      break;
    }
    parts.push(block);
    usedChars += block.length + 1;
  }

  if (parts.length <= 1) return { text: "", anchorCount: 0 };
  return { text: parts.join("\n"), anchorCount: renderedAnchors };
}
