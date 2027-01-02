/**
 * Shared long-running Goal contract & durability/anti-stall/checkpoint/verification policy.
 *
 * Pure, headless, prototype-pollution-safe engine shared by both the CLI TUI and omega-ee
 * Console (`[ohm]`). Owns:
 * - {@link ActiveGoalSnapshot}: canonical 1:1 live & persisted goal state
 * - {@link GoalCompactionAnchor}: compaction-proof goal/criteria/milestone/verification anchor
 * - {@link GoalProgressWatchdog} & {@link evaluateGoalProgress}: stuck-loop, repeated-failure,
 *   transient-error recovery, and verification-backed completion gate
 */

import { ownField, regExpExec, regExpReplace, regExpTest, setOwn } from "./own-fields.js";

/** Wire protocol version string for goal loop policy payloads. */
export const GOAL_LOOP_POLICY_PROTOCOL = "omega-goal-loop-policy/v1" as const;

/** Lifecycle status of an active or terminal goal run. */
export type ActiveGoalStatus =
  "active" | "verifying" | "paused" | "recovering" | "completed" | "failed" | "stopped";

/** Lifecycle status of a single milestone within a goal run. */
export type GoalMilestoneStatus = "pending" | "in_progress" | "completed" | "failed" | "skipped";

/** Outcome status of goal completion verification checks. */
export type GoalVerificationStatus = "pending" | "passed" | "failed" | "unverified" | "abstained";

/** Mechanism used to verify goal completion criteria. */
export type GoalVerificationMode = "injected" | "executed_spec" | "criteria_check" | "manual";

/** Recovery action taken when a goal run stalls or encounters repeated failures. */
export type GoalRecoveryTactic =
  | "replan_and_change_approach"
  | "summarize_blockers_and_inspect"
  | "run_verification_checks"
  | "recover_from_transient_error";

/** Next control-loop action recommended by the goal progress evaluator. */
export type GoalProgressAction = "continue" | "verify" | "recover" | "pause" | "complete" | "fail";

/** Execution mode for an active goal (`autonomous` or interactive `session`). */
export type ActiveGoalMode = "autonomous" | "session";

/** Complete set of valid {@link ActiveGoalStatus} values. */
export const ACTIVE_GOAL_STATUSES: ReadonlySet<ActiveGoalStatus> = new Set([
  "active",
  "verifying",
  "paused",
  "recovering",
  "completed",
  "failed",
  "stopped",
]);

/** Subset of goal statuses for which the persistent UI indicator should remain visible. */
export const ACTIVE_GOAL_VISIBLE_STATUSES: ReadonlySet<ActiveGoalStatus> = new Set([
  "active",
  "verifying",
  "paused",
  "recovering",
]);

/** Subset of goal statuses representing active execution where elapsed time advances. */
export const ACTIVE_GOAL_RUNNING_STATUSES: ReadonlySet<ActiveGoalStatus> = new Set([
  "active",
  "verifying",
  "recovering",
]);

/** Complete set of valid {@link GoalMilestoneStatus} values. */
export const GOAL_MILESTONE_STATUSES: ReadonlySet<GoalMilestoneStatus> = new Set([
  "pending",
  "in_progress",
  "completed",
  "failed",
  "skipped",
]);

/** Complete set of valid {@link GoalVerificationStatus} values. */
export const GOAL_VERIFICATION_STATUSES: ReadonlySet<GoalVerificationStatus> = new Set([
  "pending",
  "passed",
  "failed",
  "unverified",
  "abstained",
]);

const VALID_VERIFICATION_MODES: ReadonlySet<GoalVerificationMode> = new Set([
  "injected",
  "executed_spec",
  "criteria_check",
  "manual",
]);

const VALID_RECOVERY_TACTICS: ReadonlySet<GoalRecoveryTactic> = new Set([
  "replan_and_change_approach",
  "summarize_blockers_and_inspect",
  "run_verification_checks",
  "recover_from_transient_error",
]);

/** Structured milestone entry tracked inside an active goal snapshot. */
export interface GoalMilestone {
  readonly id: string;
  readonly label: string;
  readonly status: GoalMilestoneStatus;
  readonly updatedAt?: string;
  readonly note?: string;
}

/** Recorded verification result proving whether goal criteria were satisfied. */
export interface GoalVerificationReceipt {
  readonly status: GoalVerificationStatus;
  readonly checkedAt: string;
  readonly summary: string;
  readonly mode?: GoalVerificationMode;
  readonly runId?: string;
  readonly criteriaPassed?: number;
  readonly criteriaTotal?: number;
  readonly failedChecks?: readonly string[];
}

/** Canonical immutable snapshot of an active or settled goal run. */
export interface ActiveGoalSnapshot {
  readonly id: string;
  readonly title: string;
  readonly objective: string;
  readonly status: ActiveGoalStatus;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly startedAt: string;
  readonly lastProgressAt: string;
  readonly elapsedMs: number;
  readonly milestones: readonly GoalMilestone[];
  readonly lastVerification?: GoalVerificationReceipt;
  readonly stallCount: number;
  readonly lastSummary?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly remainingSteps?: readonly string[];
  readonly filesChanged?: readonly string[];
  readonly tokensSpent?: number;
  readonly maxTokens?: number;
  readonly consecutiveFailures?: number;
  readonly recoveryAttempts?: number;
  readonly lastRecoveryTactic?: GoalRecoveryTactic;
  readonly pauseReason?: string;
  readonly resumedAt?: string;
  readonly mode?: ActiveGoalMode;
}

/** Aggregated completion counts and display ratio for goal milestones. */
export interface GoalMilestoneSummary {
  readonly completed: number;
  readonly total: number;
  readonly inProgress: number;
  readonly failed: number;
  readonly pending: number;
  readonly ratioLabel?: string;
}

/** Compact structured goal anchor preserved across context compaction boundaries. */
export interface GoalCompactionAnchor {
  readonly protocol: typeof GOAL_LOOP_POLICY_PROTOCOL;
  readonly goalId: string;
  readonly title: string;
  readonly objective: string;
  readonly status: ActiveGoalStatus;
  readonly iteration: number;
  readonly maxIterations?: number;
  readonly elapsedMs: number;
  readonly acceptanceCriteria: readonly string[];
  readonly completedMilestones: readonly string[];
  readonly remainingSteps: readonly string[];
  readonly filesChanged: readonly string[];
  readonly lastVerification?: GoalVerificationReceipt;
  readonly lastSummary?: string;
  readonly stallCount: number;
  readonly recoveryDirective?: string;
}

/** Record of a successful tool or action call observed during a goal turn. */
export interface GoalSucceededCall {
  readonly name: string;
  readonly arguments?: unknown;
}

/** Record of a failed tool or action call observed during a goal turn. */
export interface GoalFailedCall {
  readonly name: string;
  readonly arguments?: unknown;
  readonly error: string;
}

/** Threshold configuration for detecting stalled, thrashing, or looping goal runs. */
export interface GoalWatchdogConfig {
  /** Consecutive zero-progress turns before triggering a recovery tactic (default: 2). */
  readonly stallRecoveryThreshold?: number;
  /** Consecutive zero-progress turns before pausing cleanly (default: 3). */
  readonly stallPauseThreshold?: number;
  /** Repeated identical failing tool calls before triggering blocker-inspection recovery (default: 2). */
  readonly repeatedFailureRecoveryThreshold?: number;
  /** Repeated identical failing tool calls before pausing cleanly (default: 3). */
  readonly repeatedFailurePauseThreshold?: number;
  /** Maximum consecutive transient turn failures to auto-recover (default: 2). */
  readonly maxTransientErrorRecoveries?: number;
  /** Total recovery interventions before pausing cleanly for operator input (default: 3). */
  readonly maxRecoveryAttempts?: number;
  /** Consecutive rounds with hasNews === false before recovery/pause (default: 5). */
  readonly roundsWithoutNewsThreshold?: number;
  /** Hard iteration cap when defined. */
  readonly maxIterations?: number;
  /** Hard cumulative token budget when defined. */
  readonly maxTokens?: number;
  /** Require verified acceptance evidence before transitioning to "completed" (default: true). */
  readonly requireVerificationForCompletion?: boolean;
  /** Maximum unverified completion claims to redirect into verification before pausing (default: 1). */
  readonly maxUnverifiedCompletionRetries?: number;
}

/** Default thresholds used by the goal progress watchdog. */
export const DEFAULT_GOAL_WATCHDOG_CONFIG: Required<
  Omit<GoalWatchdogConfig, "maxIterations" | "maxTokens">
> = {
  stallRecoveryThreshold: 2,
  stallPauseThreshold: 3,
  repeatedFailureRecoveryThreshold: 2,
  repeatedFailurePauseThreshold: 3,
  maxTransientErrorRecoveries: 2,
  maxRecoveryAttempts: 3,
  roundsWithoutNewsThreshold: 5,
  requireVerificationForCompletion: true,
  maxUnverifiedCompletionRetries: 1,
};

/** Mutable counters and signatures tracked across turns by the goal watchdog. */
/** Stateful watchdog interface evaluating consecutive goal turn observations. */
export interface GoalProgressWatchdogState {
  readonly stallCount: number;
  readonly consecutiveZeroToolCalls: number;
  readonly roundsWithoutNews: number;
  readonly consecutiveTransientFailures: number;
  readonly recoveryAttempts: number;
  readonly unverifiedCompletionAttempts: number;
  readonly rememberedCalls: readonly string[];
  readonly failureSignatureCounts: Readonly<Record<string, number>>;
  readonly lastFailedSignature?: string;
  readonly lastFailedLabel?: string;
  readonly previousReply?: string;
  readonly lastCompletedMilestones: number;
  readonly lastFilesChangedCount: number;
}

/** Per-turn telemetry fed into the goal progress watchdog. */
export interface GoalProgressObservation {
  readonly iteration: number;
  readonly assistantText: string;
  readonly tokensSpent: number;
  readonly toolCalls?: number;
  readonly succeededCalls?: readonly GoalSucceededCall[];
  readonly failedCalls?: readonly GoalFailedCall[];
  readonly filesChangedCount?: number;
  readonly completedMilestonesCount?: number;
  readonly hasNews?: boolean;
  readonly externalStall?: boolean;
  readonly turnFailed?: boolean;
  readonly transientError?: boolean;
  readonly errorMessage?: string;
  readonly claimedComplete?: boolean;
  readonly claimedBlocked?: boolean;
  readonly currentRunId?: string;
  readonly verification?: GoalVerificationReceipt;
  readonly hasAcceptanceCriteria?: boolean;
  readonly nowIso?: string;
}

