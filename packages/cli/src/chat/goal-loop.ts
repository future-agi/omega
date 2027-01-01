/**
 * W4-04 + v1.18.0 Goal Overhaul — Standing `/goal` loop controller backed by
 * `@omega/core/goal-loop-policy` (`ActiveGoalSnapshot`, `GoalCompactionAnchor`,
 * `GoalProgressWatchdog`, `evaluateGoalProgress`).
 *
 * Pure state + transitions + prompt anchoring (no Ink/io/timers). The live controller owns
 * the wiring: it submits `nextIterationPrompt()` through the SAME turn path a typed message uses
 * (respecting turnEpoch + settledTurn), mirrors `activeSnapshot()` into the persistent TUI
 * indicator (`ActiveGoalBanner` + `StatusBar`), and calls `recordSettledIteration()` on each
 * genuine settle.
 */

import { createHash } from "node:crypto";
import { ownField } from "../own-fields.js";
import { canonicalJson } from "@omega/core";
import {
  buildGoalCompactionAnchor,
  computeActiveGoalElapsedMs,
  createActiveGoalSnapshot,
  createGoalProgressWatchdog,
  extractGoalAnchorUpdatesFromReply,
  formatGoalCompactionAnchor,
  isTransientGoalErrorText,
  mergeGoalMilestones,
  transitionActiveGoalSnapshot,
  type ActiveGoalSnapshot,
  type ActiveGoalStatus,
  type GoalCompactionAnchor,
  type GoalFailedCall,
  type GoalMilestone,
  type GoalProgressWatchdog,
  type GoalRecoveryTactic,
  type GoalVerificationReceipt,
  type GoalWatchdogConfig,
} from "@omega/core/goal-loop-policy";

export const GOAL_LOOP_PROTOCOL = "omega-chat-goal-loop/v0";
/** Consecutive no-tool iterations that prove a loop is not making operational progress. */
export const GOAL_LOOP_STALL_ITERATIONS = 2;
/** So many rounds in a row in which no step did or found anything new pause the goal. */
export const GOAL_LOOP_ROUNDS_WITHOUT_NEWS = 5;
/** The most finished calls that one loop remembers, 22 characters each. */
const MAX_REMEMBERED_CALLS = 10_000;
/** Sentinels the iteration prompt asks the model to end with; detection is tolerant (also plain phrases). */
export const GOAL_LOOP_DONE_SENTINEL = "[[goal-met]]";
export const GOAL_LOOP_BLOCKED_SENTINEL = "[[goal-blocked]]";

const START_VERBS: ReadonlySet<string> = new Set(["run", "start", "loop"]);
const STOP_VERBS: ReadonlySet<string> = new Set(["stop", "halt", "cancel"]);
/**
 * `/goal status` and `/goal show` are READS. Only the exact one-word form (optionally with `--json`)
 * counts: "/goal show the dashboard faster" is still a goal.
 */
const STATUS_VERBS: ReadonlySet<string> = new Set(["status", "show"]);
/** Only the one word: "/goal resume the work on the parser" is a goal. */
const RESUME_VERB = "resume";
/** Only the one word: "/goal pause the webhook worker" is a goal. */
const PAUSE_VERB = "pause";

export type GoalLoopStopReason =
  | "objective-met"
  | "objective-unverified"
  /** The model says that it is met, and the second look could not be done: nobody has judged it. */
  | "objective-unchecked"
  | "blocked"
  | "max-iterations"
  | "token-budget"
  | "stalled"
  /** {@link GOAL_LOOP_ROUNDS_WITHOUT_NEWS} rounds changed nothing. */
  | "nothing-new"
  /** Repeated identical failing tool calls exhausted recovery. */
  | "repeated-failure"
  | "turn-failed"
  | "paused"
  | "stopped"
  | "interrupted";

/** How an iteration ended, read from the model's reply (never a claim the loop invents). */
export type GoalIterationOutcome = "met" | "unverified" | "unchecked" | "blocked" | "continue";

export interface GoalLoopBudget {
  /** Hard iteration cap (>=1), exactly as the operator named it; undefined = no number of iterations. */
  readonly maxIterations?: number;
  /** Optional cumulative token budget across the loop; undefined = none. */
  readonly maxTokens?: number;
}

export interface GoalLoopStartInput {
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  /** Session-cumulative token total at start — the baseline the loop measures its spend against. */
  readonly tokensAtStart: number;
  /** Optional explicit acceptance criteria to verify before completing. */
  readonly acceptanceCriteria?: readonly string[];
  /** Optional explicit start timestamp ISO string (defaults to now). */
  readonly startedAt?: string;
  /** Optional concise display title (defaults to derived title). */
  readonly title?: string;
}

export interface GoalLoopSettleInput {
  /** The just-settled iteration's reply (drives met/blocked/stall detection). */
  readonly assistantText: string;
  /** Number of tool calls made by this turn; omitted means the caller cannot assess no-work stalls. */
  readonly toolCalls?: number;
  /** The calls of this turn that succeeded. One that the loop has not made before is progress, also when the reply reads the same. */
  readonly finishedCalls?: readonly { readonly name: string; readonly arguments: unknown }[];
  /** Failed tool calls from this turn so repeated identical failures trigger diagnosis/pause. */
  readonly failedCalls?: readonly GoalFailedCall[];
  /** Files modified during this turn (merged into durable snapshot & compaction anchor). */
  readonly filesChanged?: readonly string[];
  /** Session-cumulative token total now — delta from the baseline is the loop's spend. */
  readonly tokensNow: number;
  /** True when the iteration's turn errored. */
  readonly turnFailed?: boolean;
  /** True when the turn error is transient (network/timeout/5xx) and eligible for bounded recovery. */
  readonly transientError?: boolean;
  /** Optional error headline for recovery directives & honest failure receipts. */
  readonly errorMessage?: string;
  /** The iteration ended because its steps brought nothing new. */
  readonly stalled?: boolean;
  /** Whether a step of this iteration did or found something new; omitted means the caller cannot tell. */
  readonly hasNews?: boolean;
  /** Caller-captured identity of this turn's output; a mismatched receipt cannot certify this goal. */
  readonly currentRunId?: string | undefined;
  readonly runOutput?: { readonly id: string; readonly metadata?: Readonly<Record<string, unknown>> } | undefined;
  /** Optional explicit structured verification receipt (criteria check / executed spec). */
  readonly verification?: GoalVerificationReceipt;
  /** Optional timestamp override for deterministic tests. */
  readonly nowMs?: number;
}

