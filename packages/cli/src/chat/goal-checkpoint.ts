/**
 * Durable session goal, rules/side-notes, and long-horizon checkpoint state.
 *
 * Persisted in session record metadata (`chatGoalCheckpoint`) so closing and reopening Omega
 * mid-horizon or after an overnight run NEVER loses the original goal, user rules, progress,
 * milestones, verification receipts, elapsed active time, or completed vs remaining work —
 * and offers clean continuation without ever auto-starting a paid turn on reopen.
 */
import type { JsonObject, JsonValue } from "@omega/core";
import {
  createActiveGoalSnapshot,
  formatGoalElapsed,
  parseActiveGoalSnapshot,
  serializeActiveGoalSnapshot,
  summarizeGoalMilestones,
  type ActiveGoalSnapshot,
  type ActiveGoalStatus,
  type GoalMilestone,
  type GoalVerificationReceipt,
} from "@omega/core/goal-loop-policy";
import { ownField } from "../own-fields.js";
import type { GoalLoopBudget, GoalLoopStopReason } from "./goal-loop.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

export const CHAT_GOAL_CHECKPOINT_METADATA_KEY = "chatGoalCheckpoint" as const;
export const CHAT_GOAL_CHECKPOINT_PROTOCOL = "omega-chat-goal-checkpoint/v1" as const;

const MAX_DISPLAY_GOAL_CHARS = 240;
const MAX_SUMMARY_CHARS = 280;
const MAX_SIDE_NOTES = 12;
const MAX_FILES_CHANGED = 50;

const VALID_STOP_REASONS: ReadonlySet<GoalLoopStopReason> = new Set([
  "objective-met",
  "objective-unverified",
  "objective-unchecked",
  "blocked",
  "max-iterations",
  "token-budget",
  "stalled",
  "nothing-new",
  "repeated-failure",
  "turn-failed",
  "paused",
  "stopped",
  "interrupted",
]);

export type PersistedGoalLoopStatus = "paused" | "completed" | "stopped";

export interface PersistedGoalLoopCheckpoint {
  readonly objective: string;
  readonly budget: GoalLoopBudget;
  readonly iterationsCompleted: number;
  readonly tokensSpent: number;
  readonly status: PersistedGoalLoopStatus;
  readonly stopReason: GoalLoopStopReason;
  readonly startedAt?: string;
  readonly updatedAt: string;
  readonly completedWork?: string;
  readonly remainingWork?: string;
  readonly filesChanged?: readonly string[];
  readonly stepsCompleted?: number;
  // v1.18.0 rich ActiveGoalSnapshot durability fields (optional for 100% v1 checkpoint compat)
  readonly id?: string;
  readonly title?: string;
  readonly lastProgressAt?: string;
  readonly elapsedMs?: number;
  readonly milestones?: readonly GoalMilestone[];
  readonly lastVerification?: GoalVerificationReceipt;
  readonly stallCount?: number;
  readonly lastSummary?: string;
  readonly acceptanceCriteria?: readonly string[];
  readonly remainingSteps?: readonly string[];
  readonly recoveryAttempts?: number;
  readonly pauseReason?: string;
}

export interface PersistedSessionGoalState {
  readonly protocol: typeof CHAT_GOAL_CHECKPOINT_PROTOCOL;
  /** Passive session goal set via `/goal <text>`. */
  readonly passiveGoal?: string;
  /** Standing rules/notes set via `/side <note>`. */
  readonly sideNotes?: readonly string[];
  /** Long-horizon `/goal run` checkpoint (always restored paused/stopped — never auto-started). */
  readonly loop?: PersistedGoalLoopCheckpoint;
}

/** True when `state` holds any persisted goal, rule, or checkpoint worth storing. */
export function hasPersistedSessionGoalState(
  state: PersistedSessionGoalState | undefined,
): boolean {
  if (state === undefined) return false;
  return (
    (state.passiveGoal !== undefined && state.passiveGoal.length > 0) ||
    (state.sideNotes !== undefined && state.sideNotes.length > 0) ||
    state.loop !== undefined
  );
}