/** Watchdog evaluation outcome indicating whether execution is progressing or needs recovery. */
export interface GoalProgressDecision {
  readonly action: GoalProgressAction;
  readonly nextStatus: ActiveGoalStatus;
  readonly madeProgress: boolean;
  readonly reason: string;
  readonly stopReason?:
    | "objective-met"
    | "objective-unverified"
    | "objective-unchecked"
    | "blocked"
    | "max-iterations"
    | "token-budget"
    | "stalled"
    | "nothing-new"
    | "turn-failed"
    | "repeated-failure";
  readonly tactic?: GoalRecoveryTactic;
  readonly directive?: string;
  readonly stallCount: number;
  readonly consecutiveFailures: number;
  readonly recoveryAttempts: number;
  readonly repeatedFailureCount: number;
  readonly verification?: GoalVerificationReceipt;
  readonly nextWatchdogState: GoalProgressWatchdogState;
}

/** Stateful watchdog interface evaluating consecutive goal turn observations. */
export interface GoalProgressWatchdog {
  readonly state: () => GoalProgressWatchdogState;
  readonly resetForResume: () => void;
  readonly evaluate: (observation: GoalProgressObservation) => GoalProgressDecision;
}

/** Input parameters for initializing a new {@link ActiveGoalSnapshot}. */
export interface CreateActiveGoalSnapshotInput {
  readonly id?: string;
  readonly title?: string;
  readonly objective: string;
  readonly status?: ActiveGoalStatus;
  readonly iteration?: number;
  readonly maxIterations?: number;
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
  readonly tokensSpent?: number;
  readonly maxTokens?: number;
  readonly consecutiveFailures?: number;
  readonly recoveryAttempts?: number;
  readonly lastRecoveryTactic?: GoalRecoveryTactic;
  readonly pauseReason?: string;
  readonly resumedAt?: string;
  readonly mode?: ActiveGoalMode;
}

/** Input patch applied when transitioning an {@link ActiveGoalSnapshot} to a new state. */
export interface TransitionActiveGoalSnapshotInput {
  readonly status?: ActiveGoalStatus;
  readonly title?: string;
  readonly iteration?: number;
  readonly maxIterations?: number;
  readonly lastProgressAt?: string;
  readonly nowMs?: number;
  readonly elapsedMs?: number;
  readonly milestones?: readonly GoalMilestone[];
  readonly lastVerification?: GoalVerificationReceipt | null;
  readonly stallCount?: number;
  readonly lastSummary?: string | null;
  readonly acceptanceCriteria?: readonly string[];
  readonly remainingSteps?: readonly string[];
  readonly filesChanged?: readonly string[];
  readonly tokensSpent?: number;
  readonly maxTokens?: number;
  readonly consecutiveFailures?: number;
  readonly recoveryAttempts?: number;
  readonly lastRecoveryTactic?: GoalRecoveryTactic | null;
  readonly pauseReason?: string | null;
  readonly mode?: ActiveGoalMode;
}

/** Options controlling compaction anchor size and formatting. */
export interface BuildGoalCompactionAnchorOptions {
  readonly recoveryDirective?: string;
  readonly maxItems?: number;
}

/** Milestone and status cues extracted from an assistant reply. */
export interface GoalReplyAnchorUpdates {
  readonly completedMilestones: readonly string[];
  readonly remainingSteps: readonly string[];
  readonly summary?: string;
}

/** Context provided when building a recovery directive prompt for a stalled goal. */
export interface RecoveryDirectiveContext {
  readonly objective?: string;
  readonly repeatedFailureLabel?: string;
  readonly repeatedFailureCount?: number;
  readonly errorMessage?: string;
  readonly stallCount?: number;
  readonly failedChecks?: readonly string[];
  readonly remainingSteps?: readonly string[];
}

/** Context provided when building a verification gate prompt before completing a goal. */
export interface VerificationGateContext {
  readonly objective?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly failedChecks?: readonly string[];
  readonly summary?: string;
}

/** Combined goal snapshot, observation, and verification state for progress evaluation. */
export interface EvaluateGoalProgressInput {
  readonly observation: GoalProgressObservation;
  readonly watchdogState?: GoalProgressWatchdogState;
  readonly config?: GoalWatchdogConfig;
}

const MAX_REMEMBERED_CALLS = 10_000;
const MAX_MILESTONES = 32;
const MAX_CRITERIA = 20;
const MAX_REMAINING_STEPS = 16;
const MAX_FILES_CHANGED = 50;
const MAX_FAILED_CHECKS = 12;
const MAX_SUMMARY_CHARS = 280;
const MAX_LABEL_CHARS = 180;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape stripping
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape stripping
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char sanitization
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;
const GOAL_SENTINEL_RE = /\[\[goal-(?:met|blocked)\]\]/giu;
const WHITESPACE_RE = /\s+/gu;
const CHECKBOX_DONE_RE = /^\s*(?:[-*•]|\d+[.)])\s*\[[xX]\]\s+(.+)$/u;
const CHECKBOX_OPEN_RE = /^\s*(?:[-*•]|\d+[.)])\s*\[\s\]\s+(.+)$/u;
const COMPLETED_PREFIX_RE = /^(?:completed|done|finished)\s*:\s*(.+)$/iu;
const REMAINING_PREFIX_RE = /^(?:remaining|next(?:\s+step)?|todo|open)\s*:\s*(.+)$/iu;
const HEX_NUMBER_RE = /\b0x[0-9a-f]+\b/giu;
const LONG_DIGITS_RE = /\b\d{4,}\b/gu;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/giu;

function stripControlChars(text: string): string {
  const noOsc = regExpReplace(text, ANSI_OSC_RE, "");
  const noCsi = regExpReplace(noOsc, ANSI_CSI_RE, "");
  return regExpReplace(noCsi, CONTROL_CHARS_RE, "");
}

function cleanSingleLine(text: string, maxChars?: number): string {
  const cleaned = regExpReplace(
    regExpReplace(stripControlChars(text), GOAL_SENTINEL_RE, ""),
    WHITESPACE_RE,
    " ",
  ).trim();
  if (maxChars === undefined || cleaned.length <= maxChars) return cleaned;
  const budget = Math.max(1, maxChars - 1);
  const sliced = cleaned.slice(0, budget);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(budget * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}…`;
}

function fnv1a32(input: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function dualHashHex(input: string): string {
  return `${fnv1a32(input, 0x811c9dc5)}${fnv1a32(input, 0x9e3779b1)}`;
}

/** Deterministic canonical JSON stringification (key-order independent, cycle-safe, prototype-safe). */
export function canonicalizeGoalValue(value: unknown, seen?: WeakSet<object>): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return JSON.stringify(`${String(value)}n`);
  if (typeof value !== "object") return JSON.stringify(String(value));

  const obj = value as object;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) return JSON.stringify("[Circular]");
  visited.add(obj);

  if (Array.isArray(obj)) {
    const items = obj.map((item) => canonicalizeGoalValue(item, visited));
    visited.delete(obj);
    return `[${items.join(",")}]`;
  }

  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const fieldVal = ownField(obj, key);
    if (fieldVal === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalizeGoalValue(fieldVal, visited)}`);
  }
  visited.delete(obj);
  return `{${entries.join(",")}}`;
}

/** Deterministic stable identifier for a goal run. */
export function createGoalId(objective: string, startedAtIso?: string): string {
  const seed = `${cleanSingleLine(objective)}|${startedAtIso ?? ""}`;
  return `goal-${dualHashHex(seed).slice(0, 12)}`;
}

/** Derive a concise single-line title from a potentially long goal objective. */
export function deriveGoalTitle(objective: string, maxChars = 72): string {
  const cleaned = cleanSingleLine(objective);
  if (cleaned.length === 0) return "Untitled goal";
  if (cleaned.length <= maxChars) return cleaned;
  const sentenceEnd = cleaned.search(/[.!?](?:\s|$)/u);
  if (sentenceEnd >= 12 && sentenceEnd < maxChars) {
    return cleaned.slice(0, sentenceEnd).trim();
  }
  return cleanSingleLine(cleaned, maxChars);
}

/** True ONLY when a goal should show a persistent UI indicator (never when idle/completed/stopped/failed). */
export function isActiveGoalIndicatorVisible(
  snapshot: ActiveGoalSnapshot | undefined,
): snapshot is ActiveGoalSnapshot {
  if (snapshot === undefined) return false;
  const status = ownField(snapshot, "status");
  const objective = ownField(snapshot, "objective");
  return (
    typeof status === "string" &&
    ACTIVE_GOAL_VISIBLE_STATUSES.has(status as ActiveGoalStatus) &&
    typeof objective === "string" &&
    objective.trim().length > 0
  );
}