export interface GoalLoopSnapshot {
  readonly active: boolean;
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly stopReason?: GoalLoopStopReason;
  readonly status?: ActiveGoalStatus;
  readonly elapsedMs?: number;
  readonly stallCount?: number;
  readonly recoveryAttempts?: number;
  readonly lastSummary?: string;
  readonly pauseReason?: string;
}

/** A parsed `/goal` loop command (only the loop verbs — passive `/goal <text>` parses to undefined). */
export type GoalLoopCommand =
  | {
      readonly kind: "start";
      readonly objective: string;
      readonly budget: GoalLoopBudget;
      readonly acceptanceCriteria?: readonly string[];
    }
  | { readonly kind: "start-error"; readonly message: string }
  | { readonly kind: "stop" }
  | { readonly kind: "pause" }
  | { readonly kind: "resume" }
  /**
   * `passive: true` marks the explicit read verb (`/goal status|show`). With no loop running the caller
   * answers it with the passive session goal (bare `/goal`), not with "no goal loop is running".
   */
  | { readonly kind: "status"; readonly passive?: true };

/** Per-iteration receipt — the durable record that makes "what did the loop do, and when" answerable. */
export interface GoalLoopIterationReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "iteration";
  readonly objective: string;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly outcome: GoalIterationOutcome;
  readonly tokensThisIteration: number;
  readonly tokensSpent: number;
  readonly maxTokens?: number;
  readonly decision: "continue" | "stop";
  readonly stopReason?: GoalLoopStopReason;
  readonly status?: ActiveGoalStatus;
  readonly recoveryTactic?: GoalRecoveryTactic;
  readonly recoveryReason?: string;
}

export interface GoalLoopStartReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "start";
  readonly objective: string;
  readonly budget: GoalLoopBudget;
}

export interface GoalLoopStopReceipt {
  readonly protocol: typeof GOAL_LOOP_PROTOCOL;
  readonly kind: "stop";
  readonly objective: string;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly stopReason: GoalLoopStopReason;
  readonly pauseReason?: string;
}

/** The outcome of feeding a settled iteration back in: the receipt + whether to run another turn. */
export interface GoalLoopSettleResult {
  readonly iteration: GoalLoopIterationReceipt;
  readonly action: "continue" | "stop";
  /** Present when continuing — the prompt to submit as the next real turn. */
  readonly nextPrompt?: string;
  /** Present when stopping — the stop receipt to render. */
  readonly stop?: GoalLoopStopReceipt;
  /** Present when watchdog injected a recovery or verification tactic. */
  readonly recoveryTactic?: GoalRecoveryTactic;
  readonly recoveryReason?: string;
}

export interface GoalLoopRestoreInput {
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly stopReason: GoalLoopStopReason;
  readonly id?: string;
  readonly title?: string;
  readonly status?: ActiveGoalStatus;
  readonly startedAt?: string;
  readonly lastProgressAt?: string;
  readonly elapsedMs?: number;
  readonly milestones?: readonly GoalMilestone[];
  readonly lastVerification?: GoalVerificationReceipt;
  readonly stallCount?: number;
  readonly lastSummary?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly remainingSteps?: readonly string[];
  readonly filesChanged?: readonly string[];
  readonly recoveryAttempts?: number;
  readonly pauseReason?: string;
}

export interface GoalLoopOptions {
  /**
   * `"strict"` (default): preserves direct unit-test immediate-stop semantics on stall/unverified/turn-failed.
   * `"long-running"`: enables bounded stall recovery, repeated-failure blocker inspection, transient error retry,
   * and verification-backed completion gating via `@omega/core/goal-loop-policy`.
   */
  readonly resilience?: "strict" | "long-running";
  readonly watchdogConfig?: GoalWatchdogConfig;
  readonly now?: () => number;
}

export interface GoalLoop {
  readonly isActive: () => boolean;
  /** True when the loop is paused and resumable via `/goal resume`. */
  readonly isPaused: () => boolean;
  /** The chat was deleted: nothing of the goal is left, so `/goal resume` has none to go on with. */
  readonly forget: () => void;
  readonly snapshot: () => GoalLoopSnapshot;
  /** Live 1:1 {@link ActiveGoalSnapshot} shared with TUI indicator and `[ohm]` Console. */
  readonly activeSnapshot: (nowMs?: number) => ActiveGoalSnapshot | undefined;
  /** Structured compaction-proof anchor carrying objective, criteria, milestones, and verification state. */
  readonly compactionAnchor: (nowMs?: number) => GoalCompactionAnchor | undefined;
  /** Arm the loop; the caller then submits `nextIterationPrompt()` as the first real turn. */
  readonly start: (input: GoalLoopStartInput) => GoalLoopStartReceipt;
  /** The prompt for the NEXT iteration (iterationsCompleted + 1). Undefined when inactive. */
  readonly nextIterationPrompt: () => string | undefined;
  /**
   * The text that should pick the workflow route for a submitted turn: the operator's objective when
   * `text` is this loop's pending iteration prompt, else undefined.
   */
  readonly workflowRouteTextFor: (text: string) => string | undefined;
  /** Feed a settled iteration back: record it, decide continue/stop, return the receipt + next step. */
  readonly recordSettledIteration: (input: GoalLoopSettleInput) => GoalLoopSettleResult | undefined;
  /** Pause an active loop cleanly, freezing elapsedMs and preserving all durable checkpoint state. */
  readonly pause: (reason?: string, nowMs?: number) => GoalLoopStopReceipt | undefined;
  /** Toggle verifying indicator while an active completion verification check is running. */
  readonly setVerifying: (verifying: boolean, nowMs?: number) => void;
  /** Record newly modified files into the live snapshot & compaction anchor. */
  readonly recordFilesChanged: (files: readonly string[]) => void;
  /** Goes on with a goal that paused or was stopped before it was met; false when there is none. */
  readonly resume: (tokensNow: number, nowMs?: number) => boolean;
  /** Hydrates a persisted goal checkpoint in its paused/stopped state without starting a turn. */
  readonly restore: (checkpoint: GoalLoopRestoreInput) => void;
  /** Manual/Esc stop; the receipt when a loop was running (or paused when stopping explicitly), else undefined. */
  readonly stop: (reason: GoalLoopStopReason, nowMs?: number) => GoalLoopStopReceipt | undefined;
}