/** True when a restored goal loop can be cleanly continued where it left off. */
export function isResumableGoalCheckpoint(
  loop: PersistedGoalLoopCheckpoint | undefined,
): loop is PersistedGoalLoopCheckpoint {
  return (
    loop !== undefined &&
    loop.objective.length > 0 &&
    loop.status !== "completed" &&
    loop.stopReason !== "objective-met"
  );
}

/** Strip terminal control sequences and internal goal sentinels without truncating instructions. */
export function cleanGoalInstructionText(text: string): string {
  return sanitizeExternalTerminalText(text)
    .replace(/\[\[goal-(?:met|blocked)\]\]/giu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Clean, bounded one-line text for display summaries (never used to truncate stored goals/rules). */
export function cleanGoalSummaryText(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const cleaned = cleanGoalInstructionText(text);
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Extract a concise factual summary from the latest settled goal turn reply. */
export function summarizeGoalReply(assistantText: string): string | undefined {
  const paragraphs = assistantText
    .replace(/\[\[goal-(?:met|blocked)\]\]/giu, "")
    .split(/\r?\n\s*\r?\n/u)
    .map((part) => cleanGoalSummaryText(part, MAX_SUMMARY_CHARS))
    .filter((part) => part.length > 0);
  if (paragraphs.length === 0) return undefined;
  return paragraphs[0];
}

/** Deduplicate and bound the list of changed file paths stored in a goal checkpoint. */
export function normalizeGoalFilesChanged(files: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of files) {
    const cleaned = cleanGoalSummaryText(raw, 200);
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_FILES_CHANGED) break;
  }
  return out;
}

/** Convert a persisted checkpoint back into a canonical 1:1 {@link ActiveGoalSnapshot}. */
export function activeGoalSnapshotFromCheckpoint(
  loop: PersistedGoalLoopCheckpoint,
): ActiveGoalSnapshot {
  const status: ActiveGoalStatus =
    loop.status === "completed"
      ? "completed"
      : loop.status === "stopped"
        ? "stopped"
        : loop.stopReason === "turn-failed"
          ? "failed"
          : "paused";
  const startedAt = loop.startedAt ?? loop.updatedAt;
  return createActiveGoalSnapshot({
    ...(loop.id !== undefined ? { id: loop.id } : {}),
    ...(loop.title !== undefined ? { title: loop.title } : {}),
    objective: loop.objective,
    status,
    iteration: loop.iterationsCompleted,
    ...(loop.budget.maxIterations !== undefined
      ? { maxIterations: loop.budget.maxIterations }
      : {}),
    ...(loop.budget.maxTokens !== undefined ? { maxTokens: loop.budget.maxTokens } : {}),
    startedAt,
    lastProgressAt: loop.lastProgressAt ?? loop.updatedAt,
    elapsedMs: loop.elapsedMs ?? 0,
    milestones: loop.milestones ?? [],
    ...(loop.lastVerification !== undefined ? { lastVerification: loop.lastVerification } : {}),
    stallCount: loop.stallCount ?? 0,
    ...(loop.lastSummary !== undefined
      ? { lastSummary: loop.lastSummary }
      : loop.completedWork !== undefined
        ? { lastSummary: loop.completedWork }
        : {}),
    ...(loop.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: loop.acceptanceCriteria }
      : {}),
    ...(loop.remainingSteps !== undefined ? { remainingSteps: loop.remainingSteps } : {}),
    ...(loop.filesChanged !== undefined ? { filesChanged: loop.filesChanged } : {}),
    tokensSpent: loop.tokensSpent,
    ...(loop.recoveryAttempts !== undefined ? { recoveryAttempts: loop.recoveryAttempts } : {}),
    ...(loop.pauseReason !== undefined ? { pauseReason: loop.pauseReason } : {}),
    mode: "autonomous",
  });
}

