import { readdirSync } from "node:fs"; import path from "node:path"; import { COMPACT_SUMMARY_FENCE_HEADER, COMPACT_SUMMARY_HEADER } from "./auto-compaction.js"; import { fencedJsonString } from "@omega/memory";
import { CHAT_GOAL_CHECKPOINT_METADATA_KEY, parseSessionGoalState, serializeSessionGoalState, type PersistedSessionGoalState } from "./goal-checkpoint.js";
import { withShortKeys } from "./typed-keys.js";
import { isTurnHistoryMarker } from "./turn-history-markers.js";
import { parseBackgroundExecutionReceipt, type BackgroundExecutionReceipt } from "./background-execution-receipt.js";
import type {
  AgentSpec,
  DurableRunCreate,
  DurableRunPatch, DurableRunRecord,
  DurableRunStore,
  JsonObject,
  JsonValue,
  Message,
  MessageRole
} from "@omega/core";
import type { ChatPinnedContext } from "./context-files.js";
import type { BackgroundBestOfAttemptSummary, BackgroundBestOfMetadata, BackgroundVerification } from "./background-best-of-n.js";
import { resolveChatStateDirectory } from "./state-directory.js";
import {
  parseBackgroundTaskOrigin,
  sanitizeBackgroundTaskOrigin,
  type ChatBackgroundTaskOrigin
} from "./background-task-origin.js";
import {
  normalizeTaskTreeReceiptRecords,
  type ChatTaskTreeReceiptOrigin,
  type ChatTaskTreeReceiptRecord
} from "./task-tree-receipts-tool.js";
import {
  CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  type ChatWorkflowTurnReceipt
} from "./workflow-turn-receipt.js";
import {
  formatWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import { chatStyle, sectionRule } from "./theme.js";
import { noteDeletedElsewhere, noteOlderWindow, noteTurnsFromAnotherWindow } from "./shared-session.js";
import { isChatPlanContextMessage } from "./plan-file.js";
import { isSteerIntoRunningTurn } from "./steer-delivery.js";
import { mergeTranscript, withRowsWrittenOver, type TranscriptSync } from "./transcript-merge.js"; import { rowTexts } from "./kept-record.js";
import { chatSessionFirstMessage, chatSessionLastMessage, chatSessionWasCutOff } from "./session-first-message.js";
import { liveChatSessionRef, resolveLiveChatSessionRecordId } from "./session-switch.js";
import { noteChatFields, noteChatNotMade, noteChatNotSaved, noteChatRead, noteChatSaved, projectWithoutRecord, refuseGonePlace, savedUnder, saveAsNewRecord } from "./session-saves.js";
import {
  ChatSessionStoreV2,
  olderVersionRemovedTurns,
  olderVersionSavedAt,
  peekChatSessionRecords,
  peekRecordsOfChatSession,
  type ChatSessionDeferredCreate,
  type ChatSessionIndexEntry,
  type ChatSessionIndexLookup,
  type ChatSessionRecordLookup
} from "./session-store-v2.js";
import { boundIdentifier, createBoundedPrefixedIdentifier, trimEdgeHyphens } from "../identifiers.js";
import { ownField } from "../own-fields.js"; import { compactedHistoryOf, expandCompactedHistory, setCompactedHistory } from "./compact-surface.js"; import type { CHAT_EDIT_HISTORY_METADATA_KEY as EditHistoryKey } from "./edit-history-recorder.js";
import {
  COMPACTED_TURNS_METADATA_KEY,
  compactedTurnsOf,
  countTranscriptTurns,
  formatTranscriptTurnCount,
  isCompactionSummaryMessage,
  opensTranscriptTurn,
  syntheticTurnTag, withTurnOrigin,
  validCompactedTurns,
  type TranscriptTurnCount
} from "./transcript-turns.js";
import { backgroundArrayField, backgroundObjectField } from "./background-own-fields.js"; import { CHAT_SESSION_USER_METADATA_KEY, sessionUserMatches } from "./chat-user-id.js";
import type { ChatCacheTurn } from "./turn-cost.js";
import { parseLaneTranscript, type ChatBackgroundLaneTranscript } from "./lane-transcript.js"; import { parseBackgroundWorkflowRunRef, type ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import { parseBackgroundScriptLaneRef, type ChatBackgroundScriptLaneRef } from "./background-script-lane.js";
import { zeroChatSessionUsage, type ChatSessionUsageBreakdown } from "./turn-cost.js";
import type { ChatBackgroundRecoveryPatch } from "./background-worktrees.js";
import type { ChatFailedTurnRecord } from "./turn-checkpoint.js"; import { goOnCommand, onNextLine } from "./go-on-command.js";
export type { ChatFailedTurnRecord } from "./turn-checkpoint.js";

/** The metadata key under which a chat session's `--session <id>` is stamped on its durable record. */
export const CHAT_SESSION_METADATA_KEY = "chatSessionId";
/** The metadata key under which a chat session's ordered turn transcript is persisted (JSON array). */
export const CHAT_TRANSCRIPT_METADATA_KEY = "transcript";
export const CHAT_FAILED_TURN_METADATA_KEY = "omegaFailedTurn";
export const CHAT_FAILED_TURN_PROTOCOL = "omega-chat-failed-turn/v1" as const;
export const CHAT_FAILED_TURN_VERSION = 1 as const;
/** Additive, versioned cumulative token/cost accounting for a chat session. */
export const CHAT_USAGE_ACCOUNTING_METADATA_KEY = "chatUsageAccounting" as const;
export const CHAT_USAGE_ACCOUNTING_PROTOCOL = "omega-chat-session-usage/v1" as const;
export const CHAT_USAGE_ACCOUNTING_VERSION = 1 as const;

export interface ChatUsageAccounting {
  readonly protocol: typeof CHAT_USAGE_ACCOUNTING_PROTOCOL;
  readonly version: typeof CHAT_USAGE_ACCOUNTING_VERSION;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly priced: boolean;
  readonly unpricedTurns: number;
  readonly unpricedReasons: readonly string[];
  readonly voiceNotCounted?: true;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly cacheWrite1hInputTokens?: number;
  readonly cacheSavingsUsd?: number;
  readonly lastCacheTurn?: ChatCacheTurn;
  readonly cacheMissNotice?: string;
  readonly lastCacheModel?: string;
  /** ChatSentinel's cumulative billed totals, including thinking tokens where reported. */
  readonly billedTotalTokens: number;
  readonly billedTotalCostUsd: number;
  readonly usage?: ChatSessionUsageBreakdown | undefined;
}
/** The metadata key under which the operator-set session title (`/title`) is persisted (QA #9). */
const CHAT_SESSION_TITLE_METADATA_KEY = "sessionTitle";
/** Longest persisted title — matches the `/title` command's own display truncation. */
const CHAT_SESSION_TITLE_MAX_LENGTH = 120;
/** How many sessions the line-mode `/sessions` list shows before deferring to `--all` (QA #18). */
export const CHAT_SESSION_LIST_DEFAULT_LIMIT = 20;
/** The metadata key under which completed background-lane artifacts are persisted for resume. */
const CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY = "backgroundArtifacts";
/** The metadata key under which started background lanes are persisted for stale/resume recovery. */
const CHAT_BACKGROUND_TASKS_METADATA_KEY = "backgroundTasks";
/** The metadata key under which an attached remote realtime session is persisted for resume. */
const CHAT_REALTIME_ATTACHMENT_METADATA_KEY = "realtimeAttachment";
/** The metadata key under which pinned context metadata is persisted for resume. */
const CHAT_PINNED_CONTEXTS_METADATA_KEY = "pinnedContexts";
/** The metadata key under which full dispatch_task_tree receipts are persisted for later advance steps. */
const CHAT_TASK_TREE_RECEIPTS_METADATA_KEY = "taskTreeReceipts";
/** The metadata key under which the latest settled workflow receipt is persisted for resume. */
const CHAT_WORKFLOW_RECEIPT_METADATA_KEY = "workflowReceipt";
/** The TUI's held follow-up prompts, restored only as a visible local queue. */
export const CHAT_TUI_TURN_QUEUE_METADATA_KEY = "tuiTurnQueue" as const;
const sessionGoalStateWrites = new WeakMap<DurableRunStore, Map<string, Promise<void>>>();
const tuiTurnQueueWrites = new WeakMap<DurableRunStore, Map<string, Promise<void>>>();
/** The protocol tag stamped on a chat session's durable record (provenance; reuses the run store). */
export const CHAT_SESSION_PROTOCOL = "omega-chat-session-transcript/v0";
export const CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL = "omega-chat-team-artifact-provenance/v0" as const;

const taskTreeReceiptWritesByStore = new WeakMap<object, Map<string, Promise<unknown>>>();
const workflowReceiptWritesByStore = new WeakMap<object, Map<string, Promise<unknown>>>();

export type TaskTreeReceiptPersistStatus = "stored" | "stale-origin" | "rejected";

/** A persisted transcript turn: a minimal `{ role, content }` projection that round-trips through JSON. */
interface PersistedTranscriptMessage {
  readonly role: MessageRole;
  readonly content: string;
  /** On a `/compact` summary row: the number of turns it folded (S7). */
  readonly compactedTurns?: number; /** And the rows it stands for, for a person to read. */ readonly compacted?: readonly PersistedTranscriptMessage[];
  readonly author?: string;
  /** What wrote a user row the user did not write (for example `/new --carry`). */
  readonly synthetic?: string;
  readonly failedTurn?: ChatFailedTurnRecord;
  /** The steps of a turn that ended without an answer (turn-work.ts). */
  readonly turnWork?: JsonObject;
  /** What a turn with an answer did (finished-steps.ts). */
  readonly finishedSteps?: JsonObject; /** What was done for the message, or for each one that a summary stands for (finished-steps.ts). */ readonly did?: JsonValue;
}

export interface ChatSessionBackgroundArtifact {
  readonly id: string;
  readonly taskId: string;
  readonly agent: string;
  readonly scope: "read-only" | "all";
  readonly task: string;
  readonly result: string;
  readonly createdAt: string;
  readonly carriedTurns: number;
  /** Host outcome; a persisted partial artifact is not evidence of completion. */
  readonly executionStatus?: "done" | "failed";
  readonly provenance?: ChatSessionBackgroundArtifactProvenance;
  readonly origin?: ChatBackgroundTaskOrigin;
  readonly worktree?: ChatSessionBackgroundWorktree;
  readonly mergeReceipts?: readonly ChatSessionBackgroundMergeReceipt[];
  /** Best-of-N selection evidence carried with the one mergeable artifact. */
  readonly bestOf?: BackgroundBestOfMetadata;
  /** True when the lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
  /** A durable patch saved before the isolated checkout was deleted. */
  readonly recoveryPatch?: ChatBackgroundRecoveryPatch;
}

export interface ChatSessionBackgroundArtifactProvenance {
  readonly protocol: typeof CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL;
  readonly source: "background-lane";
  readonly session: {
    readonly id: string;
    readonly projectId: string;
    readonly durableRunRecordId: string;
  };
  readonly producer: {
    readonly parentAgentId: "omega-chat";
    readonly agentId: string;
    readonly model: string;
    readonly providerId: string;
  };
  readonly run: {
    readonly id: string;
    readonly traceId: string;
  };
  readonly execution: {
    readonly mode: "artifact-only" | "isolated-worktree";
    readonly resumed: boolean;
  };
}

export interface ChatSessionBackgroundBaseBehind {
  readonly mergedLaneId: string;
  readonly branch: string;
  readonly commit: string;
  readonly paths: readonly string[];
  readonly overlaps: boolean;
}

/** A message that waits for the next step of a lane, and who sent it: the chat's model never counts as the person. */
export interface ChatSessionPendingSteer {
  readonly text: string;
  readonly source: "operator" | "chat-agent";
}

export interface ChatSessionBackgroundTaskRecord {
  readonly id: string;
  readonly target: string;
  readonly task: string;
  readonly status: "running" | "done" | "failed" | "stale" | "cancelled";
  readonly startedAt: string;
  /** Where its model was (words-of-chats.ts). */
  readonly ranAt?: string; /** The chat that it began in. */ readonly chat?: string; /** It holds no messages of a chat. */ readonly continued?: true; /** Its chat was deleted. */ readonly chatDeleted?: true; /** The program that runs it (lane-checkout-marks.ts). */ readonly window?: ProcessName; /** That window was left, so it runs no more. */ readonly left?: true;
  readonly carriedTurns: number;
  readonly completedAt?: string;
  readonly result?: string;
  readonly error?: string;
  /** Why it failed, when that was a time limit or that it never began. */
  readonly endReason?: ChildEndReason;
  /** Messages to the lane that it has not been given yet, the oldest first. */
  readonly pendingSteers?: readonly ChatSessionPendingSteer[];
  readonly executionReceipt?: BackgroundExecutionReceipt;
  readonly artifactId?: string;
  readonly origin?: ChatBackgroundTaskOrigin;
  readonly worktree?: ChatSessionBackgroundWorktree;
  readonly baseBehind?: ChatSessionBackgroundBaseBehind;
  /** True when the lane ran without an isolated worktree and could only propose changes. */
  readonly artifactOnly?: boolean;
  /** Environmental reason a write-scoped lane had no worktree (e.g. `not_git_workspace`). */
  readonly worktreeUnavailableReason?: string;
  /** Best-of-N group/attempt metadata used to recover the selected diff. */
  readonly bestOf?: BackgroundBestOfMetadata;
  /** A durable patch saved before the isolated checkout was deleted. */
  readonly recoveryPatch?: ChatBackgroundRecoveryPatch;
  /** The lane's own capped conversation (lane-transcript.ts); never the parent chat history. */
  readonly transcript?: ChatBackgroundLaneTranscript;
  /** The question a /deep-research lane still owes a brief for (deep-research.ts). */
  readonly briefQuestion?: string;
  /** A saved-workflow lane's run reference (background-workflow-ref.ts). */
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
  /** The script run and journal step that own this lane's answer. */
  readonly scriptLane?: ChatBackgroundScriptLaneRef;
}

export interface ChatSessionBackgroundWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly createdAt: string;
  readonly status?: string;
  readonly diffStat?: string;
  readonly diffSummary?: string;
  readonly commit?: string;
  readonly changedPaths?: readonly string[];
  /** The dependency work the checkout started from (F-TREE-08); absent when it started from `HEAD`. */
  readonly baseFrom?: string;
}

export interface ChatSessionBackgroundMergeReceipt {
  readonly id: string;
  readonly artifactId: string;
  readonly taskId: string;
  readonly mergedAt: string;
  readonly turn: number;
  readonly status: "applied" | "no_changes";
  readonly edits: readonly ChatSessionBackgroundMergeEdit[]; readonly pending?: readonly string[];
}

export interface ChatSessionBackgroundMergeEdit {
  readonly path: string;
  readonly action: "created" | "modified";
  readonly removedLines: number;
  readonly addedLines: number;
}

export interface ChatSessionRealtimeAttachment {
  readonly sessionId: string;
  readonly serverUrl: string;
  readonly attachedAt: string;
  readonly source: "operator";
  readonly serverApiKeyEnv?: string;
}

export async function resolveSessionRecord(
  store: DurableRunStore,
  agent: AgentSpec,
  sessionId: string,
  projectId: string,
  userId?: string
): Promise<DurableRunRecord> {
  const existing = await findSessionRecord(store, sessionId, projectId, userId);
  if (existing !== undefined) {
    noteChatRead(existing);
    return existing;
  }
  try {
    const run: DurableRunCreate = {
      agent,
      input: { input: "", sessionId, workspaceId: projectId },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: sessionId,
        [CHAT_TRANSCRIPT_METADATA_KEY]: [],
        chatSessionProtocol: CHAT_SESSION_PROTOCOL,
        projectId,
        ...sessionUserMetadata(userId)
      }
    };
    // A store that can defer the write does: a session that ends before its first turn leaves no record.
    const createDeferred = (store as Partial<ChatSessionDeferredCreate>).createDeferred;
    const created = typeof createDeferred === "function" ? await createDeferred.call(store, run) : await store.create(run);
    noteChatRead(created);
    return created;
  } catch (error) {
    const standIn = ephemeralSessionRecord(agent, sessionId, projectId, userId);
    noteChatNotMade(store, standIn, error);
    return standIn;
  }
}

/** Find the durable record whose chat-session and project identities both match, if any. */
async function findSessionRecord(
  store: DurableRunStore,
  sessionId: string,
  projectId?: string,
  userId?: string
): Promise<DurableRunRecord | undefined> {
  // W2-10: a store that can resolve a chat session id directly (session-store-v2's index) does so
  // in O(session) when the indexed record belongs to the selected project. A shared store can
  // contain the same chatSessionId for several projects, so a foreign hit falls back to a scan.
  const lookup = (store as Partial<ChatSessionRecordLookup>).findBySessionId;
  if (typeof lookup === "function") {
    try {
      const indexed = await lookup.call(store, sessionId);
      if (
        projectId !== undefined &&
        indexed !== undefined &&
        metadataString(indexed.metadata, CHAT_SESSION_METADATA_KEY) === sessionId &&
        sessionRecordBelongsToProject(indexed, projectId) &&
        sessionRecordBelongsToUser(indexed, userId)
      ) {
        return indexed;
      }
    } catch {
      // Fall through to the authoritative list scan.
    }
  }
  let records: DurableRunRecord[];
  try {
    records = await store.list();
  } catch {
    return undefined;
  }
  const candidates = records
    .filter((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) === sessionId)
    .filter((record) => projectId === undefined || sessionRecordBelongsToProject(record, projectId))
    .filter((record) => sessionRecordBelongsToUser(record, userId))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (projectId === undefined && distinctSessionProjectKeys(candidates).size > 1) {
    return undefined;
  }
  return candidates[0];
}