/**
 * Parse a `/goal …` line into a loop command, or `undefined` when it is NOT one (bare `/goal`, or
 * `/goal <freeform>` that sets the passive session goal) — those fall through to the existing
 * operator `/goal` handler untouched. Only an explicit loop verb engages this module.
 */
export function parseGoalLoopCommand(line: string): GoalLoopCommand | undefined {
  const trimmed = line.trim();
  const tokens = trimmed.split(/\s+/);
  if (tokens[0]?.toLowerCase() !== "/goal") {
    return undefined;
  }
  const verb = tokens[1]?.toLowerCase();
  if (verb === undefined) {
    return undefined; // bare `/goal` — passive show
  }
  if (STOP_VERBS.has(verb)) {
    return { kind: "stop" };
  }
  if (STATUS_VERBS.has(verb) && tokens.slice(2).every((token) => token.toLowerCase() === "--json")) {
    return { kind: "status", passive: true };
  }
  if (verb === PAUSE_VERB && tokens.length === 2) {
    return { kind: "pause" };
  }
  if (verb === RESUME_VERB && tokens.length === 2) {
    return { kind: "resume" };
  }
  if (!START_VERBS.has(verb)) {
    return undefined; // `/goal <freeform>` — passive set
  }
  const rest = trimmed.slice(trimmed.toLowerCase().indexOf(verb, 5) + verb.length).trim();
  const { objectiveRaw, flags } = splitObjectiveAndFlags(rest);
  const parsedFlags = parseGoalStartFlags(flags);
  if (parsedFlags.errors.length > 0) {
    return { kind: "start-error", message: parsedFlags.errors[0]! };
  }
  const objective = stripQuotes(objectiveRaw).trim();
  if (objective.length === 0) {
    return { kind: "status" };
  }
  return {
    kind: "start",
    objective,
    budget: parsedFlags.budget,
    ...(parsedFlags.acceptanceCriteria.length > 0
      ? { acceptanceCriteria: parsedFlags.acceptanceCriteria }
      : {}),
  };
}

/** Tokenize flag strings respecting quoted `--criteria "all tests pass"` values. */
function tokenizeRespectingQuotes(text: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** Everything before the first `--flag` is the objective (so an unquoted multi-word objective works). */
function splitObjectiveAndFlags(rest: string): { readonly objectiveRaw: string; readonly flags: readonly string[] } {
  if (rest.length === 0) return { objectiveRaw: "", flags: [] };
  const rawFlagIndex = rest.search(/(?:^|\s)--[a-z]/iu);
  if (rawFlagIndex < 0) {
    return { objectiveRaw: rest, flags: [] };
  }
  const flagStart = rest[rawFlagIndex] === "-" ? rawFlagIndex : rawFlagIndex + 1;
  return {
    objectiveRaw: rest.slice(0, rawFlagIndex).trim(),
    flags: tokenizeRespectingQuotes(rest.slice(flagStart)),
  };
}

function parseGoalStartFlags(flags: readonly string[]): {
  readonly budget: GoalLoopBudget;
  readonly acceptanceCriteria: readonly string[];
  readonly errors: readonly string[];
} {
  const errors: string[] = [];
  const acceptanceCriteria: string[] = [];
  const budgetFlags: string[] = [];
  for (let i = 0; i < flags.length; i += 1) {
    const token = flags[i]!;
    const lower = token.toLowerCase();
    if (lower === "--criteria" || lower === "--check") {
      const next = flags[i + 1];
      if (next === undefined || next.startsWith("--") || next.trim().length === 0) {
        errors.push(`${lower} needs a non-empty acceptance criterion`);
      } else {
        acceptanceCriteria.push(stripQuotes(next).trim());
        i += 1;
      }
      continue;
    }
    if (lower.startsWith("--criteria=") || lower.startsWith("--check=")) {
      const val = stripQuotes(token.slice(token.indexOf("=") + 1)).trim();
      if (val.length === 0) {
        errors.push("--criteria needs a non-empty acceptance criterion");
      } else {
        acceptanceCriteria.push(val);
      }
      continue;
    }
    budgetFlags.push(token);
  }
  const parsedBudget = parseGoalLoopBudget(budgetFlags);
  return {
    budget: parsedBudget.value,
    acceptanceCriteria,
    errors: [...errors, ...parsedBudget.errors],
  };
}

/** Parse `--max-iterations N` / `--max-tokens T` (space- or `=`-separated). A number that is missing sets no limit. */
export function parseGoalLoopBudget(flags: readonly string[]): { readonly value: GoalLoopBudget; readonly errors: readonly string[] } {
  const errors: string[] = [];
  let maxIterations: number | undefined;
  let maxTokens: number | undefined;
  for (const [name, raw] of normalizeFlagPairs(flags)) {
    if (name === "--max-iterations" || name === "--iterations" || name === "-n") {
      const n = parsePositiveInt(raw);
      if (n === undefined) errors.push(`--max-iterations needs a positive whole number (got "${raw ?? ""}")`);
      else maxIterations = n;
    } else if (name === "--max-tokens" || name === "--tokens") {
      const t = parsePositiveInt(raw);
      if (t === undefined) errors.push(`--max-tokens needs a positive whole number (got "${raw ?? ""}")`);
      else maxTokens = t;
    } else {
      errors.push(`unknown option "${name}" — use --max-iterations N and/or --max-tokens T`);
    }
  }
  const value: GoalLoopBudget = {
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {})
  };
  return { value, errors };
}