/** Convert a live {@link ActiveGoalSnapshot} into a durable {@link PersistedGoalLoopCheckpoint}. */
export function checkpointFromActiveGoalSnapshot(
  snapshot: ActiveGoalSnapshot,
  extra: {
    readonly budget: GoalLoopBudget;
    readonly stopReason: GoalLoopStopReason;
    readonly updatedAt?: string;
    readonly completedWork?: string;
    readonly remainingWork?: string;
    readonly stepsCompleted?: number;
  },
): PersistedGoalLoopCheckpoint {
  const persistedStatus: PersistedGoalLoopStatus =
    snapshot.status === "completed" || extra.stopReason === "objective-met"
      ? "completed"
      : snapshot.status === "stopped" || extra.stopReason === "stopped"
        ? "stopped"
        : "paused";
  const files =
    snapshot.filesChanged !== undefined ? normalizeGoalFilesChanged(snapshot.filesChanged) : [];
  return {
    id: snapshot.id,
    title: snapshot.title,
    objective: snapshot.objective,
    budget: extra.budget,
    iterationsCompleted: snapshot.iteration,
    tokensSpent: snapshot.tokensSpent ?? 0,
    status: persistedStatus,
    stopReason: extra.stopReason,
    startedAt: snapshot.startedAt,
    lastProgressAt: snapshot.lastProgressAt,
    updatedAt: extra.updatedAt ?? new Date().toISOString(),
    elapsedMs: snapshot.elapsedMs,
    ...(snapshot.milestones.length > 0 ? { milestones: snapshot.milestones } : {}),
    ...(snapshot.lastVerification !== undefined
      ? { lastVerification: snapshot.lastVerification }
      : {}),
    ...(snapshot.stallCount > 0 ? { stallCount: snapshot.stallCount } : {}),
    ...(snapshot.lastSummary !== undefined ? { lastSummary: snapshot.lastSummary } : {}),
    ...(snapshot.acceptanceCriteria !== undefined && snapshot.acceptanceCriteria.length > 0
      ? { acceptanceCriteria: snapshot.acceptanceCriteria }
      : {}),
    ...(snapshot.remainingSteps !== undefined && snapshot.remainingSteps.length > 0
      ? { remainingSteps: snapshot.remainingSteps }
      : {}),
    ...(snapshot.recoveryAttempts !== undefined && snapshot.recoveryAttempts > 0
      ? { recoveryAttempts: snapshot.recoveryAttempts }
      : {}),
    ...(snapshot.pauseReason !== undefined ? { pauseReason: snapshot.pauseReason } : {}),
    ...(extra.completedWork !== undefined
      ? { completedWork: extra.completedWork }
      : snapshot.lastSummary !== undefined
        ? { completedWork: snapshot.lastSummary }
        : {}),
    ...(extra.remainingWork !== undefined ? { remainingWork: extra.remainingWork } : {}),
    ...(files.length > 0 ? { filesChanged: files } : {}),
    ...(extra.stepsCompleted !== undefined && extra.stepsCompleted > 0
      ? { stepsCompleted: extra.stepsCompleted }
      : {}),
  };
}