/** Find the durable record for a given chat-session id (for the TUI resume picker, SE1b). */
export function findChatSessionRecord(
  records: readonly DurableRunRecord[],
  sessionId: string,
  projectId?: string,
  userId?: string
): DurableRunRecord | undefined {
  const candidates = records.filter((record) =>
    metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) === sessionId &&
    (projectId === undefined || sessionRecordBelongsToProject(record, projectId)) &&
    sessionRecordBelongsToUser(record, userId)
  );
  if (projectId === undefined && distinctSessionProjectKeys(candidates).size > 1) {
    return undefined;
  }
  return candidates[0];
}

/** What {@link findChatSessionRecord} chooses from: the records of this chat, or all of them where the store cannot tell. */
export async function recordsOfChatSession(store: DurableRunStore, sessionId: string): Promise<readonly DurableRunRecord[]> {
  const lookup = (store as Partial<ChatSessionStoreV2>).recordsOfSession;
  const records = typeof lookup === "function" ? await lookup.call(store, sessionId).catch(() => undefined) : undefined;
  return records ?? (await store.list());
}

function restoreUsageBucket(value: unknown): { requests: number; inputTokens: number; outputTokens: number } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const bucket = value as Record<string, unknown>;
  return typeof bucket.requests === "number" && Number.isSafeInteger(bucket.requests) && bucket.requests >= 0 &&
    typeof bucket.inputTokens === "number" && Number.isSafeInteger(bucket.inputTokens) && bucket.inputTokens >= 0 &&
    typeof bucket.outputTokens === "number" && Number.isSafeInteger(bucket.outputTokens) && bucket.outputTokens >= 0
    ? { requests: bucket.requests, inputTokens: bucket.inputTokens, outputTokens: bucket.outputTokens } : undefined;
}

function restoreSessionUsage(value: unknown): ChatSessionUsageBreakdown | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.protocol !== "omega-chat-usage/v1") return undefined;
  const lead = restoreUsageBucket(raw.lead);
  const side = raw.side;
  if (lead === undefined || side === null || typeof side !== "object" || Array.isArray(side)) return undefined;
  const sideRaw = side as Record<string, unknown>;
  const lanes = restoreUsageBucket(sideRaw.lanes);
  const compaction = restoreUsageBucket(sideRaw.compaction);
  const recovery = restoreUsageBucket(sideRaw.recovery);
  const failover = restoreUsageBucket(sideRaw.failover);
  const society = restoreUsageBucket(sideRaw.society);
  const other = restoreUsageBucket(sideRaw.other);
  if (lanes === undefined || compaction === undefined || recovery === undefined || failover === undefined || society === undefined || other === undefined) return undefined;
  return { protocol: "omega-chat-usage/v1", lead, side: { lanes, compaction, recovery, failover, society, other } };
}

export function restoreChatUsageAccounting(record: DurableRunRecord): ChatUsageAccounting | undefined {
  const value = record.metadata?.[CHAT_USAGE_ACCOUNTING_METADATA_KEY];
  if (value === undefined || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    raw.protocol !== CHAT_USAGE_ACCOUNTING_PROTOCOL ||
    raw.version !== CHAT_USAGE_ACCOUNTING_VERSION ||
    typeof raw.inputTokens !== "number" || !Number.isSafeInteger(raw.inputTokens) || raw.inputTokens < 0 ||
    typeof raw.outputTokens !== "number" || !Number.isSafeInteger(raw.outputTokens) || raw.outputTokens < 0 ||
    typeof raw.usd !== "number" || !Number.isFinite(raw.usd) || raw.usd < 0 ||
    typeof raw.priced !== "boolean" ||
    typeof raw.unpricedTurns !== "number" || !Number.isSafeInteger(raw.unpricedTurns) || raw.unpricedTurns < 0 ||
    !Array.isArray(raw.unpricedReasons) || raw.unpricedReasons.some((reason) => typeof reason !== "string") ||
    typeof raw.billedTotalTokens !== "number" || !Number.isSafeInteger(raw.billedTotalTokens) || raw.billedTotalTokens < 0 ||
    typeof raw.billedTotalCostUsd !== "number" || !Number.isFinite(raw.billedTotalCostUsd) || raw.billedTotalCostUsd < 0
  ) return undefined;
  const usage = raw.usage === undefined ? undefined : restoreSessionUsage(raw.usage);
  if (raw.usage !== undefined && usage === undefined) return undefined;
  return {
    protocol: CHAT_USAGE_ACCOUNTING_PROTOCOL,
    version: CHAT_USAGE_ACCOUNTING_VERSION,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    usd: raw.usd,
    priced: raw.priced,
    unpricedTurns: raw.unpricedTurns,
    unpricedReasons: [...raw.unpricedReasons],
    ...(raw.voiceNotCounted === true ? { voiceNotCounted: true as const } : {}),
    ...(typeof raw.cacheReadInputTokens === "number" && Number.isSafeInteger(raw.cacheReadInputTokens) && raw.cacheReadInputTokens >= 0 ? { cacheReadInputTokens: raw.cacheReadInputTokens } : {}),
    ...(typeof raw.cacheWriteInputTokens === "number" && Number.isSafeInteger(raw.cacheWriteInputTokens) && raw.cacheWriteInputTokens >= 0 ? { cacheWriteInputTokens: raw.cacheWriteInputTokens } : {}),
    ...(typeof raw.cacheWrite1hInputTokens === "number" && Number.isSafeInteger(raw.cacheWrite1hInputTokens) && raw.cacheWrite1hInputTokens >= 0 ? { cacheWrite1hInputTokens: raw.cacheWrite1hInputTokens } : {}),
    ...(typeof raw.cacheSavingsUsd === "number" && Number.isFinite(raw.cacheSavingsUsd) && raw.cacheSavingsUsd >= 0 ? { cacheSavingsUsd: raw.cacheSavingsUsd } : {}),
    billedTotalTokens: raw.billedTotalTokens,
    billedTotalCostUsd: raw.billedTotalCostUsd,
    ...(usage !== undefined ? { usage } : {})
  };
}

export function zeroChatUsageAccounting(): ChatUsageAccounting {
  return {
    protocol: CHAT_USAGE_ACCOUNTING_PROTOCOL,
    version: CHAT_USAGE_ACCOUNTING_VERSION,
    inputTokens: 0,
    outputTokens: 0,
    usd: 0,
    priced: false,
    unpricedTurns: 0,
    unpricedReasons: [],
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    cacheSavingsUsd: 0,
    billedTotalTokens: 0,
    billedTotalCostUsd: 0,
    usage: zeroChatSessionUsage()
  };
}

/** Reconstruct the ordered user/assistant `Message[]` conversation from a durable record's transcript. */
export function restoreTranscript(record: DurableRunRecord): Message[] {
  return restoreTranscriptRows(record, false);
}

/**
 * The model history a resume continues from: the conversation plus the chat's fixed turn markers
 * (turn-history-markers.ts), so the model sees the same cut-off and no-reply notes it saw before.
 * Search, summaries, counts and repaints read {@link restoreTranscript}, which leaves them out.
 */
export function restoreModelHistory(record: DurableRunRecord): Message[] {
  return restoreTranscriptRows(record, true);
}

function restoreTranscriptRows(record: DurableRunRecord, withTurnMarkers: boolean): Message[] {
  const raw = record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }
  const messages: Message[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const entryObj = entry as Record<string, unknown>;
    const role = entryObj.role;
    const content = entryObj.content;
    if (role === "system" && typeof content === "string") {
      // Only the chat's own fixed turn markers come back; any other system text in a record is dropped.
      if (withTurnMarkers && isTurnHistoryMarker({ role, content })) messages.push({ role, content });
      continue;
    }
    if ((role === "user" || role === "assistant") && typeof content === "string") {
      const message: Message = { role, content: role === "user" ? fenceRestoredCompactSummary(content) : content };
      const compactedTurns = validCompactedTurns(ownField(entryObj, "compactedTurns"));
      const failedTurn = parseFailedTurn(ownField(entryObj, "failedTurn"));
      const row = withTurnOrigin(restoreTranscriptMessage(
        message,
        compactedTurns, ownField(entryObj, "author"), failedTurn, ownField(entryObj, "turnWork")), ownField(entryObj, "synthetic"));
      const holdsSteps = role === "assistant" || isCompactionSummaryMessage(row);
      messages.push(withRowsBehind(holdsSteps ? withSavedDeeds(withFinishedSteps(row, restoredFinishedSteps(ownField(entryObj, "finishedSteps"), readSteps)), ownField(entryObj, "did")) : row, ownField(entryObj, "compacted")));
    }
  }
  return withoutAnsweredTurnWork(messages);
}

/** Whether a transcript write reached the session store, and the line the turn prints when it did not. */
export interface TranscriptPersistResult {
  readonly saved: boolean;
  /** Another window has deleted the chat, so nothing of this one was written. */
  readonly isDeleted?: true;
  readonly warning?: string; /** Why it was not saved, as the disk says it. */ readonly code?: string; readonly isDiskFull?: true;
}

/** A lock or contention failure of the session store, which a short retry can get past. */
function isTransientTranscriptStoreError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    if (code === "MEMORY_LOCK_TIMEOUT" || code === "ELOCKED" || code === "EBUSY" || code === "EAGAIN") {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /lock.*time.*out|timed out.*lock|session store.*lock|busy/i.test(message);
}

export async function persistTranscript(
  store: DurableRunStore,
  recordId: string,
  history: readonly Message[],
  usage?: ChatUsageAccounting, options?: TranscriptPersistOptions
): Promise<TranscriptPersistResult> {
  // W1-12: persistence follows the LIVE session — a pre-switch record id redirects to it, so a
  // call site still holding the startup record keeps writing to the record `/resume`/`/fork`
  // switched to ("new turns save there" stays true without re-threading every seam).
  return persistTranscriptToRecord(store, resolveLiveChatSessionRecordId(store, recordId), history, usage, options);
}

/**
 * Write `history` to EXACTLY `recordId` — no live-session redirect at write time.
 *
 * For a checkpoint captured now and written later (the TUI's post-turn lane writes after the
 * settle frame): resolve the target with `resolveLiveChatSessionRecordId` when the snapshot is
 * taken, then write here. Resolving at write time instead would follow a `/resume` or `/fork` made
 * in between and put the previous conversation over the session the user just switched to.
 *
 * Durability is best-effort per turn: a completed turn is never failed by a checkpoint write. A lock
 * or contention failure is retried with jittered backoff, and a write that still fails comes back as
 * `{ saved: false, warning }` so the caller can say so instead of dropping the session copy silently.
 */
export async function persistTranscriptToRecord(
  store: DurableRunStore,
  recordId: string,
  history: readonly Message[],
  usage?: ChatUsageAccounting, options?: TranscriptPersistOptions
): Promise<TranscriptPersistResult> {
  const messages = [...history], editHistory = editHistoryToSave(store, recordId); // as they are now, whatever the chat does until its turn comes
  // One save of a record at a time: each one builds on the rows the save before it left. A record that was made anew keeps
  // the line of the one before it.
  const saves = transcriptSaves(store, savedUnder(recordId));
  const run = saves.queue.then(() => writeTranscript(store, recordId, { messages, usage, editHistory, isReplaced: options?.replace === true, deletedAt: options?.deletedAt }, saves));
  saves.queue = run.then(() => undefined, () => undefined);
  return run;
}

async function writeTranscript(
  store: DurableRunStore,
  recordId: string,
  save: TranscriptSave,
  saves: TranscriptSaves
): Promise<TranscriptPersistResult> {
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const target = savedUnder(recordId);
    try {
      refuseGonePlace(store); // before the store's lock, which would make the project's folder again
      const isDeleted = await storeTranscript(store, target, save, saves);
      return { saved: true, ...(isDeleted ? { isDeleted } : {}) };
    } catch (error) {
      if (attempt < maxAttempts - 1 && isTransientTranscriptStoreError(error)) {
        const backoffMs = Math.floor((60 * (attempt + 1)) * (0.5 + Math.random()));
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        continue;
      }
      let cause: unknown = error;
      if (await storeInNewRecord(store, target, save, saves).catch((notMade: unknown) => { cause = notMade; return false; })) return { saved: true };
      noteChatNotSaved(store, target, cause, personMessages(rowsToSave(store, target, save, saves)));
      return {
        saved: false, ...whyNotWritten(error),
        warning: isTransientTranscriptStoreError(cause)
          ? "not saved to session transcript: the session store is busy"
          : "not saved to session transcript: write failed"
      };
    }
  }
  return { saved: false, warning: "not saved to session transcript: the session store is busy" };
}

export function restoreBackgroundArtifacts(record: DurableRunRecord): ChatSessionBackgroundArtifact[] {
  const raw = backgroundArrayField(backgroundObjectField(record, "metadata"), CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY);
  if (!Array.isArray(raw)) {
    return [];
  }
  const artifacts: ChatSessionBackgroundArtifact[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const artifact = parseBackgroundArtifact(entry);
    if (artifact === undefined || seen.has(artifact.id)) {
      continue;
    }
    seen.add(artifact.id);
    artifacts.push(artifact);
  }
  return artifacts;
}

export async function persistBackgroundArtifacts(
  store: DurableRunStore,
  recordId: string,
  artifacts: readonly ChatSessionBackgroundArtifact[],
  known?: KnownEntries, taskOf?: (taskId: string) => Pick<ChatSessionBackgroundTaskRecord, "chat" | "startedAt"> | undefined
): Promise<void> {
  const normalized = normalizeBackgroundArtifacts(artifacts);
  try {
    // Deliberately NOT redirected through the live-session alias: this is a whole-list snapshot of
    // the runtime's in-memory lanes, restored from THIS record at startup. After a `/resume` switch
    // the redirect would overwrite the switched-to session's own artifacts with this session's list
    // (and orphan this session's results) — the checkpoint stays with the record it belongs to.
    await storeEntries(store, recordId, CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY, normalized, restoreBackgroundArtifacts, known, ({ taskId }, record) => { const task = taskOf?.(taskId); return task === undefined || !isOfErasedChat(task, record); });
  } catch {
    // Background artifact durability is best-effort; the in-session task result remains available.
  }
}

export function restoreBackgroundTaskRecords(
  record: DurableRunRecord,
  options: { readonly preserveRunning?: boolean } = {},
): ChatSessionBackgroundTaskRecord[] {
  const raw = backgroundArrayField(backgroundObjectField(record, "metadata"), CHAT_BACKGROUND_TASKS_METADATA_KEY);
  if (!Array.isArray(raw)) {
    return [];
  }
  const records: ChatSessionBackgroundTaskRecord[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const task = parseBackgroundTaskRecord(entry);
    if (task === undefined || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    // A persisted "running" lane belonged to a previous process. There is no live promise after
    // restart, so surface it as explicitly resumable instead of pretending it is still executing.
    // The background runtime preserves this distinction briefly to reconcile a separate settled
    // artifact checkpoint; it then converts any unproven running record to stale itself.
    records.push(task.status === "running" && !options.preserveRunning ? { ...task, status: "stale" } : task);
  }
  return records;
}

export async function persistBackgroundTaskRecords(
  store: DurableRunStore,
  recordId: string,
  records: readonly ChatSessionBackgroundTaskRecord[],
  known?: KnownEntries
): Promise<void> {
  const normalized = normalizeBackgroundTaskRecords(records);
  try {
    // NOT alias-redirected — a session-scoped lane-list snapshot stays with the record it was
    // restored from (see persistBackgroundArtifacts): a post-`/resume` checkpoint must not erase
    // the switched-to session's own persisted lanes.
    await storeEntries(store, recordId, CHAT_BACKGROUND_TASKS_METADATA_KEY, normalized, restoreAsSaved, known, (task, record) => !isOfErasedChat(task, record));
  } catch {
    // Background task durability is best-effort; the live task list remains available in-session.
  }
}

export function restoreTaskTreeReceipts(record: DurableRunRecord): ChatTaskTreeReceiptRecord[] {
  const raw = record.metadata?.[CHAT_TASK_TREE_RECEIPTS_METADATA_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }
  return normalizeTaskTreeReceiptRecords(raw);
}

export async function persistTaskTreeReceipts(
  store: DurableRunStore,
  recordId: string,
  receipts: readonly unknown[]
): Promise<void> {
  const normalized = normalizeTaskTreeReceiptRecords(receipts);
  await serializeTaskTreeReceiptWrite(store, recordId, async () => {
    await storeFields(store, recordId, { [CHAT_TASK_TREE_RECEIPTS_METADATA_KEY]: normalized as unknown as JsonValue });
  }).catch(() => undefined);
}

/**
 * Persist a receipt to the immutable session/run that produced it. This intentionally never follows
 * the live-session alias: a late tool result after `/resume` belongs to its source record, not the
 * newly active session. The per-record queue read-merges first, preventing concurrent callback and
 * settlement writes from dropping one another.
 */
export async function persistTaskTreeReceiptsForOrigin(
  store: DurableRunStore,
  origin: ChatTaskTreeReceiptOrigin,
  receipts: readonly unknown[]
): Promise<TaskTreeReceiptPersistStatus> {
  const normalized = normalizeTaskTreeReceiptRecords(receipts)
    .filter((receipt) => receipt.origin === undefined || sameTaskTreeReceiptOrigin(receipt.origin, origin));
  if (normalized.length === 0) {
    return "rejected";
  }
  try {
    return await serializeTaskTreeReceiptWrite(store, origin.durableRunRecordId, async () => {
      const record = await store.get(savedUnder(origin.durableRunRecordId));
      if (record === undefined || metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== origin.sessionId) {
        return "stale-origin";
      }
      const existing = restoreTaskTreeReceipts(record);
      const merged = normalizeTaskTreeReceiptRecords([...existing, ...normalized]);
      await storeFields(store, origin.durableRunRecordId, { [CHAT_TASK_TREE_RECEIPTS_METADATA_KEY]: merged as unknown as JsonValue });
      return "stored";
    });
  } catch {
    return "rejected";
  }
}

function sameTaskTreeReceiptOrigin(
  left: ChatTaskTreeReceiptOrigin,
  right: ChatTaskTreeReceiptOrigin
): boolean {
  return left.sessionId === right.sessionId &&
    left.durableRunRecordId === right.durableRunRecordId &&
    left.controllerRunId === right.controllerRunId;
}

function serializeTaskTreeReceiptWrite<T>(
  store: DurableRunStore,
  recordId: string,
  write: () => Promise<T>
): Promise<T> {
  const byRecord = taskTreeReceiptWritesByStore.get(store) ?? new Map<string, Promise<unknown>>();
  taskTreeReceiptWritesByStore.set(store, byRecord);
  const previous = byRecord.get(recordId);
  const operation = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined))
    .then(write);
  byRecord.set(recordId, operation);
  void operation.finally(() => {
    if (byRecord.get(recordId) === operation) {
      byRecord.delete(recordId);
    }
  });
  return operation;
}