/** Fold `["--flag", "value"]` and `["--flag=value"]` alike into `[name, value]` pairs. */
function normalizeFlagPairs(flags: readonly string[]): ReadonlyArray<readonly [string, string | undefined]> {
  const pairs: Array<readonly [string, string | undefined]> = [];
  for (let i = 0; i < flags.length; i += 1) {
    const token = flags[i]!;
    if (!token.startsWith("-")) {
      continue;
    }
    const eq = token.indexOf("=");
    if (eq >= 0) {
      pairs.push([token.slice(0, eq).toLowerCase(), token.slice(eq + 1)]);
      continue;
    }
    const next = flags[i + 1];
    if (next !== undefined && !next.startsWith("-")) {
      pairs.push([token.toLowerCase(), next]);
      i += 1;
    } else {
      pairs.push([token.toLowerCase(), undefined]);
    }
  }
  return pairs;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function stripQuotes(text: string): string {
  const t = text.trim();
  return t.length >= 2 && ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'")))
    ? t.slice(1, -1)
    : t;
}

// Read a settled iteration's reply for a stop signal. The sentinel is the reliable signal; plain
// phrases are a bonus (negation-guarded so "goal is NOT complete" never matches). "blocked" wins over
// "met" (a model hedging toward asking for input should pause).
export function detectGoalOutcome(assistantText: string): GoalIterationOutcome {
  const text = assistantText.toLowerCase();
  if (text.includes(GOAL_LOOP_BLOCKED_SENTINEL) || /\b(goal|objective)[\s-]+blocked\b/.test(text)) {
    return "blocked";
  }
  const lines = text.trimEnd().split(/\r?\n/);
  let openFence = "";
  let quotedParagraph = false;
  for (const line of lines) {
    quotedParagraph = line.trim() === "" ? false : quotedParagraph || /^ {0,3}>/.test(line);
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (openFence === "" && (fence[1]![0] === "~" || !fence[2]!.includes("`"))) {
        openFence = fence[1]!;
      } else if (fence[1]![0] === openFence[0] && fence[1]!.length >= openFence.length
        && /^\s*$/.test(fence[2]!)) {
        openFence = "";
      }
    }
  }
  const lastLine = lines[lines.length - 1] ?? "";
  if (openFence !== "" || quotedParagraph || /^(?: {4}| *\t)/.test(lastLine)) {
    return "continue";
  }
  const terminal = lastLine.trimStart();
  const met =
    terminal === GOAL_LOOP_DONE_SENTINEL ||
    /(?:^|[.!?]\s+)(?:the\s+)?(goal|objective|task)\s+(?:(?:is|are|has|have|had|was|were|been|now|fully|already)\s+){0,3}(met|complete|completed|achieved|done)(?:\s+now)?[.!]?\s*$/.test(terminal);
  return met ? "met" : "continue";
}

interface MutableGoalState {
  objective: string;
  budget: GoalLoopBudget;
  iterationsCompleted: number;
  tokensBaseline: number;
  tokensSpent: number;
  consecutiveZeroToolCalls: number;
  roundsWithoutNews: number;
  /** Hashes of the calls that succeeded in this loop. */
  readonly finishedCalls: Set<string>;
  previousReply?: string;
  stopReason?: GoalLoopStopReason;
  activeGoal: ActiveGoalSnapshot;
  watchdog: GoalProgressWatchdog;
  pendingDirective?: string | undefined;
}

const ownStatus = (receipt: unknown): unknown =>
  typeof receipt === "object" && receipt !== null && Object.hasOwn(receipt, "status")
    ? (receipt as { status?: unknown }).status
    : undefined;

const ownStringField = (receipt: unknown, key: string): string | undefined => {
  if (typeof receipt !== "object" || receipt === null || !Object.hasOwn(receipt, key)) return undefined;
  const val = (receipt as Record<string, unknown>)[key];
  return typeof val === "string" ? val : undefined;
};

function verificationReceiptFromRunOutput(
  input: GoalLoopSettleInput,
  nowIso: string,
): GoalVerificationReceipt | undefined {
  if (input.verification !== undefined) return input.verification;
  const output = input.runOutput;
  if (output === undefined) return undefined;
  if (input.currentRunId !== undefined && output.id !== input.currentRunId) return undefined;
  const receipt = output.metadata?.adversarialVerification;
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  const statusRaw = ownStatus(receipt);
  const modeRaw = ownStringField(receipt, "mode");
  const summaryRaw =
    ownStringField(receipt, "summary") ??
    ownStringField(receipt, "reason") ??
    (statusRaw === "verified" ? "Adversarial verification passed." : `Verification ${String(statusRaw ?? "unknown")}`);
  if (statusRaw === "verified" && (modeRaw === "injected" || modeRaw === "executed_spec")) {
    return {
      status: "passed",
      checkedAt: nowIso,
      summary: summaryRaw,
      mode: modeRaw,
      runId: output.id,
    };
  }
  if (statusRaw === "abstained") {
    return {
      status: "abstained",
      checkedAt: nowIso,
      summary: summaryRaw,
      runId: output.id,
    };
  }
  if (statusRaw === "failed" || statusRaw === "rejected" || statusRaw === "unverified") {
    const failedChecksRaw = Object.hasOwn(receipt, "failedChecks")
      ? (receipt as { failedChecks?: unknown }).failedChecks
      : undefined;
    const failedChecks = Array.isArray(failedChecksRaw)
      ? failedChecksRaw.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    return {
      status: "failed",
      checkedAt: nowIso,
      summary: summaryRaw,
      runId: output.id,
      ...(failedChecks !== undefined && failedChecks.length > 0 ? { failedChecks } : {}),
    };
  }
  return undefined;
}

function statusForStopReason(reason: GoalLoopStopReason): ActiveGoalStatus {
  switch (reason) {
    case "objective-met":
      return "completed";
    case "stopped":
      return "stopped";
    case "turn-failed":
      return "failed";
    default:
      return "paused";
  }
}

function defaultPauseReasonForStop(reason: GoalLoopStopReason): string | undefined {
  switch (reason) {
    case "paused":
      return "Paused by you — run /goal resume to continue.";
    case "interrupted":
      return "Interrupted (Esc) — run /goal resume to continue or /goal stop to clear.";
    case "blocked":
      return "Goal reported a blocker and needs your input.";
    case "stalled":
      return "Paused because progress stalled — inspect or run /goal resume.";
    case "nothing-new":
      return "Five rounds changed nothing — run /goal resume to continue.";
    case "repeated-failure":
      return "Paused after repeated identical failures — inspect blockers or run /goal resume.";
    case "objective-unchecked":
      return "Goal looks reached, but verification did not answer — run /goal resume.";
    case "objective-unverified":
      return "Completion claimed without verification evidence — review or run /goal resume.";
    case "max-iterations":
      return "Reached the iteration budget — run /goal resume to continue.";
    case "token-budget":
      return "Reached the token budget — run /goal resume to continue.";
    default:
      return undefined;
  }
}

function shouldAttachAnchor(state: MutableGoalState): boolean {
  const g = state.activeGoal;
  return (
    state.iterationsCompleted > 0 ||
    state.pendingDirective !== undefined ||
    (g.acceptanceCriteria !== undefined && g.acceptanceCriteria.length > 0) ||
    g.milestones.length > 0 ||
    g.lastVerification !== undefined
  );
}

