/**
 * W2-17 — worked-for separators + exit stats (task-loop G11 slice). Pure text logic (no Ink, no
 * React, no IO) so every threshold + copy decision is unit-verifiable in isolation.
 *
 * Two truths this module renders, both cited from data the session ALREADY has (no fabrication):
 *  1. A settled *long* (or multi-agent) turn prints a closing separator that summarises the work —
 *     `─ worked 2m 03s · 4 tools · 2 agents · /verbose for the receipt ─`. The live controller emits
 *     it at the settle site; `/verbose` reveals the full workflow receipt panel, so the hint is TRUE.
 *  2. On quit, the exit epilogue prints the session's tokens / cost / files-touched before the resume
 *     recipe. Cost is shown ONLY when the run was actually priced (keeps the honest-meters discipline),
 *     and on a managed session it is labelled as the internal-rate meter rather than the invoice;
 *     files-touched is derived from the durable diff evidence the edit tools emit (never from a diff
 *     some other tool merely printed — see `writerCardDiffs`).
 */


import { partsOfDiff } from "../diff-lines.js";

/** What a settled turn worked for — the metrics the separator cites. */
export interface WorkedTurnMetrics {
  /** Wall-clock the turn ran, in ms. */
  readonly elapsedMs: number;
  /** Tool calls this turn made (main-turn calls + society member tool results). */
  readonly tools: number;
  /** Society agents this turn ran (0 for a plain single-agent turn). */
  readonly agents: number;
  /** The pointer that opens a script run this turn made (`Inspect: /scripts inspect <runId>`), shown beside the receipt hint. */
  readonly inspectPointer?: string;
}

export interface WorkedSeparatorOptions {
  /**
   * A turn shorter than this — and with no society agents — prints NO separator (quick turns you
   * never waited on stay quiet). Default 10s, matching the "meaningful turn" bar the completion
   * notification policy uses.
   */
  readonly minMs?: number;
}

/** The default wall-clock bar above which a turn is "long" enough to warrant a closing separator. */
export const WORKED_SEPARATOR_MIN_MS = 10_000;

/** The receipt pointer every separator carries — `/verbose` unfolds the workflow receipt panel. */
export const VERBOSE_RECEIPT_HINT = "/verbose for the receipt";

/**
 * Compact `Hh MMm SSs` / `Mm SSs` / `Ss` duration. Seconds are zero-padded once a larger unit is
 * present (`2m 03s`), bare otherwise (`45s`). Negative/NaN clamp to `0s`.
 */