export function restoreSessionGoalState(record: DurableRunRecord): PersistedSessionGoalState | undefined {
  return parseSessionGoalState(record.metadata?.[CHAT_GOAL_CHECKPOINT_METADATA_KEY]);
}

export async function persistSessionGoalState(
  store: DurableRunStore,
  recordId: string,
  state: PersistedSessionGoalState | undefined,
): Promise<void> {
  let byRecord = sessionGoalStateWrites.get(store);
  if (byRecord === undefined) {
    byRecord = new Map();
    sessionGoalStateWrites.set(store, byRecord);
  }
  const previous = byRecord.get(recordId) ?? Promise.resolve();
  const next = previous
    .then(async () => {
      await storeFields(store, recordId, {
        [CHAT_GOAL_CHECKPOINT_METADATA_KEY]: serializeSessionGoalState(state),
      });
    })
    .catch(() => undefined);
  byRecord.set(recordId, next);
  await next;
}

export function restoreTuiTurnQueue(record: DurableRunRecord): unknown {
  return record.metadata?.[CHAT_TUI_TURN_QUEUE_METADATA_KEY];
}

export async function persistTuiTurnQueue(
  store: DurableRunStore,
  recordId: string,
  queue: unknown
): Promise<void> {
  let byRecord = tuiTurnQueueWrites.get(store);
  if (byRecord === undefined) {
    byRecord = new Map();
    tuiTurnQueueWrites.set(store, byRecord);
  }
  const previous = byRecord.get(recordId) ?? Promise.resolve();
  const next = previous.then(async () => {
    await storeFields(store, recordId, { [CHAT_TUI_TURN_QUEUE_METADATA_KEY]: queue as import("@omega/core").JsonValue });
  }).catch(() => undefined);
  byRecord.set(recordId, next);
  await next;
}

export function restoreWorkflowReceipt(record: DurableRunRecord): ChatWorkflowTurnReceipt | undefined {
  return parseWorkflowReceipt(record.metadata?.[CHAT_WORKFLOW_RECEIPT_METADATA_KEY]);
}

function serializeWorkflowReceiptWrite<T>(
  store: DurableRunStore,
  recordId: string,
  write: () => Promise<T>,
): Promise<T> {
  const byRecord = workflowReceiptWritesByStore.get(store) ?? new Map<string, Promise<unknown>>();
  workflowReceiptWritesByStore.set(store, byRecord);
  const previous = byRecord.get(recordId);
  const operation = (previous === undefined ? Promise.resolve() : previous.catch(() => undefined))
    .then(write);
  byRecord.set(recordId, operation);
  void operation.then(
    () => { if (byRecord.get(recordId) === operation) byRecord.delete(recordId); },
    () => { if (byRecord.get(recordId) === operation) byRecord.delete(recordId); },
  );
  return operation;
}

export async function persistWorkflowReceipt(
  store: DurableRunStore,
  recordId: string,
  receipt: ChatWorkflowTurnReceipt | undefined,
  options: {
    readonly failClosed?: boolean;
    /** Runtime-owned generation guard, evaluated inside the per-record write queue. */
    readonly isCurrent?: () => boolean;
  } = {},
): Promise<void> {
  const normalized = receipt !== undefined ? parseWorkflowReceipt(receipt) : undefined;
  if (options.failClosed === true && receipt !== undefined && normalized === undefined) {
    throw new Error("Final workflow receipt could not be persisted: receipt is invalid.");
  }
  try {
    // NOT alias-redirected — same session-scoped-snapshot rule as the background lane persists:
    // a receipt settling after a `/resume` switch must not overwrite the switched-to session's
    // own persisted workflow receipt.
    await serializeWorkflowReceiptWrite(store, recordId, async () => {
      if (options.isCurrent?.() === false) return;
      const metadata: JsonObject = {
        [CHAT_WORKFLOW_RECEIPT_METADATA_KEY]: normalized === undefined
          ? null
          : normalized as unknown as JsonValue
      };
      // Most turns end with the receipt of the turn before: the record holds it already, so the whole chat is not written
      // again for it. A fail-closed receipt authorizes an answer and is always written.
      if (options.failClosed !== true && store instanceof ChatSessionStoreV2 && await store.holdsMetadata(savedUnder(recordId), metadata)) return;
      await storeFields(store, recordId, metadata);
    });
  } catch (error) {
    if (options.failClosed === true) {
      throw new Error("Final workflow receipt could not be persisted.", { cause: error });
    }
    // Workflow receipt durability is best-effort; live status already has the current receipt.
  }
}

export function restoreRealtimeAttachment(record: DurableRunRecord): ChatSessionRealtimeAttachment | undefined {
  return parseRealtimeAttachment(record.metadata?.[CHAT_REALTIME_ATTACHMENT_METADATA_KEY]);
}

export async function persistRealtimeAttachment(
  store: DurableRunStore,
  recordId: string,
  attachment: ChatSessionRealtimeAttachment | undefined
): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: {
        [CHAT_REALTIME_ATTACHMENT_METADATA_KEY]: attachment === undefined
          ? null
          : normalizeRealtimeAttachment(attachment) as unknown as JsonValue
      }
    });
  } catch {
    // Realtime attachment metadata is best-effort; the live chat state still changes.
  }
}

export function restorePinnedContexts(record: DurableRunRecord): ChatPinnedContext[] {
  const raw = record.metadata?.[CHAT_PINNED_CONTEXTS_METADATA_KEY];
  if (!Array.isArray(raw)) {
    return [];
  }
  return normalizePinnedContexts(raw);
}

export async function persistPinnedContexts(
  store: DurableRunStore,
  recordId: string,
  pinnedContexts: readonly ChatPinnedContext[]
): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: {
        [CHAT_PINNED_CONTEXTS_METADATA_KEY]: normalizePinnedContexts(pinnedContexts) as unknown as JsonValue
      }
    });
  } catch {
    // Pinned context durability is best-effort; the live session pins remain available in-process.
  }
}

/**
 * Turns as the user sees them: each question asked, with the turns a `/compact` summary records it
 * folded counted in place of the summary row; a controller steering row is not a turn (S7).
 */
export function countTurns(history: readonly Message[]): number {
  const count = countTranscriptTurns(history);
  return count.live + count.summarized;
}

/** The operator-set title persisted on a session record, if any (trimmed, bounded). */
export function restoreSessionTitle(record: DurableRunRecord): string | undefined {
  return normalizeSessionTitle(metadataString(record.metadata, CHAT_SESSION_TITLE_METADATA_KEY));
}

/**
 * Persist (or clear, with `undefined`) the `/title` value on the session's durable record so it
 * survives a process restart and shows up in `/sessions` + the TUI session picker (QA #9).
 */
export async function persistSessionTitle(
  store: DurableRunStore,
  recordId: string,
  title: string | undefined
): Promise<void> {
  const normalized = normalizeSessionTitle(title);
  try {
    await store.update(resolveLiveChatSessionRecordId(store, recordId), {
      metadata: { [CHAT_SESSION_TITLE_METADATA_KEY]: normalized === undefined ? null : normalized }
    });
  } catch {
    // Title durability is best-effort; the live session keeps its in-memory title either way.
  }
}

function normalizeSessionTitle(title: string | undefined): string | undefined {
  const trimmed = title?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return beginningWithoutSecrets(trimmed, CHAT_SESSION_TITLE_MAX_LENGTH);
}

/**
 * Chat session ids for a project, newest-first — the SAME filter+order `formatSessionList` (and so the
 * `/sessions` display) uses. The 1-based position in this list is what `/resume <n>` resolves, so the
 * picker index and the displayed list stay consistent. Kept as a small standalone helper (not a refactor
 * of formatSessionList) to avoid changing that surface's tested output.
 */
export function orderedChatSessionIds(records: readonly DurableRunRecord[], projectId: string, userId?: string): string[] {
  return records
    .filter((record) => metadataString(record.metadata, "projectId") === projectId &&
      metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined &&
      sessionRecordBelongsToUser(record, userId))
    .slice()
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .map((record) => metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "")
    .filter((id) => id.length > 0);
}

/**
 * The resume line. `restoredTurns` is the turns present as messages; with a `TranscriptTurnCount`,
 * turns a `/compact` fold holds as a summary are named beside them (`2 turns restored, 2 summarized`).
 */
export function renderResumeMarker(sessionId: string, restoredTurns: number | TranscriptTurnCount, durableRunId: string): string {
  const count: TranscriptTurnCount = typeof restoredTurns === "number"
    ? { live: restoredTurns, summarized: 0, summaries: 0, uncountedSummaries: 0 }
    : restoredTurns;
  return (
    `  ↺ resumed session ${sessionId} · ${formatTranscriptTurnCount(count, "restored")} ` +
    `· continuing with full context (durable ${durableRunId}).\n\n`
  );
}

function ephemeralSessionRecord(agent: AgentSpec, sessionId: string, projectId: string, userId?: string): DurableRunRecord {
  const now = new Date().toISOString();
  return {
    id: `chat-ephemeral-${sessionId}`,
    agent,
    input: { input: "", sessionId, workspaceId: projectId },
    status: "running",
    sessionId,
    traceId: `chat-ephemeral-trace-${sessionId}`,
    createdAt: now,
    updatedAt: now,
    checkpoints: [],
    metadata: {
      [CHAT_SESSION_METADATA_KEY]: sessionId,
      [CHAT_TRANSCRIPT_METADATA_KEY]: [],
      chatSessionProtocol: CHAT_SESSION_PROTOCOL,
      projectId,
      ...sessionUserMetadata(userId)
    }
  };
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

export function resolveSessionStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = valueAfter(args, "--session-store");
  if (override !== undefined) {
    return path.resolve(workspaceRoot, override);
  }
  return path.join(resolveChatStateDirectory(workspaceRoot, env), "chat-sessions.json");
}

/**
 * W2-10 adapter — open the durable chat-session store for this workspace: the per-session-record
 * store (v2) rooted beside the legacy single-JSON path `resolveSessionStorePath` reports, migrating
 * that file's records transparently on first load (idempotent; the original is kept). It satisfies
 * the same `DurableRunStore` contract the legacy `FileDurableRunStore` did, and the fix-pass rebind
 * semantics (`/new`/`/clear` rebind, per-record alias redirects) are keyed by the returned INSTANCE
 * in session-switch.ts — so call sites swap `new FileDurableRunStore(resolveSessionStorePath(…))`
 * for this and every persist/restore helper in this module behaves identically.
 */
export function openChatSessionStore(
  args: readonly string[],
  workspaceRoot: string,
  options: { readonly notify?: (line: string) => void } = {},
  env: NodeJS.ProcessEnv = process.env
): DurableRunStore {
  return new ChatSessionStoreV2(resolveSessionStorePath(args, workspaceRoot, env), options);
}

/** The records of one saved session, for a caller that only looks, as {@link peekChatSessions} does. */
export const peekChatSession = (workspaceRoot: string, sessionId: string): Promise<readonly DurableRunRecord[]> =>
  peekRecordsOfChatSession(resolveSessionStorePath([], workspaceRoot), sessionId);

/**
 * The saved sessions of this workspace for callers that only look (tab completion, `--continue`,
 * pickers, exports). Unlike `openChatSessionStore(...).list()` it never creates `.omega/`, takes
 * the store lock or migrates: a folder with no store reads as empty and stays untouched.
 */
export function peekChatSessions(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env, onUnreadable?: () => void
): Promise<DurableRunRecord[]> {
  return peekChatSessionRecords(resolveSessionStorePath(args, workspaceRoot, env), onUnreadable).then((records) => records.map((record) => withLastStep(record, sessionOutputsBeside(resolveSessionStorePath(args, workspaceRoot, env), metadataString(record.metadata, CHAT_SESSION_METADATA_KEY)))));
}

/** Usage reported by a remote session, when the server includes it in a list or detail response. */
export interface ChatSessionUsageSummary {
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly costPriced?: boolean;
}

/** A typed, UI-friendly view of a persisted chat session (for the TUI session picker, SE1). */
export interface ChatSessionSummary {
  readonly id: string;
  readonly turns: number;
  /** Usage from a remote server; absent when that server does not report it. */
  readonly usage?: ChatSessionUsageSummary;
  /**
   * True when the list this row came from carries no turn count (the hosted conversation lists):
   * `turns` is then a 0 placeholder, the picker shows no count, and the row is never taken for an
   * empty launch. Rows from this project's own session store always have a real count.
   */
  readonly turnsUnknown?: boolean;
  readonly createdAt: string;
  readonly current: boolean;
  /** The operator-set `/title`, when one was persisted (QA #9). */
  readonly title?: string;
  /**
   * Last activity (TUI-B04): when the session's durable record was last written — a turn, a
   * `/title`, a checkpoint. The resume picker and `--continue` order by it.
   */
  readonly updatedAt?: string;
  /**
   * The first user message (TUI-B04), so the resume picker can say what a session was about: one
   * line, terminal control sequences removed, at most {@link CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH}
   * characters. Absent when no user turn has text. Never part of the `/sessions --json` rows.
   */
  readonly firstMessage?: string;
  /** What was asked last, in the same form: the row "Last chat" names a chat by it. Never part of the `/sessions --json` rows either. */
  readonly lastMessage?: string;
  /** Omega was closed in the middle of that message. */
  readonly wasCutOff?: true;
}

/** A saved chat of another folder. */
export interface OtherFolderChat extends ChatSessionSummary {
  readonly folder: string;
  /** The folder's name, with a part of its path when another one is called the same. */
  readonly folderName: string;
}

export { CHAT_SESSION_FIRST_MESSAGE_MAX_LENGTH } from "./session-first-message.js";

/**
 * Derive session summaries for this project from durable run records — the same id/turn-count/current
 * logic `formatSessionList` uses, exposed as typed data so the TUI can render a picker. Newest first
 * (by creation; the picker reorders by last activity with `orderResumableSessions`).
 */
export function chatSessionSummaries(
  records: readonly DurableRunRecord[],
  currentProjectId: string,
  currentSessionId: string,
  userId?: string
): ChatSessionSummary[] {
  return records
    .filter((record) => metadataString(record.metadata, "projectId") === currentProjectId &&
      metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) !== undefined &&
      sessionRecordBelongsToUser(record, userId))
    .map((record) => {
      const id = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY) ?? "";
      const turns = countTurns(restoreTranscript(record)); // the resume count: a /compact summary counts its turns
      const title = restoreSessionTitle(record);
      const firstMessage = chatSessionFirstMessage(record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]);
      const lastMessage = chatSessionLastMessage(record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]);
      return {
        id,
        turns,
        createdAt: record.createdAt,
        current: id === currentSessionId,
        ...(title !== undefined ? { title } : {}),
        updatedAt: record.updatedAt,
        ...(firstMessage !== undefined ? { firstMessage } : {}),
        ...(lastMessage !== undefined ? { lastMessage } : {}),
        ...(chatSessionWasCutOff(record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY]) ? { wasCutOff: true as const } : {})
      };
    })
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/**
 * Fast path for the v2 store: only the derived index is read, so opening a session picker does not
 * parse every transcript. Stores without this capability retain the authoritative record path.
 */
export async function listChatSessionSummaries(
  store: DurableRunStore,
  currentProjectId: string,
  currentSessionId: string,
  userId?: string
): Promise<ChatSessionSummary[]> {
  const lookup = store as Partial<ChatSessionIndexLookup>;
  if (typeof lookup.listSessionIndexEntries === "function") {
    try {
      const entries = await lookup.listSessionIndexEntries.call(store), stepsOf = stepsFoldersThere(store);
      return chatSessionSummariesFromIndex(entries.map((entry) => withLastStep(entry, stepsOf(entry.chatSessionId))), currentProjectId, currentSessionId, userId);
    } catch {
      // Fall through to the contract-preserving full record path.
    }
  }
  return chatSessionSummaries(await store.list(), currentProjectId, currentSessionId, userId);
}