/** Serialize a `PersistedSessionGoalState` into plain JSON-safe metadata (or null to clear). */
export function serializeSessionGoalState(
  state: PersistedSessionGoalState | undefined,
): JsonObject | null {
  if (!hasPersistedSessionGoalState(state) || state === undefined) return null;
  const out: Record<string, JsonValue> = {
    protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
  };
  if (state.passiveGoal !== undefined && state.passiveGoal.length > 0) {
    const passiveGoal = cleanGoalInstructionText(state.passiveGoal);
    if (passiveGoal.length > 0) out.passiveGoal = passiveGoal;
  }
  if (state.sideNotes !== undefined && state.sideNotes.length > 0) {
    const notes = state.sideNotes
      .map((note) => cleanGoalInstructionText(note))
      .filter((note) => note.length > 0)
      .slice(0, MAX_SIDE_NOTES);
    if (notes.length > 0) out.sideNotes = notes;
  }
  if (state.loop !== undefined && state.loop.objective.trim().length > 0) {
    const objective = cleanGoalInstructionText(state.loop.objective);
    if (objective.length > 0) {
      const budget: Record<string, JsonValue> = {};
      if (
        typeof state.loop.budget.maxIterations === "number" &&
        Number.isFinite(state.loop.budget.maxIterations)
      ) {
        budget.maxIterations = Math.max(1, Math.floor(state.loop.budget.maxIterations));
      }
      if (
        typeof state.loop.budget.maxTokens === "number" &&
        Number.isFinite(state.loop.budget.maxTokens)
      ) {
        budget.maxTokens = Math.max(1, Math.floor(state.loop.budget.maxTokens));
      }
      const loopObj: Record<string, JsonValue> = {
        objective,
        budget,
        iterationsCompleted: Math.max(0, Math.floor(state.loop.iterationsCompleted)),
        tokensSpent: Math.max(0, Math.floor(state.loop.tokensSpent)),
        status: state.loop.status,
        stopReason: state.loop.stopReason,
        updatedAt: state.loop.updatedAt,
      };
      if (state.loop.startedAt !== undefined) loopObj.startedAt = state.loop.startedAt;
      if (state.loop.completedWork !== undefined && state.loop.completedWork.length > 0) {
        loopObj.completedWork = cleanGoalSummaryText(state.loop.completedWork, MAX_SUMMARY_CHARS);
      }
      if (state.loop.remainingWork !== undefined && state.loop.remainingWork.length > 0) {
        loopObj.remainingWork = cleanGoalSummaryText(state.loop.remainingWork, MAX_SUMMARY_CHARS);
      }
      if (state.loop.filesChanged !== undefined && state.loop.filesChanged.length > 0) {
        const files = normalizeGoalFilesChanged(state.loop.filesChanged);
        if (files.length > 0) loopObj.filesChanged = [...files];
      }
      if (
        typeof state.loop.stepsCompleted === "number" &&
        Number.isFinite(state.loop.stepsCompleted) &&
        state.loop.stepsCompleted >= 0
      ) {
        loopObj.stepsCompleted = Math.floor(state.loop.stepsCompleted);
      }
      // Rich v1.18.0 ActiveGoalSnapshot fields (only serialized when present to preserve v1 compat)
      if (state.loop.id !== undefined && state.loop.id.trim().length > 0) {
        loopObj.id = state.loop.id.trim();
      }
      if (state.loop.title !== undefined && state.loop.title.trim().length > 0) {
        loopObj.title = cleanGoalSummaryText(state.loop.title, 96);
      }
      if (state.loop.lastProgressAt !== undefined && state.loop.lastProgressAt.length > 0) {
        loopObj.lastProgressAt = state.loop.lastProgressAt;
      }
      if (
        typeof state.loop.elapsedMs === "number" &&
        Number.isFinite(state.loop.elapsedMs) &&
        state.loop.elapsedMs >= 0
      ) {
        loopObj.elapsedMs = Math.floor(state.loop.elapsedMs);
      }
      if (state.loop.milestones !== undefined && state.loop.milestones.length > 0) {
        const snap = serializeActiveGoalSnapshot(activeGoalSnapshotFromCheckpoint(state.loop));
        const serializedMilestones = ownField(snap, "milestones");
        if (Array.isArray(serializedMilestones) && serializedMilestones.length > 0) {
          loopObj.milestones = serializedMilestones as JsonValue;
        }
      }
      if (state.loop.lastVerification !== undefined) {
        const snap = serializeActiveGoalSnapshot(activeGoalSnapshotFromCheckpoint(state.loop));
        const serializedVerif = ownField(snap, "lastVerification");
        if (serializedVerif !== undefined) {
          loopObj.lastVerification = serializedVerif as JsonValue;
        }
      }
      if (
        typeof state.loop.stallCount === "number" &&
        Number.isFinite(state.loop.stallCount) &&
        state.loop.stallCount >= 0
      ) {
        loopObj.stallCount = Math.floor(state.loop.stallCount);
      }
      if (state.loop.lastSummary !== undefined && state.loop.lastSummary.trim().length > 0) {
        loopObj.lastSummary = cleanGoalSummaryText(state.loop.lastSummary, MAX_SUMMARY_CHARS);
      }
      if (state.loop.acceptanceCriteria !== undefined && state.loop.acceptanceCriteria.length > 0) {
        const criteria = state.loop.acceptanceCriteria
          .map((item) => cleanGoalSummaryText(item, 180))
          .filter((item) => item.length > 0)
          .slice(0, 20);
        if (criteria.length > 0) loopObj.acceptanceCriteria = criteria;
      }
      if (state.loop.remainingSteps !== undefined && state.loop.remainingSteps.length > 0) {
        const steps = state.loop.remainingSteps
          .map((item) => cleanGoalSummaryText(item, 180))
          .filter((item) => item.length > 0)
          .slice(0, 16);
        if (steps.length > 0) loopObj.remainingSteps = steps;
      }
      if (
        typeof state.loop.recoveryAttempts === "number" &&
        Number.isFinite(state.loop.recoveryAttempts) &&
        state.loop.recoveryAttempts >= 0
      ) {
        loopObj.recoveryAttempts = Math.floor(state.loop.recoveryAttempts);
      }
      if (state.loop.pauseReason !== undefined && state.loop.pauseReason.trim().length > 0) {
        loopObj.pauseReason = cleanGoalSummaryText(state.loop.pauseReason, MAX_SUMMARY_CHARS);
      }
      out.loop = loopObj;
    }
  }
  return Object.keys(out).length <= 1 ? null : out;
}