/** Format an elapsed duration cleanly: `0s`, `42s`, `3m 05s`, `14m 20s`, `1h 04m`. */
export function formatGoalElapsed(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.floor(elapsedMs) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return `${totalMin}m ${String(sec).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return `${hours}h ${String(mins).padStart(2, "0")}m`;
}

/** Compute live elapsed active runtime (accumulated elapsedMs + live segment when running; frozen when paused/terminal). */
export function computeActiveGoalElapsedMs(
  snapshot: Pick<ActiveGoalSnapshot, "status" | "elapsedMs" | "startedAt" | "resumedAt">,
  nowMs = Date.now(),
): number {
  const base =
    typeof snapshot.elapsedMs === "number" &&
    Number.isFinite(snapshot.elapsedMs) &&
    snapshot.elapsedMs > 0
      ? Math.floor(snapshot.elapsedMs)
      : 0;
  if (!ACTIVE_GOAL_RUNNING_STATUSES.has(snapshot.status)) {
    return base;
  }
  const anchorIso = snapshot.resumedAt ?? snapshot.startedAt;
  const anchorMs = Date.parse(anchorIso);
  if (!Number.isFinite(anchorMs)) return base;
  const delta = Math.max(0, Math.floor(nowMs - anchorMs));
  return snapshot.resumedAt !== undefined ? base + delta : Math.max(base, delta);
}

/** Summarize milestone completion counts and optional compact ratio label (`"3/5"`). */
export function summarizeGoalMilestones(
  milestones: readonly GoalMilestone[],
): GoalMilestoneSummary {
  let completed = 0;
  let inProgress = 0;
  let failed = 0;
  let pending = 0;
  let total = 0;
  for (const item of milestones) {
    if (item.status === "skipped") continue;
    total += 1;
    if (item.status === "completed") completed += 1;
    else if (item.status === "in_progress") inProgress += 1;
    else if (item.status === "failed") failed += 1;
    else pending += 1;
  }
  return {
    completed,
    total,
    inProgress,
    failed,
    pending,
    ...(total > 0 ? { ratioLabel: `${completed}/${total}` } : {}),
  };
}

/** Create a canonical {@link ActiveGoalSnapshot} from initial parameters. */
export function createActiveGoalSnapshot(input: CreateActiveGoalSnapshotInput): ActiveGoalSnapshot {
  const objective = cleanSingleLine(input.objective);
  const startedAt = input.startedAt ?? new Date().toISOString();
  const lastProgressAt = input.lastProgressAt ?? startedAt;
  const rawStatus = ownField(input, "status");
  const status: ActiveGoalStatus =
    typeof rawStatus === "string" && ACTIVE_GOAL_STATUSES.has(rawStatus as ActiveGoalStatus)
      ? (rawStatus as ActiveGoalStatus)
      : "active";
  const id =
    input.id !== undefined && input.id.trim().length > 0
      ? input.id.trim()
      : createGoalId(objective, startedAt);
  const title =
    input.title !== undefined && input.title.trim().length > 0
      ? cleanSingleLine(input.title, 96)
      : deriveGoalTitle(objective);
  const initialElapsed = Math.max(0, Math.floor(input.elapsedMs ?? 0));
  const resumedAt =
    input.resumedAt ??
    (ACTIVE_GOAL_RUNNING_STATUSES.has(status)
      ? initialElapsed > 0
        ? lastProgressAt
        : startedAt
      : undefined);

  return {
    id,
    title,
    objective,
    status,
    iteration: Math.max(0, Math.floor(input.iteration ?? 0)),
    ...(input.maxIterations !== undefined &&
    Number.isFinite(input.maxIterations) &&
    input.maxIterations >= 1
      ? { maxIterations: Math.floor(input.maxIterations) }
      : {}),
    startedAt,
    lastProgressAt,
    elapsedMs: Math.max(0, Math.floor(input.elapsedMs ?? 0)),
    milestones: normalizeMilestones(input.milestones ?? []),
    ...(input.lastVerification !== undefined
      ? { lastVerification: sanitizeVerificationReceipt(input.lastVerification) }
      : {}),
    stallCount: Math.max(0, Math.floor(input.stallCount ?? 0)),
    ...(input.lastSummary !== undefined &&
    cleanSingleLine(input.lastSummary, MAX_SUMMARY_CHARS).length > 0
      ? { lastSummary: cleanSingleLine(input.lastSummary, MAX_SUMMARY_CHARS) }
      : {}),
    ...(input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0
      ? {
          acceptanceCriteria: normalizeStringList(
            input.acceptanceCriteria,
            MAX_CRITERIA,
            MAX_LABEL_CHARS,
          ),
        }
      : {}),
    ...(input.remainingSteps !== undefined && input.remainingSteps.length > 0
      ? {
          remainingSteps: normalizeStringList(
            input.remainingSteps,
            MAX_REMAINING_STEPS,
            MAX_LABEL_CHARS,
          ),
        }
      : {}),
    ...(input.filesChanged !== undefined && input.filesChanged.length > 0
      ? { filesChanged: normalizeStringList(input.filesChanged, MAX_FILES_CHANGED, 200) }
      : {}),
    ...(input.tokensSpent !== undefined &&
    Number.isFinite(input.tokensSpent) &&
    input.tokensSpent >= 0
      ? { tokensSpent: Math.floor(input.tokensSpent) }
      : {}),
    ...(input.maxTokens !== undefined && Number.isFinite(input.maxTokens) && input.maxTokens >= 1
      ? { maxTokens: Math.floor(input.maxTokens) }
      : {}),
    ...(input.consecutiveFailures !== undefined && input.consecutiveFailures > 0
      ? { consecutiveFailures: Math.floor(input.consecutiveFailures) }
      : {}),
    ...(input.recoveryAttempts !== undefined && input.recoveryAttempts > 0
      ? { recoveryAttempts: Math.floor(input.recoveryAttempts) }
      : {}),
    ...(input.lastRecoveryTactic !== undefined
      ? { lastRecoveryTactic: input.lastRecoveryTactic }
      : {}),
    ...(input.pauseReason !== undefined &&
    cleanSingleLine(input.pauseReason, MAX_SUMMARY_CHARS).length > 0
      ? { pauseReason: cleanSingleLine(input.pauseReason, MAX_SUMMARY_CHARS) }
      : {}),
    ...(resumedAt !== undefined ? { resumedAt } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
  };
}

/**
 * Pure transition helper for {@link ActiveGoalSnapshot}: accurately freezes active elapsedMs
 * when pausing/completing/stopping/failing and restarts the active timer when resuming!
 */
export function transitionActiveGoalSnapshot(
  snapshot: ActiveGoalSnapshot,
  patch: TransitionActiveGoalSnapshotInput,
): ActiveGoalSnapshot {
  const nowMs = patch.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const rawPatchStatus = ownField(patch, "status");
  const nextStatus: ActiveGoalStatus =
    typeof rawPatchStatus === "string" &&
    ACTIVE_GOAL_STATUSES.has(rawPatchStatus as ActiveGoalStatus)
      ? (rawPatchStatus as ActiveGoalStatus)
      : snapshot.status;
  const wasRunning = ACTIVE_GOAL_RUNNING_STATUSES.has(snapshot.status);
  const willRun = ACTIVE_GOAL_RUNNING_STATUSES.has(nextStatus);

  const accumulatedElapsed =
    patch.elapsedMs !== undefined && Number.isFinite(patch.elapsedMs)
      ? Math.max(0, Math.floor(patch.elapsedMs))
      : wasRunning
        ? computeActiveGoalElapsedMs(snapshot, nowMs)
        : snapshot.elapsedMs;

  const nextResumedAt = willRun ? nowIso : undefined;

  const lastVerification =
    patch.lastVerification === null
      ? undefined
      : patch.lastVerification !== undefined
        ? sanitizeVerificationReceipt(patch.lastVerification)
        : snapshot.lastVerification;

  const lastSummary =
    patch.lastSummary === null
      ? undefined
      : patch.lastSummary !== undefined
        ? cleanSingleLine(patch.lastSummary, MAX_SUMMARY_CHARS) || undefined
        : snapshot.lastSummary;

  const lastRecoveryTactic =
    patch.lastRecoveryTactic === null
      ? undefined
      : patch.lastRecoveryTactic !== undefined
        ? patch.lastRecoveryTactic
        : snapshot.lastRecoveryTactic;

  const pauseReason =
    patch.pauseReason === null
      ? undefined
      : patch.pauseReason !== undefined
        ? cleanSingleLine(patch.pauseReason, MAX_SUMMARY_CHARS) || undefined
        : willRun && !wasRunning
          ? undefined
          : snapshot.pauseReason;

  const nextMaxIterations = patch.maxIterations ?? snapshot.maxIterations;
  const nextAcceptanceCriteria = patch.acceptanceCriteria ?? snapshot.acceptanceCriteria;
  const nextRemainingSteps = patch.remainingSteps ?? snapshot.remainingSteps;
  const nextFilesChanged = patch.filesChanged ?? snapshot.filesChanged;
  const nextTokensSpent = patch.tokensSpent ?? snapshot.tokensSpent;
  const nextMaxTokens = patch.maxTokens ?? snapshot.maxTokens;
  const nextConsecutiveFailures = patch.consecutiveFailures ?? snapshot.consecutiveFailures;
  const nextRecoveryAttempts = patch.recoveryAttempts ?? snapshot.recoveryAttempts;
  const nextMode = patch.mode ?? snapshot.mode;

  return {
    id: snapshot.id,
    title:
      patch.title !== undefined
        ? cleanSingleLine(patch.title, 96) || snapshot.title
        : snapshot.title,
    objective: snapshot.objective,
    status: nextStatus,
    iteration:
      patch.iteration !== undefined ? Math.max(0, Math.floor(patch.iteration)) : snapshot.iteration,
    ...(nextMaxIterations !== undefined ? { maxIterations: Math.floor(nextMaxIterations) } : {}),
    startedAt: snapshot.startedAt,
    lastProgressAt: patch.lastProgressAt ?? snapshot.lastProgressAt,
    elapsedMs: accumulatedElapsed,
    milestones:
      patch.milestones !== undefined ? normalizeMilestones(patch.milestones) : snapshot.milestones,
    ...(lastVerification !== undefined ? { lastVerification } : {}),
    stallCount:
      patch.stallCount !== undefined
        ? Math.max(0, Math.floor(patch.stallCount))
        : snapshot.stallCount,
    ...(lastSummary !== undefined ? { lastSummary } : {}),
    ...(nextAcceptanceCriteria !== undefined && nextAcceptanceCriteria.length > 0
      ? {
          acceptanceCriteria: normalizeStringList(
            nextAcceptanceCriteria,
            MAX_CRITERIA,
            MAX_LABEL_CHARS,
          ),
        }
      : {}),
    ...(nextRemainingSteps !== undefined && nextRemainingSteps.length > 0
      ? {
          remainingSteps: normalizeStringList(
            nextRemainingSteps,
            MAX_REMAINING_STEPS,
            MAX_LABEL_CHARS,
          ),
        }
      : {}),
    ...(nextFilesChanged !== undefined && nextFilesChanged.length > 0
      ? { filesChanged: normalizeStringList(nextFilesChanged, MAX_FILES_CHANGED, 200) }
      : {}),
    ...(nextTokensSpent !== undefined
      ? { tokensSpent: Math.max(0, Math.floor(nextTokensSpent)) }
      : {}),
    ...(nextMaxTokens !== undefined ? { maxTokens: Math.max(1, Math.floor(nextMaxTokens)) } : {}),
    ...(nextConsecutiveFailures !== undefined && nextConsecutiveFailures > 0
      ? { consecutiveFailures: Math.floor(nextConsecutiveFailures) }
      : {}),
    ...(nextRecoveryAttempts !== undefined && nextRecoveryAttempts > 0
      ? { recoveryAttempts: Math.floor(nextRecoveryAttempts) }
      : {}),
    ...(lastRecoveryTactic !== undefined ? { lastRecoveryTactic } : {}),
    ...(pauseReason !== undefined ? { pauseReason } : {}),
    ...(nextResumedAt !== undefined ? { resumedAt: nextResumedAt } : {}),
    ...(nextMode !== undefined ? { mode: nextMode } : {}),
  };
}

function normalizeStringList(
  items: readonly string[],
  maxItems: number,
  maxChars: number,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const cleaned = cleanSingleLine(raw, maxChars);
    if (cleaned.length === 0) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeMilestones(milestones: readonly GoalMilestone[]): readonly GoalMilestone[] {
  const out: GoalMilestone[] = [];
  const seenIds = new Set<string>();
  for (const item of milestones) {
    const label = cleanSingleLine(item.label, MAX_LABEL_CHARS);
    if (label.length === 0) continue;
    const status: GoalMilestoneStatus = GOAL_MILESTONE_STATUSES.has(item.status)
      ? item.status
      : "pending";
    const id =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id.trim()
        : `m-${dualHashHex(label.toLowerCase()).slice(0, 8)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const note =
      typeof item.note === "string" && cleanSingleLine(item.note, MAX_LABEL_CHARS).length > 0
        ? cleanSingleLine(item.note, MAX_LABEL_CHARS)
        : undefined;
    out.push({
      id,
      label,
      status,
      ...(typeof item.updatedAt === "string" && item.updatedAt.length > 0
        ? { updatedAt: item.updatedAt }
        : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (out.length >= MAX_MILESTONES) break;
  }
  return out;
}

function sanitizeVerificationReceipt(receipt: GoalVerificationReceipt): GoalVerificationReceipt {
  const status: GoalVerificationStatus = GOAL_VERIFICATION_STATUSES.has(receipt.status)
    ? receipt.status
    : "unverified";
  const failedChecks =
    receipt.failedChecks !== undefined
      ? normalizeStringList(receipt.failedChecks, MAX_FAILED_CHECKS, MAX_LABEL_CHARS)
      : undefined;
  return {
    status,
    checkedAt:
      typeof receipt.checkedAt === "string" && receipt.checkedAt.length > 0
        ? receipt.checkedAt
        : new Date(0).toISOString(),
    summary: cleanSingleLine(receipt.summary, MAX_SUMMARY_CHARS) || status,
    ...(receipt.mode !== undefined && VALID_VERIFICATION_MODES.has(receipt.mode)
      ? { mode: receipt.mode }
      : {}),
    ...(typeof receipt.runId === "string" && receipt.runId.length > 0
      ? { runId: receipt.runId }
      : {}),
    ...(typeof receipt.criteriaPassed === "number" &&
    Number.isFinite(receipt.criteriaPassed) &&
    receipt.criteriaPassed >= 0
      ? { criteriaPassed: Math.floor(receipt.criteriaPassed) }
      : {}),
    ...(typeof receipt.criteriaTotal === "number" &&
    Number.isFinite(receipt.criteriaTotal) &&
    receipt.criteriaTotal >= 0
      ? { criteriaTotal: Math.floor(receipt.criteriaTotal) }
      : {}),
    ...(failedChecks !== undefined && failedChecks.length > 0 ? { failedChecks } : {}),
  };
}

/** Serialize an {@link ActiveGoalSnapshot} to plain JSON-safe object (for checkpoints, IPC, or `[ohm]` wire). */
export function serializeActiveGoalSnapshot(snapshot: ActiveGoalSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  setOwn(out, "id", snapshot.id);
  setOwn(out, "title", cleanSingleLine(snapshot.title, 96));
  setOwn(out, "objective", cleanSingleLine(snapshot.objective));
  setOwn(out, "status", snapshot.status);
  setOwn(out, "iteration", Math.max(0, Math.floor(snapshot.iteration)));
  if (snapshot.maxIterations !== undefined) {
    setOwn(out, "maxIterations", Math.max(1, Math.floor(snapshot.maxIterations)));
  }
  setOwn(out, "startedAt", snapshot.startedAt);
  setOwn(out, "lastProgressAt", snapshot.lastProgressAt);
  setOwn(out, "elapsedMs", Math.max(0, Math.floor(snapshot.elapsedMs)));
  setOwn(
    out,
    "milestones",
    normalizeMilestones(snapshot.milestones).map((m) => ({
      id: m.id,
      label: m.label,
      status: m.status,
      ...(m.updatedAt !== undefined ? { updatedAt: m.updatedAt } : {}),
      ...(m.note !== undefined ? { note: m.note } : {}),
    })),
  );
  if (snapshot.lastVerification !== undefined) {
    const v = sanitizeVerificationReceipt(snapshot.lastVerification);
    setOwn(out, "lastVerification", {
      status: v.status,
      checkedAt: v.checkedAt,
      summary: v.summary,
      ...(v.mode !== undefined ? { mode: v.mode } : {}),
      ...(v.runId !== undefined ? { runId: v.runId } : {}),
      ...(v.criteriaPassed !== undefined ? { criteriaPassed: v.criteriaPassed } : {}),
      ...(v.criteriaTotal !== undefined ? { criteriaTotal: v.criteriaTotal } : {}),
      ...(v.failedChecks !== undefined && v.failedChecks.length > 0
        ? { failedChecks: [...v.failedChecks] }
        : {}),
    });
  }
  setOwn(out, "stallCount", Math.max(0, Math.floor(snapshot.stallCount)));
  if (snapshot.lastSummary !== undefined && snapshot.lastSummary.trim().length > 0) {
    setOwn(out, "lastSummary", cleanSingleLine(snapshot.lastSummary, MAX_SUMMARY_CHARS));
  }
  if (snapshot.acceptanceCriteria !== undefined && snapshot.acceptanceCriteria.length > 0) {
    setOwn(out, "acceptanceCriteria", [
      ...normalizeStringList(snapshot.acceptanceCriteria, MAX_CRITERIA, MAX_LABEL_CHARS),
    ]);
  }
  if (snapshot.remainingSteps !== undefined && snapshot.remainingSteps.length > 0) {
    setOwn(out, "remainingSteps", [
      ...normalizeStringList(snapshot.remainingSteps, MAX_REMAINING_STEPS, MAX_LABEL_CHARS),
    ]);
  }
  if (snapshot.filesChanged !== undefined && snapshot.filesChanged.length > 0) {
    setOwn(out, "filesChanged", [
      ...normalizeStringList(snapshot.filesChanged, MAX_FILES_CHANGED, 200),
    ]);
  }
  if (snapshot.tokensSpent !== undefined) {
    setOwn(out, "tokensSpent", Math.max(0, Math.floor(snapshot.tokensSpent)));
  }
  if (snapshot.maxTokens !== undefined) {
    setOwn(out, "maxTokens", Math.max(1, Math.floor(snapshot.maxTokens)));
  }
  if (snapshot.consecutiveFailures !== undefined && snapshot.consecutiveFailures > 0) {
    setOwn(out, "consecutiveFailures", Math.floor(snapshot.consecutiveFailures));
  }
  if (snapshot.recoveryAttempts !== undefined && snapshot.recoveryAttempts > 0) {
    setOwn(out, "recoveryAttempts", Math.floor(snapshot.recoveryAttempts));
  }
  if (snapshot.lastRecoveryTactic !== undefined) {
    setOwn(out, "lastRecoveryTactic", snapshot.lastRecoveryTactic);
  }
  if (snapshot.pauseReason !== undefined && snapshot.pauseReason.trim().length > 0) {
    setOwn(out, "pauseReason", cleanSingleLine(snapshot.pauseReason, MAX_SUMMARY_CHARS));
  }
  if (snapshot.resumedAt !== undefined && snapshot.resumedAt.length > 0) {
    setOwn(out, "resumedAt", snapshot.resumedAt);
  }
  if (snapshot.mode !== undefined) {
    setOwn(out, "mode", snapshot.mode);
  }
  return { ...out };
}

/** Validate and parse an unknown value into a safe {@link ActiveGoalSnapshot}, resisting prototype pollution. */
export function parseActiveGoalSnapshot(raw: unknown): ActiveGoalSnapshot | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const objectiveRaw = ownField(raw, "objective");
  if (typeof objectiveRaw !== "string") return undefined;
  const objective = cleanSingleLine(objectiveRaw);
  if (objective.length === 0) return undefined;

  const statusRaw = ownField(raw, "status");
  if (typeof statusRaw !== "string" || !ACTIVE_GOAL_STATUSES.has(statusRaw as ActiveGoalStatus)) {
    return undefined;
  }
  const status = statusRaw as ActiveGoalStatus;

  const idRaw = ownField(raw, "id");
  const titleRaw = ownField(raw, "title");
  const iterRaw = ownField(raw, "iteration");
  const maxIterRaw = ownField(raw, "maxIterations");
  const startedRaw = ownField(raw, "startedAt");
  const lastProgressRaw = ownField(raw, "lastProgressAt");
  const elapsedRaw = ownField(raw, "elapsedMs");
  const milestonesRaw = ownField(raw, "milestones");
  const verificationRaw = ownField(raw, "lastVerification");
  const stallRaw = ownField(raw, "stallCount");
  const lastSummaryRaw = ownField(raw, "lastSummary");
  const criteriaRaw = ownField(raw, "acceptanceCriteria");
  const remainingRaw = ownField(raw, "remainingSteps");
  const filesRaw = ownField(raw, "filesChanged");
  const tokensRaw = ownField(raw, "tokensSpent");
  const maxTokensRaw = ownField(raw, "maxTokens");
  const failuresRaw = ownField(raw, "consecutiveFailures");
  const recoveryRaw = ownField(raw, "recoveryAttempts");
  const tacticRaw = ownField(raw, "lastRecoveryTactic");
  const pauseReasonRaw = ownField(raw, "pauseReason");
  const resumedRaw = ownField(raw, "resumedAt");
  const modeRaw = ownField(raw, "mode");

  const startedAt =
    typeof startedRaw === "string" && startedRaw.length > 0
      ? startedRaw
      : new Date(0).toISOString();
  const lastProgressAt =
    typeof lastProgressRaw === "string" && lastProgressRaw.length > 0 ? lastProgressRaw : startedAt;

  const milestones: GoalMilestone[] = [];
  if (Array.isArray(milestonesRaw)) {
    for (const entry of milestonesRaw) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const mLabel = ownField(entry, "label");
      if (typeof mLabel !== "string" || cleanSingleLine(mLabel).length === 0) continue;
      const mId = ownField(entry, "id");
      const mStatus = ownField(entry, "status");
      const mUpdated = ownField(entry, "updatedAt");
      const mNote = ownField(entry, "note");
      milestones.push({
        id:
          typeof mId === "string" && mId.trim().length > 0
            ? mId.trim()
            : `m-${milestones.length + 1}`,
        label: cleanSingleLine(mLabel, MAX_LABEL_CHARS),
        status:
          typeof mStatus === "string" && GOAL_MILESTONE_STATUSES.has(mStatus as GoalMilestoneStatus)
            ? (mStatus as GoalMilestoneStatus)
            : "pending",
        ...(typeof mUpdated === "string" && mUpdated.length > 0 ? { updatedAt: mUpdated } : {}),
        ...(typeof mNote === "string" && cleanSingleLine(mNote, MAX_LABEL_CHARS).length > 0
          ? { note: cleanSingleLine(mNote, MAX_LABEL_CHARS) }
          : {}),
      });
    }
  }

  let lastVerification: GoalVerificationReceipt | undefined;
  if (
    verificationRaw !== null &&
    typeof verificationRaw === "object" &&
    !Array.isArray(verificationRaw)
  ) {
    const vStatus = ownField(verificationRaw, "status");
    const vSummary = ownField(verificationRaw, "summary");
    if (
      typeof vStatus === "string" &&
      GOAL_VERIFICATION_STATUSES.has(vStatus as GoalVerificationStatus) &&
      typeof vSummary === "string"
    ) {
      const vChecked = ownField(verificationRaw, "checkedAt");
      const vMode = ownField(verificationRaw, "mode");
      const vRunId = ownField(verificationRaw, "runId");
      const vPassed = ownField(verificationRaw, "criteriaPassed");
      const vTotal = ownField(verificationRaw, "criteriaTotal");
      const vFailed = ownField(verificationRaw, "failedChecks");
      lastVerification = sanitizeVerificationReceipt({
        status: vStatus as GoalVerificationStatus,
        checkedAt: typeof vChecked === "string" && vChecked.length > 0 ? vChecked : lastProgressAt,
        summary: vSummary,
        ...(typeof vMode === "string" && VALID_VERIFICATION_MODES.has(vMode as GoalVerificationMode)
          ? { mode: vMode as GoalVerificationMode }
          : {}),
        ...(typeof vRunId === "string" && vRunId.length > 0 ? { runId: vRunId } : {}),
        ...(typeof vPassed === "number" && Number.isFinite(vPassed)
          ? { criteriaPassed: vPassed }
          : {}),
        ...(typeof vTotal === "number" && Number.isFinite(vTotal) ? { criteriaTotal: vTotal } : {}),
        ...(Array.isArray(vFailed)
          ? { failedChecks: vFailed.filter((item): item is string => typeof item === "string") }
          : {}),
      });
    }
  }

  return createActiveGoalSnapshot({
    id:
      typeof idRaw === "string" && idRaw.trim().length > 0
        ? idRaw.trim()
        : createGoalId(objective, startedAt),
    title:
      typeof titleRaw === "string" && titleRaw.trim().length > 0
        ? titleRaw
        : deriveGoalTitle(objective),
    objective,
    status,
    iteration:
      typeof iterRaw === "number" && Number.isFinite(iterRaw) && iterRaw >= 0
        ? Math.floor(iterRaw)
        : 0,
    ...(typeof maxIterRaw === "number" && Number.isFinite(maxIterRaw) && maxIterRaw >= 1
      ? { maxIterations: Math.floor(maxIterRaw) }
      : {}),
    startedAt,
    lastProgressAt,
    elapsedMs:
      typeof elapsedRaw === "number" && Number.isFinite(elapsedRaw) && elapsedRaw >= 0
        ? Math.floor(elapsedRaw)
        : 0,
    milestones,
    ...(lastVerification !== undefined ? { lastVerification } : {}),
    stallCount:
      typeof stallRaw === "number" && Number.isFinite(stallRaw) && stallRaw >= 0
        ? Math.floor(stallRaw)
        : 0,
    ...(typeof lastSummaryRaw === "string" && lastSummaryRaw.trim().length > 0
      ? { lastSummary: lastSummaryRaw }
      : {}),
    ...(Array.isArray(criteriaRaw)
      ? {
          acceptanceCriteria: criteriaRaw.filter(
            (item): item is string => typeof item === "string",
          ),
        }
      : {}),
    ...(Array.isArray(remainingRaw)
      ? { remainingSteps: remainingRaw.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(Array.isArray(filesRaw)
      ? { filesChanged: filesRaw.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(typeof tokensRaw === "number" && Number.isFinite(tokensRaw) && tokensRaw >= 0
      ? { tokensSpent: Math.floor(tokensRaw) }
      : {}),
    ...(typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw) && maxTokensRaw >= 1
      ? { maxTokens: Math.floor(maxTokensRaw) }
      : {}),
    ...(typeof failuresRaw === "number" && Number.isFinite(failuresRaw) && failuresRaw > 0
      ? { consecutiveFailures: Math.floor(failuresRaw) }
      : {}),
    ...(typeof recoveryRaw === "number" && Number.isFinite(recoveryRaw) && recoveryRaw > 0
      ? { recoveryAttempts: Math.floor(recoveryRaw) }
      : {}),
    ...(typeof tacticRaw === "string" && VALID_RECOVERY_TACTICS.has(tacticRaw as GoalRecoveryTactic)
      ? { lastRecoveryTactic: tacticRaw as GoalRecoveryTactic }
      : {}),
    ...(typeof pauseReasonRaw === "string" && pauseReasonRaw.trim().length > 0
      ? { pauseReason: pauseReasonRaw }
      : {}),
    ...(typeof resumedRaw === "string" && resumedRaw.length > 0 ? { resumedAt: resumedRaw } : {}),
    ...(modeRaw === "autonomous" || modeRaw === "session" ? { mode: modeRaw } : {}),
  });
}

/** Build a compact structured {@link GoalCompactionAnchor} that survives auto-compaction intact. */
export function buildGoalCompactionAnchor(
  snapshot: ActiveGoalSnapshot,
  options: BuildGoalCompactionAnchorOptions = {},
): GoalCompactionAnchor {
  const maxItems = Math.max(1, Math.min(20, Math.floor(options.maxItems ?? 8)));
  const completedMilestones = snapshot.milestones
    .filter((m) => m.status === "completed")
    .map((m) => m.label)
    .slice(-maxItems);

  const openFromMilestones = snapshot.milestones
    .filter((m) => m.status === "in_progress" || m.status === "pending" || m.status === "failed")
    .map((m) => (m.status === "failed" ? `[failed] ${m.label}` : m.label));

  const remainingSteps = normalizeStringList(
    [...openFromMilestones, ...(snapshot.remainingSteps ?? [])],
    maxItems,
    MAX_LABEL_CHARS,
  );

  const filesChanged = normalizeStringList(snapshot.filesChanged ?? [], maxItems, 160);
  const acceptanceCriteria = normalizeStringList(
    snapshot.acceptanceCriteria ?? [],
    maxItems,
    MAX_LABEL_CHARS,
  );

  return {
    protocol: GOAL_LOOP_POLICY_PROTOCOL,
    goalId: snapshot.id,
    title: snapshot.title,
    objective: snapshot.objective,
    status: snapshot.status,
    iteration: snapshot.iteration,
    ...(snapshot.maxIterations !== undefined ? { maxIterations: snapshot.maxIterations } : {}),
    elapsedMs: snapshot.elapsedMs,
    acceptanceCriteria,
    completedMilestones,
    remainingSteps,
    filesChanged,
    ...(snapshot.lastVerification !== undefined
      ? { lastVerification: snapshot.lastVerification }
      : {}),
    ...(snapshot.lastSummary !== undefined ? { lastSummary: snapshot.lastSummary } : {}),
    stallCount: snapshot.stallCount,
    ...(options.recoveryDirective !== undefined && options.recoveryDirective.trim().length > 0
      ? { recoveryDirective: cleanSingleLine(options.recoveryDirective, 400) }
      : {}),
  };
}

/** Format a {@link GoalCompactionAnchor} into a compact, deterministic prompt/compaction block. */
export function formatGoalCompactionAnchor(
  anchor: GoalCompactionAnchor,
  options: { readonly maxChars?: number } = {},
): string {
  const maxChars = Math.max(320, Math.floor(options.maxChars ?? 1600));
  const iterPart = `iter ${anchor.iteration}${anchor.maxIterations === undefined ? "" : `/${anchor.maxIterations}`}`;
  const elapsedPart = formatGoalElapsed(anchor.elapsedMs);
  const lines: string[] = [
    `[ACTIVE GOAL ANCHOR — ${anchor.status.toUpperCase()} · ${iterPart} · ${elapsedPart}]`,
    `Objective: ${anchor.objective}`,
  ];

  if (anchor.acceptanceCriteria.length > 0) {
    lines.push("Acceptance criteria:");
    for (const criterion of anchor.acceptanceCriteria) {
      lines.push(`- ${criterion}`);
    }
  }
  if (anchor.completedMilestones.length > 0) {
    lines.push("Completed (do not repeat):");
    for (const done of anchor.completedMilestones) {
      lines.push(`- [x] ${done}`);
    }
  }
  if (anchor.remainingSteps.length > 0) {
    lines.push("Remaining steps:");
    for (const step of anchor.remainingSteps) {
      lines.push(`- [ ] ${step}`);
    }
  }
  if (anchor.filesChanged.length > 0) {
    lines.push(`Files changed: ${anchor.filesChanged.join(", ")}`);
  }
  if (anchor.lastVerification !== undefined) {
    const v = anchor.lastVerification;
    const checksSuffix =
      v.failedChecks !== undefined && v.failedChecks.length > 0
        ? ` | failed: ${v.failedChecks.join("; ")}`
        : "";
    lines.push(`Last verification (${v.status}): ${v.summary}${checksSuffix}`);
  }
  if (anchor.lastSummary !== undefined && anchor.completedMilestones.length === 0) {
    lines.push(`Latest progress: ${anchor.lastSummary}`);
  }
  if (anchor.recoveryDirective !== undefined) {
    lines.push(`Recovery directive: ${anchor.recoveryDirective}`);
  }
  lines.push("[/ACTIVE GOAL ANCHOR]");

  const rendered = lines.join("\n");
  if (rendered.length <= maxChars) return rendered;
  const footer = "\n[/ACTIVE GOAL ANCHOR]";
  const budget = Math.max(80, maxChars - footer.length - 1);
  return `${rendered.slice(0, budget).trimEnd()}…${footer}`;
}

/** Extract optional structured milestone/progress cues from a settled assistant reply. */
export function extractGoalAnchorUpdatesFromReply(assistantText: string): GoalReplyAnchorUpdates {
  const completed: string[] = [];
  const remaining: string[] = [];
  let summary: string | undefined;

  const rawLines = stripControlChars(assistantText).split(/\r?\n/u);
  for (const rawLine of rawLines) {
    const trimmed = regExpReplace(rawLine, GOAL_SENTINEL_RE, "").trim();
    if (trimmed.length === 0) continue;

    const doneBox = regExpExec(CHECKBOX_DONE_RE, trimmed);
    if (doneBox !== null && doneBox[1] !== undefined) {
      completed.push(doneBox[1]);
      continue;
    }
    const openBox = regExpExec(CHECKBOX_OPEN_RE, trimmed);
    if (openBox !== null && openBox[1] !== undefined) {
      remaining.push(openBox[1]);
      continue;
    }
    const donePrefix = regExpExec(COMPLETED_PREFIX_RE, trimmed);
    if (donePrefix !== null && donePrefix[1] !== undefined) {
      completed.push(donePrefix[1]);
      continue;
    }
    const remPrefix = regExpExec(REMAINING_PREFIX_RE, trimmed);
    if (remPrefix !== null && remPrefix[1] !== undefined) {
      remaining.push(remPrefix[1]);
      continue;
    }
    if (summary === undefined && !trimmed.startsWith("```") && !trimmed.startsWith(">")) {
      summary = cleanSingleLine(trimmed, MAX_SUMMARY_CHARS);
    }
  }

  return {
    completedMilestones: normalizeStringList(completed, MAX_MILESTONES, MAX_LABEL_CHARS),
    remainingSteps: normalizeStringList(remaining, MAX_REMAINING_STEPS, MAX_LABEL_CHARS),
    ...(summary !== undefined && summary.length > 0 ? { summary } : {}),
  };
}

/** Merge newly completed or remaining items into an existing milestone list without duplicating work. */
export function mergeGoalMilestones(
  existing: readonly GoalMilestone[],
  updates: {
    readonly completed?: readonly string[];
    readonly remaining?: readonly string[];
    readonly nowIso?: string;
  },
): readonly GoalMilestone[] {
  const nowIso = updates.nowIso ?? new Date().toISOString();
  const byKey = new Map<string, GoalMilestone>();
  const order: string[] = [];

  for (const item of normalizeMilestones(existing)) {
    const key = item.label.toLowerCase();
    byKey.set(key, item);
    order.push(key);
  }

  for (const rawDone of updates.completed ?? []) {
    const label = cleanSingleLine(rawDone, MAX_LABEL_CHARS);
    if (label.length === 0) continue;
    const key = label.toLowerCase();
    const prev = byKey.get(key);
    if (prev !== undefined) {
      byKey.set(key, { ...prev, status: "completed", updatedAt: nowIso });
    } else if (order.length < MAX_MILESTONES) {
      order.push(key);
      byKey.set(key, {
        id: `m-${dualHashHex(key).slice(0, 8)}`,
        label,
        status: "completed",
        updatedAt: nowIso,
      });
    }
  }

  for (const rawRem of updates.remaining ?? []) {
    const label = cleanSingleLine(rawRem, MAX_LABEL_CHARS);
    if (label.length === 0) continue;
    const key = label.toLowerCase();
    if (byKey.has(key)) continue;
    if (order.length < MAX_MILESTONES) {
      order.push(key);
      byKey.set(key, {
        id: `m-${dualHashHex(key).slice(0, 8)}`,
        label,
        status: "pending",
        updatedAt: nowIso,
      });
    }
  }

  return order
    .map((key) => byKey.get(key)!)
    .filter((item): item is GoalMilestone => item !== undefined);
}

/** Deterministic key-order-independent fingerprint of a succeeded tool call. */
export function fingerprintGoalCall(call: GoalSucceededCall): string {
  return dualHashHex(canonicalizeGoalValue([call.name, ownField(call, "arguments") ?? {}]));
}

function normalizeErrorForFingerprint(error: string): string {
  const lowered = cleanSingleLine(error, 240).toLowerCase();
  const noTs = regExpReplace(lowered, ISO_TS_RE, "<ts>");
  const noHex = regExpReplace(noTs, HEX_NUMBER_RE, "<hex>");
  return regExpReplace(noHex, LONG_DIGITS_RE, "<num>");
}

/** Deterministic fingerprint of a failing tool call so repeated identical failures are caught immediately. */
export function fingerprintFailedGoalCall(call: GoalFailedCall): string {
  return dualHashHex(
    canonicalizeGoalValue([
      call.name,
      ownField(call, "arguments") ?? {},
      normalizeErrorForFingerprint(call.error),
    ]),
  );
}

function normalizeReplyForSimilarity(text: string): string {
  return regExpReplace(stripControlChars(text).toLowerCase(), WHITESPACE_RE, " ").trim();
}

/** Conservative reply similarity check (exact match or >= 0.92 Jaccard word overlap on substantial replies). */
export function nearIdenticalGoalReplies(previous: string | undefined, current: string): boolean {
  const normalized = normalizeReplyForSimilarity(current);
  if (previous === undefined || normalized.length === 0 || previous.length === 0) return false;
  if (previous === normalized) return true;
  if (normalized.length < 80 || previous.length < 80) return false;
  const previousWords = new Set(previous.split(" "));
  const currentWords = new Set(normalized.split(" "));
  let overlap = 0;
  for (const word of previousWords) {
    if (currentWords.has(word)) overlap += 1;
  }
  const union = previousWords.size + currentWords.size - overlap;
  return union > 0 && overlap / union >= 0.92;
}

/** Concrete recovery instructions injected into the next iteration when the watchdog intervenes. */
export function recoveryDirectiveForTactic(
  tactic: GoalRecoveryTactic,
  context: RecoveryDirectiveContext = {},
): string {
  switch (tactic) {
    case "summarize_blockers_and_inspect": {
      const label = context.repeatedFailureLabel ? ` on ${context.repeatedFailureLabel}` : "";
      const count = context.repeatedFailureCount ? ` (${context.repeatedFailureCount}x)` : "";
      return `Repeated failure detected${label}${count}. Do NOT retry the exact same command unchanged. Summarize the root blocker in 2 lines, inspect the underlying files/logs, and try a genuinely different fix or end with [[goal-blocked]] if human input is required.`;
    }
    case "replan_and_change_approach": {
      const stalls = context.stallCount
        ? ` (${context.stallCount} consecutive zero-progress rounds)`
        : "";
      return `Progress stalled${stalls}. Stop repeating previous narration: inspect current workspace state, identify the single highest-leverage remaining step, and execute a concrete new tool action toward the objective.`;
    }
    case "run_verification_checks":
      return verificationGateDirective({
        ...(context.objective !== undefined ? { objective: context.objective } : {}),
        ...(context.failedChecks !== undefined ? { failedChecks: context.failedChecks } : {}),
      });
    case "recover_from_transient_error": {
      const err = context.errorMessage ? ` (${cleanSingleLine(context.errorMessage, 140)})` : "";
      return `The previous iteration hit a transient error${err}. Verify whether the last step partially landed, avoid duplicating completed work, and continue the next concrete step.`;
    }
  }
}

/** Concrete verification-gate prompt injected when completion is claimed without verification evidence or checks fail. */
export function verificationGateDirective(context: VerificationGateContext = {}): string {
  if (context.failedChecks !== undefined && context.failedChecks.length > 0) {
    return `Verification failed on: ${context.failedChecks.join("; ")}. Fix these exact failures, re-run verification checks, and only emit [[goal-met]] once all checks pass.`;
  }
  if (context.acceptanceCriteria !== undefined && context.acceptanceCriteria.length > 0) {
    return `Before completing this goal, explicitly verify every acceptance criterion (${context.acceptanceCriteria.join("; ")}) with real command/file checks and cite the observed results before emitting [[goal-met]].`;
  }
  return "Completion cannot be finalized without verification evidence. Run concrete verification checks (tests, build, or direct state inspection) confirming the objective is truly met, then emit [[goal-met]].";
}

/** Create a fresh zeroed {@link GoalProgressWatchdogState}. */
export function createInitialWatchdogState(): GoalProgressWatchdogState {
  return {
    stallCount: 0,
    consecutiveZeroToolCalls: 0,
    roundsWithoutNews: 0,
    consecutiveTransientFailures: 0,
    recoveryAttempts: 0,
    unverifiedCompletionAttempts: 0,
    rememberedCalls: [],
    failureSignatureCounts: {},
    lastCompletedMilestones: 0,
    lastFilesChangedCount: 0,
  };
}

function recordRememberedCalls(
  existing: readonly string[],
  calls: readonly GoalSucceededCall[],
): { readonly next: readonly string[]; readonly hasNew: boolean } {
  if (calls.length === 0) return { next: existing, hasNew: false };
  const set = new Set(existing);
  const added: string[] = [];
  let hasNew = false;
  for (const call of calls) {
    const key = fingerprintGoalCall(call);
    if (set.has(key)) continue;
    hasNew = true;
    if (set.size < MAX_REMEMBERED_CALLS) {
      set.add(key);
      added.push(key);
    }
  }
  return added.length === 0
    ? { next: existing, hasNew }
    : { next: [...existing, ...added], hasNew };
}

function recordFailedCalls(
  existingCounts: Readonly<Record<string, number>>,
  calls: readonly GoalFailedCall[],
): {
  readonly nextCounts: Readonly<Record<string, number>>;
  readonly maxRepeatCount: number;
  readonly repeatedSignature?: string;
  readonly repeatedLabel?: string;
} {
  if (calls.length === 0) {
    return { nextCounts: existingCounts, maxRepeatCount: 0 };
  }
  const counts: Record<string, number> = Object.create(null);
  for (const key of Object.keys(existingCounts)) {
    const val = ownField(existingCounts, key);
    if (typeof val === "number") setOwn(counts, key, val);
  }
  let maxRepeatCount = 0;
  let repeatedSignature: string | undefined;
  let repeatedLabel: string | undefined;
  for (const call of calls) {
    const sig = fingerprintFailedGoalCall(call);
    const prev = ownField(counts, sig);
    const next = (typeof prev === "number" ? prev : 0) + 1;
    setOwn(counts, sig, next);
    if (next > maxRepeatCount) {
      maxRepeatCount = next;
      repeatedSignature = sig;
      repeatedLabel = `${call.name}: ${cleanSingleLine(call.error, 80)}`;
    }
  }
  return {
    nextCounts: { ...counts },
    maxRepeatCount,
    ...(repeatedSignature !== undefined ? { repeatedSignature } : {}),
    ...(repeatedLabel !== undefined ? { repeatedLabel } : {}),
  };
}

/**
 * Pure evaluation engine for one settled goal iteration.
 * Decides whether to `continue`, `verify`, `recover`, `pause`, `complete`, or `fail`
 * while guaranteeing zero silent spins, bounded recovery, and verification-backed completion.
 */
export function evaluateGoalProgress(input: EvaluateGoalProgressInput): GoalProgressDecision {
  const cfg = {
    ...DEFAULT_GOAL_WATCHDOG_CONFIG,
    ...input.config,
  };
  const prev = input.watchdogState ?? createInitialWatchdogState();
  const obs = input.observation;

  // 1. Turn failure handling: bounded transient recovery before clean pause/fail.
  if (obs.turnFailed === true) {
    const nextFailures = prev.consecutiveTransientFailures + 1;
    const canRecover =
      obs.transientError === true &&
      nextFailures <= cfg.maxTransientErrorRecoveries &&
      prev.recoveryAttempts < cfg.maxRecoveryAttempts &&
      (cfg.maxIterations === undefined || obs.iteration < cfg.maxIterations) &&
      (cfg.maxTokens === undefined || obs.tokensSpent < cfg.maxTokens);

    if (canRecover) {
      const nextRecoveryAttempts = prev.recoveryAttempts + 1;
      const tactic: GoalRecoveryTactic = "recover_from_transient_error";
      return {
        action: "recover",
        nextStatus: "recovering",
        madeProgress: false,
        reason: `Transient iteration error (${nextFailures}/${cfg.maxTransientErrorRecoveries}) — recovering cleanly.`,
        tactic,
        directive: recoveryDirectiveForTactic(tactic, {
          ...(obs.errorMessage !== undefined ? { errorMessage: obs.errorMessage } : {}),
        }),
        stallCount: prev.stallCount,
        consecutiveFailures: nextFailures,
        recoveryAttempts: nextRecoveryAttempts,
        repeatedFailureCount: 0,
        nextWatchdogState: {
          ...prev,
          consecutiveTransientFailures: nextFailures,
          recoveryAttempts: nextRecoveryAttempts,
        },
      };
    }

    return {
      action: obs.transientError === true ? "pause" : "fail",
      nextStatus: obs.transientError === true ? "paused" : "failed",
      madeProgress: false,
      reason: obs.errorMessage
        ? `Stopped after iteration failure: ${cleanSingleLine(obs.errorMessage, 160)}`
        : "Stopped because the last iteration failed.",
      stopReason: "turn-failed",
      stallCount: prev.stallCount,
      consecutiveFailures: nextFailures,
      recoveryAttempts: prev.recoveryAttempts,
      repeatedFailureCount: 0,
      nextWatchdogState: {
        ...prev,
        consecutiveTransientFailures: nextFailures,
      },
    };
  }

  // 2. Blocked claim wins immediately — pause cleanly for operator input.
  if (obs.claimedBlocked === true) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: "Goal reported a blocker and needs your input.",
      stopReason: "blocked",
      stallCount: prev.stallCount,
      consecutiveFailures: 0,
      recoveryAttempts: prev.recoveryAttempts,
      repeatedFailureCount: 0,
      nextWatchdogState: {
        ...prev,
        consecutiveTransientFailures: 0,
      },
    };
  }

  // 3. Measure measurable progress signals for this iteration.
  const { next: nextRememberedCalls, hasNew: hasNewSucceededCall } = recordRememberedCalls(
    prev.rememberedCalls,
    obs.succeededCalls ?? [],
  );
  const failedInfo = recordFailedCalls(prev.failureSignatureCounts, obs.failedCalls ?? []);
  const filesCount = obs.filesChangedCount ?? prev.lastFilesChangedCount;
  const milestonesCount = obs.completedMilestonesCount ?? prev.lastCompletedMilestones;
  const filesAdvanced = filesCount > prev.lastFilesChangedCount;
  const milestonesAdvanced = milestonesCount > prev.lastCompletedMilestones;
  const repeatedReply =
    obs.toolCalls !== undefined &&
    !hasNewSucceededCall &&
    !filesAdvanced &&
    !milestonesAdvanced &&
    nearIdenticalGoalReplies(prev.previousReply, obs.assistantText);
  const normalizedReply = normalizeReplyForSimilarity(obs.assistantText);
  const nextZeroTools = obs.toolCalls === 0 ? prev.consecutiveZeroToolCalls + 1 : 0;
  const nextRoundsWithoutNews = obs.hasNews === false ? prev.roundsWithoutNews + 1 : 0;

  const madeProgress =
    hasNewSucceededCall ||
    filesAdvanced ||
    milestonesAdvanced ||
    obs.hasNews === true ||
    ((obs.toolCalls === undefined || obs.toolCalls > 0) &&
      failedInfo.maxRepeatCount === 0 &&
      !repeatedReply &&
      obs.externalStall !== true &&
      obs.hasNews !== false);

  const nextStallCount = madeProgress ? 0 : prev.stallCount + 1;
  const baseWatchdogState: GoalProgressWatchdogState = {
    stallCount: nextStallCount,
    consecutiveZeroToolCalls: nextZeroTools,
    roundsWithoutNews: nextRoundsWithoutNews,
    consecutiveTransientFailures: 0,
    recoveryAttempts: madeProgress ? 0 : prev.recoveryAttempts,
    unverifiedCompletionAttempts:
      obs.claimedComplete === true ? prev.unverifiedCompletionAttempts : 0,
    rememberedCalls: nextRememberedCalls,
    failureSignatureCounts: madeProgress ? {} : failedInfo.nextCounts,
    ...(failedInfo.repeatedSignature !== undefined
      ? { lastFailedSignature: failedInfo.repeatedSignature }
      : {}),
    ...(failedInfo.repeatedLabel !== undefined
      ? { lastFailedLabel: failedInfo.repeatedLabel }
      : {}),
    ...(normalizedReply.length > 0 ? { previousReply: normalizedReply } : {}),
    lastCompletedMilestones: Math.max(prev.lastCompletedMilestones, milestonesCount),
    lastFilesChangedCount: Math.max(prev.lastFilesChangedCount, filesCount),
  };

  // 4. Verification-backed completion gate.
  if (obs.claimedComplete === true) {
    const v = obs.verification;
    const runMatches =
      v === undefined ||
      v.runId === undefined ||
      obs.currentRunId === undefined ||
      v.runId === obs.currentRunId;

    if (v !== undefined && runMatches && v.status === "passed") {
      return {
        action: "complete",
        nextStatus: "completed",
        madeProgress: true,
        reason: v.summary || "Objective verified and completed.",
        stopReason: "objective-met",
        stallCount: 0,
        consecutiveFailures: 0,
        recoveryAttempts: baseWatchdogState.recoveryAttempts,
        repeatedFailureCount: 0,
        verification: sanitizeVerificationReceipt(v),
        nextWatchdogState: { ...baseWatchdogState, stallCount: 0, unverifiedCompletionAttempts: 0 },
      };
    }

    if (v !== undefined && runMatches && v.status === "failed") {
      const budgetHit =
        (cfg.maxIterations !== undefined && obs.iteration >= cfg.maxIterations) ||
        (cfg.maxTokens !== undefined && obs.tokensSpent >= cfg.maxTokens);
      if (budgetHit) {
        const stopReason =
          cfg.maxIterations !== undefined && obs.iteration >= cfg.maxIterations
            ? "max-iterations"
            : "token-budget";
        return {
          action: "pause",
          nextStatus: "paused",
          madeProgress: false,
          reason: `Verification failed (${cleanSingleLine(v.summary, 140)}) and budget reached.`,
          stopReason,
          stallCount: baseWatchdogState.stallCount,
          consecutiveFailures: 0,
          recoveryAttempts: baseWatchdogState.recoveryAttempts,
          repeatedFailureCount: failedInfo.maxRepeatCount,
          verification: sanitizeVerificationReceipt(v),
          nextWatchdogState: baseWatchdogState,
        };
      }
      const directive = verificationGateDirective({
        ...(v.failedChecks !== undefined ? { failedChecks: v.failedChecks } : {}),
        summary: v.summary,
      });
      return {
        action: "continue",
        nextStatus: "active",
        madeProgress: true,
        reason: `Verification failed: ${cleanSingleLine(v.summary, 160)} — continuing to fix.`,
        tactic: "run_verification_checks",
        directive,
        stallCount: 0,
        consecutiveFailures: 0,
        recoveryAttempts: baseWatchdogState.recoveryAttempts,
        repeatedFailureCount: 0,
        verification: sanitizeVerificationReceipt(v),
        nextWatchdogState: { ...baseWatchdogState, stallCount: 0 },
      };
    }

    if (v !== undefined && runMatches && v.status === "abstained") {
      return {
        action: "pause",
        nextStatus: "paused",
        madeProgress: false,
        reason:
          "Goal looks reached, but verification could not judge it — paused for /goal resume.",
        stopReason: "objective-unchecked",
        stallCount: baseWatchdogState.stallCount,
        consecutiveFailures: 0,
        recoveryAttempts: baseWatchdogState.recoveryAttempts,
        repeatedFailureCount: 0,
        verification: sanitizeVerificationReceipt(v),
        nextWatchdogState: baseWatchdogState,
      };
    }

    if (!cfg.requireVerificationForCompletion && obs.hasAcceptanceCriteria !== true) {
      return {
        action: "complete",
        nextStatus: "completed",
        madeProgress: true,
        reason: "Objective reported complete.",
        stopReason: "objective-met",
        stallCount: 0,
        consecutiveFailures: 0,
        recoveryAttempts: baseWatchdogState.recoveryAttempts,
        repeatedFailureCount: 0,
        nextWatchdogState: { ...baseWatchdogState, stallCount: 0 },
      };
    }

    const nextUnverified = prev.unverifiedCompletionAttempts + 1;
    const canVerify =
      nextUnverified <= cfg.maxUnverifiedCompletionRetries &&
      (cfg.maxIterations === undefined || obs.iteration < cfg.maxIterations) &&
      (cfg.maxTokens === undefined || obs.tokensSpent < cfg.maxTokens);

    if (canVerify) {
      return {
        action: "verify",
        nextStatus: "verifying",
        madeProgress: false,
        reason: "Completion claimed without verification evidence — running verification gate.",
        tactic: "run_verification_checks",
        directive: verificationGateDirective(),
        stallCount: baseWatchdogState.stallCount,
        consecutiveFailures: 0,
        recoveryAttempts: baseWatchdogState.recoveryAttempts,
        repeatedFailureCount: 0,
        nextWatchdogState: {
          ...baseWatchdogState,
          unverifiedCompletionAttempts: nextUnverified,
        },
      };
    }

    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason:
        "Completion claimed without verification evidence — paused for review or /goal resume.",
      stopReason: "objective-unverified",
      stallCount: baseWatchdogState.stallCount,
      consecutiveFailures: 0,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: 0,
      nextWatchdogState: {
        ...baseWatchdogState,
        unverifiedCompletionAttempts: nextUnverified,
      },
    };
  }

  // 5. Repeated identical failing tool calls detector (catches failure loops missed by succeeded-only tracking!).
  if (failedInfo.maxRepeatCount >= cfg.repeatedFailurePauseThreshold) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: `Paused after ${failedInfo.maxRepeatCount} identical failures${failedInfo.repeatedLabel ? ` (${failedInfo.repeatedLabel})` : ""}.`,
      stopReason: "repeated-failure",
      stallCount: Math.max(nextStallCount, 1),
      consecutiveFailures: failedInfo.maxRepeatCount,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  if (failedInfo.maxRepeatCount >= cfg.repeatedFailureRecoveryThreshold) {
    const canRecover =
      prev.recoveryAttempts < cfg.maxRecoveryAttempts &&
      (cfg.maxIterations === undefined || obs.iteration < cfg.maxIterations) &&
      (cfg.maxTokens === undefined || obs.tokensSpent < cfg.maxTokens);
    if (canRecover) {
      const nextRecoveryAttempts = prev.recoveryAttempts + 1;
      const tactic: GoalRecoveryTactic = "summarize_blockers_and_inspect";
      return {
        action: "recover",
        nextStatus: "recovering",
        madeProgress: false,
        reason: `Repeated failure${failedInfo.repeatedLabel ? ` (${failedInfo.repeatedLabel})` : ""} — switching to blocker diagnosis.`,
        tactic,
        directive: recoveryDirectiveForTactic(tactic, {
          ...(failedInfo.repeatedLabel !== undefined
            ? { repeatedFailureLabel: failedInfo.repeatedLabel }
            : {}),
          repeatedFailureCount: failedInfo.maxRepeatCount,
        }),
        stallCount: Math.max(nextStallCount, 1),
        consecutiveFailures: failedInfo.maxRepeatCount,
        recoveryAttempts: nextRecoveryAttempts,
        repeatedFailureCount: failedInfo.maxRepeatCount,
        nextWatchdogState: {
          ...baseWatchdogState,
          recoveryAttempts: nextRecoveryAttempts,
        },
      };
    }
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: `Paused after repeated failures${failedInfo.repeatedLabel ? ` (${failedInfo.repeatedLabel})` : ""} with recovery exhausted.`,
      stopReason: "repeated-failure",
      stallCount: Math.max(nextStallCount, 1),
      consecutiveFailures: failedInfo.maxRepeatCount,
      recoveryAttempts: prev.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  // 6. Stall / zero-progress / near-identical reply watchdog with bounded recovery before pause.
  const hardStallHit =
    obs.externalStall === true ||
    (repeatedReply && prev.recoveryAttempts >= 1) ||
    nextStallCount >= cfg.stallPauseThreshold ||
    nextZeroTools >= cfg.stallPauseThreshold;
  const softStallHit =
    repeatedReply ||
    nextStallCount >= cfg.stallRecoveryThreshold ||
    nextZeroTools >= cfg.stallRecoveryThreshold;

  if (hardStallHit) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: `Paused after ${Math.max(nextStallCount, nextZeroTools, 1)} consecutive zero-progress rounds.`,
      stopReason: "stalled",
      stallCount: Math.max(nextStallCount, 1),
      consecutiveFailures: 0,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  if (softStallHit) {
    const canRecover =
      prev.recoveryAttempts < cfg.maxRecoveryAttempts &&
      (cfg.maxIterations === undefined || obs.iteration < cfg.maxIterations) &&
      (cfg.maxTokens === undefined || obs.tokensSpent < cfg.maxTokens);
    if (canRecover) {
      const nextRecoveryAttempts = prev.recoveryAttempts + 1;
      const tactic: GoalRecoveryTactic = "replan_and_change_approach";
      return {
        action: "recover",
        nextStatus: "recovering",
        madeProgress: false,
        reason: "No measurable progress on recent turn — injecting recovery re-plan.",
        tactic,
        directive: recoveryDirectiveForTactic(tactic, { stallCount: Math.max(nextStallCount, 1) }),
        stallCount: Math.max(nextStallCount, 1),
        consecutiveFailures: 0,
        recoveryAttempts: nextRecoveryAttempts,
        repeatedFailureCount: failedInfo.maxRepeatCount,
        nextWatchdogState: {
          ...baseWatchdogState,
          recoveryAttempts: nextRecoveryAttempts,
        },
      };
    }
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: "Paused because progress stalled and recovery attempts were exhausted.",
      stopReason: "stalled",
      stallCount: Math.max(nextStallCount, 1),
      consecutiveFailures: 0,
      recoveryAttempts: prev.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  if (nextRoundsWithoutNews >= cfg.roundsWithoutNewsThreshold) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress: false,
      reason: `${cfg.roundsWithoutNewsThreshold} consecutive rounds changed nothing — paused for /goal resume.`,
      stopReason: "nothing-new",
      stallCount: Math.max(nextStallCount, 1),
      consecutiveFailures: 0,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  // 7. Operator budgets (iterations first, then cumulative tokens).
  if (cfg.maxIterations !== undefined && obs.iteration >= cfg.maxIterations) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress,
      reason: `Reached iteration budget (${obs.iteration}/${cfg.maxIterations}).`,
      stopReason: "max-iterations",
      stallCount: nextStallCount,
      consecutiveFailures: 0,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  if (cfg.maxTokens !== undefined && obs.tokensSpent >= cfg.maxTokens) {
    return {
      action: "pause",
      nextStatus: "paused",
      madeProgress,
      reason: `Reached token budget (${obs.tokensSpent}/${cfg.maxTokens}).`,
      stopReason: "token-budget",
      stallCount: nextStallCount,
      consecutiveFailures: 0,
      recoveryAttempts: baseWatchdogState.recoveryAttempts,
      repeatedFailureCount: failedInfo.maxRepeatCount,
      nextWatchdogState: baseWatchdogState,
    };
  }

  return {
    action: "continue",
    nextStatus: "active",
    madeProgress,
    reason: madeProgress ? "Measurable progress recorded — continuing." : "Continuing goal loop.",
    stallCount: nextStallCount,
    consecutiveFailures: 0,
    recoveryAttempts: baseWatchdogState.recoveryAttempts,
    repeatedFailureCount: failedInfo.maxRepeatCount,
    nextWatchdogState: baseWatchdogState,
  };
}

/** Stateful wrapper over {@link evaluateGoalProgress} for long-running goal controllers. */
export function createGoalProgressWatchdog(config: GoalWatchdogConfig = {}): GoalProgressWatchdog {
  let current: GoalProgressWatchdogState = createInitialWatchdogState();
  return {
    state: () => current,
    resetForResume() {
      current = {
        ...current,
        stallCount: 0,
        consecutiveZeroToolCalls: 0,
        roundsWithoutNews: 0,
        consecutiveTransientFailures: 0,
        recoveryAttempts: 0,
        unverifiedCompletionAttempts: 0,
        failureSignatureCounts: {},
      };
    },
    evaluate(observation) {
      const decision = evaluateGoalProgress({
        observation,
        watchdogState: current,
        config,
      });
      current = decision.nextWatchdogState;
      return decision;
    },
  };
}

/** Return true when an error message indicates a transient retryable failure. */
export function isTransientGoalErrorText(message: string | undefined): boolean {
  if (message === undefined || message.trim().length === 0) return false;
  return regExpTest(
    /\b(timeout|timed out|etimedout|econnreset|econnrefused|epipe|network|socket hang up|429|502|503|504|overloaded|rate limit|temporarily unavailable|stream (?:cut|interrupted|aborted))\b/iu,
    message,
  );
}

export * from "./verified-tree-checkpoint.js";