export function chatSessionSummariesFromIndex(
  entries: readonly ChatSessionIndexEntry[],
  currentProjectId: string,
  currentSessionId: string,
  userId?: string
): ChatSessionSummary[] {
  return entries
    .filter((entry) => entry.chatSessionId !== undefined && entry.projectId === currentProjectId && sessionUserMatches(Object.hasOwn(entry, "userId") ? entry.userId : undefined, userId))
    .map((entry) => ({
      id: entry.chatSessionId!,
      turns: entry.turns,
      createdAt: entry.createdAt,
      current: entry.chatSessionId === currentSessionId,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      updatedAt: entry.updatedAt,
      ...(entry.firstMessage !== "" ? { firstMessage: entry.firstMessage } : {}),
      ...(typeof entry.lastMessage === "string" && entry.lastMessage !== "" ? { lastMessage: entry.lastMessage } : {}),
      ...(entry.wasCutOff === true ? { wasCutOff: true as const } : {})
    }))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export function formatSessionList(
  records: readonly DurableRunRecord[],
  currentProjectId: string,
  currentSessionId: string,
  json: boolean,
  options: {
    readonly color?: boolean;
    readonly width?: number;
    readonly workflow?: ChatWorkflowCockpitSummary;
    /** Cap the HUMAN list at this many newest sessions (QA #18); `--all` passes undefined. JSON stays full. */
    readonly limit?: number;
    /** The chat's user: only that user's sessions are listed. */
    readonly userId?: string;
  } = {}
): string {
  return formatSessionSummaryList(
    chatSessionSummaries(records, currentProjectId, currentSessionId, options.userId),
    currentProjectId,
    currentSessionId,
    json,
    options
  );
}

export function formatSessionSummaryList(
  rows: readonly ChatSessionSummary[],
  currentProjectId: string,
  currentSessionId: string,
  json: boolean,
  options: {
    readonly color?: boolean;
    readonly width?: number;
    readonly workflow?: ChatWorkflowCockpitSummary;
    readonly limit?: number;
  } = {}
): string {
  if (json) {
    return `${JSON.stringify({
      protocol: "omega-chat-sessions/v0",
      generatedAt: new Date().toISOString(),
      project: currentProjectId,
      currentSessionId,
      picker: {
        title: "Session picker",
        currentSessionId,
        count: rows.length,
        safety: {
          modelTurn: false,
          writes: false,
          readsSecrets: false,
          shell: false
        },
        actions: {
          resume: "/resume <session-id> --json",
          fork: "/fork <new-session-id> --json",
          export: "/export --json",
          handoff: "/handoff --json"
        }
      },
      // The listing's rows keep their documented fields: no last-write time, no message text.
      sessions: rows.map(({ id, turns, createdAt, current, title }) => ({
        id,
        turns,
        createdAt,
        current,
        ...(title !== undefined ? { title } : {})
      })),
      ...(options.workflow !== undefined ? { workflow: options.workflow } : {}),
      next: {
        resume: "omega chat --session <id>",
        slashResume: "/resume <session-id> --json",
        terminalResume: "omega chat --session <id>",
        inspect: "/sessions",
        fork: "/fork <new-session-id> --json",
        export: "/export --json",
        handoff: "/handoff --json"
      }
    })}\n`;
  }
  const s = chatStyle(options.color === true);
  const width = Math.min(options.width ?? 60, 60);
  if (rows.length === 0) {
    return [
      "",
      `  ${sectionRule("sessions", width, s)}`,
      ...(options.workflow !== undefined ? [`  ${s.muted(`workflow ${formatWorkflowCockpitSummary(options.workflow)}`)}`] : []),
      `  ${s.muted("no resumable sessions in this project yet — type a task to start one.")}`,
      ""
    ].join("\n");
  }
  // Newest-first; the 1-based number is exactly what `/resume <n>` resolves. QA #18: only the newest
  // `limit` rows are printed (a 1000+ session project used to dump every row); the hidden rest stays
  // reachable via `/sessions --all`, and the shown numbering still matches `/resume <n>`.
  const shownRows = options.limit !== undefined ? rows.slice(0, Math.max(1, options.limit)) : rows;
  const hiddenCount = rows.length - shownRows.length;
  const idWidth = Math.min(Math.max(...shownRows.map((row) => row.id.length)), 28);
  const numWidth = String(shownRows.length).length;
  const body = shownRows
    .map((row, index) => {
      const num = s.muted(String(index + 1).padStart(numWidth));
      const dot = row.current ? s.success("●") : s.muted("·");
      const id = row.current ? s.accent(row.id.padEnd(idWidth)) : row.id.padEnd(idWidth);
      const turns = s.muted(`${String(row.turns).padStart(3)} turns`);
      const when = s.muted(row.createdAt.slice(0, 10));
      const title = row.title !== undefined ? `  ${s.muted(truncateSessionTitle(row.title))}` : "";
      const cur = row.current ? `  ${s.success("current")}` : "";
      return `   ${num} ${dot} ${id}  ${turns}  ${when}${title}${cur}`;
    })
    .join("\n");
  return [
    "",
    `  ${sectionRule(`sessions · ${rows.length}`, width, s)}`,
    ...(options.workflow !== undefined ? [`  ${s.muted(`workflow ${formatWorkflowCockpitSummary(options.workflow)}`)}`] : []),
    body,
    ...(hiddenCount > 0
      ? [`   ${s.muted(`showing ${shownRows.length} of ${rows.length} — /sessions --all shows the full list`)}`]
      : []),
    "",
    `  ${s.muted("/resume <n>  ·  /fork <name>  ·  /export  ·  /handoff  ·  cross-session search: ask in chat (session_search)")}`,
    ""
  ].join("\n");
}

function truncateSessionTitle(title: string): string {
  return title.length <= 28 ? title : `${title.slice(0, 27)}…`;
}

export interface ChatForkResult {
  readonly ok: boolean;
  readonly sessionId: string;
  readonly durableRunId?: string;
  readonly forkedFrom: string;
  readonly turns: number;
  readonly reason?: string;
}

export async function createForkedSession(
  store: DurableRunStore,
  agent: AgentSpec,
  baseSessionId: string,
  projectId: string,
  history: readonly Message[],
  requestedSessionId: string,
  userId?: string,
  usage?: ChatUsageAccounting
): Promise<ChatForkResult> {
  const sessionId = sanitizeChatSessionId(requestedSessionId)
    ?? createBoundedPrefixedIdentifier(`fork-${sanitizeChatSessionId(baseSessionId) ?? "chat"}`, 80);
  const existing = await findSessionRecord(store, sessionId, projectId, userId);
  if (existing !== undefined) {
    return { ok: false, sessionId, forkedFrom: baseSessionId, turns: countTurns(history), reason: "session_exists" };
  }
  try {
    // The fork keeps the base session's `/title`.
    const baseRecord = await findSessionRecord(store, baseSessionId, projectId, userId).catch(() => undefined);
    const title = baseRecord !== undefined ? restoreSessionTitle(baseRecord) : undefined;
    const record = await store.create({
      agent,
      input: { input: "", sessionId, workspaceId: projectId },
      metadata: {
        [CHAT_SESSION_METADATA_KEY]: sessionId,
        [CHAT_TRANSCRIPT_METADATA_KEY]: transcriptMessages(history) as unknown as JsonValue,
        ...(usage !== undefined ? { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: usage as unknown as JsonValue } : {}),
        chatSessionProtocol: CHAT_SESSION_PROTOCOL,
        projectId,
        // W1-12 lineage: which session this fork came from, when, and at which turn — so
        // `/sessions` can render branch families and receipts can say "from X @ turn N" truthfully.
        forkedFrom: baseSessionId,
        forkedAt: new Date().toISOString(),
        forkedAtTurn: countTurns(history),
        ...(title !== undefined ? { [CHAT_SESSION_TITLE_METADATA_KEY]: title } : {}),
        ...sessionUserMetadata(userId)
      }
    });
    noteChatRead(record);
    return { ok: true, sessionId, durableRunId: record.id, forkedFrom: baseSessionId, turns: countTurns(history) };
  } catch (error) {
    return {
      ok: false,
      sessionId,
      forkedFrom: baseSessionId,
      turns: countTurns(history),
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 120)
    };
  }
}

function sanitizeChatSessionId(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const safe = trimEdgeHyphens(trimmed.replace(/[^a-zA-Z0-9._:-]+/g, "-"));
  return safe.length > 0 ? boundIdentifier(safe, 80) : undefined;
}

export function transcriptMessages(history: readonly Message[], recordId?: string): PersistedTranscriptMessage[] {
  return history
    .filter((message): message is Message & { content: string } => typeof message.content === "string")
    .filter((message) => message.role === "user" || message.role === "assistant" || isTurnHistoryMarker(message))
    .map((message) => {
      const compactedTurns = compactedTurnsOf(message);
      return persistedTranscriptMessage(
        message,
        compactedTurns, recordId);
    });
}