/** Validate and parse persisted session goal metadata, ignoring malformed or empty shapes. */
export function parseSessionGoalState(raw: unknown): PersistedSessionGoalState | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const passiveRaw = ownField(raw, "passiveGoal");
  const passiveCleaned = typeof passiveRaw === "string" ? cleanGoalInstructionText(passiveRaw) : "";
  const passiveGoal = passiveCleaned.length > 0 ? passiveCleaned : undefined;

  const notesRaw = ownField(raw, "sideNotes");
  const sideNotes = Array.isArray(notesRaw)
    ? notesRaw
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => cleanGoalInstructionText(entry))
        .filter((entry) => entry.length > 0)
        .slice(0, MAX_SIDE_NOTES)
    : undefined;

  const loop = parseGoalLoopCheckpoint(ownField(raw, "loop"));
  const parsed: PersistedSessionGoalState = {
    protocol: CHAT_GOAL_CHECKPOINT_PROTOCOL,
    ...(passiveGoal !== undefined ? { passiveGoal } : {}),
    ...(sideNotes !== undefined && sideNotes.length > 0 ? { sideNotes } : {}),
    ...(loop !== undefined ? { loop } : {}),
  };
  return hasPersistedSessionGoalState(parsed) ? parsed : undefined;
}

function parseGoalLoopCheckpoint(raw: unknown): PersistedGoalLoopCheckpoint | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const objectiveRaw = ownField(raw, "objective");
  if (typeof objectiveRaw !== "string") return undefined;
  const objective = cleanGoalInstructionText(objectiveRaw);
  if (objective.length === 0) return undefined;

  const budgetRaw = ownField(raw, "budget");
  const maxIterRaw =
    budgetRaw !== null && typeof budgetRaw === "object"
      ? ownField(budgetRaw, "maxIterations")
      : undefined;
  const maxTokRaw =
    budgetRaw !== null && typeof budgetRaw === "object"
      ? ownField(budgetRaw, "maxTokens")
      : undefined;
  const budget: GoalLoopBudget = {
    ...(typeof maxIterRaw === "number" && Number.isFinite(maxIterRaw) && maxIterRaw >= 1
      ? { maxIterations: Math.floor(maxIterRaw) }
      : {}),
    ...(typeof maxTokRaw === "number" && Number.isFinite(maxTokRaw) && maxTokRaw >= 1
      ? { maxTokens: Math.floor(maxTokRaw) }
      : {}),
  };

  const iterRaw = ownField(raw, "iterationsCompleted");
  const tokensRaw = ownField(raw, "tokensSpent");
  const statusRaw = ownField(raw, "status");
  const reasonRaw = ownField(raw, "stopReason");
  const updatedRaw = ownField(raw, "updatedAt");
  const startedRaw = ownField(raw, "startedAt");
  const completedRaw = ownField(raw, "completedWork");
  const remainingRaw = ownField(raw, "remainingWork");
  const filesRaw = ownField(raw, "filesChanged");
  const stepsRaw = ownField(raw, "stepsCompleted");

  const idRaw = ownField(raw, "id");
  const titleRaw = ownField(raw, "title");
  const lastProgressRaw = ownField(raw, "lastProgressAt");
  const elapsedRaw = ownField(raw, "elapsedMs");
  const milestonesRaw = ownField(raw, "milestones");
  const verificationRaw = ownField(raw, "lastVerification");
  const stallRaw = ownField(raw, "stallCount");
  const lastSummaryRaw = ownField(raw, "lastSummary");
  const criteriaRaw = ownField(raw, "acceptanceCriteria");
  const remainingStepsRaw = ownField(raw, "remainingSteps");
  const recoveryRaw = ownField(raw, "recoveryAttempts");
  const pauseReasonRaw = ownField(raw, "pauseReason");

  const stopReason: GoalLoopStopReason =
    typeof reasonRaw === "string" && VALID_STOP_REASONS.has(reasonRaw as GoalLoopStopReason)
      ? (reasonRaw as GoalLoopStopReason)
      : "interrupted";
  const status: PersistedGoalLoopStatus =
    statusRaw === "completed" || statusRaw === "stopped" || statusRaw === "paused"
      ? statusRaw
      : stopReason === "objective-met"
        ? "completed"
        : "paused";

  const filesChanged = Array.isArray(filesRaw)
    ? normalizeGoalFilesChanged(
        filesRaw.filter((entry): entry is string => typeof entry === "string"),
      )
    : undefined;

  // Reuse shared core parser to validate milestones & verification receipt safely.
  const helperParsed =
    milestonesRaw !== undefined || verificationRaw !== undefined
      ? parseActiveGoalSnapshot({
          objective,
          status:
            status === "completed" ? "completed" : status === "stopped" ? "stopped" : "paused",
          ...(milestonesRaw !== undefined ? { milestones: milestonesRaw } : {}),
          ...(verificationRaw !== undefined ? { lastVerification: verificationRaw } : {}),
        })
      : undefined;

  const acceptanceCriteria = Array.isArray(criteriaRaw)
    ? criteriaRaw
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => cleanGoalSummaryText(entry, 180))
        .filter((entry) => entry.length > 0)
        .slice(0, 20)
    : undefined;

  const remainingSteps = Array.isArray(remainingStepsRaw)
    ? remainingStepsRaw
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => cleanGoalSummaryText(entry, 180))
        .filter((entry) => entry.length > 0)
        .slice(0, 16)
    : undefined;

  return {
    objective,
    budget,
    iterationsCompleted:
      typeof iterRaw === "number" && Number.isFinite(iterRaw) && iterRaw >= 0
        ? Math.floor(iterRaw)
        : 0,
    tokensSpent:
      typeof tokensRaw === "number" && Number.isFinite(tokensRaw) && tokensRaw >= 0
        ? Math.floor(tokensRaw)
        : 0,
    status,
    stopReason,
    ...(typeof startedRaw === "string" && startedRaw.length > 0 ? { startedAt: startedRaw } : {}),
    updatedAt:
      typeof updatedRaw === "string" && updatedRaw.length > 0
        ? updatedRaw
        : new Date(0).toISOString(),
    ...(typeof completedRaw === "string" && cleanGoalSummaryText(completedRaw).length > 0
      ? { completedWork: cleanGoalSummaryText(completedRaw) }
      : {}),
    ...(typeof remainingRaw === "string" && cleanGoalSummaryText(remainingRaw).length > 0
      ? { remainingWork: cleanGoalSummaryText(remainingRaw) }
      : {}),
    ...(filesChanged !== undefined && filesChanged.length > 0 ? { filesChanged } : {}),
    ...(typeof stepsRaw === "number" && Number.isFinite(stepsRaw) && stepsRaw >= 0
      ? { stepsCompleted: Math.floor(stepsRaw) }
      : {}),
    ...(typeof idRaw === "string" && idRaw.trim().length > 0 ? { id: idRaw.trim() } : {}),
    ...(typeof titleRaw === "string" && cleanGoalSummaryText(titleRaw, 96).length > 0
      ? { title: cleanGoalSummaryText(titleRaw, 96) }
      : {}),
    ...(typeof lastProgressRaw === "string" && lastProgressRaw.length > 0
      ? { lastProgressAt: lastProgressRaw }
      : {}),
    ...(typeof elapsedRaw === "number" && Number.isFinite(elapsedRaw) && elapsedRaw >= 0
      ? { elapsedMs: Math.floor(elapsedRaw) }
      : {}),
    ...(helperParsed !== undefined && helperParsed.milestones.length > 0
      ? { milestones: helperParsed.milestones }
      : {}),
    ...(helperParsed?.lastVerification !== undefined
      ? { lastVerification: helperParsed.lastVerification }
      : {}),
    ...(typeof stallRaw === "number" && Number.isFinite(stallRaw) && stallRaw >= 0
      ? { stallCount: Math.floor(stallRaw) }
      : {}),
    ...(typeof lastSummaryRaw === "string" && cleanGoalSummaryText(lastSummaryRaw).length > 0
      ? { lastSummary: cleanGoalSummaryText(lastSummaryRaw) }
      : {}),
    ...(acceptanceCriteria !== undefined && acceptanceCriteria.length > 0
      ? { acceptanceCriteria }
      : {}),
    ...(remainingSteps !== undefined && remainingSteps.length > 0 ? { remainingSteps } : {}),
    ...(typeof recoveryRaw === "number" && Number.isFinite(recoveryRaw) && recoveryRaw >= 0
      ? { recoveryAttempts: Math.floor(recoveryRaw) }
      : {}),
    ...(typeof pauseReasonRaw === "string" && cleanGoalSummaryText(pauseReasonRaw).length > 0
      ? { pauseReason: cleanGoalSummaryText(pauseReasonRaw) }
      : {}),
  };
}