function promptFor(state: MutableGoalState, nowMs: number): string {
  const { maxIterations } = state.budget;
  const anchor = shouldAttachAnchor(state)
    ? buildGoalCompactionAnchor(
        { ...state.activeGoal, elapsedMs: computeActiveGoalElapsedMs(state.activeGoal, nowMs) },
        state.pendingDirective !== undefined ? { recoveryDirective: state.pendingDirective } : {},
      )
    : undefined;
  return goalIterationPrompt({
    objective: state.objective,
    iteration: state.iterationsCompleted + 1,
    ...(maxIterations !== undefined ? { maxIterations } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
    ...(state.pendingDirective !== undefined ? { recoveryDirective: state.pendingDirective } : {}),
  });
}

function normalizeStallReply(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/** Conservative similarity check: only substantial replies can trip the near-identical guard. */
function nearIdenticalReplies(previous: string | undefined, current: string): boolean {
  const normalized = normalizeStallReply(current);
  if (previous === undefined || normalized.length === 0 || previous.length === 0) return false;
  if (previous === normalized) return true;
  if (normalized.length < 80 || previous.length < 80) return false;
  const previousWords = new Set(previous.split(" "));
  const currentWords = new Set(normalized.split(" "));
  const overlap = [...previousWords].filter((word) => currentWords.has(word)).length;
  const union = new Set([...previousWords, ...currentWords]).size;
  return union > 0 && overlap / union >= 0.92;
}

/** Notes the calls by name and arguments, whatever the order of the keys. True when one of them is new, or when no more can be noted. */
function addNewCalls(seen: Set<string>, calls: NonNullable<GoalLoopSettleInput["finishedCalls"]>): boolean {
  let isNew = false;
  for (const call of calls) {
    const key = createHash("sha256").update(canonicalJson([call.name, call.arguments ?? {}])).digest("base64").slice(0, 22);
    if (seen.has(key)) continue;
    isNew = true;
    if (seen.size < MAX_REMEMBERED_CALLS) seen.add(key);
  }
  return isNew;
}

function buildWatchdogConfig(budget: GoalLoopBudget, overrides?: GoalWatchdogConfig): GoalWatchdogConfig {
  return {
    stallRecoveryThreshold: 2,
    stallPauseThreshold: 3,
    repeatedFailureRecoveryThreshold: 2,
    repeatedFailurePauseThreshold: 3,
    maxTransientErrorRecoveries: 2,
    maxRecoveryAttempts: 3,
    roundsWithoutNewsThreshold: GOAL_LOOP_ROUNDS_WITHOUT_NEWS,
    requireVerificationForCompletion: true,
    maxUnverifiedCompletionRetries: 1,
    ...(budget.maxIterations !== undefined ? { maxIterations: budget.maxIterations } : {}),
    ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
    ...overrides,
  };
}

export function createGoalLoop(options: GoalLoopOptions = {}): GoalLoop {
  const resilience = options.resilience ?? "strict";
  const nowFn = options.now ?? (() => Date.now());
  let state: MutableGoalState | undefined;
  let lastPendingPrompt: string | undefined;

  const snapshot = (): GoalLoopSnapshot =>
    state === undefined
      ? { active: false, objective: "", budget: {}, iterationsCompleted: 0, tokensSpent: 0 }
      : {
          active: state.stopReason === undefined,
          objective: state.objective,
          budget: state.budget,
          iterationsCompleted: state.iterationsCompleted,
          tokensSpent: state.tokensSpent,
          ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
        };

  const activeSnapshot = (nowMs?: number): ActiveGoalSnapshot | undefined => {
    if (state === undefined) return undefined;
    const at = nowMs ?? nowFn();
    return {
      ...state.activeGoal,
      elapsedMs: computeActiveGoalElapsedMs(state.activeGoal, at),
    };
  };

  const compactionAnchor = (nowMs?: number): GoalCompactionAnchor | undefined => {
    const snap = activeSnapshot(nowMs);
    if (snap === undefined || state === undefined) return undefined;
    return buildGoalCompactionAnchor(
      snap,
      state.pendingDirective !== undefined ? { recoveryDirective: state.pendingDirective } : {},
    );
  };

  const stopReceipt = (s: MutableGoalState, reason: GoalLoopStopReason, pauseReason?: string): GoalLoopStopReceipt => ({
    protocol: GOAL_LOOP_PROTOCOL,
    kind: "stop",
    objective: s.objective,
    iterationsCompleted: s.iterationsCompleted,
    tokensSpent: s.tokensSpent,
    stopReason: reason,
    ...(pauseReason !== undefined ? { pauseReason } : {}),
  });

  const makeNextPrompt = (s: MutableGoalState, atMs: number): string => {
    const prompt = promptFor(s, atMs);
    lastPendingPrompt = prompt;
    return prompt;
  };

  return {
    isActive: () => state !== undefined && state.stopReason === undefined,
    isPaused: () => state !== undefined && state.activeGoal.status === "paused",
    forget() {
      state = undefined;
      lastPendingPrompt = undefined;
    },
    snapshot,
    activeSnapshot,
    compactionAnchor,
    start(input) {
      const atMs = input.startedAt !== undefined ? Date.parse(input.startedAt) || nowFn() : nowFn();
      const startedAt = input.startedAt ?? new Date(atMs).toISOString();
      const activeGoal = createActiveGoalSnapshot({
        objective: input.objective,
        ...(input.title !== undefined ? { title: input.title } : {}),
        status: "active",
        iteration: 0,
        ...(input.budget.maxIterations !== undefined ? { maxIterations: input.budget.maxIterations } : {}),
        ...(input.budget.maxTokens !== undefined ? { maxTokens: input.budget.maxTokens } : {}),
        startedAt,
        lastProgressAt: startedAt,
        elapsedMs: 0,
        milestones: [],
        stallCount: 0,
        ...(input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0
          ? { acceptanceCriteria: input.acceptanceCriteria }
          : {}),
        tokensSpent: 0,
        mode: "autonomous",
      });
      state = {
        objective: input.objective,
        budget: input.budget,
        iterationsCompleted: 0,
        tokensBaseline: input.tokensAtStart,
        tokensSpent: 0,
        consecutiveZeroToolCalls: 0,
        roundsWithoutNews: 0,
        finishedCalls: new Set(),
        activeGoal,
        watchdog: createGoalProgressWatchdog(buildWatchdogConfig(input.budget, options.watchdogConfig)),
      };
      lastPendingPrompt = undefined;
      return { protocol: GOAL_LOOP_PROTOCOL, kind: "start", objective: input.objective, budget: input.budget };
    },
    nextIterationPrompt() {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined;
      }
      return makeNextPrompt(state, nowFn());
    },
    workflowRouteTextFor(text) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined;
      }
      if (lastPendingPrompt !== undefined && text === lastPendingPrompt) {
        return state.objective;
      }
      return text === promptFor(state, nowFn()) ? state.objective : undefined;
    },
    setVerifying(verifying, nowMs) {
      if (state === undefined || state.stopReason !== undefined) return;
      const atMs = nowMs ?? nowFn();
      const targetStatus: ActiveGoalStatus = verifying ? "verifying" : "active";
      if (state.activeGoal.status === targetStatus) return;
      state.activeGoal = transitionActiveGoalSnapshot(state.activeGoal, {
        status: targetStatus,
        nowMs: atMs,
      });
    },
    recordFilesChanged(files) {
      if (state === undefined || files.length === 0) return;
      const merged = [...(state.activeGoal.filesChanged ?? []), ...files];
      state.activeGoal = transitionActiveGoalSnapshot(state.activeGoal, {
        filesChanged: merged,
        nowMs: nowFn(),
      });
    },
    recordSettledIteration(input) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined; // no active loop owns this settle
      }
      const s = state;
      const atMs = input.nowMs ?? nowFn();
      const nowIso = new Date(atMs).toISOString();
      s.iterationsCompleted += 1;
      const previousSpent = s.tokensSpent;
      s.tokensSpent = Math.max(previousSpent, input.tokensNow - s.tokensBaseline);
      const tokensThisIteration = Math.max(0, s.tokensSpent - previousSpent);

      const updates = input.turnFailed === true ? { completedMilestones: [], remainingSteps: [] } : extractGoalAnchorUpdatesFromReply(input.assistantText);
      const mergedMilestones = mergeGoalMilestones(s.activeGoal.milestones, {
        completed: updates.completedMilestones,
        remaining: updates.remainingSteps,
        nowIso,
      });
      const mergedFiles =
        input.filesChanged !== undefined && input.filesChanged.length > 0
          ? [...(s.activeGoal.filesChanged ?? []), ...input.filesChanged]
          : s.activeGoal.filesChanged;
      const verificationReceipt = verificationReceiptFromRunOutput(input, nowIso);
      const rawOutcome = input.turnFailed ? "continue" : detectGoalOutcome(input.assistantText);

      // Long-running resilient mode: powered by shared GoalProgressWatchdog (@omega/core/goal-loop-policy).
      if (resilience === "long-running") {
        const transientError =
          input.transientError ?? (input.turnFailed === true && isTransientGoalErrorText(input.errorMessage));
        const completedMilestonesCount = mergedMilestones.filter((m) => m.status === "completed").length;
        const decision = s.watchdog.evaluate({
          iteration: s.iterationsCompleted,
          assistantText: input.assistantText,
          tokensSpent: s.tokensSpent,
          ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
          ...(input.finishedCalls !== undefined ? { succeededCalls: input.finishedCalls } : {}),
          ...(input.failedCalls !== undefined ? { failedCalls: input.failedCalls } : {}),
          ...(mergedFiles !== undefined ? { filesChangedCount: mergedFiles.length } : {}),
          completedMilestonesCount,
          ...(input.hasNews !== undefined ? { hasNews: input.hasNews } : {}),
          ...(input.stalled !== undefined ? { externalStall: input.stalled } : {}),
          turnFailed: input.turnFailed === true,
          transientError,
          ...(input.errorMessage !== undefined ? { errorMessage: input.errorMessage } : {}),
          claimedComplete: rawOutcome === "met",
          claimedBlocked: rawOutcome === "blocked",
          ...(input.currentRunId !== undefined ? { currentRunId: input.currentRunId } : {}),
          ...(verificationReceipt !== undefined ? { verification: verificationReceipt } : {}),
          hasAcceptanceCriteria:
            s.activeGoal.acceptanceCriteria !== undefined && s.activeGoal.acceptanceCriteria.length > 0,
          nowIso,
        });

        const outcome: GoalIterationOutcome =
          decision.stopReason === "objective-met"
            ? "met"
            : decision.stopReason === "objective-unverified"
              ? "unverified"
              : decision.stopReason === "objective-unchecked"
                ? "unchecked"
                : decision.stopReason === "blocked"
                  ? "blocked"
                  : "continue";

        const continuing =
          decision.action === "continue" || decision.action === "verify" || decision.action === "recover";

        s.pendingDirective = continuing ? decision.directive : undefined;
        s.activeGoal = transitionActiveGoalSnapshot(s.activeGoal, {
          status: decision.nextStatus,
          iteration: s.iterationsCompleted,
          nowMs: atMs,
          ...(decision.madeProgress ? { lastProgressAt: nowIso } : {}),
          milestones: mergedMilestones,
          ...(decision.verification !== undefined
            ? { lastVerification: decision.verification }
            : verificationReceipt !== undefined
              ? { lastVerification: verificationReceipt }
              : {}),
          stallCount: decision.stallCount,
          ...(updates.summary !== undefined ? { lastSummary: updates.summary } : {}),
          ...(updates.remainingSteps.length > 0 ? { remainingSteps: updates.remainingSteps } : {}),
          ...(mergedFiles !== undefined ? { filesChanged: mergedFiles } : {}),
          tokensSpent: s.tokensSpent,
          consecutiveFailures: decision.consecutiveFailures,
          recoveryAttempts: decision.recoveryAttempts,
          lastRecoveryTactic: decision.tactic ?? null,
          pauseReason: continuing ? null : decision.reason,
        });

        const iteration: GoalLoopIterationReceipt = {
          protocol: GOAL_LOOP_PROTOCOL,
          kind: "iteration",
          objective: s.objective,
          iteration: s.iterationsCompleted,
          outcome,
          tokensThisIteration,
          tokensSpent: s.tokensSpent,
          ...s.budget,
          decision: continuing ? "continue" : "stop",
          ...(!continuing && decision.stopReason !== undefined ? { stopReason: decision.stopReason } : {}),
          status: decision.nextStatus,
          ...(decision.tactic !== undefined ? { recoveryTactic: decision.tactic } : {}),
          ...(decision.action === "recover" || decision.action === "verify"
            ? { recoveryReason: decision.reason }
            : {}),
        };

        if (continuing) {
          return {
            iteration,
            action: "continue",
            nextPrompt: makeNextPrompt(s, atMs),
            ...(decision.tactic !== undefined ? { recoveryTactic: decision.tactic } : {}),
            ...(decision.action === "recover" || decision.action === "verify"
              ? { recoveryReason: decision.reason }
              : {}),
          };
        }

        const reason: GoalLoopStopReason = decision.stopReason ?? "paused";
        s.stopReason = reason;
        lastPendingPrompt = undefined;
        return {
          iteration,
          action: "stop",
          stop: stopReceipt(s, reason, decision.reason),
        };
      }

      // Strict mode (default for backwards compatibility with legacy direct unit tests).
      const madeNewCall = addNewCalls(s.finishedCalls, input.finishedCalls ?? []);
      const repeatedReply =
        input.turnFailed !== true &&
        input.toolCalls !== undefined &&
        !madeNewCall &&
        nearIdenticalReplies(s.previousReply, input.assistantText);
      const normalizedReply = normalizeStallReply(input.assistantText);
      if (normalizedReply.length > 0) s.previousReply = normalizedReply;
      else delete s.previousReply;
      s.consecutiveZeroToolCalls =
        input.turnFailed !== true && input.toolCalls === 0 ? s.consecutiveZeroToolCalls + 1 : 0;
      s.roundsWithoutNews = input.hasNews === false ? s.roundsWithoutNews + 1 : 0;
      const stalled =
        input.turnFailed !== true &&
        (input.stalled === true ||
          s.consecutiveZeroToolCalls >= GOAL_LOOP_STALL_ITERATIONS ||
          repeatedReply);

      let outcome: GoalIterationOutcome = rawOutcome;
      if (outcome === "met") {
        const output = input.runOutput;
        const receipt = output?.metadata?.adversarialVerification;
        const fields = receipt as Readonly<Record<string, unknown>>;
        const verified =
          (input.verification !== undefined &&
            input.verification.status === "passed" &&
            (input.verification.runId === undefined ||
              input.currentRunId === undefined ||
              input.verification.runId === input.currentRunId)) ||
          (receipt !== null &&
            typeof receipt === "object" &&
            !Array.isArray(receipt) &&
            Object.hasOwn(fields, "status") &&
            fields.status === "verified" &&
            Object.hasOwn(fields, "mode") &&
            (fields.mode === "injected" || fields.mode === "executed_spec"));
        outcome =
          output !== undefined && output.id !== input.currentRunId
            ? "continue"
            : receipt === undefined && input.verification === undefined
              ? "unverified"
              : verified
                ? "met"
                : ownStatus(receipt) === "abstained" || input.verification?.status === "abstained"
                  ? "unchecked"
                  : "continue";
      }

      const reason = decideGoalStop({
        outcome,
        turnFailed: input.turnFailed === true,
        stalled,
        hasNoNews: s.roundsWithoutNews >= GOAL_LOOP_ROUNDS_WITHOUT_NEWS,
        iterationsCompleted: s.iterationsCompleted,
        tokensSpent: s.tokensSpent,
        ...s.budget,
      });

      const nextStatus: ActiveGoalStatus = reason === undefined ? "active" : statusForStopReason(reason);
      const pauseReason = reason !== undefined ? defaultPauseReasonForStop(reason) : undefined;
      s.pendingDirective = undefined;
      s.activeGoal = transitionActiveGoalSnapshot(s.activeGoal, {
        status: nextStatus,
        iteration: s.iterationsCompleted,
        nowMs: atMs,
        ...(!stalled && input.turnFailed !== true ? { lastProgressAt: nowIso } : {}),
        milestones: mergedMilestones,
        ...(verificationReceipt !== undefined ? { lastVerification: verificationReceipt } : {}),
        stallCount: stalled ? s.activeGoal.stallCount + 1 : 0,
        ...(updates.summary !== undefined ? { lastSummary: updates.summary } : {}),
        ...(updates.remainingSteps.length > 0 ? { remainingSteps: updates.remainingSteps } : {}),
        ...(mergedFiles !== undefined ? { filesChanged: mergedFiles } : {}),
        tokensSpent: s.tokensSpent,
        pauseReason: pauseReason ?? null,
      });

      const iteration: GoalLoopIterationReceipt = {
        protocol: GOAL_LOOP_PROTOCOL,
        kind: "iteration",
        objective: s.objective,
        iteration: s.iterationsCompleted,
        outcome,
        tokensThisIteration,
        tokensSpent: s.tokensSpent,
        ...s.budget,
        decision: reason === undefined ? "continue" : "stop",
        ...(reason !== undefined ? { stopReason: reason } : {}),
      };
      if (reason === undefined) {
        return {
          iteration,
          action: "continue",
          nextPrompt: makeNextPrompt(s, atMs),
        };
      }
      s.stopReason = reason;
      lastPendingPrompt = undefined;
      return { iteration, action: "stop", stop: stopReceipt(s, reason, pauseReason) };
    },
    pause(reason, nowMs) {
      if (state === undefined || state.stopReason !== undefined) {
        return undefined;
      }
      const atMs = nowMs ?? nowFn();
      const pauseReason = reason ?? defaultPauseReasonForStop("paused");
      state.stopReason = "paused";
      state.pendingDirective = undefined;
      lastPendingPrompt = undefined;
      state.activeGoal = transitionActiveGoalSnapshot(state.activeGoal, {
        status: "paused",
        nowMs: atMs,
        pauseReason: pauseReason ?? null,
      });
      return stopReceipt(state, "paused", pauseReason);
    },
    restore(checkpoint) {
      if (checkpoint.objective.trim().length === 0) {
        state = undefined;
        lastPendingPrompt = undefined;
        return;
      }
      const startedAt = checkpoint.startedAt ?? checkpoint.lastProgressAt ?? new Date(nowFn()).toISOString();
      const lastProgressAt = checkpoint.lastProgressAt ?? startedAt;
      const restoredStatus = ownField(checkpoint, "status");
      const status: ActiveGoalStatus =
        typeof restoredStatus === "string"
          ? (restoredStatus as ActiveGoalStatus)
          : statusForStopReason(checkpoint.stopReason);
      const iterationsCompleted = Math.max(0, Math.floor(checkpoint.iterationsCompleted));
      const tokensSpent = Math.max(0, Math.floor(checkpoint.tokensSpent));
      const activeGoal = createActiveGoalSnapshot({
        ...(checkpoint.id !== undefined ? { id: checkpoint.id } : {}),
        ...(checkpoint.title !== undefined ? { title: checkpoint.title } : {}),
        objective: checkpoint.objective,
        status,
        iteration: iterationsCompleted,
        ...(checkpoint.budget.maxIterations !== undefined
          ? { maxIterations: checkpoint.budget.maxIterations }
          : {}),
        ...(checkpoint.budget.maxTokens !== undefined
          ? { maxTokens: checkpoint.budget.maxTokens }
          : {}),
        startedAt,
        lastProgressAt,
        elapsedMs: checkpoint.elapsedMs ?? 0,
        milestones: checkpoint.milestones ?? [],
        ...(checkpoint.lastVerification !== undefined ? { lastVerification: checkpoint.lastVerification } : {}),
        stallCount: checkpoint.stallCount ?? 0,
        ...(checkpoint.lastSummary !== undefined ? { lastSummary: checkpoint.lastSummary } : {}),
        ...(checkpoint.acceptanceCriteria !== undefined
          ? { acceptanceCriteria: checkpoint.acceptanceCriteria }
          : {}),
        ...(checkpoint.remainingSteps !== undefined ? { remainingSteps: checkpoint.remainingSteps } : {}),
        ...(checkpoint.filesChanged !== undefined ? { filesChanged: checkpoint.filesChanged } : {}),
        tokensSpent,
        ...(checkpoint.recoveryAttempts !== undefined ? { recoveryAttempts: checkpoint.recoveryAttempts } : {}),
        ...(checkpoint.pauseReason !== undefined ? { pauseReason: checkpoint.pauseReason } : {}),
        mode: "autonomous",
      });
      state = {
        objective: checkpoint.objective,
        budget: checkpoint.budget,
        iterationsCompleted,
        tokensBaseline: 0,
        tokensSpent,
        consecutiveZeroToolCalls: 0,
        roundsWithoutNews: 0,
        finishedCalls: new Set(),
        stopReason: checkpoint.stopReason,
        activeGoal,
        watchdog: createGoalProgressWatchdog(buildWatchdogConfig(checkpoint.budget, options.watchdogConfig)),
      };
      lastPendingPrompt = undefined;
    },
    resume(tokensNow, nowMs) {
      if (state?.stopReason === undefined || state.stopReason === "objective-met") return false;
      const atMs = nowMs ?? nowFn();
      const { stopReason: _paused, previousReply: _reply, ...rest } = state;
      rest.watchdog.resetForResume();
      state = {
        ...rest,
        tokensBaseline: tokensNow - rest.tokensSpent,
        consecutiveZeroToolCalls: 0,
        roundsWithoutNews: 0,
        pendingDirective: undefined,
        activeGoal: transitionActiveGoalSnapshot(rest.activeGoal, {
          status: "active",
          nowMs: atMs,
          stallCount: 0,
          consecutiveFailures: 0,
          recoveryAttempts: 0,
          lastRecoveryTactic: null,
          pauseReason: null,
        }),
      };
      lastPendingPrompt = undefined;
      return true;
    },
    stop(reason, nowMs) {
      if (state === undefined) {
        return undefined;
      }
      const canStopPaused =
        reason === "stopped" && state.stopReason !== undefined && state.activeGoal.status === "paused";
      if (state.stopReason !== undefined && !canStopPaused) {
        return undefined; // nothing running — a no-op stop
      }
      const atMs = nowMs ?? nowFn();
      const nextStatus = statusForStopReason(reason);
      const pauseReason = nextStatus === "paused" ? defaultPauseReasonForStop(reason) : undefined;
      state.stopReason = reason;
      state.pendingDirective = undefined;
      lastPendingPrompt = undefined;
      state.activeGoal = transitionActiveGoalSnapshot(state.activeGoal, {
        status: nextStatus,
        nowMs: atMs,
        pauseReason: pauseReason ?? null,
      });
      return stopReceipt(state, reason, pauseReason);
    },
  };
}