function normalizeBackgroundArtifacts(
  artifacts: readonly ChatSessionBackgroundArtifact[]
): ChatSessionBackgroundArtifact[] {
  const normalized: ChatSessionBackgroundArtifact[] = [];
  const seen = new Set<string>();
  for (const artifact of artifacts) {
    if (seen.has(artifact.id)) {
      continue;
    }
    seen.add(artifact.id);
    const worktree = parseBackgroundWorktree(ownField(artifact, "worktree"));
    const mergeReceipts = parseBackgroundMergeReceipts(backgroundArrayField(artifact, "mergeReceipts"));
    const bestOf = parseBackgroundBestOfMetadata(ownField(artifact, "bestOf"));
    const normalizedArtifact: ChatSessionBackgroundArtifact = {
      id: artifact.id,
      taskId: artifact.taskId,
      agent: artifact.agent,
      scope: artifact.scope,
      task: artifact.task,
      result: artifact.result,
      createdAt: artifact.createdAt,
      carriedTurns: normalizeNonNegativeInt(artifact.carriedTurns)
    };
    const provenance = artifact.provenance !== undefined
      ? normalizeBackgroundArtifactProvenance(artifact.provenance)
      : undefined;
    const origin = artifact.origin !== undefined
      ? sanitizeBackgroundTaskOrigin(artifact.origin)
      : undefined;
    normalized.push({
      ...normalizedArtifact,
      ...(artifact.executionStatus !== undefined ? { executionStatus: artifact.executionStatus } : {}),
      ...(provenance !== undefined ? { provenance } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(mergeReceipts !== undefined ? { mergeReceipts } : {}),
      ...(bestOf !== undefined ? { bestOf } : {}),
      ...(artifact.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(artifact.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: artifact.worktreeUnavailableReason }
        : {})
    });
  }
  return normalized;
}

function parseBackgroundArtifact(value: unknown): ChatSessionBackgroundArtifact | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = stringField(entry, "id");
  const taskId = stringField(entry, "taskId");
  const agent = stringField(entry, "agent");
  const scope = scopeField(entry, "scope");
  const task = stringField(entry, "task");
  const result = stringField(entry, "result");
  const createdAt = stringField(entry, "createdAt");
  const carriedTurns = numberField(entry, "carriedTurns");
  const provenance = parseBackgroundArtifactProvenance(entry.provenance);
  const origin = parseBackgroundTaskOrigin(entry.origin);
  const worktree = parseBackgroundWorktree(ownField(entry, "worktree"));
  const mergeReceipts = parseBackgroundMergeReceipts(backgroundArrayField(entry, "mergeReceipts"));
  const bestOf = parseBackgroundBestOfMetadata(ownField(entry, "bestOf"));
  const worktreeUnavailableReason = stringField(entry, "worktreeUnavailableReason");
  const executionStatus = entry.executionStatus;
  if (
    id === undefined ||
    taskId === undefined ||
    agent === undefined ||
    scope === undefined ||
    task === undefined ||
    result === undefined ||
    createdAt === undefined ||
    (entry.origin !== undefined && origin === undefined) ||
    (executionStatus !== undefined && executionStatus !== "done" && executionStatus !== "failed")
  ) {
    return undefined;
  }
  return {
    id,
    taskId,
    agent,
    scope,
    task,
    result,
    createdAt,
    carriedTurns: carriedTurns === undefined ? 0 : normalizeNonNegativeInt(carriedTurns),
    ...(executionStatus !== undefined ? { executionStatus } : {}),
    ...(provenance !== undefined ? { provenance } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(mergeReceipts !== undefined ? { mergeReceipts } : {}),
    ...(bestOf !== undefined ? { bestOf } : {}),
    ...(booleanField(entry, "artifactOnly") === true ? { artifactOnly: true } : {}),
    ...(worktreeUnavailableReason !== undefined ? { worktreeUnavailableReason } : {})
  };
}

function parseBackgroundBestOfMetadata(value: unknown): BackgroundBestOfMetadata | undefined {
  const entry = objectRecord(value);
  if (entry === undefined) return undefined;
  const groupId = stringField(entry, "groupId");
  const role = entry.role === "group" || entry.role === "attempt" ? entry.role : undefined;
  const tries = numberField(entry, "tries");
  const verifyCommand = stringField(entry, "verifyCommand");
  if (groupId === undefined || role === undefined || tries === undefined || !Number.isSafeInteger(tries) || tries < 1 || tries > 3 || verifyCommand === undefined) {
    return undefined;
  }
  const attempt = numberField(entry, "attempt");
  const rank = numberField(entry, "rank");
  const verificationEntry = objectRecord(entry.verification);
  let verification: BackgroundVerification | undefined;
  if (verificationEntry !== undefined) {
    const command = stringField(verificationEntry, "command");
    const passed = booleanField(verificationEntry, "passed");
    const exitCode = verificationEntry.exitCode === null ? null : numberField(verificationEntry, "exitCode");
    const durationMs = numberField(verificationEntry, "durationMs");
    const output = stringField(verificationEntry, "output");
    if (command === undefined || passed === undefined || exitCode === undefined || durationMs === undefined) return undefined;
    verification = { command, passed, exitCode, durationMs, ...(output !== undefined ? { output } : {}) };
  }
  const rawAttempts = entry.attempts;
  let attempts: readonly BackgroundBestOfAttemptSummary[] | undefined;
  if (rawAttempts !== undefined) {
    if (!Array.isArray(rawAttempts)) return undefined;
    const parsed: BackgroundBestOfAttemptSummary[] = [];
    for (const raw of rawAttempts) {
      const candidate = objectRecord(raw);
      const id = candidate === undefined ? undefined : stringField(candidate, "id");
      const candidateAttempt = candidate === undefined ? undefined : numberField(candidate, "attempt");
      const candidateStatus = candidate === undefined ? undefined : stringField(candidate, "status");
      const status = candidateStatus === "done" || candidateStatus === "failed" || candidateStatus === "cancelled" ? candidateStatus : undefined;
      const candidatePassed = candidate === undefined ? undefined : booleanField(candidate, "passed");
      const diffSize = candidate?.diffSize === null ? null : candidate === undefined ? undefined : numberField(candidate, "diffSize");
      if (id === undefined || candidateAttempt === undefined || status === undefined || candidatePassed === undefined || diffSize === undefined) return undefined;
      parsed.push({ id, attempt: candidateAttempt, status, passed: candidatePassed, diffSize });
    }
    attempts = parsed;
  }
  const winnerId = stringField(entry, "winnerId");
  const winner = booleanField(entry, "winner");
  const hidden = booleanField(entry, "hidden");
  return {
    groupId,
    role,
    tries,
    verifyCommand,
    ...(attempt !== undefined ? { attempt } : {}),
    ...(verification !== undefined ? { verification } : {}),
    ...(winnerId !== undefined ? { winnerId } : {}),
    ...(rank !== undefined ? { rank } : {}),
    ...(winner !== undefined ? { winner } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    ...(attempts !== undefined ? { attempts } : {})
  };
}

function normalizeBackgroundArtifactProvenance(
  provenance: ChatSessionBackgroundArtifactProvenance
): ChatSessionBackgroundArtifactProvenance | undefined {
  return parseBackgroundArtifactProvenance(provenance);
}

function parseBackgroundArtifactProvenance(value: unknown): ChatSessionBackgroundArtifactProvenance | undefined {
  const entry = objectRecord(value);
  if (entry === undefined) {
    return undefined;
  }
  const session = objectRecord(entry.session);
  const producer = objectRecord(entry.producer);
  const run = objectRecord(entry.run);
  const execution = objectRecord(entry.execution);
  if (
    entry.protocol !== CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL ||
    entry.source !== "background-lane" ||
    session === undefined ||
    producer === undefined ||
    run === undefined ||
    execution === undefined
  ) {
    return undefined;
  }
  const sessionId = stringField(session, "id");
  const projectId = stringField(session, "projectId");
  const durableRunRecordId = stringField(session, "durableRunRecordId");
  const parentAgentId = producer.parentAgentId === "omega-chat" ? "omega-chat" : undefined;
  const agentId = stringField(producer, "agentId");
  const model = stringField(producer, "model");
  const providerId = stringField(producer, "providerId");
  const runId = stringField(run, "id");
  const traceId = stringField(run, "traceId");
  const mode = executionModeField(execution, "mode");
  const resumed = booleanField(execution, "resumed");
  if (
    sessionId === undefined ||
    projectId === undefined ||
    durableRunRecordId === undefined ||
    parentAgentId === undefined ||
    agentId === undefined ||
    model === undefined ||
    providerId === undefined ||
    runId === undefined ||
    traceId === undefined ||
    mode === undefined ||
    resumed === undefined
  ) {
    return undefined;
  }
  return {
    protocol: CHAT_BACKGROUND_ARTIFACT_PROVENANCE_PROTOCOL,
    source: "background-lane",
    session: { id: sessionId, projectId, durableRunRecordId },
    producer: { parentAgentId, agentId, model, providerId },
    run: { id: runId, traceId },
    execution: { mode, resumed }
  };
}

function normalizeBackgroundTaskRecords(
  records: readonly ChatSessionBackgroundTaskRecord[]
): ChatSessionBackgroundTaskRecord[] {
  const normalized: ChatSessionBackgroundTaskRecord[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.id)) {
      continue;
    }
    seen.add(record.id);
    const origin = record.origin !== undefined
      ? sanitizeBackgroundTaskOrigin(record.origin)
      : undefined;
    const executionReceipt = parseBackgroundExecutionReceipt(record.executionReceipt);
    const worktree = parseBackgroundWorktree(ownField(record, "worktree"));
    const recoveryPatch = parseBackgroundRecoveryPatch(ownField(record, "recoveryPatch"));
    const baseBehind = parseBackgroundBaseBehind(ownField(record, "baseBehind"));
    const transcript = parseLaneTranscript(ownField(record, "transcript"));
    const workflowRun = parseBackgroundWorkflowRunRef(ownField(record, "workflowRun"));
    const scriptLane = parseBackgroundScriptLaneRef(ownField(record, "scriptLane"));
    const bestOf = parseBackgroundBestOfMetadata(ownField(record, "bestOf"));
    const briefQuestion = ownField(record, "briefQuestion");
    normalized.push({
      id: record.id,
      target: record.target,
      task: record.task,
      status: record.status,
      startedAt: record.startedAt,
      carriedTurns: normalizeNonNegativeInt(record.carriedTurns),
      ...(ownField(record, "ranAt") !== undefined ? { ranAt: record.ranAt } : {}), ...(ownField(record, "chat") !== undefined ? { chat: record.chat } : {}), ...(ownField(record, "continued") === true ? { continued: true } : {}), ...(ownField(record, "chatDeleted") === true ? { chatDeleted: true } : {}), ...(ownField(record, "window") !== undefined ? { window: record.window } : {}), ...(ownField(record, "left") === true ? { left: true } : {}),
      ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
      ...(record.result !== undefined ? { result: record.result } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
      ...endReasonField(record), ...pendingSteersField(record),
      ...(executionReceipt !== undefined ? { executionReceipt } : {}),
      ...(record.artifactId !== undefined ? { artifactId: record.artifactId } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(worktree !== undefined ? { worktree } : {}),
      ...(recoveryPatch !== undefined ? { recoveryPatch } : {}),
      ...(baseBehind !== undefined ? { baseBehind } : {}),
      ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(record.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
        : {}),
      ...(transcript !== undefined ? { transcript } : {}),
      ...(briefQuestion !== undefined ? { briefQuestion } : {}),
      ...(workflowRun !== undefined ? { workflowRun } : {}),
      ...(scriptLane !== undefined ? { scriptLane } : {}),
      ...(bestOf !== undefined ? { bestOf } : {})
    });
  }
  return normalized;
}

function parseBackgroundTaskRecord(value: unknown): ChatSessionBackgroundTaskRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = stringField(entry, "id");
  const target = stringField(entry, "target");
  const task = stringField(entry, "task");
  const status = taskStatusField(entry, "status");
  const startedAt = stringField(entry, "startedAt");
  const carriedTurns = numberField(entry, "carriedTurns");
  const completedAt = stringField(entry, "completedAt");
  const result = stringField(entry, "result");
  const error = stringField(entry, "error");
  const executionReceipt = parseBackgroundExecutionReceipt(entry.executionReceipt);
  const artifactId = stringField(entry, "artifactId");
  const origin = parseBackgroundTaskOrigin(entry.origin);
  const invalidOrigin = entry.origin !== undefined && origin === undefined;
  const worktree = parseBackgroundWorktree(ownField(entry, "worktree"));
  const recoveryPatch = parseBackgroundRecoveryPatch(ownField(entry, "recoveryPatch"));
  const baseBehind = parseBackgroundBaseBehind(ownField(entry, "baseBehind"));
  const worktreeUnavailableReason = stringField(entry, "worktreeUnavailableReason");
  const transcript = parseLaneTranscript(ownField(entry, "transcript"));
  const workflowRun = parseBackgroundWorkflowRunRef(ownField(entry, "workflowRun"));
  const scriptLane = parseBackgroundScriptLaneRef(ownField(entry, "scriptLane"));
  const bestOf = parseBackgroundBestOfMetadata(ownField(entry, "bestOf"));
  const briefQuestion = ownField(entry, "briefQuestion");
  const ranAt = stringField(entry, "ranAt"), chat = stringField(entry, "chat"), window = readProcessName(ownField(entry, "window"));
  if (
    id === undefined ||
    target === undefined ||
    task === undefined ||
    status === undefined ||
    startedAt === undefined
  ) {
    return undefined;
  }
  return {
    id,
    target,
    task,
    status: invalidOrigin && status === "running" ? "stale" : status,
    startedAt,
    carriedTurns: carriedTurns === undefined ? 0 : normalizeNonNegativeInt(carriedTurns),
    ...(ranAt !== undefined ? { ranAt } : {}), ...(chat !== undefined ? { chat } : {}), ...(ownField(entry, "continued") === true ? { continued: true } : {}), ...(ownField(entry, "chatDeleted") === true ? { chatDeleted: true } : {}), ...(window !== undefined ? { window } : {}), ...(ownField(entry, "left") === true ? { left: true } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(result !== undefined ? { result } : {}),
    ...(error !== undefined ? { error } : invalidOrigin
      ? { error: "Persisted task origin is invalid; completion and retry cannot be verified." } : {}),
    ...endReasonField(entry), ...pendingSteersField(entry),
    ...(executionReceipt !== undefined ? { executionReceipt } : {}),
    ...(artifactId !== undefined ? { artifactId } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
    ...(recoveryPatch !== undefined ? { recoveryPatch } : {}),
    ...(baseBehind !== undefined ? { baseBehind } : {}),
    ...(booleanField(entry, "artifactOnly") === true ? { artifactOnly: true } : {}),
    ...(worktreeUnavailableReason !== undefined ? { worktreeUnavailableReason } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
    ...(typeof briefQuestion === "string" ? { briefQuestion } : {}),
    ...(workflowRun !== undefined ? { workflowRun } : {}),
    ...(scriptLane !== undefined ? { scriptLane } : {}),
    ...(bestOf !== undefined ? { bestOf } : {})
  };
}

const endReasonField = (record: object): Pick<ChatSessionBackgroundTaskRecord, "endReason"> => {
  const endReason = childEndReasonOf(ownField(record as { readonly endReason?: unknown }, "endReason"));
  return endReason === undefined ? {} : { endReason };
};

/** More never wait for one lane, and a message is no longer than one that a person can type. */
const MAX_PENDING_STEERS = 32, MAX_PENDING_STEER_CHARS = 32_000;

/** One whose sender is not known is left out: it would be given to the lane as the word of somebody. */
const pendingSteersField = (record: object): { readonly pendingSteers?: readonly ChatSessionPendingSteer[] } => {
  const saved = ownField(record as { readonly pendingSteers?: unknown }, "pendingSteers");
  const steers = (Array.isArray(saved) ? saved as readonly unknown[] : []).slice(0, MAX_PENDING_STEERS).flatMap((one): ChatSessionPendingSteer[] => {
    if (one === null || typeof one !== "object") return [];
    const { text, source } = { text: ownField(one as { readonly text?: unknown }, "text"), source: ownField(one as { readonly source?: unknown }, "source") };
    if (typeof text !== "string" || text === "" || (source !== "operator" && source !== "chat-agent")) return [];
    return [{ text: text.slice(0, MAX_PENDING_STEER_CHARS), source }];
  });
  return steers.length === 0 ? {} : { pendingSteers: steers };
};

function parseWorkflowReceipt(value: unknown): ChatWorkflowTurnReceipt | undefined {
  const entry = objectRecord(value);
  if (entry === undefined || entry.protocol !== CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL) {
    return undefined;
  }
  const routeMode = stringField(entry, "routeMode");
  const source = stringField(entry, "source");
  const classifier = objectRecord(entry.classifier);
  const execution = objectRecord(entry.execution);
  const taskTree = objectRecord(execution?.taskTree);
  if (
    routeMode === undefined ||
    source === undefined ||
    classifier === undefined ||
    execution === undefined ||
    taskTree === undefined ||
    booleanField(execution, "modelTurn") !== true ||
    typeof classifier.route !== "string" ||
    typeof classifier.reason !== "string" ||
    typeof classifier.signalCount !== "number" ||
    !Array.isArray(classifier.signals) ||
    typeof taskTree.expected !== "boolean" ||
    typeof taskTree.toolCalled !== "boolean"
  ) {
    return undefined;
  }
  return entry as unknown as ChatWorkflowTurnReceipt;
}

function normalizeRealtimeAttachment(attachment: ChatSessionRealtimeAttachment): ChatSessionRealtimeAttachment {
  return {
    sessionId: attachment.sessionId,
    serverUrl: attachment.serverUrl.replace(/\/+$/, ""),
    attachedAt: attachment.attachedAt,
    source: "operator",
    ...(attachment.serverApiKeyEnv !== undefined ? { serverApiKeyEnv: attachment.serverApiKeyEnv } : {})
  };
}

function parseRealtimeAttachment(value: unknown): ChatSessionRealtimeAttachment | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const sessionId = stringField(entry, "sessionId");
  const serverUrl = stringField(entry, "serverUrl");
  const attachedAt = stringField(entry, "attachedAt");
  const source = entry.source === "operator" ? "operator" : undefined;
  const serverApiKeyEnv = stringField(entry, "serverApiKeyEnv");
  if (sessionId === undefined || serverUrl === undefined || attachedAt === undefined || source === undefined) {
    return undefined;
  }
  return {
    sessionId,
    serverUrl: serverUrl.replace(/\/+$/, ""),
    attachedAt,
    source,
    ...(serverApiKeyEnv !== undefined ? { serverApiKeyEnv } : {})
  };
}

function parseBackgroundRecoveryPatch(value: unknown): ChatBackgroundRecoveryPatch | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const patchPath = backgroundStringField(entry, "path");
  const createdAt = backgroundStringField(entry, "createdAt");
  const files = ownField(entry, "files");
  const bytes = ownField(entry, "bytes");
  if (patchPath === undefined || createdAt === undefined || typeof files !== "number" || !Number.isSafeInteger(files) || files < 0 ||
    typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
    return undefined;
  }
  return { path: patchPath, createdAt, files, bytes };
}

function parseBackgroundBaseBehind(value: unknown): ChatSessionBackgroundBaseBehind | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const mergedLaneId = backgroundStringField(entry, "mergedLaneId");
  const branch = backgroundStringField(entry, "branch");
  const commit = backgroundStringField(entry, "commit");
  const paths = backgroundStringArrayField(entry, "paths");
  const overlaps = booleanField(entry, "overlaps");
  if (mergedLaneId === undefined || branch === undefined || commit === undefined || paths === undefined || overlaps === undefined) return undefined;
  return { mergedLaneId, branch, commit, paths, overlaps };
}

function parseBackgroundWorktree(value: unknown): ChatSessionBackgroundWorktree | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const worktreePath = backgroundStringField(entry, "path");
  const branch = backgroundStringField(entry, "branch");
  const baseRef = backgroundStringField(entry, "baseRef");
  const createdAt = backgroundStringField(entry, "createdAt");
  if (worktreePath === undefined || branch === undefined || baseRef === undefined || createdAt === undefined) {
    return undefined;
  }
  const status = backgroundStringField(entry, "status");
  const diffStat = backgroundStringField(entry, "diffStat");
  const diffSummary = backgroundStringField(entry, "diffSummary");
  const commit = backgroundStringField(entry, "commit");
  const changedPaths = backgroundStringArrayField(entry, "changedPaths");
  const baseFrom = backgroundStringField(entry, "baseFrom");
  return {
    path: worktreePath,
    branch,
    baseRef,
    createdAt,
    ...(status !== undefined ? { status } : {}),
    ...(diffStat !== undefined ? { diffStat } : {}),
    ...(diffSummary !== undefined ? { diffSummary } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(changedPaths !== undefined ? { changedPaths } : {}),
    ...(baseFrom !== undefined ? { baseFrom } : {})
  };
}

function parseBackgroundMergeReceipts(value: unknown): ChatSessionBackgroundMergeReceipt[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const receipts: ChatSessionBackgroundMergeReceipt[] = [];
  for (const item of value) {
    const receipt = parseBackgroundMergeReceipt(item);
    if (receipt !== undefined) {
      receipts.push(receipt);
    }
  }
  return receipts;
}

function parseBackgroundMergeReceipt(value: unknown): ChatSessionBackgroundMergeReceipt | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const id = backgroundStringField(entry, "id");
  const artifactId = backgroundStringField(entry, "artifactId");
  const taskId = backgroundStringField(entry, "taskId");
  const mergedAt = backgroundStringField(entry, "mergedAt");
  const turn = ownField(entry, "turn");
  const status = ownField(entry, "status");
  const edits = parseBackgroundMergeEdits(backgroundArrayField(entry, "edits")), pending = (backgroundArrayField(entry, "pending") ?? []).filter((file): file is string => typeof file === "string");
  if (id === undefined || artifactId === undefined || taskId === undefined || mergedAt === undefined ||
    typeof turn !== "number" || !Number.isFinite(turn) || (status !== "applied" && status !== "no_changes")) {
    return undefined;
  }
  return {
    id,
    artifactId,
    taskId,
    mergedAt,
    turn: normalizeNonNegativeInt(turn),
    status,
    edits, ...(pending.length > 0 ? { pending } : {})
  };
}

function parseBackgroundMergeEdits(value: unknown): ChatSessionBackgroundMergeEdit[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const edits: ChatSessionBackgroundMergeEdit[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const entry = item as Record<string, unknown>;
    const editPath = backgroundStringField(entry, "path");
    const action = ownField(entry, "action");
    const removedLines = ownField(entry, "removedLines");
    const addedLines = ownField(entry, "addedLines");
    if (editPath === undefined || (action !== "created" && action !== "modified") ||
      typeof removedLines !== "number" || !Number.isFinite(removedLines) ||
      typeof addedLines !== "number" || !Number.isFinite(addedLines)) {
      continue;
    }
    edits.push({
      path: editPath,
      action,
      removedLines: normalizeNonNegativeInt(removedLines),
      addedLines: normalizeNonNegativeInt(addedLines)
    });
  }
  return edits;
}

function normalizeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function backgroundStringField(entry: object, key: string): string | undefined {
  const value = ownField(entry, key);
  return typeof value === "string" ? value : undefined;
}

function backgroundStringArrayField(entry: object, key: string): readonly string[] | undefined {
  const value = ownField(entry, key);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value as string[];
}