/**
 * Calm, factual reopen / morning summary rendered when restoring a session with a saved goal or checkpoint.
 * Never claims more than what was recorded, and offers explicit continuation without auto-starting.
 */
export function formatGoalReopenSummary(
  state: PersistedSessionGoalState | undefined,
  options: { readonly isOpenElsewhere?: boolean } = {},
): string | undefined {
  if (!hasPersistedSessionGoalState(state) || state === undefined) return undefined;
  const lines: string[] = [];

  if (state.loop !== undefined) {
    const { loop } = state;
    lines.push(`Goal: ${cleanGoalSummaryText(loop.objective, MAX_DISPLAY_GOAL_CHARS)}`);

    const progressParts: string[] = [];
    const roundsLabel = `${loop.iterationsCompleted} ${loop.iterationsCompleted === 1 ? "round" : "rounds"}`;
    if (loop.status === "completed") {
      progressParts.push(`Done after ${roundsLabel}`);
    } else if (loop.stopReason === "blocked") {
      progressParts.push(`Needs you after ${roundsLabel}`);
    } else {
      progressParts.push(`Paused after ${roundsLabel}`);
    }
    if (loop.elapsedMs !== undefined && loop.elapsedMs >= 1000) {
      progressParts.push(formatGoalElapsed(loop.elapsedMs));
    }
    if (loop.milestones !== undefined && loop.milestones.length > 0) {
      const mSummary = summarizeGoalMilestones(loop.milestones);
      if (mSummary.ratioLabel !== undefined) {
        progressParts.push(`milestones ${mSummary.ratioLabel}`);
      }
    }
    if (loop.stepsCompleted !== undefined && loop.stepsCompleted > 0) {
      progressParts.push(`${loop.stepsCompleted} ${loop.stepsCompleted === 1 ? "step" : "steps"}`);
    }
    if (loop.filesChanged !== undefined && loop.filesChanged.length > 0) {
      const shown = loop.filesChanged.slice(0, 3).join(", ");
      const extra = loop.filesChanged.length > 3 ? ` and ${loop.filesChanged.length - 3} more` : "";
      progressParts.push(
        `${loop.filesChanged.length} ${loop.filesChanged.length === 1 ? "file" : "files"} changed (${shown}${extra})`,
      );
    }
    lines.push(`Progress: ${progressParts.join(" · ")}`);

    if (loop.completedWork !== undefined) {
      lines.push(`Completed: ${loop.completedWork}`);
    }
    if (loop.lastVerification !== undefined) {
      lines.push(
        `Verification: ${loop.lastVerification.status} — ${loop.lastVerification.summary}`,
      );
    }
    if (loop.status !== "completed") {
      const remaining =
        loop.remainingWork ??
        loop.pauseReason ??
        (loop.remainingSteps !== undefined && loop.remainingSteps.length > 0
          ? loop.remainingSteps.slice(0, 2).join("; ")
          : undefined) ??
        defaultRemainingPhrase(loop.stopReason);
      lines.push(`Remaining: ${remaining}`);
    }
  } else if (state.passiveGoal !== undefined) {
    lines.push(`Goal: ${cleanGoalSummaryText(state.passiveGoal, MAX_DISPLAY_GOAL_CHARS)}`);
  }

  if (state.sideNotes !== undefined && state.sideNotes.length > 0) {
    const shownNotes = state.sideNotes.map((note) =>
      cleanGoalSummaryText(note, MAX_DISPLAY_GOAL_CHARS),
    );
    lines.push(`Rules kept: ${shownNotes.join(" · ")}`);
  }

  if (isResumableGoalCheckpoint(state.loop) && options.isOpenElsewhere !== true) {
    lines.push("Continue where you left off: run /goal resume or /continue.");
  }

  return lines.join("\n");
}