// The stop decision for a completed iteration. A failed turn wins; only a correlated verified claim
// is met. Unverified completion and detected stalls stop explicitly; otherwise the budgets that the
// person named bite, iterations first.
export function decideGoalStop(input: {
  readonly outcome: GoalIterationOutcome;
  readonly turnFailed?: boolean;
  readonly stalled?: boolean;
  readonly hasNoNews?: boolean;
  readonly iterationsCompleted: number;
  readonly maxIterations?: number;
  readonly tokensSpent: number;
  readonly maxTokens?: number;
}): GoalLoopStopReason | undefined {
  if (input.turnFailed === true) return "turn-failed";
  if (input.outcome === "met") return "objective-met";
  if (input.outcome === "unverified") return "objective-unverified";
  if (input.outcome === "unchecked") return "objective-unchecked";
  if (input.outcome === "blocked") return "blocked";
  if (input.stalled === true) return "stalled";
  if (input.hasNoNews === true) return "nothing-new";
  if (input.maxIterations !== undefined && input.iterationsCompleted >= input.maxIterations) return "max-iterations";
  if (input.maxTokens !== undefined && input.tokensSpent >= input.maxTokens) return "token-budget";
  return undefined;
}

// The prompt for one iteration — a real user turn toward the objective. Preserves the exact two-line
// opening contract parsed by `transcript-turns.ts` while pinning the structured GoalCompactionAnchor
// so long-running goals NEVER lose criteria, completed milestones, or verification state across compaction.
export function goalIterationPrompt(input: {
  readonly objective: string;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly anchor?: GoalCompactionAnchor;
  readonly recoveryDirective?: string;
}): string {
  const opener = input.iteration === 1 ? `Standing objective: ${input.objective}` : `Continue the standing objective: ${input.objective}`;
  const lines = [
    opener,
    "",
    `This is autonomous iteration ${input.iteration}${input.maxIterations === undefined ? "" : ` of at most ${input.maxIterations}`}. Take the single most useful next step toward the objective now — do the work, don't just plan it.`,
  ];
  if (input.anchor !== undefined) {
    const anchorBlock = formatGoalCompactionAnchor(
      input.recoveryDirective !== undefined
        ? { ...input.anchor, recoveryDirective: input.recoveryDirective }
        : input.anchor,
    );
    lines.push("", anchorBlock);
  } else if (input.recoveryDirective !== undefined && input.recoveryDirective.trim().length > 0) {
    lines.push("", `Recovery directive: ${input.recoveryDirective.trim()}`);
  }
  lines.push(
    `When the objective is fully achieved, end your reply with ${GOAL_LOOP_DONE_SENTINEL} on its own line.`,
    `If you are blocked and genuinely need my input to proceed, end your reply with ${GOAL_LOOP_BLOCKED_SENTINEL} and say what you need.`,
  );
  return lines.join("\n");
}