function stringField(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(entry: Record<string, unknown>, key: string): number | undefined {
  const value = entry[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(entry: Record<string, unknown>, key: string): boolean | undefined {
  const value = entry[key];
  return typeof value === "boolean" ? value : undefined;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function scopeField(entry: Record<string, unknown>, key: string): "read-only" | "all" | undefined {
  const value = entry[key];
  return value === "read-only" || value === "all" ? value : undefined;
}

function executionModeField(entry: Record<string, unknown>, key: string): "artifact-only" | "isolated-worktree" | undefined {
  const value = entry[key];
  return value === "artifact-only" || value === "isolated-worktree" ? value : undefined;
}

function taskStatusField(entry: Record<string, unknown>, key: string): "running" | "done" | "failed" | "stale" | "cancelled" | undefined {
  const value = entry[key];
  return value === "running" || value === "done" || value === "failed" || value === "stale" || value === "cancelled" ? value : undefined;
}

function normalizePinnedContexts(raw: readonly unknown[]): ChatPinnedContext[] {
  const pins: ChatPinnedContext[] = [];
  for (const entry of raw) {
    const pin = parsePinnedContext(entry);
    if (pin === undefined) {
      continue;
    }
    const existingIndex = pins.findIndex((item) => item.path === pin.path);
    if (existingIndex >= 0) {
      pins.splice(existingIndex, 1, pin);
    } else {
      pins.push(pin);
    }
  }
  return pins;
}

function parsePinnedContext(entry: unknown): ChatPinnedContext | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const obj = entry as Record<string, unknown>;
  const pathValue = obj.path;
  const modeValue = obj.mode;
  const addedAtValue = obj.addedAt;
  if (typeof pathValue !== "string" || pathValue.trim().length === 0 || pathValue.includes("\0")) {
    return undefined;
  }
  if (modeValue !== "editable" && modeValue !== "read-only") {
    return undefined;
  }
  if (typeof addedAtValue !== "string" || addedAtValue.trim().length === 0) {
    return undefined;
  }
  return {
    path: pathValue,
    mode: modeValue,
    addedAt: addedAtValue
  };
}

export function formatForkReceipt(
  result: ChatForkResult,
  json: boolean,
  options: { readonly workflow?: ChatWorkflowCockpitSummary; readonly switched?: boolean; readonly name?: string } = {}
): string {
  const receipt = {
    ...result,
    // W1-12: `switched: true` is claimed ONLY when the caller actually rebound the live session.
    ...(options.switched === true ? { switched: true } : {}),
    ...(options.workflow !== undefined ? { workflow: options.workflow } : {})
  };
  if (json) {
    return `${JSON.stringify({ fork: receipt })}\n`;
  } const goOn = goOnCommand({ session: result.sessionId });
  if (!result.ok) {
    return [
      "",
      `  Could not fork to ${result.sessionId}: ${result.reason ?? "unknown error"}.`,
      ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
      ""
    ].join("\n");
  }
  if (options.switched === true) {
    return [
      "",
      `  This chat goes on here ${options.name === undefined ? "as one of its own" : `as "${options.name}"`}, with the ${result.turns === 1 ? "message" : `${result.turns} messages`} so far. The other one stays as it is.`,
      ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
      `  /resume lists both. From a terminal: ${goOn.command}${onNextLine(goOn.note, "  ")}`,
      ""
    ].join("\n");
  }
  return [
    "",
    `  Forked ${result.turns} turn(s) from ${result.forkedFrom} into ${result.sessionId}.`,
    ...(options.workflow !== undefined ? [`  Workflow: ${formatWorkflowCockpitSummary(options.workflow)}`] : []),
    `  Resume with: ${goOn.command}${onNextLine(goOn.note, "  ")}`,
    ""
  ].join("\n");
}

export async function updateSessionMetadata(store: DurableRunStore, recordId: string, metadata: JsonObject, /** Of this record and no other: see `deleteTranscript`. */ isAnother = false): Promise<void> {
  try {
    const id = isAnother ? recordId : resolveLiveChatSessionRecordId(store, recordId);
    transcriptSaves(store, id).deletedAt = deletedAtOf(await store.update(id, { metadata })); // this window's own /delete is no news to it
  } catch {
    // Best-effort metadata: the live session state has already changed.
  }
}

export type ChatSessionLoadResult =
  | {
      readonly ok: true;
      readonly history: readonly Message[];
      /** The durable record backing the loaded session — the rebind target for a real `/resume` switch (W1-12). */
      readonly recordId: string;
      /** Durable task-tree receipts carried by the loaded session, so resume keeps parked work continuable. */
      readonly taskTreeReceipts: readonly ChatTaskTreeReceiptRecord[];
      /** The loaded session's persisted `/title`, if any — restored on `/resume` (QA #9). */
      readonly title?: string;
      /** Additive cumulative token/cost accounting; malformed or absent metadata is ignored. */
      readonly usage?: ChatUsageAccounting;
      /** The provider and model that last answered in it. */
      readonly route?: SavedSessionRoute;
      /** Held TUI follow-ups, restored as a visible queue. */
      readonly tuiTurnQueue?: unknown;
      /** Persisted session goal, rules/side notes, and goal-loop checkpoint. */
      readonly goalState?: PersistedSessionGoalState;
      /** What a chat says when some of the session's messages cannot be read. */ readonly unreadNote?: string;
    }
  | { readonly ok: false };

export async function loadSessionTranscript(
  store: DurableRunStore,
  sessionId: string,
  projectId?: string,
  userId?: string
): Promise<ChatSessionLoadResult> {
  const boundProjectId = projectId === undefined ? await boundSessionProjectId(store) : undefined;
  if (boundProjectId === null) {
    return { ok: false };
  }
  const selectedProjectId = projectId ?? boundProjectId;
  const record = await findSessionRecord(store, sessionId, selectedProjectId, userId);
  if (record === undefined) {
    return { ok: false };
  }
  noteChatRead(record);
  const title = restoreSessionTitle(record);
  const usage = restoreChatUsageAccounting(record), unreadNote = unreadMessagesNote(record), route = savedSessionRoute(record), goalState = restoreSessionGoalState(record);
  const loaded: ChatSessionLoadResult = {
    ok: true,
    history: restoreModelHistory(record),
    recordId: record.id,
    taskTreeReceipts: restoreTaskTreeReceipts(record),
    tuiTurnQueue: restoreTuiTurnQueue(record), ...(unreadNote !== undefined ? { unreadNote } : {}),
    ...(title !== undefined ? { title } : {}), ...(route !== undefined ? { route } : {}), ...(goalState !== undefined ? { goalState } : {}),
    ...(usage !== undefined ? { usage } : {})
  };
  loadedRecords.set(loaded, record);
  return loaded;
}

const loadedRecords = new WeakMap<ChatSessionLoadResult, DurableRunRecord>();

/** `turnsRemovedNote` of a loaded session. */
export function loadedTurnsRemovedNote(loaded: ChatSessionLoadResult): string | undefined {
  const record = loadedRecords.get(loaded);
  return record === undefined ? undefined : turnsRemovedNote(record);
}

/**
 * `adoptSavedTranscript` for a loaded session: the record exactly as it was read, not as another window left it since. Returns
 * the messages that the chat goes on with.
 */
export function adoptLoadedTranscript(store: DurableRunStore, loaded: ChatSessionLoadResult): readonly Message[] {
  const record = loadedRecords.get(loaded);
  if (!loaded.ok) return [];
  if (record === undefined) return loaded.history;
  adoptSavedTranscript(store, record, loaded.history);
  return withKeptSteps(store, record, loaded.history);
}

async function boundSessionProjectId(store: DurableRunStore): Promise<string | null | undefined> {
  const live = liveChatSessionRef(store);
  if (live === undefined) {
    return undefined;
  }
  try {
    const record = await store.get(live.recordId);
    return (record === undefined ? projectWithoutRecord(live.recordId) : sessionRecordProjectId(record)) ?? null;
  } catch {
    return null;
  }
}

function sessionRecordBelongsToProject(record: DurableRunRecord, projectId: string): boolean {
  const projectIds = sessionRecordProjectIds(record);
  return projectIds.length > 0 && projectIds.every((candidate) => candidate === projectId);
}

function sessionRecordProjectId(record: DurableRunRecord): string | undefined {
  const projectIds = sessionRecordProjectIds(record);
  return projectIds.length === 1 ? projectIds[0] : undefined;
}

function sessionRecordProjectIds(record: DurableRunRecord): string[] {
  const metadataProjectId = metadataString(record.metadata, "projectId");
  const inputProjectId = record.input.workspaceId;
  return [...new Set([metadataProjectId, inputProjectId].filter((value): value is string => value !== undefined))];
}

function distinctSessionProjectKeys(records: readonly DurableRunRecord[]): Set<string> {
  return new Set(records.map((record) => {
    const projectIds = sessionRecordProjectIds(record);
    return projectIds.length === 0 ? "none:" : `ids:${projectIds.slice().sort().join("\u0000")}`;
  }));
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

// At the end so that no cited line above moves. A chat summary is model-written. One an older release stored without the
// fence (the anti-stale header, a line break and the raw text) is fenced here, when the transcript is restored, however it
// was stored: the header, the fence header and the text as one JSON string. Text that opens with the header and the fence
// header followed by exactly one JSON string is fenced already: its decoded text is re-encoded once, so it is not fenced
// twice. Any other message passes as it is.
function fenceRestoredCompactSummary(content: string): string {
  const lead = `${COMPACT_SUMMARY_HEADER}\n`;
  if (!content.startsWith(lead)) return content;
  const rest = content.slice(lead.length), fence = `${COMPACT_SUMMARY_FENCE_HEADER}\n`;
  const decoded = rest.startsWith(fence) ? oneJsonString(rest.slice(fence.length)) : undefined;
  return `${COMPACT_SUMMARY_HEADER}\n${COMPACT_SUMMARY_FENCE_HEADER}\n${fencedJsonString(decoded ?? rest)}`;
}

function oneJsonString(text: string): string | undefined {
  if (!text.startsWith("\"") || !text.endsWith("\"")) return undefined;
  try { const value: unknown = JSON.parse(text); return typeof value === "string" ? value : undefined; } catch { return undefined; }
}

/** a saved session is admitted only to a chat naming the same user (both absent counting as equal). */
function sessionRecordBelongsToUser(record: DurableRunRecord, userId: string | undefined): boolean {
  return sessionUserMatches(metadataString(record.metadata, CHAT_SESSION_USER_METADATA_KEY), userId);
}

/** The user metadata a new session record carries; empty for a chat with no user. */
function sessionUserMetadata(userId: string | undefined): JsonObject {
  return userId !== undefined && userId.length > 0 ? { [CHAT_SESSION_USER_METADATA_KEY]: userId } : {};
}

// ---- (creation-time turn author): appended so no line above moves ----

/** Message-metadata key holding the user id that created a chat user turn. */
export const CHAT_TURN_AUTHOR_METADATA_KEY = "omegaTurnAuthor";

/** Stamp the chat's user id on a newly created USER message; leave assistant messages and userless chats untouched. */
export function withChatTurnAuthor(message: Message, userId: string | undefined): Message {
  if (message.role !== "user" || userId === undefined || userId.length === 0) return message;
  return {
    ...message,
    metadata: { ...(message.metadata ?? {}), [CHAT_TURN_AUTHOR_METADATA_KEY]: userId }
  };
}

/** The creation-time author recorded on a chat message's own metadata, when present. */
export function chatTurnAuthorOf(message: Message): string | undefined {
  if (message.metadata === undefined || message.metadata === null || typeof message.metadata !== "object") return undefined;
  return validTurnAuthor(ownField(message.metadata, CHAT_TURN_AUTHOR_METADATA_KEY));
}

function validTurnAuthor(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function restoreTranscriptMessage(
  message: Message,
  compactedTurns: number | undefined,
  rawAuthor: unknown,
  failedTurn: ChatFailedTurnRecord | undefined,
  rawWork: unknown
): Message {
  const isSummary = isCompactionSummaryMessage(message);
  const hasCompacted = compactedTurns !== undefined && isSummary;
  const author = validTurnAuthor(rawAuthor);
  const work = message.role === "assistant" ? restoredTurnWork(rawWork) : undefined;
  if (!hasCompacted && author === undefined && failedTurn === undefined) return withTurnWork(message, work);
  return withTurnWork({
    ...message,
    metadata: {
      ...(hasCompacted ? { [COMPACTED_TURNS_METADATA_KEY]: compactedTurns } : {}),
      ...(author !== undefined ? { [CHAT_TURN_AUTHOR_METADATA_KEY]: author } : {}),
      ...(failedTurn !== undefined ? { [CHAT_FAILED_TURN_METADATA_KEY]: failedTurn as unknown as JsonValue } : {})
    }
  }, work);
}

function persistedTranscriptMessage(
  message: Message & { content: string },
  compactedTurns: number | undefined, recordId: string | undefined
): PersistedTranscriptMessage {
  const author = chatTurnAuthorOf(message);
  const failedTurn = chatFailedTurnOf(message);
  const turnWork = savedTurnWork(message, recordId);
  const finishedSteps = isLeftThere(message) ? undefined : savedFinishedSteps(message), did = savedWhatItDid(message);
  const synthetic = message.role === "user" ? syntheticTurnTag(message) : undefined;
  return {
    role: message.role,
    content: message.role === "user" ? withShortKeys(message.content) : message.content,
    ...(compactedTurns !== undefined ? { compactedTurns } : {}), ...savedBehind(message, recordId),
    ...(author !== undefined ? { author } : {}),
    ...(synthetic !== undefined ? { synthetic } : {}),
    ...(failedTurn !== undefined ? { failedTurn } : {}),
    ...(turnWork !== undefined ? { turnWork } : {}),
    ...(finishedSteps !== undefined ? { finishedSteps } : {}), ...(did !== undefined ? { did } : {})
  };
}

export function chatFailedTurnOf(message: Message): ChatFailedTurnRecord | undefined {
  const metadata = message.metadata;
  if (metadata === undefined || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  return parseFailedTurn(ownField(metadata, CHAT_FAILED_TURN_METADATA_KEY));
}

function parseFailedTurn(value: unknown): ChatFailedTurnRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.protocol !== CHAT_FAILED_TURN_PROTOCOL || record.version !== CHAT_FAILED_TURN_VERSION ||
    typeof record.partialText !== "string" || record.partialText.length > 4_000 ||
    typeof record.error !== "string" || record.error.length > 1_000 ||
    (record.cause !== undefined && (typeof record.cause !== "string" || record.cause.length > 1_000)) ||
    !Array.isArray(record.toolCalls) || record.toolCalls.length > 32 ||
    !Array.isArray(record.toolResults) || record.toolResults.length > 32 ||
    !Array.isArray(record.outputs) || record.outputs.length > 32) return undefined;
  try {
    // A session record may be edited or supplied by another process. Never let a malformed failure
    // card bypass the producer's bounded evidence budget when it is restored into the pager.
    if (JSON.stringify(value).length > 128_000) return undefined;
  } catch {
    return undefined;
  }
  return value as ChatFailedTurnRecord;
}

export interface TranscriptPersistOptions {
  /** The messages are to be gone (`/delete confirm`): also those that cannot be read. */
  readonly replace?: boolean;
  /** When the session was deleted, given with `replace`. */
  readonly deletedAt?: string;
}

/** Saved messages in a form that this version cannot read, each as it was found. */
const CHAT_UNREAD_MESSAGES_METADATA_KEY = "unreadMessages";
/** Roles that an older release saved too: such a row is left out on purpose. */
const OTHER_ROLES: ReadonlySet<unknown> = new Set(["system", "developer", "tool"]);

/** Whether `restoreTranscript` leaves the row out although a person or Omega may have said it. */
function isUnreadRow(row: JsonValue): boolean {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return true;
  const role = ownField(row, "role");
  if (role === "user" || role === "assistant") return typeof ownField(row, "content") !== "string";
  return !OTHER_ROLES.has(role);
}

/** The saved messages that cannot be read: what an earlier save kept, and what stands among or in the place of the others. */
function unreadMessages(record: DurableRunRecord): JsonValue[] {
  const saved = ownField(record.metadata ?? {}, CHAT_TRANSCRIPT_METADATA_KEY);
  const kept = ownField(record.metadata ?? {}, CHAT_UNREAD_MESSAGES_METADATA_KEY);
  const rows = saved === undefined || saved === null ? [] : [saved].flat();
  return [
    ...(Array.isArray(kept) ? (kept as JsonValue[]) : []),
    ...(Array.isArray(saved) ? (rows as JsonValue[]).filter(isUnreadRow) : (rows as JsonValue[])),
  ];
}

const readableLists = new WeakMap<DurableRunStore, Set<string>>();

/** This process wrote the list of the record, so nothing in it is unreadable. */
function noteListIsReadable(store: DurableRunStore, recordId: string): void {
  readableLists.set(store, (readableLists.get(store) ?? new Set<string>()).add(recordId));
}

/** A save writes its own list in the place of the saved one, so what cannot be read in that one is kept beside it. */
async function keptUnreadMessages(
  store: DurableRunStore,
  recordId: string,
  isReplaced: boolean,
): Promise<JsonObject> {
  if (!isReplaced && readableLists.get(store)?.has(recordId) === true) return {};
  const record = await store.get(recordId);
  return record === undefined ? {} : keptUnread(record, isReplaced);
}

function keptUnread(record: DurableRunRecord, isReplaced: boolean): JsonObject {
  const unread = unreadMessages(record);
  return unread.length === 0
    ? {}
    : { [CHAT_UNREAD_MESSAGES_METADATA_KEY]: isReplaced ? [] : unread };
}

/** What a chat says when it opens a session with messages that it cannot show. */
export function unreadMessagesNote(record: DurableRunRecord): string | undefined {
  return unreadMessages(record).length === 0
    ? undefined
    : "Earlier messages of this session are saved in a form that this version of Omega cannot read, so they are not shown. They stay in the session's file.";
}

interface TranscriptSave {
  readonly messages: readonly Message[];
  readonly usage?: ChatUsageAccounting | undefined; readonly editHistory?: JsonObject | undefined;
  /** Write exactly these rows, without the ones another window added (`/delete confirm`). */
  readonly isReplaced: boolean;
  readonly deletedAt?: string | undefined;
}

interface TranscriptSaves {
  queue: Promise<void>;
  /** Absent until this process has loaded or saved the transcript; the first save then writes it whole. */
  sync?: TranscriptSync | undefined;
  /** `updatedAt` of the record at that moment. */
  syncedAt?: string;
  /** The messages of `sync.mine`. */
  messages?: readonly Message[];
  /** When the session was deleted last, as this window knows it. */
  deletedAt?: string | undefined;
  /** The session was deleted and has no turn since. An answer that comes now was made from what was deleted. */
  isEmptied?: boolean;
  /** This window saved the session. One that only opened it has nothing to put back. */
  wrote?: boolean;
  /** The deletion after which memory has nothing of the session any more, as far as this window knows. */
  forgottenAt?: string; /** The record without what was said, for the case that the chat is erased. */ made?: DurableRunRecord;
  /** Its file when this window wrote or looked at it last. */ seenFile?: string | undefined;
}

/** Messages of a session that was deleted while a window still held them. No save writes one of them again. */
const deletedMessages = new WeakSet<Message>();

/** A session that was deleted. `isNews`: this window did not know it yet. */
export interface DeletedSession {
  readonly sessionId: string;
  readonly deletedAt: string;
  readonly isNews: boolean;
}

interface OpenConversation {
  readonly history: Message[];
  readonly onDeleted: (deletedAt: string | undefined) => void;
  /** Takes out of memory what it kept of the session. `going`: that goes on by itself, and the chat is given nothing of it. */
  readonly forget?: ((session: DeletedSession) => Promise<"gone" | "going" | "left">) | undefined;
  /** Its messages were read again from the saved chat. */
  readonly onReadAgain?: (() => void) | undefined;
  /** The same for a chat that this window has left. What it knows of the open one stays. */
  readonly forgetLeft?: ((session: Omit<DeletedSession, "isNews">) => Promise<unknown>) | undefined;
}

const openConversations = new WeakMap<DurableRunStore, OpenConversation>();

/** The conversation this window shows and sends. When another window deletes the session, its messages leave it too. */
export function followDeletion(store: DurableRunStore, history: Message[], onDeleted: (deletedAt: string | undefined) => void, forget?: OpenConversation["forget"], forgetLeft?: OpenConversation["forgetLeft"], onReadAgain?: () => void): void {
  openConversations.set(store, { history, onDeleted, forget, onReadAgain, forgetLeft });
}

/**
 * A chat that this window has left can be deleted as well, by another window or by `omega memory erase`. The window then still knows what
 * was done in it, and would tell the open chat's model. So before each turn and command it looks at the files of the chats it had open.
 */
async function forgetChatsLeft(store: DurableRunStore, openId: string): Promise<void> {
  const forgetLeft = openConversations.get(store)?.forgetLeft;
  const files = store as Partial<ChatSessionStoreV2>;
  if (forgetLeft === undefined || files.fileMark === undefined || files.erasedAt === undefined) return;
  for (const [recordId, saves] of savesByStore.get(store) ?? []) {
    const sessionId = saves.made === undefined ? undefined : metadataString(saves.made.metadata, CHAT_SESSION_METADATA_KEY);
    if (recordId === openId || saves.sync === undefined || sessionId === undefined) continue;
    const file = await files.fileMark(recordId).catch(() => saves.seenFile);
    if (file === undefined || file === saves.seenFile) continue;
    const record = file === "" ? undefined : await store.get(recordId).catch(() => undefined);
    const deletedAt = record === undefined ? await files.erasedAt(recordId) : deletedAtOf(record);
    // A file that could not be read, or is gone and nobody says why, is looked at again before the next message.
    if (record !== undefined || deletedAt !== undefined) saves.seenFile = file;
    if (deletedAt === undefined || deletedAt === saves.deletedAt) continue;
    noteDeletedMessages(saves.messages ?? []);
    Object.assign(saves, { sync: undefined, messages: [], deletedAt });
    await forgetLeft({ sessionId, deletedAt }).catch(() => undefined);
  }
}

/**
 * Memory forgets a deleted session too: once for each deletion, and again as long as something of it is still there. Whether the
 * chat is given nothing of it any more; undefined for a chat without a memory.
 */
async function forget(store: DurableRunStore, record: DurableRunRecord, saves: TranscriptSaves, isNews: boolean): Promise<boolean | undefined> {
  const open = openConversations.get(store);
  const deletedAt = deletedAtOf(record);
  const sessionId = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY);
  if (open?.forget === undefined || deletedAt === undefined || sessionId === undefined) return undefined;
  if (!isNews && saves.forgottenAt === deletedAt) return true;
  const came = await open.forget({ sessionId, deletedAt, isNews }).catch(() => "left" as const);
  if (came === "gone") saves.forgottenAt = deletedAt;
  return came !== "left";
}

/** This window deletes its session: what it held is not written again, also by a save that is already on its way. */
export function noteDeletedMessages(messages: readonly Message[], isDeleted = true): void {
  for (const message of messages) if (isDeleted) deletedMessages.add(message); else deletedMessages.delete(message);
}

const deletedAtOf = (record: DurableRunRecord): string | undefined => {
  const at = ownField(record.metadata ?? {}, "deletedAt");
  return typeof at === "string" ? at : undefined;
};

/** These messages of a deleted session leave the open conversation too. */
function drop(store: DurableRunStore, messages: readonly Message[], deletedAt: string | undefined): void {
  noteDeletedMessages(messages);
  const open = openConversations.get(store);
  const left = open?.history.filter((message) => !deletedMessages.has(message));
  if (open === undefined || left === undefined || left.length === open.history.length) return;
  open.history.splice(0, open.history.length, ...left);
  open.onDeleted(deletedAt);
}

/**
 * Before a turn or a command reads the conversation: when another window has deleted the session since this one looked
 * last, all of it is gone here too, but for `asked`, the message that is about to be sent.
 */
export async function dropWhatWasDeleted(store: DurableRunStore, startRecordId: string, asked?: Message): Promise<void> {
  const recordId = resolveLiveChatSessionRecordId(store, startRecordId);
  await forgetChatsLeft(store, recordId);
  const saves = transcriptSaves(store, recordId);
  if (saves.sync === undefined || !canReadModifyWrite(store)) return;
  saves.queue = saves.queue.then(async () => {
    const record = (await store.get(recordId).catch(() => undefined)) ?? (await againAfterErase(store, saves));
    if (record === undefined || deletedAtOf(record) === undefined) return;
    const isNews = deletedAtOf(record) !== saves.deletedAt;
    if (isNews) drop(store, [...(saves.messages ?? []), ...(openConversations.get(store)?.history ?? [])].filter((message) => message !== asked), deletedAtOf(record));
    const isForgotten = await forget(store, record, saves, isNews); if (!isNews && saves.isEmptied === true) openConversations.get(store)?.onDeleted(deletedAtOf(record)); // an answer that was under way went on with its calls
    if (!isNews) return;
    noteDeletedElsewhere(store, recordId, isForgotten, wasErased(record));
    remember(saves, record, [], []);
    saves.isEmptied = true;
  });
  await saves.queue;
}

const stepsFromFiles = (messages: readonly Message[]): number =>
  messages.reduce((sum, message) => sum + (isFromFiles(message) ? turnWorkOf(message)!.steps : 0), 0);

/** A window ends its turn a moment before it has saved it. So long is waited, when another one has the chat open and works no more. */
const SAVE_AFTER_THE_END_MS = 1_500;
const LOOK_AGAIN_MS = 100;

/**
 * A turn that is not finished in this window can have gone on in another one, or be finished there. Before this window goes on with it the
 * saved chat is read again: from what stands here the model would do the same steps once more. Whether something came in; `asked`, the
 * message that is about to be sent, stays the last one. Two windows that each finish their own turns are left as they are.
 */
export async function goOnFromSavedChat(store: DurableRunStore, startRecordId: string, asked?: Message, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const recordId = resolveLiveChatSessionRecordId(store, startRecordId);
  const saves = transcriptSaves(store, recordId);
  await saves.queue.catch(() => undefined);
  if (!canReadModifyWrite(store)) return false;
  for (const until = Date.now() + SAVE_AFTER_THE_END_MS; ; await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS))) {
    const record = await store.get(recordId).catch(() => undefined);
    const open = openConversations.get(store), sync = saves.sync, sessionId = record === undefined ? undefined : metadataString(record.metadata, CHAT_SESSION_METADATA_KEY);
    if (open === undefined || record === undefined || sync === undefined || sessionId === undefined) return false;
    // Still at work: nothing of it is gone on with here. A deletion and an older version have their own way.
    if (chatAtWorkElsewhere(sessionId, env) !== undefined || deletedAtOf(record) !== saves.deletedAt || rowsPutBack(record, saves) !== undefined) return false;
    const here = open.history.filter((message) => message !== asked);
    const read = restoreModelHistory(record), next = withKeptSteps(store, record, read);
    const disk = rowTexts(savedRows(record));
    const isTheirs = here.some((message) => isFromFiles(message) || isLeftThere(message));
    // A window that was killed left its last steps in files only.
    const isFurther = isTheirs && stepsFromFiles(next) > stepsFromFiles(here);
    if (!isFurther && disk.length === sync.disk.length && disk.every((row, index) => row === sync.disk[index])) {
      if (Date.now() < until && isOpenElsewhere(sessionId, env)) continue;
      return false;
    }
    const unsaved = ownRows(here.filter((message) => !isFromFiles(message)), record.id).filter(({ text }) => !sync.mine.includes(text)).map(({ message }) => message);
    adoptSavedTranscript(store, record, read);
    open.history.splice(0, open.history.length, ...next, ...unsaved, ...(asked === undefined ? [] : [asked]));
    open.onReadAgain?.();
    return true;
  }
}

/** The answer of a question that went with a deleted session goes too: it can hold the deleted words. */
function withoutLateAnswer(store: DurableRunStore, saves: TranscriptSaves, own: readonly OwnRow[]): readonly OwnRow[] {
  if (saves.isEmptied !== true) return own;
  const first = own.findIndex(({ message }) => opensOwnTurn(message));
  if (first >= 0) saves.isEmptied = false;
  const late = own.slice(0, first < 0 ? own.length : first).filter(({ message }) => !isChatPlanContextMessage(message));
  if (late.length > 0) drop(store, late.map(({ message }) => message), saves.deletedAt);
  return own.filter((row) => !late.includes(row));
}

/** Whether a message begins a turn of its own. One sent into a running turn belongs to that turn. */
const opensOwnTurn = (message: Message): boolean =>
  opensTranscriptTurn(message) && !(typeof message.content === "string" && isSteerIntoRunningTurn(message.content));

/** What this window knows of the record from here on: its own messages, and where each of them is saved. */
function remember(saves: TranscriptSaves, record: DurableRunRecord, own: readonly OwnRow[], at: readonly (number | undefined)[], asked?: boolean): void {
  saves.sync = { mine: own.map(({ text }) => text), at, disk: rowTexts(savedRows(record)), ...(asked !== undefined ? { asked } : {}) };
  saves.messages = own.map(({ message }) => message);
  saves.syncedAt = record.updatedAt; saves.made = recordAsMade(record);
  saves.deletedAt = deletedAtOf(record);
}

/** One message of this window as it is saved. */
interface OwnRow {
  readonly message: Message;
  readonly row: JsonValue;
  readonly text: string;
}

const ownRows = (messages: readonly Message[], recordId: string): OwnRow[] =>
  messages.flatMap((message) => transcriptMessages([message], recordId).map((saved) => {
    const row = saved as unknown as JsonValue;
    return { message, row, text: JSON.stringify(row) };
  }));

const savesByStore = new WeakMap<DurableRunStore, Map<string, TranscriptSaves>>();

function transcriptSaves(store: DurableRunStore, recordId: string): TranscriptSaves {
  const byRecord = savesByStore.get(store) ?? new Map<string, TranscriptSaves>();
  savesByStore.set(store, byRecord);
  const saves = byRecord.get(recordId) ?? { queue: Promise.resolve() };
  byRecord.set(recordId, saves);
  return saves;
}

/** The saved rows that this version can read or leaves out on purpose. The others are kept beside them (`keptUnread`). */
const savedRows = (record: DurableRunRecord): readonly JsonValue[] => {
  const raw = record.metadata?.[CHAT_TRANSCRIPT_METADATA_KEY];
  return Array.isArray(raw) ? raw.filter((row) => !isUnreadRow(row)) : [];
};

/** One saved row as a chat message, a turn marker included (as in {@link restoreModelHistory}); undefined for a row that is not one. */
const restoreTranscriptRow = (row: JsonValue): Message | undefined =>
  restoreModelHistory({ metadata: { [CHAT_TRANSCRIPT_METADATA_KEY]: [row] } } as unknown as DurableRunRecord)[0];

/**
 * This chat now continues `record`'s conversation: later saves add to these rows instead of replacing them. `messages`
 * are the ones the chat holds, one for each row that is a message.
 */
export function adoptSavedTranscript(store: DurableRunStore, record: DurableRunRecord, messages: readonly Message[] = restoreModelHistory(record)): void {
  const places = savedRows(record).flatMap((row, index) => (restoreTranscriptRow(row) === undefined ? [] : [index]));
  const own = messages.flatMap((message, index) => ownRows([message], record.id).map((row) => ({ row, at: places[index] })));
  const saves = transcriptSaves(store, record.id);
  remember(saves, record, own.map(({ row }) => row), own.map(({ at }) => at)); noteReplaced(store, record.id, record);
  saves.isEmptied = false; // what was just read is no late answer
  routeWasRead(store, record);
}

/** The messages of `record` as a chat goes on with them: the steps of a turn whose process ended stand in files beside it. */
export function withKeptSteps(store: DurableRunStore, record: DurableRunRecord, messages: readonly Message[]): Message[] {
  return withStepsFromFiles(messages, stepsFolder(store, metadataString(record.metadata, CHAT_SESSION_METADATA_KEY)), record.id, metadataString(record.metadata, CHAT_SESSION_METADATA_KEY));
}

/** The folder for the steps of a running turn; undefined for a store that keeps no files beside a chat. */
export const stepsFolder = (store: DurableRunStore | undefined, sessionId: string | undefined): string | undefined =>
  store === undefined || sessionId === undefined || sessionId === "" ? undefined : (store as Partial<ChatSessionStoreV2>).toolOutputFolder?.(sessionId);

/** The rows of a save as they are written: nothing that was deleted, also not by another window. */
const rowsToSave = (store: DurableRunStore, recordId: string, save: TranscriptSave, saves: TranscriptSaves): readonly OwnRow[] =>
  withoutLateAnswer(store, saves, ownRows(save.messages.filter((message) => !deletedMessages.has(message)), recordId));

const personMessages = (rows: readonly OwnRow[]): number => rows.filter(({ message }) => message.role === "user").length;

/**
 * Saves the chat in a record of its own when there is none on disk (`saveAsNewRecord` says when). Its later saves build on
 * that one. A chat that is deleted meanwhile gets none.
 */
async function storeInNewRecord(store: DurableRunStore, recordId: string, save: TranscriptSave, saves: TranscriptSaves): Promise<boolean> {
  if (save.isReplaced) return false;
  const own = rowsToSave(store, recordId, save, saves);
  const made = await saveAsNewRecord(store, recordId, {
    [CHAT_TRANSCRIPT_METADATA_KEY]: own.map(({ row }) => row), ...(save.editHistory === undefined ? {} : { [CHAT_EDIT_HISTORY_METADATA_KEY]: save.editHistory }),
    ...(save.usage === undefined ? {} : { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: save.usage as unknown as JsonValue })
  });
  if (made === undefined) return false;
  savesByStore.get(store)?.set(made.id, saves);
  remember(saves, made, own, own.map((_, index) => index));
  saves.wrote = true;
  noteListIsReadable(store, made.id);
  noteChatSaved(made.id, undefined, personMessages(own));
  return true;
}

/** Applies what this window changed since its last save to the rows that are saved now. */
async function storeTranscript(
  store: DurableRunStore,
  recordId: string,
  save: TranscriptSave,
  saves: TranscriptSaves
): Promise<boolean> {
  const own = rowsToSave(store, recordId, save, saves);
  const usage: JsonObject = {
    ...(save.usage === undefined ? {} : { [CHAT_USAGE_ACCOUNTING_METADATA_KEY]: save.usage as unknown as JsonValue }), ...(save.isReplaced ? { [CHAT_EDIT_HISTORY_METADATA_KEY]: null } : save.editHistory === undefined ? {} : { [CHAT_EDIT_HISTORY_METADATA_KEY]: save.editHistory }),
    ...(save.deletedAt === undefined ? {} : { deletedAt: save.deletedAt }) // in the same write, so no window sees an emptied chat without it
  };
  if (!canReadModifyWrite(store)) {
    const record = await store.update(recordId, {
      metadata: { ...(await keptUnreadMessages(store, recordId, save.isReplaced)), ...usage, [CHAT_TRANSCRIPT_METADATA_KEY]: own.map(({ row }) => row) }
    });
    noteListIsReadable(store, recordId);
    noteChatSaved(recordId, record, personMessages(own));
    return false;
  }
  const sync = save.isReplaced ? undefined : saves.sync;
  let at: readonly (number | undefined)[] = own.map((_, index) => index);
  let asked = true;
  let isDeleted = false;
  let isFromAnotherWindow = false;
  let wasWrittenOver = false;
  let sessionId: string | undefined;
  const change = (current: DurableRunRecord): DurableRunPatch => {
    let rows = own.map(({ row }) => row);
    isDeleted = sync !== undefined && deletedAtOf(current) !== undefined && deletedAtOf(current) !== saves.deletedAt;
    if (isDeleted) {
      // What is new here belongs to a turn that began before the deletion was seen, so it can hold the deleted words.
      rows = [...savedRows(current)];
    } else if (sync !== undefined) {
      let disk = savedRows(current);
      let diskRows = rowTexts(disk);
      const whole = rowsPutBack(current, saves);
      if (whole !== undefined) {
        wasWrittenOver = whole.length > diskRows.length;
        [disk, diskRows] = [whole.map((row) => JSON.parse(row) as JsonValue), whole];
      }
      const merged = mergeTranscript(
        sync,
        diskRows,
        own.map(({ text }) => text),
        (index) => restoreTranscriptRow(disk[index]!)?.role === "user",
        (index) => opensOwnTurn(own[index]!.message)
      );
      rows = merged.rows.map((row) => ("disk" in row ? disk[row.disk]! : own[row.mine]!.row));
      at = merged.at;
      asked = merged.asked;
      isFromAnotherWindow = merged.foreign.length > 0 || merged.rewrittenElsewhere;
      sessionId = metadataString(current.metadata, CHAT_SESSION_METADATA_KEY);
    }
    return { metadata: { ...keptUnread(current, save.isReplaced), ...usage, ...(isDeleted || save.isReplaced ? { [CHAT_EDIT_HISTORY_METADATA_KEY]: null, ...withoutTouchedFiles(current), ...withoutReplaced(current) } : {}), [CHAT_TRANSCRIPT_METADATA_KEY]: rows } };
  };
  const written = await store.updateFrom(recordId, change).catch(async (error: unknown) => {
    if ((await againAfterErase(store, saves)) === undefined) throw error;
    return await store.updateFrom(recordId, change);
  });
  if (isDeleted) {
    drop(store, save.messages, deletedAtOf(written));
    noteDeletedElsewhere(store, recordId, await forget(store, written, saves, true), wasErased(written));
  }
  if (isDeleted || save.deletedAt !== undefined) saves.isEmptied = true;
  noteReplaced(store, recordId, written);
  if (isDeleted) remember(saves, written, [], []);
  else remember(saves, written, own, at, asked);
  saves.wrote = true;
  noteChatSaved(recordId, written, isDeleted ? 0 : personMessages(own));
  saves.seenFile = fileMarkOf(written);
  if (isDeleted) return true;
  if (wasWrittenOver) noteOlderWindow(store, recordId);
  else if (isFromAnotherWindow && sessionId !== undefined) noteTurnsFromAnotherWindow(store, recordId, sessionId);
  return false;
}

/** The saved rows with the ones an older version wrote over; undefined when it changed nothing this window knows. */
function rowsPutBack(record: DurableRunRecord, saves: TranscriptSaves): string[] | undefined {
  const older = olderVersionSavedAt(record);
  if (saves.sync === undefined || saves.syncedAt === undefined || older === undefined || older <= saves.syncedAt) return undefined;
  const disk = rowTexts(savedRows(record));
  // `/delete` leaves its time in the record. One this window knows has nothing to do with the rows it holds now.
  const deletedAt = deletedAtOf(record);
  const rows = withRowsWrittenOver(saves.sync.disk, disk, {
    isUser: (row) => restoreTranscriptRow(JSON.parse(row) as JsonValue)?.role === "user",
    emptied: disk.length === 0 || (deletedAt !== undefined && deletedAt !== saves.deletedAt),
    // An older version keeps of a row its role, text, author and the turns of a summary, whose text it reads back in quotation marks.
    sameMessage: (row) => {
      const { role, content, author } = JSON.parse(row) as Partial<PersistedTranscriptMessage>;
      return JSON.stringify([role, role === "user" && typeof content === "string" ? fenceRestoredCompactSummary(content) : content, author]);
    }
  });
  return rows.length === disk.length && rows.every((row, index) => row === disk[index]) ? undefined : rows;
}

/**
 * The last look when a chat closes, at every session it saved. When an older version saved one after this window, its
 * save wrote over this window's turns, and they are put back.
 */
export async function saveTranscriptsOnClose(store: DurableRunStore): Promise<void> {
  if (!canReadModifyWrite(store)) return;
  await Promise.all([...(savesByStore.get(store) ?? [])].map(([recordId, saves]) => {
    saves.queue = saves.queue.then(async () => {
      if (saves.sync === undefined || saves.wrote !== true) return;
      const record = await store.get(recordId).catch(() => undefined);
      if (record !== undefined && deletedAtOf(record) !== undefined && deletedAtOf(record) !== saves.deletedAt) await forget(store, record, saves, true);
      if (record === undefined || rowsPutBack(record, saves) === undefined) return;
      await writeTranscript(store, recordId, { messages: saves.messages ?? [], isReplaced: false }, saves);
    });
    return saves.queue;
  }));
}

/** What a chat says when it opens a record that an older version saved over a newer window's turns. */
export function turnsRemovedNote(record: DurableRunRecord): string | undefined {
  return olderVersionRemovedTurns(record)
    ? "An older version of Omega saved this session last. Messages sent from a newer window can be missing here."
    : undefined;
}

/** Whether several windows can save into this store, each its own changes. A store in memory has one window. */
export { canReadModifyWrite as isSavedByWindow } from "./session-route.js";

/** What one window knows of a list that other windows write too: each entry as it read or wrote it last, by its id. */
export type KnownEntries = Map<string, string>;

const entriesOf = (list: readonly { readonly id: string }[]): KnownEntries =>
  new Map(list.map((entry) => [entry.id, JSON.stringify(entry)]));

export const knownBackgroundTasks = (records: readonly ChatSessionBackgroundTaskRecord[]): KnownEntries =>
  entriesOf(normalizeBackgroundTaskRecords(records));

export const knownBackgroundArtifacts = (artifacts: readonly ChatSessionBackgroundArtifact[]): KnownEntries =>
  entriesOf(normalizeBackgroundArtifacts(artifacts));

const restoreAsSaved = (record: DurableRunRecord): ChatSessionBackgroundTaskRecord[] =>
  restoreBackgroundTaskRecords(record, { preserveRunning: true });

/**
 * Writes fields of a chat's record beside its transcript. They go to the record it has now, also when that one was made anew;
 * this does not follow the chat to another one after `/resume`.
 */
async function storeFields(store: DurableRunStore, recordId: string, fields: JsonObject): Promise<void> {
  const target = savedUnder(recordId);
  noteChatFields(target, fields);
  await store.update(target, { metadata: fields });
}

/** Applies to the saved list what this window changed in it since `known`. Without `known` the list is written whole. */
async function storeEntries<T extends { readonly id: string }>(
  store: DurableRunStore,
  recordId: string,
  key: string,
  mine: readonly T[],
  read: (record: DurableRunRecord) => readonly T[],
  known: KnownEntries | undefined, mayStand: (entry: T, record: DurableRunRecord) => boolean
): Promise<void> {
  const texts = entriesOf(mine);
  if (known === undefined || !canReadModifyWrite(store)) {
    await storeFields(store, recordId, { [key]: mine as unknown as JsonValue });
  } else {
    noteChatFields(savedUnder(recordId), { [key]: mine as unknown as JsonValue }); // also when the record is gone now
    await store.updateFrom(savedUnder(recordId), (current) => {
      const saved = read(current);
      const own = new Map(mine.map((entry) => [entry.id, entry]));
      const list = saved.flatMap((entry) => {
        const here = own.get(entry.id);
        if (here === undefined) return known.has(entry.id) ? [] : [entry]; // removed here, or started in another window
        return [known.get(entry.id) === texts.get(entry.id) ? entry : here];
      });
      const there = new Set(saved.map(({ id }) => id)); // one of ours that is gone was written over by a window of an older version
      list.push(...mine.filter(({ id }) => !there.has(id)));
      noteChatFields(current.id, { [key]: list as unknown as JsonValue });
      return { metadata: { [key]: list.filter((entry) => mayStand(entry, current)) as unknown as JsonValue } };
    });
  }
  if (known === undefined) return;
  known.clear();
  for (const [id, text] of texts) known.set(id, text);
}

/** Whether a list is still what `known` says of it. */
export function isUnchangedSince(known: KnownEntries, now: KnownEntries): boolean {
  return known.size === now.size && [...now].every(([id, text]) => known.get(id) === text);
}

/**
 * A window that closes leaves the chat it has open as the newest one: `--continue` opens that, as the last line on the screen says,
 * and not the chat that the window was started with, or one that was used later in another window.
 */
export async function leaveOpenChatNewest(store: DurableRunStore, startRecordId: string): Promise<void> {
  try {
    await store.update(resolveLiveChatSessionRecordId(store, startRecordId), { metadata: {} });
  } catch {
    // It was never saved, or it is deleted.
  }
}

/** The number a new background task gets in the next window, while several have the chat open. */
const CHAT_NEXT_BACKGROUND_TASK_METADATA_KEY = "nextBackgroundTask";

/**
 * A number for a new background task that no saved task has, at least `atLeast`. While another window has the chat open
 * it is taken in the saved chat, so that two windows never give the same one.
 */
export async function freeBackgroundTaskNumber(
  store: DurableRunStore,
  recordId: string,
  atLeast: number,
  isOpenElsewhere: boolean
): Promise<number> {
  const free = (record: DurableRunRecord | undefined): number => {
    if (record === undefined) return atLeast;
    const taken = ownField(record.metadata ?? {}, CHAT_NEXT_BACKGROUND_TASK_METADATA_KEY);
    const saved = restoreAsSaved(record).map(({ id }) => Number(/^bg-(\d{1,9})$/u.exec(id)?.[1] ?? 0) + 1);
    return [atLeast, isOpenElsewhere && typeof taken === "number" && Number.isSafeInteger(taken) ? taken : 1, ...saved].reduce((most, one) => Math.max(most, one));
  };
  try {
    if (!isOpenElsewhere || !canReadModifyWrite(store)) return free(await store.get(savedUnder(recordId)));
    let number = atLeast;
    await store.updateFrom(savedUnder(recordId), (current) => {
      number = free(current);
      return { metadata: { [CHAT_NEXT_BACKGROUND_TASK_METADATA_KEY]: number + 1 } };
    });
    return number;
  } catch {
    return atLeast; // the chat is not saved at the moment
  }
}
/** The empty record in the place of one that `omega memory erase` took away; undefined when that is not why it is missing. */
async function againAfterErase(store: DurableRunStore, saves: TranscriptSaves): Promise<DurableRunRecord | undefined> {
  const again = (store as Partial<ChatSessionStoreV2>).againAfterErase;
  return again === undefined || saves.made === undefined ? undefined : await again.call(store, saves.made).catch(() => undefined);
}

/** What a failed write says of its reason. */
const whyNotWritten = (error: unknown): Pick<TranscriptPersistResult, "code" | "isDiskFull"> => {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code !== "string" ? {} : { code, ...(isDiskFull(error) ? { isDiskFull: true } : {}) };
};

/** This window deleted the chat, and the store holds nothing of it any more: its own next save builds on that. */
export function noteEmptiedHere(store: DurableRunStore, recordId: string, emptied: DurableRunRecord): void {
  const saves = transcriptSaves(store, recordId);
  remember(saves, emptied, [], []);
  saves.isEmptied = true;
}
import { canReadModifyWrite, routeWasRead, savedSessionRoute, type SavedSessionRoute } from "./session-route.js"; import { chatAtWorkElsewhere, isOpenElsewhere } from "./live-sessions.js"; import { isFromFiles, isLeftThere, turnWorkOf, readSteps, restoredTurnWork, savedTurnWork, withoutAnsweredTurnWork, withTurnWork } from "./turn-work.js"; import { restoredFinishedSteps, savedFinishedSteps, savedWhatItDid, withFinishedSteps, withSavedDeeds } from "./finished-steps.js"; import { lastStepAt, withStepsFromFiles } from "./running-steps.js"; import { sessionOutputsBeside } from "./session-store-v2.js";

/** `stepsFolder` for each chat of a list: most have none, so the folder that holds them all is read once. */
function stepsFoldersThere(store: DurableRunStore): (sessionId: string | undefined) => string | undefined {
  const one = stepsFolder(store, "any");
  if (one === undefined) return () => undefined;
  let there: ReadonlySet<string>;
  try {
    there = new Set(readdirSync(path.dirname(one)));
  } catch {
    return () => undefined; // no chat has one
  }
  return (sessionId) => {
    const folder = stepsFolder(store, sessionId);
    return folder !== undefined && there.has(path.basename(folder)) ? folder : undefined;
  };
}

/** A chat in which a message ran last was written last when its newest step was, not when the whole chat was. */
function withLastStep<Row extends { readonly updatedAt: string }>(row: Row, directory: string | undefined): Row {
  const at = lastStepAt(directory);
  return at > Date.parse(row.updatedAt) ? { ...row, updatedAt: new Date(at).toISOString() } : row;
}
import { fileMarkOf, isDiskFull } from "./session-store-v2.js"; import { isOfErasedChat, recordAsMade, wasErased } from "./erased-chats.js"; import { withoutTouchedFiles } from "./instruction-file-events.js"; import { noteReplaced, withoutReplaced } from "./replaced-in-record.js";
import { type ProcessName, readProcessName } from "./process-name.js";

/** What stays in the record of a deleted chat: whose it is, that it is deleted, when it was saved, and the number of its next task. */
const STAYS_OF_DELETED: ReadonlySet<string> = new Set([
  CHAT_SESSION_METADATA_KEY, CHAT_SESSION_USER_METADATA_KEY, "projectId", "forkedFrom", "deletedAt", CHAT_TRANSCRIPT_METADATA_KEY,
  "chatSavedAt", "chatOlderVersionSavedAt", "chatSavedLastMessage", CHAT_NEXT_BACKGROUND_TASK_METADATA_KEY
]);

/**
 * Takes everything else out of it: its name, what waited to be sent, its plans, its tasks. The tasks of other chats stay: a window saves
 * them all with the chat that it was opened with, and as long as one works with the messages of its chat, that chat cannot be deleted.
 */
export const restOfDeletedChat = (record: DurableRunRecord): JsonObject => {
  const metadata = record.metadata ?? {}, chat = metadataString(metadata, CHAT_SESSION_METADATA_KEY);
  const stays = tasksInRecord(record, (of) => of !== undefined && of !== chat);
  return Object.fromEntries(Object.keys(metadata)
    .filter((key) => !STAYS_OF_DELETED.has(key))
    .map((key) => [key, ownField(stays, key) ?? null]));
};

/** The tasks of a record whose chat `isWanted`, and what they made; undefined stands for a task of an older version, which names no chat. */
function tasksInRecord(record: DurableRunRecord, isWanted: (chat: string | undefined) => boolean): Readonly<Record<string, JsonValue[] | null>> {
  const entries = (key: string): JsonValue[] => { const raw = ownField(record.metadata ?? {}, key); return Array.isArray(raw) ? [...raw] : []; };
  const named = (entry: JsonValue, key: string): string | undefined => {
    const value = entry !== null && typeof entry === "object" && !Array.isArray(entry) ? ownField(entry, key) : undefined;
    return typeof value === "string" ? value : undefined;
  };
  const tasks = entries(CHAT_BACKGROUND_TASKS_METADATA_KEY).filter((task) => isWanted(named(task, "chat")));
  const ids = new Set(tasks.map((task) => named(task, "id")));
  const made = entries(CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY).filter((one) => ids.has(named(one, "taskId")));
  return { [CHAT_BACKGROUND_TASKS_METADATA_KEY]: tasks.length > 0 ? tasks : null, [CHAT_BACKGROUND_ARTIFACTS_METADATA_KEY]: made.length > 0 ? made : null };
}

/** The tasks of `chat` in a record. One of an older version names no chat: it is of the chat of its record. */
export const tasksOfChat = (record: DurableRunRecord, chat: string): readonly ChatSessionBackgroundTaskRecord[] =>
  restoreBackgroundTaskRecords(record, { preserveRunning: true }).filter((task) => (task.chat ?? metadataString(record.metadata, CHAT_SESSION_METADATA_KEY)) === chat);

/** Takes the tasks of a deleted chat, with what they made, out of a record. Without such a task nothing is written. */
export async function removeTasksOfChat(store: DurableRunStore, record: DurableRunRecord, chat: string): Promise<void> {
  const ofRecord = metadataString(record.metadata, CHAT_SESSION_METADATA_KEY);
  if (tasksInRecord(record, (of) => (of ?? ofRecord) === chat)[CHAT_BACKGROUND_TASKS_METADATA_KEY] === null) return;
  const rest = (now: DurableRunRecord): { metadata: JsonObject } => ({ metadata: tasksInRecord(now, (of) => (of ?? ofRecord) !== chat) as JsonObject });
  // Of the record as it is then: an open window may save another task in this moment.
  if (canReadModifyWrite(store)) await store.updateFrom(record.id, rest);
  else await store.update(record.id, rest(record));
}
import { beginningWithoutSecrets } from "./shown-secrets.js";
import { type ChildEndReason, childEndReasonOf } from "./child-status.js";

// ---- what /compact folded, and the steps of /undo: appended so no line above moves ----

/** The rows behind a summary, as they are saved with it. */
function savedBehind(message: Message, recordId: string | undefined): Pick<PersistedTranscriptMessage, "compacted"> {
  const behind = compactedHistoryOf(message);
  return behind === undefined ? {} : { compacted: transcriptMessages(behind, recordId) };
}

function withRowsBehind(row: Message, saved: unknown): Message {
  if (Array.isArray(saved) && isCompactionSummaryMessage(row))
    setCompactedHistory(row, restoreTranscript({ metadata: { [CHAT_TRANSCRIPT_METADATA_KEY]: saved } } as unknown as DurableRunRecord));
  return row;
}

/** The saved chat as a person reads it, with the messages behind each summary. */
export const wholeTranscript = (record: DurableRunRecord): Message[] => expandCompactedHistory(restoreTranscript(record));

/** The same key as in edit-history-recorder.ts, which `omega memory` and the code worker do not load for it. */
const CHAT_EDIT_HISTORY_METADATA_KEY: typeof EditHistoryKey = "editHistory";
const editHistoryOf = new WeakMap<DurableRunStore, (recordId: string) => JsonObject | undefined>();

/** `read` gives the /undo steps that a save of a record also saves; undefined leaves the saved ones as they are (saved-edit-history.ts). */
export function saveEditHistoryWith(store: DurableRunStore, read: (recordId: string) => JsonObject | undefined): void {
  editHistoryOf.set(store, read);
}

const editHistoryToSave = (store: DurableRunStore, recordId: string): JsonObject | undefined => editHistoryOf.get(store)?.(recordId);