/** One-line shell reminder printed on exit when a goal is still in progress or saved. */
export function formatGoalExitLine(
  state: PersistedSessionGoalState | undefined,
): string | undefined {
  if (state === undefined) return undefined;
  const objective = isResumableGoalCheckpoint(state.loop)
    ? state.loop.objective
    : state.passiveGoal;
  if (objective === undefined || objective.length === 0) return undefined;
  const shown = cleanGoalSummaryText(objective, MAX_DISPLAY_GOAL_CHARS);
  return `Goal saved: ${shown} — reopen with omega --continue to pick up where you left off.\n`;
}

function defaultRemainingPhrase(reason: GoalLoopStopReason): string {
  switch (reason) {
    case "blocked":
      return "Waiting for your answer before continuing.";
    case "nothing-new":
      return "Paused because recent rounds changed nothing.";
    case "stalled":
      return "Paused because progress stalled.";
    case "repeated-failure":
      return "Paused after repeated identical failures.";
    case "max-iterations":
      return "Reached the round limit before finishing.";
    case "token-budget":
      return "Reached the token limit before finishing.";
    case "turn-failed":
      return "Stopped after the last turn failed.";
    case "objective-unchecked":
    case "objective-unverified":
      return "Final check did not finish yet.";
    case "paused":
      return "Paused by you — run /goal resume to continue.";
    case "stopped":
      return "Stopped by you before finishing.";
    default:
      return "Interrupted before finishing.";
  }
}