export function formatTurnDuration(ms: number): string {
  const totalSec = Number.isFinite(ms) ? Math.max(0, Math.round(ms / 1000)) : 0;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number): string => String(n).padStart(2, "0");
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${m}m ${pad(s)}s`;
  return `${s}s`;
}

/**
 * The worked-for separator for a settled turn, or `undefined` when the turn doesn't qualify (short
 * AND single-agent). Tool/agent segments appear only when non-zero and are singular/plural-correct;
 * the `/verbose` receipt hint is always the tail segment.
 */
/** Count the same settled tool cards used by the live activity tracker and turn footer. */
export function settledToolCount(settledResults: number, memberResults: number): number {
  const settled = Number.isFinite(settledResults) ? Math.max(0, Math.floor(settledResults)) : 0;
  const members = Number.isFinite(memberResults) ? Math.max(0, Math.floor(memberResults)) : 0;
  return settled + members;
}

export function formatWorkedSeparator(
  metrics: WorkedTurnMetrics,
  options?: WorkedSeparatorOptions,
): string | undefined {
  const minMs = options?.minMs ?? WORKED_SEPARATOR_MIN_MS;
  const elapsedMs = Number.isFinite(metrics.elapsedMs) ? Math.max(0, metrics.elapsedMs) : 0;
  const tools = Math.max(0, Math.trunc(metrics.tools));
  const agents = Math.max(0, Math.trunc(metrics.agents));
  // A society run (agents >= 1) is always substantial enough to close out; otherwise gate on wall-clock.
  const qualifies = elapsedMs >= minMs || agents >= 1;
  if (!qualifies) return undefined;
  const segments: string[] = [`worked ${formatTurnDuration(elapsedMs)}`];
  if (tools > 0) segments.push(`${tools} tool${tools === 1 ? "" : "s"}`);
  if (agents > 0) segments.push(`${agents} agent${agents === 1 ? "" : "s"}`);
  if (metrics.inspectPointer !== undefined && metrics.inspectPointer.length > 0) segments.push(metrics.inspectPointer);
  segments.push(VERBOSE_RECEIPT_HINT);
  return `─ ${segments.join(" · ")} ─`;
}

/** The b-side path of a `diff --git a/… b/…` header, or `undefined`. */
function gitHeaderBPath(line: string): string | undefined {
  // Capture everything after the last ` b/` on the header line (git quotes/space-paths are rare;
  // this handles the common case and dedup absorbs the a/b restatement).
  const match = / b\/(.+)$/.exec(line);
  const path = match?.[1]?.trim();
  return path !== undefined && path.length > 0 ? path : undefined;
}

/** The path from a unified `+++ ` header (skips `/dev/null` deletions + trailing timestamps). */
function plusHeaderPath(line: string): string | undefined {
  let rest = line.slice(4).split("\t")[0]?.trim() ?? "";
  if (rest.startsWith("b/")) rest = rest.slice(2);
  if (rest.length === 0 || rest === "/dev/null") return undefined;
  return rest;
}

/**
 * The DISTINCT file paths a set of unified-diff strings touched — the exit "N files touched" stat.
 * Prefers the `diff --git a/… b/…` header, falling back to the `+++ ` header. Pure and total: plain
 * (non-diff) text yields no paths, so scanning arbitrary tool outputs never false-positives.
 */
export function filesTouchedInDiffs(diffs: readonly string[]): string[] {
  const files = new Set<string>();
  for (const diff of diffs) {
    if (typeof diff !== "string" || diff.length === 0) continue;
    const lines = diff.split("\n");
    const parts = partsOfDiff(lines);
    for (const [at, raw] of lines.entries()) {
      if (parts[at] !== "outside") continue; // `+++ name` is a line of the file there
      const line = raw.replace(/\r$/, "");
      if (line.startsWith("diff --git ")) {
        const p = gitHeaderBPath(line);
        if (p !== undefined) files.add(p);
      } else if (line.startsWith("+++ ")) {
        const p = plusHeaderPath(line);
        if (p !== undefined) files.add(p);
      }
    }
  }
  return [...files];
}

/** Convenience for the caller: the count of distinct files across the given diff strings. */
export function countFilesTouched(diffs: readonly string[]): number {
  return filesTouchedInDiffs(diffs).length;
}

/** The part of a transcript message a files-touched count reads. */
export interface ToolCardMessageLike {
  readonly role: string;
  readonly tool?: { readonly name?: string; readonly output?: string };
}

/**
 * The card outputs a files-touched count may read: only tool cards whose TOOL wrote files (`isWriter`).
 * A diff in a card is not evidence of a write (GATE-CT-013). Reading every card's output let a shell
 * running `git diff` in a read-only session end it with "N files touched", and let that shell diff raise
 * the first-touch baseline above the writer-only settle count, silencing the `/undo` hint on the turn
 * that really did edit files (F28 follow-up).
 */
export function writerCardDiffs(
  messages: readonly ToolCardMessageLike[],
  isWriter: (tool: { readonly name?: string }) => boolean,
): string[] {
  return messages.flatMap((m) => (m.role === "tool" && m.tool?.output !== undefined && isWriter(m.tool) ? [m.tool.output] : []));
}

export interface TurnActivityCounts {
  readonly commands?: number;
  readonly reads?: number;
  readonly edits?: number;
  readonly searches?: number;
  readonly mcpCalls?: number;
  readonly other?: number;
  readonly failed?: number;
}

/**
 * Structured turn activity breakdown: `19 commands · 1 file read · 4 MCP calls · 13m 49s`.
 * Replaces opaque `"Ran 19 commands"` single-bucket strings when multiple tool families ran.
 */
export function formatTurnActivityBreakdown(
  counts: TurnActivityCounts,
  elapsedMs?: number,
): string {
  const parts: string[] = [];
  const add = (n: number | undefined, one: string, many = `${one}s`): void => {
    const v = n !== undefined && Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    if (v > 0) parts.push(`${v} ${v === 1 ? one : many}`);
  };
  add(counts.commands, "command");
  const reads = Math.max(0, Math.trunc(counts.reads ?? 0));
  if (reads > 0) parts.push(`${reads} file${reads === 1 ? "" : "s"} read`);
  const edits = Math.max(0, Math.trunc(counts.edits ?? 0));
  if (edits > 0) parts.push(`${edits} file${edits === 1 ? "" : "s"} edited`);
  add(counts.searches, "search", "searches");
  add(counts.mcpCalls, "MCP call");
  add(counts.other, "tool");
  if (parts.length === 0) parts.push("0 tools");
  const failed = Math.max(0, Math.trunc(counts.failed ?? 0));
  if (failed > 0) parts.push(`${failed} failed`);
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs > 0) {
    parts.push(formatTurnDuration(elapsedMs));
  }
  return parts.join(" · ");
}
