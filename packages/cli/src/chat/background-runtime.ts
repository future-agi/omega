import { type ChatBackgroundWorktreeResult } from "./background-worktrees.js";
import { firstApprovalRequirement } from "./unattended-trust-gate.js";
import { AsyncLocalStorage } from "node:async_hooks"; import { besideTheTurns } from "./deleted-chat-memory.js";
import { existsSync, writeSync } from "node:fs";
import { hasControlPromptTransport, withConfirmSignal } from "./terminal-io.js";
import {
  LocalSandbox,
  createContextRotDetector,
  createOmega,
  policyFromSelection,
  resolveSelection,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type MemoryStore,
  type Message,
  type ModelProvider,
  type ModelStreamEvent,
  type OmegaApp,
  type OmegaPreActionAuthorizer,
  type OrgModelPolicy,
  type RunInput,
  type SurfaceParityAttestation,
  type ToolDefinition
} from "@omega/core";
import { ownField, setOwn } from "../own-fields.js"; import { turnOriginRunFields, withTurnOrigin } from "./transcript-turns.js";
import { chatApprovalRequirement, createUntrustedTurnReadTracker, makeChatApproveTool, trifectaEgressGate } from "./approval-gate.js"; import { chatNobodyCanAnswer, insideBackgroundLane, outsideBackgroundLane, reducedDirectoryRunStop, runAsBackgroundLane, stopReducedCallsNobodyCanAnswer } from "./reduced-run-stop.js";
import { enforceDeclinedWrites } from "./declined-write-gate.js";
import { directoryTrustAutoApprovalGate, levelInFolder } from "./directory-trust.js";
import { attestBackgroundLaneSurface } from "./background-surface-attestation.js";
import { askingAsLane, type LaneApprovalScope, type LaneConfirm } from "./lane-approval-origin.js";
import { createBackgroundLaneAbortRegistry } from "./background-abort.js"; import { createLaneTurns } from "./lane-waits.js";
import {
  scriptLaneRetryHint,
  appendBackgroundMergeReceipt,
  BACKGROUND_LANE_PROTOCOL,
  buildBackgroundArtifactProvenance,
  backgroundTaskFromArtifact,
  backgroundTaskFromRecord,
  backgroundTaskToRecord,
  buildMergeBackgroundArtifactPrompt,
  bestOfAttempts,
  findBackgroundTask,
  formatBackgroundArtifactOnlyWorkspaceNotice,
  formatBackgroundCancelUnavailable,
  formatBackgroundLaneClosed,
  formatBackgroundCancelled,
  formatBackgroundResumeUnavailable,
  formatBackgroundResumed, formatBackgroundReleasing,
  formatBackgroundStarted,
  formatBackgroundBestOfStarted, formatBackgroundBranchKept,
  formatBackgroundUsage,
  formatWorktreeSweepFailureNote,
  formatKeptWorkAtExit,
  formatWorktreeSweepReceipt,
  nextBackgroundTaskOrdinal,
  parseBackgroundCommand,
  type ChatBackgroundArtifact,
  type ChatBackgroundMergeEditDelta,
  type ChatBackgroundTask
} from "./background-tasks.js";
import {
  backgroundMergeEventNames,
  backgroundMergePathsOverlap,
  backgroundTaskSettlementEventNames,
  type ChatBackgroundMergedHandler,
  type ChatBackgroundTaskSettlementHandler,
  type ChatBackgroundTaskSettlementStatus,
} from "./background-task-events.js";
import { backgroundMergeCheckout } from "./background-merge-checkout.js"; import {
  exportBackgroundWorktreePatch,
  ignoredInWorktree,
  prepareBackgroundWorktree,
  reasonToKeepWorktree,
  type ChatBackgroundRecoveryPatch,
  removeBackgroundWorktree,
  summarizeBackgroundWorktree
} from "./background-worktrees.js";
import { commitTaskTreeLaneBase, taskTreeLaneAgentId, taskTreeLaneBaseFor } from "./background-worktree-base.js";
import {
  createWorktreeSweepFsIo,
  resolveWorktreeSweepMaxAgeMs,
  runWorktreeSweep,
  selectOrphanedWorktrees,
  type WorktreeSweepFsIo,
  type WorktreeSweepLaneRecord
} from "./worktree-sweep.js";
import { chatStyleFor } from "./theme.js";
import type { ChatBrowserAutonomy, ChatPermissionMode } from "./operator-state.js";
import type { ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  formatTaskTreeNodeArtifact,
  type TaskTreeNodeArtifactInput,
  type TaskTreeNodeArtifactResult
} from "./task-tree-node-artifacts.js";
import { chatSandboxPolicy } from "./sandbox-policy.js"; import { leavingSecretsOut } from "./helper-searches.js"; import { guardCompileCacheFrom } from "./compile-cache-guard.js";
import { createLaneEnvironment } from "./lane-environment.js"; import { createLaneContainers, QUIT_DOCKER_MS, SWEEP_DOCKER_MS, tellingCommands } from "./lane-compose.js"; import { searchingNoOwnStores } from "./own-stores.js";
import {
  CHAT_SESSION_METADATA_KEY, persistBackgroundArtifacts,
  persistBackgroundTaskRecords,
  restoreBackgroundArtifacts,
  restoreBackgroundTaskRecords
} from "./session-controls.js";
import type { ChatSessionDeferredCreate } from "./session-store-v2.js";
import {
  buildChatSubAgent,
  CHAT_SUBAGENTS,
  type ChatSubAgentDescriptor
} from "./subagents.js";
import { chatLaneTools } from "./tool-surface.js"; import { agentOnCard } from "./agent-on-card.js"; import type { CardSources } from "./own-tool-cards.js";
import { SCRIPT_NOT_APPROVED, ScriptPermissionApprovalRequiredError } from "./background-script-lane.js";
import { AGENT_DEFINITION_CHANGED, OrchestrationRosterChangedError, orchestrationAgentFingerprint, readApprovedOrchestrationRoster } from "./orchestration-script-journal.js";
import type {
  BackgroundTaskToolStartResult,
  BackgroundTaskToolStartSpec
} from "./background-task-tool.js";
import { resolveChatProviderGetter } from "./provider-ref.js";
import { DEFAULT_CHAT_MAX_RETRIES } from "./retry-policy.js";
import { runTurnWithRetry } from "./tui/turn-retry.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import {
  buildK1Display, createK1Identity, extendK1Display, isK1DisplayFor, k1OriginalRedactions,
  type K1DisplayInput, type K1FieldInput, type K1Part
} from "./decision-surface-envelope.js";
import { contentToText, writePlainOut as writeOut } from "./utils.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { buildDeepResearchPrompt, writeDeepResearchBrief } from "./deep-research.js";
import type { TurnToolCallBudget } from "./turn-tool-call-budget.js";
import { backgroundToolCallBudget, backgroundToolCallAllowanceAvailable, type CapturedBackgroundToolCallBudget } from "./background-tool-call-budget.js";
import { createBackgroundExecutionRecorder } from "./background-execution-receipt.js";
import { dependencyBlocker, taskTreeEvidenceForRoot } from "./task-tree-society/evidence.js";
import { taskTreeBackgroundRetryEligible } from "./task-tree-background-retry.js";
import { backgroundObjectField } from "./background-own-fields.js";
import {
  diffSizeFromStat,
  rankBackgroundBestOfCandidates,
  runBackgroundVerification,
  type BackgroundBestOfAttemptSummary,
  type BackgroundBestOfMetadata
} from "./background-best-of-n.js";
import { captureLaneTranscript, laneTranscriptToHistory, legacyLaneTranscript } from "./lane-transcript.js";
import { ModelCallAccount } from "./model-call-account.js";
import { modelCallChild } from "./turn-cost.js";
import { asSaidMeanwhile, createSteerRegistry, formatSteerRegisteredReceipt, type SteerTarget } from "./steer-delivery.js"; import { homePathMiddleware } from "./home-path.js";
import type { ChatBackgroundWorkflowRunRef } from "./background-workflow-ref.js";
import type { ChatBackgroundTaskStatus } from "./background-tasks.js"; import { canStillRun, createLaneCheckouts, formatLaneElsewhere, thisProcess } from "./lane-checkout-marks.js"; import { freeBackgroundTaskNumber, isUnchangedSince, knownBackgroundArtifacts, isSavedByWindow, knownBackgroundTasks, leaveOpenChatNewest, type KnownEntries } from "./session-controls.js"; import { resolveLiveChatSessionRecordId } from "./session-switch.js"; import { SessionToolApprovals } from "./session-tool-approvals.js";

/** How long an exit waits for a lane whose last answer is in: it fits in the time the full screen has to close. */
const ANSWERED_LANE_EXIT_MS = 1_000;

export interface ChatBackgroundRuntimeInput {
  readonly app: Pick<OmegaApp, "runtime">; /** Is told how to describe an agent on the card that asks about it. */ readonly cards?: CardSources;
  readonly provider: ModelProvider;
  readonly getProvider?: () => ModelProvider;
  readonly memory: MemoryStore;
  /** Where the model of a lane is that starts now, and whether the chat's model may be given the work of one that ran elsewhere. */
  readonly placeOfLane?: () => string;
  readonly mayReadLane?: (task: ChatBackgroundTask) => boolean;
  /** Holds a lane to the words that may go where its model is, also when the chat goes on elsewhere (words-of-chats.ts). */
  readonly atOnePlace?: <T>(work: () => T) => T;
  readonly tools: readonly ToolDefinition[];
  readonly io: ChatCommandIo;
  /**
   * The session's approval channel for lanes, defaulting to `io`. An injected `confirm` opens the
   * surface's approval UI. Shared-runtime lanes may also use the scoped line transport.
   * An isolated gate without `confirm` fails closed; neither path opens a separate terminal reader.
   */
  readonly approvalIo?: ChatCommandIo;
  readonly isTty: boolean;
  readonly json: boolean;
  /** Takes a line that nobody asked for, so that it never stands in an answer (`createBesideAnswer`). Without it `io` gets the line. */
  readonly sayBeside?: (text: string) => void;
  readonly sessionStore: DurableRunStore;
  readonly sessionRecord: DurableRunRecord;
  readonly sessionId: string;
  readonly projectId: string;
  /** The chat user (`--user`); absent names no user. */
  readonly userId?: string;
  readonly workspaceRoot: string;
  /** A project-owned test/verification command gates best-of-N coding attempts. */
  readonly verificationCommand?: string | undefined;
  readonly getAgentSpec: () => AgentSpec;
  readonly getHistory: () => readonly Message[];
  /** @deprecated Lane gates do not read the foreground session's command prefixes. */
  readonly approvedCommandPrefixes?: () => readonly string[];
  /** GATE-CT-018 — the chat conversation's declined write paths, carried into every lane it starts. */
  readonly declinedWritePaths?: string[];
  /** The session mode; a lane can use `auto-edit` only if it was active at launch. */
  readonly permissionMode?: () => ChatPermissionMode;
  readonly browserAutonomy?: () => ChatBrowserAutonomy;
  /** The origin policy the session's browser tools run with; each lane attests it. Required: an omission is a type error, never `unrestricted`. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  readonly maxRetries?: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  /** Current outer-turn ledger. A lane captures this object once at launch. */
  readonly getToolCallBudget?: () => TurnToolCallBudget | undefined;
  /** Fixed roster used when a live roster getter is not supplied. */
  readonly subagents?: readonly ChatSubAgentDescriptor[];
  /** Reads the session roster for each launch, including the current workspace trust decision. */
  readonly getSubagents?: () => readonly ChatSubAgentDescriptor[]; /** The agents that an approved orchestration script may start, where they are others than those of the lanes. */ readonly getScriptSubagents?: () => readonly ChatSubAgentDescriptor[];
  /** Session model ceiling applied to the effective model of a tool-started lane. */
  readonly orgPolicy?: OrgModelPolicy;
  /** Called after a lane has been assigned its worktree and entered the running state. */
  readonly onTaskStarted?: (task: ChatBackgroundTask) => void;
  /** Told once when the workflow of a lane begins to wait for a reply, and once when nothing was heard of a lane for minutes. */
  readonly onLaneNotice?: (event: LaneNotice) => void;
  readonly onTaskSettled?: ChatBackgroundTaskSettlementHandler; /** Hears of each step a background task really takes. */ readonly onTeamWatch?: TeamWatch; /** The full-screen chat: it shows a workflow with its steps, so the chat gets no line for each of them. To hear of the steps is not enough for that. */ readonly showsJobs?: boolean;
  readonly onBackgroundMerged?: ChatBackgroundMergedHandler;
  /**
   * SOC-S2 — told the usage of each model response a lane's run gets (every attempt, also one that later fails or
   * is cancelled), so the chat's `/cost`, `/tokens` and budget sentinel count background and task-tree lanes.
   */
  readonly onLaneUsage?: (
    usage: { readonly inputTokens?: number; readonly outputTokens?: number } | undefined,
    child?: { readonly id: string; readonly model: string; readonly providerId?: string; readonly route?: ModelProvider["route"] }
  ) => void;
  /** W2-00 test seam: injected fs effects for the orphaned-worktree sweep (default: real `$TMPDIR` root). */
  readonly worktreeSweepFs?: WorktreeSweepFsIo;
}

export interface ChatBackgroundMergeRoute {
  readonly taskId: string;
  readonly artifactId: string;
  readonly prompt: string; /** The task's checkout, which the file tools may read until the merge turn ends. */ readonly readRoot?: string;
}

export interface ChatBackgroundMergeUnavailable {
  readonly id: string;
  readonly task?: ChatBackgroundTask;
}

export type ChatBackgroundFollowResult =
  | { readonly ok: true; readonly id: string; readonly status: ChatBackgroundTaskStatus }
  | { readonly ok: false; readonly id: string; readonly reason: "not_found" | "not_running" | "stopped" };

export interface ChatBackgroundRuntime {
  readonly tasks: readonly ChatBackgroundTask[];
  readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
  /** What the sweep of old checkouts removed or kept, in text rows for `/tasks`; empty where they were printed at once. */
  readonly housekeepingNotes: () => readonly string[];
  readonly waitForRunningBackgroundTasks: (maxMs: number) => Promise<void>;
  /** Bounded wait for one selected live lane; unrelated running lanes are never part of the wait. */
  readonly waitForBackgroundTask: (id: string, maxMs: number) => Promise<void>;
  /** Follow one running lane's visible model/tool stream without cancelling the lane. */
  readonly followBackgroundTask: (
    id: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ) => Promise<ChatBackgroundFollowResult>;
  /**
   * Closes this runtime to new lane launches, aborts every live lane, releases registered
   * worktrees, and checkpoints the resulting terminal state. Safe to await more than once.
   */
  readonly shutdown: () => Promise<void>;
  /** How long the full-screen chat waits for a started {@link shutdown}; undefined for its usual limit. */
  readonly exitLimitMs: () => number | undefined;
  /** For an exit that ends before {@link shutdown}: names the lanes it has not dealt with, once. */
  readonly nameLanesLeft: () => void;
  /** Says on stderr which lanes leave work behind at exit, where it is and how to get back to it. */
  readonly reportKeptWork: () => Promise<void>;
  /**
   * Process-exit detach: closes admission and aborts every in-flight lane TRANSPORT (the model
   * fetch dies with the signal, releasing the socket that would otherwise pin the event loop),
   * but deliberately does NOT cancel-and-checkpoint — task records stay "running" so the next
   * session restores them as resumable "stale", the same contract a crashed process leaves.
   * Synchronous and immediate: exit must never wait on a provider that ignores the abort.
   * A lane whose model already gave its last answer is not aborted: {@link settleAnsweredForExit} saves that answer.
   */
  readonly detachForExit: () => void;
  /**
   * After {@link detachForExit}: waits until the lanes whose last answer is in have saved their result, at most `maxMs`.
   * A lane that is not through by then stays resumable, as the others.
   */
  readonly settleAnsweredForExit: (maxMs?: number) => Promise<void>;
  /** `signal`: the stop of the typed command. While the task starts it cancels the task; later the task is on its own. */
  readonly startBackgroundTask: (args: string, commandJson: boolean, signal?: AbortSignal) => Promise<void>;
  /** Starts the researcher lane with the deep-research contract and writes its brief to research/<slug>.md. */
  readonly startDeepResearchTask?: (question: string, commandJson: boolean) => Promise<void>;
  /**
   * GATE-CT-003 — these two RETURN their receipt instead of writing it. A synchronous command
   * receipt belongs to the command that produced it, and only its caller knows where that
   * command's output goes: in the TUI the slash dispatch reads a capture buffer, while this
   * runtime holds the raw process io. Writing here sent "No background task found for X" to a
   * stream the TUI never renders, and the screen fell through to `produced no output`.
   */
  readonly resumeBackgroundTask: (id: string, commandJson: boolean) => Promise<string>;
  readonly cancelBackgroundTask: (id: string, commandJson: boolean) => Promise<string>; /** The tasks that work now with messages of the chat, here and in its other windows (tasks-with-messages.ts). */ readonly tasksWithMessagesOf?: (sessionId: string) => Promise<readonly ChatBackgroundTask[]>; /** Stops tasks and waits for their end. */ readonly stopTasks?: (tasks: readonly Pick<ChatBackgroundTask, "id">[]) => Promise<StoppedTasks>; /** The chat was deleted: its model is given nothing of the tasks that began in it before. */ readonly chatWasDeleted?: (sessionId: string, deletedAt: string) => Promise<void>;
  readonly startBackgroundTaskFromTool: (spec: BackgroundTaskToolStartSpec) => Promise<BackgroundTaskToolStartResult>;
  readonly recordTaskTreeNodeArtifact: (artifact: TaskTreeNodeArtifactInput) => Promise<TaskTreeNodeArtifactResult>;
  readonly prepareMergeTask: (id: string) => ChatBackgroundMergeRoute | ChatBackgroundMergeUnavailable;
  readonly recordMergeReceipt: (input: ChatBackgroundMergeReceiptInput) => Promise<ChatBackgroundArtifact | undefined>;
  readonly checkpointBackgroundArtifacts: () => Promise<void>;
  readonly checkpointBackgroundTasks: () => Promise<void>;
  /**
   * Sends a follow-up to a lane. A running lane is steered: the message folds in at its next
   * tool-result boundary. A settled or stale lane is continued in place: the same task id runs again
   * with its own persisted transcript as history and the message as input, in the same worktree.
   */
  readonly continueBackgroundTask: (request: ChatBackgroundContinueRequest) => Promise<ChatBackgroundContinueResult>;
  /** Starts a lane whose body is not an agent run (a saved workflow). It is listed, cancelled and persisted like any lane. */
  readonly startExternalLane: (spec: ChatBackgroundExternalLaneSpec) => Promise<ChatBackgroundExternalLaneStart>;
  /** Runs an external lane body again on an existing, non-running task record. */
  readonly relaunchExternalLane: (id: string, spec: ChatBackgroundExternalLaneSpec) => Promise<ChatBackgroundExternalLaneStart>; /** The screen shows a workflow with its steps, so the chat needs no line for each of them. */ readonly showsJobs?: true;
  /** `/resume-task` on a stale or failed external lane of `target` asks this resumer for the lane body. */
  readonly registerExternalLaneResumer: (target: string, resumer: ChatBackgroundExternalLaneResumer) => void;
}

/** Who sent a lane follow-up: the operator (slash command) or the main chat agent (tool call). */
export type ChatBackgroundMessageSource = "operator" | "chat-agent";

export interface ChatBackgroundContinueRequest {
  readonly id: string;
  readonly message: string;
  readonly source: ChatBackgroundMessageSource;
}

export type ChatBackgroundContinueRefusal =
  | "background_runtime_shutdown"
  | "cancelled"
  | "not_found"
  | "missing_message"
  | "unknown_agent"
  | "ran_on_own_model" // its words are not for the chat's model of now; the person can continue it
  | "worktree_released" | "open_elsewhere" // another open window runs the lane
  | "task_tree_lane"
  | "workflow_lane"
  | "script_lane"
  | "tool_budget_exhausted";

export type ChatBackgroundContinueResult =
  | {
      readonly ok: true;
      readonly mode: "steered";
      readonly id: string;
      readonly status: "running";
      readonly boundaryReachable: boolean;
      readonly receipt: string;
    }
  | {
      readonly ok: true;
      readonly mode: "continued";
      readonly id: string;
      readonly status: "running";
      readonly attempt: number;
      readonly carriedMessages: number;
      readonly worktree?: { readonly path: string; readonly branch: string; readonly baseRef: string };
      readonly artifactOnly?: true;
    }
  | {
      readonly ok: false;
      readonly id: string;
      readonly reason: ChatBackgroundContinueRefusal;
      readonly status?: ChatBackgroundTaskStatus;
    };

export interface ChatBackgroundExternalLaneContext {
  readonly taskId: string;
  /** Aborted by /cancel-task, shutdown and exit detach. */
  readonly signal: AbortSignal;
  /** Mutates the live task record; call `checkpoint` to persist it. */
  readonly update: (patch: { readonly workflowRun?: ChatBackgroundWorkflowRunRef }) => void;
  readonly checkpoint: () => Promise<void>;
  /** Writes a lane notice to the runtime io (stderr under --json). */
  readonly notify: (text: string) => void;
  /** Tells whoever watches the steps of a workflow and the agents that do them. */
  readonly job?: WorkflowReports;
  /** The steps stand on the screen by name. */
  readonly isShown?: true;
}

/** What a chat can say of a lane that has not ended. */
export type LaneNotice = Extract<TuiNotifyEvent, { readonly kind: "lane-settled" }>;

export interface ChatBackgroundExternalLaneOutcome {
  readonly status: "done" | "failed";
  /** Why it failed, when that was a time limit or that it never began. */
  readonly endReason?: ChildEndReason;
  readonly result?: string;
  readonly error?: string;
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
}

export interface ChatBackgroundExternalLaneSpec {
  readonly target: string;
  readonly task: string;
  readonly workflowRun?: ChatBackgroundWorkflowRunRef;
  /** For each step of a workflow those that it waits for. */
  readonly after?: ReadonlyMap<string, readonly string[]>;
  readonly run: (ctx: ChatBackgroundExternalLaneContext) => Promise<ChatBackgroundExternalLaneOutcome>;
}

export type ChatBackgroundExternalLaneStart =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly reason: string };

export type ChatBackgroundExternalLaneResumer = (task: ChatBackgroundTask) => ChatBackgroundExternalLaneSpec | undefined;

interface ChatBackgroundLaunchExtras {
  readonly continuation?: { readonly message: string; readonly source: ChatBackgroundMessageSource };
  readonly laneOptions?: Pick<BackgroundTaskToolStartSpec,
    "maxToolCalls" | "carryHistory" | "requireReadOnly" | "approvedScriptRoster" | "scriptAgentFingerprint" | "isScriptPermissionApprovalRequired" | "baseRef">;
  readonly admittedModel?: { readonly provider: ModelProvider; readonly base: AgentSpec };
}

export interface ChatBackgroundMergeReceiptInput {
  readonly taskId: string;
  readonly artifactId: string;
  readonly turn: number;
  readonly deltas: readonly ChatBackgroundMergeEditDelta[];
}

const laneAutoEditAtLaunch = new AsyncLocalStorage<boolean>();

/** Resolve the permission mode for a run on the shared chat runtime. */
export function permissionModeForChatRun(mode: ChatPermissionMode): ChatPermissionMode {
  return mode === "auto-edit" && insideBackgroundLane() && laneAutoEditAtLaunch.getStore() === false ? "default" : mode;
}

export async function createChatBackgroundRuntime(input: ChatBackgroundRuntimeInput): Promise<ChatBackgroundRuntime> {
  const getProvider = resolveChatProviderGetter(input);
  const getSubagents = input.getSubagents ?? (() => input.subagents ?? CHAT_SUBAGENTS); const getScriptSubagents = input.getScriptSubagents ?? getSubagents;
  const checkToolLaneAgent = (
    agentId: string, requireReadOnly: boolean, preferredId = agentId,
    approvedRoster?: BackgroundTaskToolStartSpec["approvedScriptRoster"], scriptAgentFingerprint?: string
  ): { ok: true; descriptor: ChatSubAgentDescriptor } | { ok: false; reason: string; error?: string } => {
    const definitionChanged = () => new OrchestrationRosterChangedError(
      `The definition of agent ${JSON.stringify(agentId)} differs from the one recorded for this script lane.`
    );
    try {
      const roster = approvedRoster === undefined ? getSubagents() : readApprovedOrchestrationRoster(getScriptSubagents, approvedRoster);
      const descriptor = roster.find((agent) => agent.id === preferredId)
        ?? roster.find((agent) => agent.id === agentId);
      if (descriptor === undefined) return { ok: false, reason: `unknown_agent:${agentId}` };
      if (requireReadOnly && descriptor.scope !== "read-only") return { ok: false, reason: "agent_not_read_only" };
      if (scriptAgentFingerprint !== undefined) {
        if (descriptor.id !== agentId || roster.filter((agent) => agent.id === agentId).length !== 1) {
          throw definitionChanged();
        }
        // Verify the snapshot used to build the lane, including a copy of its tool list.
        const snapshot = { ...descriptor };
        if (snapshot.toolNames !== undefined) snapshot.toolNames = [...snapshot.toolNames];
        if (snapshot.scope !== "read-only" || orchestrationAgentFingerprint(snapshot) !== scriptAgentFingerprint) {
          throw definitionChanged();
        }
        return { ok: true, descriptor: snapshot };
      }
      return { ok: true, descriptor: approvedRoster === undefined ? descriptor : {
        ...descriptor, ...(descriptor.toolNames !== undefined ? { toolNames: [...descriptor.toolNames] } : {})
      } };
    } catch (error) {
      const refusal = error instanceof OrchestrationRosterChangedError ? error
        : scriptAgentFingerprint !== undefined ? definitionChanged() : undefined;
      return refusal === undefined ? { ok: false, reason: "roster_unavailable" }
        : { ok: false, reason: AGENT_DEFINITION_CHANGED, error: refusal.message };
    }
  };
  const restoredBackgroundArtifacts = restoreBackgroundArtifacts(input.sessionRecord); if (input.cards !== undefined) input.cards.agent = async (id) => { const found = checkToolLaneAgent(id, false); return found.ok ? await agentOnCard({ descriptor: found.descriptor, spec: input.getAgentSpec(), tools: input.tools, workspaceRoot: input.workspaceRoot }) : undefined; };
  const restoredArtifactsByTask = new Map(restoredBackgroundArtifacts.map((artifact) => [artifact.taskId, artifact]));
  const backgroundTasks: ChatBackgroundTask[] = restoreBackgroundTaskRecords(input.sessionRecord, { preserveRunning: true })
    .map((record) => backgroundTaskFromRecord(record, restoredArtifactsByTask.get(record.id)));
  const restoredTaskIds = new Set(backgroundTasks.map((task) => task.id));
  for (const artifact of restoredBackgroundArtifacts) {
    if (!restoredTaskIds.has(artifact.taskId)) {
      backgroundTasks.push(backgroundTaskFromArtifact(artifact));
      restoredTaskIds.add(artifact.taskId);
    }
  }
  /**
   * The one place where a task of this chat is recorded, also a step that a team or the chat itself did: with the place of the
   * model (words-of-chats.ts). A step that the chat's tools do not see looks open to them, and they do it again.
   */
  const keepTask = (task: ChatBackgroundTask): void => {
    const ranAt = input.placeOfLane?.();
    if (ranAt !== undefined) task.ranAt = ranAt; task.chat = chatNow();
    backgroundTasks.push(task);
  };
  const deletedAt = stringOf(ownField(input.sessionRecord.metadata ?? {}, "deletedAt")); if (deletedAt !== undefined) markTasksOfDeleted(backgroundTasks, input.sessionId, deletedAt); let nextBackgroundTaskNumber = nextBackgroundTaskOrdinal(backgroundTasks); const checkouts = createLaneCheckouts(input.io.env ?? process.env); const isChatOpenElsewhere = () => checkouts.isChatOpen(input.sessionId, backgroundTasks.flatMap(({ worktree }) => worktree === undefined ? [] : [worktree.path])); const numberAtOnce = (): number | undefined => isSavedByWindow(input.sessionStore) ? undefined : nextBackgroundTaskNumber++; let lastNumber: Promise<unknown> = Promise.resolve(); const nextTaskNumber = (): Promise<number> => { const next = lastNumber.then(async () => { const number = await freeBackgroundTaskNumber(input.sessionStore, input.sessionRecord.id, nextBackgroundTaskNumber, await isChatOpenElsewhere()); nextBackgroundTaskNumber = number + 1; return number; }); lastNumber = next.catch(() => undefined); return next; }; // one after the other, so two tasks of one moment get two numbers
  // Warn the operator at most once per session that lanes here can only propose changes.
  let warnedArtifactOnlyWorkspace = false;
  // W1-10 — cancel that cancels: one AbortController per launched lane, threaded into the lane's
  // `runtime.run` signal so /cancel-task aborts the in-flight model fetch instead of letting the
  // run spend until it settles and then discarding the result.
  const laneAborts = createBackgroundLaneAbortRegistry(); const inLaneTurn = createLaneTurns(); // ruling 313: this session's lanes reach a provider one at a time (lane-waits.ts, background-lane-gate.ts)
  const laneOutputListeners = new Map<string, Set<(text: string) => void>>();
  const emitLaneOutput = (id: string, text: string): void => {
    const listeners = laneOutputListeners.get(id);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try { listener(text); } catch { /* following a lane must never affect its execution */ }
    }
  };
  // Shutdown closes admission synchronously, before any subsequent lane launch can reach
  // `prepareBackgroundWorktree`. The generation also makes the guard durable if launch setup ever
  // gains an await before that filesystem boundary.
  let acceptingBackgroundLaunches = true;
  let launchGeneration = 0;
  // Launches whose `git worktree add` is still running, so shutdown can give them a bounded window.
  const pendingWorktreeLaunches = new Set<Promise<unknown>>();
  let shutdownPromise: Promise<void> | undefined;
  // Exit detach (society hang-on-exit, 2026-08-05 live audit case 2f): once set, lane settle
  // handlers leave the task record untouched — the durable "running" status is the resume contract.
  let detachedForExit = false;
  // The lanes whose last model answer was in when the exit began. The answer is paid for, so they settle as usual.
  const settlingForExit = new Set<string>();
  const leftForNextSession = (id: string): boolean => detachedForExit && !settlingForExit.has(id);
  // Lane steers: one registry for the session's lanes, one owner id per launch, drained at the lane's
  // own tool-result boundary (never by the main turn's or a society member's boundary).
  const laneSteers = createSteerRegistry();
  let laneSteerSeq = 0;
  const laneSteerOwners = new Map<string, number>();
  /** The lanes whose workflow waited for a reply when the chat closed. */
  const parkedAtExit = new Set<string>();
  const externalLaneResumers = new Map<string, ChatBackgroundExternalLaneResumer>();

  /**
   * The headless line-mode loop historically exited WITHOUT shutting this runtime down, so lanes
   * still streaming when the session ended held their model sockets open and pinned the event loop
   * for minutes after the final answer (case 2f idled 5.5+ minutes, then had to be killed). Detach
   * aborts each lane's in-flight transport so exit is prompt, while leaving records "running" —
   * resumable as "stale" next session, exactly as after a crash. Nothing is awaited here: a
   * provider that ignores the abort cannot hold exit open either.
   */
  const detachForExit = (): void => {
    detachedForExit = true;
    acceptingBackgroundLaunches = false;
    launchGeneration += 1;
    for (const task of backgroundTasks) {
      if (task.status === "running" && task.answered === true) {
        settlingForExit.add(task.id);
      } else if (task.status === "running") {
        // a steer still waiting for this lane's tool boundary is reported with the command that
        // sends it again, as a lane that settles first reports it, instead of being dropped without a word.
        // In a chat that is saved it waits with the lane, which gets it when it is resumed.
        const owner = laneSteerOwners.get(task.id), isKept = !hasNoRecord(input.sessionRecord.id);
        const undelivered = owner === undefined ? [] : isKept ? laneSteers.pending(owner) : laneSteers.flushOwner(owner);
        for (const steer of undelivered) {
          const line = `\n↪ ${task.id} was still running when the session ended — ${isKept ? `your message is kept for it: ${steer.text} — /resume-task ${task.id}` : `not delivered — /continue-task ${task.id} ${steer.text}`}\n`;
          if (input.json) process.stderr.write(sanitizeExternalTerminalText(line)); else writeOut(input.io, line);
        }
        laneAborts.abort(task.id); task.left = true;
      }
    }
  };

  // A record not written yet (session-store-v2 `createDeferred`) stays unwritten for an empty list: a session that
  // ends before its first turn leaves no record. A written one takes the list, which also leaves it newest on exit.
  const shouldCheckpoint = (count: number): boolean =>
    count > 0 || (input.sessionStore as Partial<ChatSessionDeferredCreate>).isUnwritten?.(input.sessionRecord.id) !== true;

  const settleAnsweredForExit = async (maxMs: number = ANSWERED_LANE_EXIT_MS): Promise<void> => {
    const settling = backgroundTasks.filter((task) => settlingForExit.has(task.id));
    if (settling.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, maxMs); });
    await Promise.race([Promise.allSettled(settling.map((task) => task.promise)), limit]);
    clearTimeout(timer);
    for (const task of settling) {
      settlingForExit.delete(task.id);
      delete task.answered; if (task.status === "running") task.left = true;
      laneAborts.abort(task.id); // no-op for a lane that settled
    }
  };

  const knownTasks = knownBackgroundTasks(restoreBackgroundTaskRecords(input.sessionRecord, { preserveRunning: true })), knownArtifacts = knownBackgroundArtifacts(restoredBackgroundArtifacts);
  const artifactsNow = () => backgroundTasks.flatMap((task) => {
    const artifact = backgroundObjectField(task, "artifact");
    return artifact === undefined ? [] : [artifact];
  });
  /** A chat can be deleted while a window has its finished tasks. They leave its list, so no save brings them back. */
  const dropTasksOfDeletedChats = (): void => {
    const file = chatFileOf(input.sessionStore, input.sessionRecord.id)?.file;
    if (file === undefined || backgroundTasks.every(({ status }) => status === "running")) return;
    const isDeleted = isOfDeletedChat(file), ofRecord = input.sessionRecord.metadata?.[CHAT_SESSION_METADATA_KEY];
    const stay = backgroundTasks.filter((task) => task.status === "running" || task.elsewhere === true || !isDeleted({ startedAt: task.startedAt, chat: task.chat ?? (typeof ofRecord === "string" ? ofRecord : undefined) }));
    if (stay.length < backgroundTasks.length) backgroundTasks.splice(0, backgroundTasks.length, ...stay);
  };
  const checkpointBackgroundArtifacts = async (): Promise<void> => {
    dropTasksOfDeletedChats();
    const artifacts = artifactsNow();
    if (!shouldCheckpoint(artifacts.length)) return;
    await persistBackgroundArtifacts(input.sessionStore, input.sessionRecord.id, artifacts, knownArtifacts, (id) => findBackgroundTask(backgroundTasks, id));
  };

  /**
   * One save after the other: each takes the tasks as they are when it begins, so an earlier state never lands over a later
   * one, and all who ask while one is under way share the next.
   */
  let saving: Promise<void> = Promise.resolve(), nextSave: Promise<void> | undefined;
  const checkpointBackgroundTasks = (): Promise<void> => {
    if (nextSave !== undefined) return nextSave;
    const save = saving.then(async () => {
      nextSave = undefined;
      clearTimeout(saveLater); saveLater = undefined;
      const began = performance.now();
      try { await saveBackgroundTasks(); } finally { const now = performance.now(); maySaveAgainAt = now + Math.min(LANE_SAVE_EVERY_MS, (now - began) * 10); }
    });
    nextSave = save;
    saving = save.catch(() => undefined);
    return save;
  };
  let saveLater: NodeJS.Timeout | undefined, maySaveAgainAt = 0;
  /** After a step of a lane. A save writes the whole list, so where it takes long there is one for several steps. */
  const saveStepSoon = (): void => {
    if (nextSave !== undefined || saveLater !== undefined || detachedForExit || shutdownPromise !== undefined) return;
    saveLater = setTimeout(() => { saveLater = undefined; void checkpointBackgroundTasks().catch(() => undefined); }, Math.max(0, maySaveAgainAt - performance.now()));
    saveLater.unref();
  };
  const saveBackgroundTasks = async (): Promise<void> => { dropTasksOfDeletedChats(); if (!shouldCheckpoint(backgroundTasks.length)) return; if (backgroundTasks.some(({ status }) => status === "running")) { const window = await thisProcess(); for (const task of backgroundTasks) if (task.status === "running") task.window = window; }
    await persistBackgroundTaskRecords(
      input.sessionStore,
      input.sessionRecord.id,
      backgroundTasks.map((task) => backgroundTaskToRecord(task)), knownTasks
    );
  };

  if (backgroundTasks.length > 0 && await isChatOpenElsewhere()) { // a task that is interrupted here can run there: only what changes from now on is saved
    for (const [id, text] of knownBackgroundTasks(backgroundTasks.map((task) => backgroundTaskToRecord(task)))) knownTasks.set(id, text);
  } else if (backgroundTasks.some((task) => task.status === "stale")) await checkpointBackgroundTasks();

  // W2-00 — reclaim ORPHANED worktree checkouts (crashed sessions, interrupted tests, settled lanes
  // that kept their checkout). Each is a full ~136MB clone; the leak observed before this sweep was
  // 83GB / 307 checkouts. Conservative: a checkout referenced by ANY durable lane record that is
  // still running or resumable (stale) — including other live sessions sharing this store — is never
  // touched, and neither is anything younger than the age threshold (default 24h,
  // `OMEGA_WORKTREE_SWEEP_MAX_AGE_H`). Runs at startup and after each lane settles; always non-fatal.
  // Under --json, stdout carries only turn records: a script reads one JSON record per turn. The sweep's
  // housekeeping record goes to stderr there, so it is never read as the first turn's answer.
  // A person did not ask about it: `/tasks` tells them (`housekeepingNotes`).
  const housekeepingNotes: string[] = [];
  const sayBeside = (text: string): void => {
    if (input.sayBeside === undefined) writeOut(input.io, text);
    else input.sayBeside(sanitizeExternalTerminalText(text));
  };
  const writeSweepNote = (text: string): void => {
    if (input.json) {
      process.stderr.write(text);
    } else if (input.isTty && input.io.oneShot !== true) {
      housekeepingNotes.push(text);
    } else {
      (input.io.stderr ?? process.stderr).write(text); // stdout is the answer alone
    }
  };
  // Why a checkout stays, by path: it holds work that is saved nowhere else, or git cannot say (`reasonToKeepWorktree`).
  const keptCheckouts = new Map<string, string>(); // `checkouts` knows which of them another open window has
  const mayRemoveCheckout = async (
    worktree: Parameters<typeof reasonToKeepWorktree>[0]["worktree"],
    options: { readonly saved?: Promise<boolean>; readonly withinMs?: number; readonly readings?: Map<string, Promise<unknown>> } = {}
  ): Promise<boolean> => {
    const look = (async () => await options.saved === false ? "its changes could not be saved as a patch"
      : reasonToKeepWorktree({ worktree, ...(options.saved !== undefined ? { uncommittedSaved: true } : {}), ...(options.withinMs !== undefined ? { withinMs: options.withinMs } : {}), ...(options.readings !== undefined ? { readings: options.readings } : {}) }))();
    const reason = await (options.withinMs === undefined ? look : Promise.race([look, new Promise<string>((resolve) => {
      setTimeout(() => resolve("git did not say in time what it holds"), options.withinMs).unref();
    })]));
    if (reason === undefined) keptCheckouts.delete(worktree.path);
    else keptCheckouts.set(worktree.path, reason);
    return reason === undefined;
  };
  const namedCheckouts = new Set<string>();
  let sweeping = false; const laneContainers = createLaneContainers({ sessionId: input.sessionId, env: input.io.env ?? process.env, lanes: backgroundTasks, sleep: input.sleep, mustStay: checkouts.mustStay, say: (text) => { if (input.json || !input.isTty || !acceptingBackgroundLaunches) process.stderr.write(text); else sayBeside(text); } }); // a script reads stdout, and a closing chat has given the screen back
  const sweepOrphanedWorktrees = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    try { const stopContainersIn = new Map<string, () => Promise<boolean>>(); // a chat in line mode ends without giving its checkouts back, so containers can outlive it until here
      const laneRecords: WorktreeSweepLaneRecord[] = []; if (input.worktreeSweepFs === undefined) await tellSavedSwarmWork(input.workspaceRoot, writeSweepNote, input.json);
      const fs = input.worktreeSweepFs ?? createWorktreeSweepFsIo({ workspaceRoot: input.workspaceRoot });
      const candidates = fs.listCandidates();
      const rule = { records: laneRecords, maxAgeMs: resolveWorktreeSweepMaxAgeMs(input.io.env ?? process.env), nowMs: Date.now() };
      // An old checkout is about to go: its patch is taken again, because the checkout can have changed since.
      const patches = new Map<string, ChatBackgroundRecoveryPatch>();
      const old = new Set(selectOrphanedWorktrees({ candidates, ...rule, records: [] }).map((candidate) => candidate.path));
      const needsPatch = (lane: { readonly worktree?: { readonly path: string }; readonly recoveryPatch?: unknown }): boolean =>
        lane.recoveryPatch === undefined || (old.has(lane.worktree?.path ?? "") && !keptCheckouts.has(lane.worktree?.path ?? ""));
      for (const record of await input.sessionStore.list()) {
        const persistedLanes = restoreBackgroundTaskRecords(record);
        let changed = false;
        const lanes = [] as typeof persistedLanes;
        for (const lane of persistedLanes) {
          // This session's lanes are looked at below, as they are in memory.
          const inMemory = record.id === savedUnder(input.sessionRecord.id) && backgroundTasks.some((task) => task.id === lane.id);
          if ((lane.status === "done" || lane.status === "failed" || lane.status === "cancelled") &&
            lane.worktree !== undefined && needsPatch(lane) && !inMemory && !(await checkouts.mustStay(lane.worktree.path))) {
            const recoveryPatch = await exportBackgroundWorktreePatch({
              workspaceRoot: input.workspaceRoot,
              taskId: lane.id,
              worktree: lane.worktree,
              ...(lane.recoveryPatch !== undefined ? { previous: lane.recoveryPatch } : {})
            });
            if (recoveryPatch !== undefined && recoveryPatch !== lane.recoveryPatch) {
              lanes.push({ ...lane, recoveryPatch });
              changed = true;
              continue;
            }
            if (recoveryPatch === undefined && existsSync(lane.worktree.path)) keptCheckouts.set(lane.worktree.path, "its changes could not be saved as a patch");
          }
          lanes.push(lane);
        }
        if (changed) {
          await persistBackgroundTaskRecords(input.sessionStore, record.id, lanes, knownBackgroundTasks(persistedLanes));
        }
        for (const lane of lanes) {
          if (record.id === savedUnder(input.sessionRecord.id) && backgroundTasks.some((task) => task.id === lane.id)) continue;
          if (lane.worktree !== undefined && lane.recoveryPatch !== undefined) patches.set(lane.worktree.path, lane.recoveryPatch); const sessionId = ownField(record.metadata ?? {}, CHAT_SESSION_METADATA_KEY), checkout = lane.worktree?.path; if (checkout !== undefined && typeof sessionId === "string") stopContainersIn.set(checkout, () => laneContainers.stop(lane, checkout, { withinMs: SWEEP_DOCKER_MS, earlierChat: { id: sessionId, lanes } }));
          laneRecords.push({
            status: lane.status,
            ...(lane.worktree !== undefined ? { worktreePath: lane.worktree.path } : {}),
            ...(lane.recoveryPatch !== undefined ? { recoveryPatchPath: lane.recoveryPatch.path } : {})
          });
        }
      }
      // In-memory lanes can be newer than their last durable checkpoint — include them too.
      for (const task of backgroundTasks) {
        if ((task.status === "done" || task.status === "failed" || task.status === "cancelled") &&
          task.worktree !== undefined && needsPatch(task) && !(await checkouts.mustStay(task.worktree.path))) {
          const { path: checkout } = task.worktree;
          if (!(await recoveryPatchSecured(task))) keptCheckouts.set(checkout, "its changes could not be saved as a patch");
        }
        if (task.worktree !== undefined && task.recoveryPatch !== undefined) patches.set(task.worktree.path, task.recoveryPatch); const held = task.worktree?.path; if (held !== undefined) stopContainersIn.set(held, () => laneContainers.stop(task, held, { withinMs: SWEEP_DOCKER_MS }));
        laneRecords.push({
          status: task.status,
          ...(task.worktree !== undefined ? { worktreePath: task.worktree.path } : {}),
          ...(task.recoveryPatch !== undefined ? { recoveryPatchPath: task.recoveryPatch.path } : {})
        });
      }
      // An old checkout goes only when a patch or a branch has all it holds. One that stayed is not looked at again in this process.
      const lanes = new Map(backgroundTasks.flatMap((task) => task.worktree === undefined ? [] : [[task.worktree.path, task.worktree] as const]));
      const { finalize: _atTheEnd, ...each } = fs;
      const outcome = { removedCount: 0, removedBytes: 0 };
      const toLookAt = selectOrphanedWorktrees({ candidates, ...rule }).filter((candidate) => !keptCheckouts.has(candidate.path));
      const swept = new Set(toLookAt.map((candidate) => candidate.path));
      const kept = candidates.map((candidate) => candidate.path).filter((checkout) => old.has(checkout) && keptCheckouts.has(checkout) && !namedCheckouts.has(checkout));
      await Promise.all(Array.from({ length: input.isTty && !input.json && input.io.oneShot !== true ? 1 : 4 }, async () => { // Each checkout starts several Git processes. Avoid blocking keyboard input with a burst of forks.
        for (let next = toLookAt.shift(); next !== undefined; next = toLookAt.shift()) {
          const checkout = next; if (await checkouts.mustStay(checkout.path)) continue; // another open window has it
          const mayGo = () => mayRemoveCheckout(lanes.get(checkout.path) ?? { path: checkout.path }, patches.has(checkout.path) ? { saved: Promise.resolve(true) } : {}); if (!(await mayGo()) || (await stopContainersIn.get(checkout.path)?.() === true && !(await mayGo()))) { // a container can write there until it has stopped
            kept.push(checkout.path);
          } else if (!(await checkouts.mustStay(checkout.path)) && !backgroundTasks.some((task) => task.status === "running" && task.worktree?.path === checkout.path)) { // continued meanwhile: asked last, right before it goes
            const { removedCount, removedBytes } = runWorktreeSweep({ ...rule, fs: { ...each, listCandidates: () => [checkout] } });
            outcome.removedCount += removedCount;
            outcome.removedBytes += removedBytes;
          }
        }
      }));
      for (const checkout of kept) namedCheckouts.add(checkout);
      if (outcome.removedCount > 0) {
        try { fs.finalize?.(); } catch { /* `git worktree prune` is best effort */ }
      }
      const saved = [...patches].flatMap(([checkout, patch]) => swept.has(checkout) && patch.files > 0 && !existsSync(checkout) ? [patch.path] : []);
      const receipt = formatWorktreeSweepReceipt({ ...outcome, kept, saved }, input.json);
      if (receipt.length > 0) {
        writeSweepNote(receipt);
      }
    } catch (error) {
      // Non-fatal housekeeping: a failed sweep must never block startup or a settling lane.
      const reason = (error instanceof Error ? error.message : String(error)).slice(0, 120);
      writeSweepNote(formatWorktreeSweepFailureNote(reason, input.json, chatStyleFor(input.io, input.isTty).dim));
    } finally {
      sweeping = false;
    }
  };

  const emitTaskSettled = (task: ChatBackgroundTask, status: ChatBackgroundTaskSettlementStatus): void => {
    if (input.onTaskSettled === undefined || detachedForExit) { // what a settlement starts belongs to a session that goes on
      return;
    }
    const onTaskSettled = input.onTaskSettled;
    try {
      // The hook runs outside the lane that settled (lane marker and lane approval origin cleared): what it
      // starts, such as a scheduled `on-event background:done` prompt, is the operator's own turn.
      outsideBackgroundLane(() => askingAsLane(undefined, () => onTaskSettled({
        task,
        status,
        eventNames: backgroundTaskSettlementEventNames(task, status),
      })));
    } catch {
      // Settlement hooks must never break background-task checkpointing.
    }
  };

  const asSavedNow = async (task: ChatBackgroundTask | undefined): Promise<ChatBackgroundTask | undefined> => { await lookAtOtherWindows(); return task; }; const waitForRunningBackgroundTasks = async (maxMs: number): Promise<void> => { await lookAtOtherWindows();
    await settleAnswered();
    // One that waits for a reply can do so for days: whoever waits for the lanes at work does not wait for it.
    const live = backgroundTasks.filter((task) => task.status === "running"), running = live.filter((task) => !waitsForReply(task)).map((task) => task.promise);
    if (running.length > 0) {
      await Promise.race([Promise.allSettled(running), input.sleep(maxMs)]);
    } else if (live.length > 0) await input.sleep(Math.min(maxMs, 100));
  };

  /** Lanes of an earlier program whose workflow waits for a reply. Nothing runs for them here, so their stored run is read. */
  const parkedBefore = (): ChatBackgroundTask[] => backgroundTasks.filter((task) => task.status !== "running" && task.elsewhere !== true && task.workflowRun?.runId !== undefined && waitsForReply(task));
  let answeredCheck: Promise<void> | undefined;
  const settleAnswered = (): Promise<void> => answeredCheck ??= (async () => {
    let hasChanged = false;
    for (const task of parkedBefore()) {
      const ref = task.workflowRun!, since = await savedWorkflowSince(ref).catch(() => undefined);
      if (since === undefined || task.workflowRun !== ref || !waitsForReply(task)) continue; // or it was cancelled meanwhile
      hasChanged = true;
      if (since.workflowRun !== undefined) task.workflowRun = since.workflowRun;
      if (since.status === "waiting") continue;
      settleExternal(task, since);
      emitTaskSettled(task, since.status);
    }
    if (hasChanged) await checkpointBackgroundTasks();
  })().finally(() => { answeredCheck = undefined; });

  /** Looks from time to time whether a lane needs the person, as long as there is one that can. */
  let looking: NodeJS.Timeout | undefined;
  const told = new Set<string>();
  const lookAtLanes = (): void => {
    const parked = parkedBefore(), live = input.onLaneNotice === undefined ? [] : backgroundTasks.filter((task) => task.status === "running");
    if (!acceptingBackgroundLaunches || (parked.length === 0 && live.length === 0)) { clearInterval(looking); looking = undefined; return; }
    if (parked.length > 0) void settleAnswered().catch(() => undefined);
    for (const task of live) {
      const { child, stalled } = backgroundTaskAttention(task);
      const status = child?.reason === "reply" ? "waiting" : (stalled?.for ?? 0) >= LANE_STALL_NOTICE_MS ? "stalled" : undefined;
      if (status === undefined) continue;
      const laneId = task.bestOf?.groupId ?? task.id, once = [laneId, status, task.startedAt, ...(status === "waiting" ? task.workflowRun?.resumeKeys ?? [] : [])].join("\n");
      if (told.has(once)) continue;
      told.add(once);
      try { input.onLaneNotice?.({ kind: "lane-settled", laneId, status, task: task.task }); } catch { /* a notice never touches the lane */ }
    }
  };
  const watchLanes = (): void => {
    if (looking !== undefined || (input.onLaneNotice === undefined && parkedBefore().length === 0)) return;
    looking = setInterval(lookAtLanes, LOOK_AT_LANES_MS);
    looking.unref();
  };
  watchLanes();

  /** The end of a lane whose body is no agent. */
  const settleExternal = (task: ChatBackgroundTask, outcome: ChatBackgroundExternalLaneOutcome): void => {
    task.status = outcome.status;
    task.completedAt = new Date().toISOString();
    if (outcome.status === "done") {
      task.result = outcome.result ?? "";
      delete task.error; delete task.endReason;
    } else {
      task.error = (outcome.error ?? "workflow lane failed").slice(0, 400);
      if (outcome.endReason !== undefined) task.endReason = outcome.endReason; else delete task.endReason;
      if (outcome.result !== undefined) task.result = outcome.result; else delete task.result;
    }
  };

  const waitForBackgroundTask = async (id: string, maxMs: number): Promise<void> => {
    const task = findBackgroundTask(backgroundTasks, id);
    if (task?.status === "running" && !waitsForReply(task)) {
      await Promise.race([task.promise.then(() => undefined), input.sleep(maxMs)]);
    }
  };

  /** Whether a patch now holds what the checkout holds. An earlier patch is compared: the checkout can have changed since. */
  const saveRecoveryPatch = async (task: ChatBackgroundTask, readings?: Map<string, Promise<unknown>>): Promise<boolean> => {
    if (task.worktree === undefined) {
      return false;
    }
    const recoveryPatch = await exportBackgroundWorktreePatch({
      workspaceRoot: input.workspaceRoot,
      taskId: task.id,
      worktree: task.worktree,
      ...(task.recoveryPatch !== undefined ? { previous: task.recoveryPatch } : {}),
      ...(readings !== undefined ? { readings } : {})
    });
    if (recoveryPatch !== undefined && recoveryPatch !== task.recoveryPatch) {
      task.recoveryPatch = recoveryPatch;
      await checkpointBackgroundTasks();
    }
    return recoveryPatch !== undefined;
  };

  // A checkout is removed only once its work is safe: a written recovery patch (an empty one when the
  // lane changed nothing), or no checkout left on disk. When git could not export the diff (a timeout,
  // an untracked file over the output cap), the checkout stays on the task record, and the sweep never
  // removes a terminal lane's checkout that has no recovery patch.
  const recoveryPatchSecured = async (task: ChatBackgroundTask, readings?: Map<string, Promise<unknown>>): Promise<boolean> => {
    return await saveRecoveryPatch(task, readings) || task.worktree === undefined || !existsSync(task.worktree.path);
  };
  /** Whether the lane's checkout may go: a patch has its files, and it holds nothing that a patch cannot hold. */
  const mayReleaseLane = async (task: ChatBackgroundTask, withinMs?: number): Promise<boolean> => {
    // Both questions are about the same checkout, and an exit has a second for them.
    const readings = new Map<string, Promise<unknown>>();
    return task.worktree === undefined ||
      mayRemoveCheckout(task.worktree, { saved: recoveryPatchSecured(task, readings), readings, ...(withinMs !== undefined ? { withinMs } : {}) });
  };

  // Many old checkouts can take git a while: the chat opens after 2 s, and the sweep ends behind it.
  await Promise.race([sweepOrphanedWorktrees(), new Promise((resolve) => { setTimeout(resolve, 2_000).unref(); })]);

  const followBackgroundTask = async (
    id: string,
    onOutput: (text: string) => void,
    signal?: AbortSignal,
  ): Promise<ChatBackgroundFollowResult> => {
    const task = findBackgroundTask(backgroundTasks, id);
    if (task === undefined) return { ok: false, id, reason: "not_found" };
    if (task.status !== "running") return { ok: false, id: task.id, reason: "not_running" };
    if (signal?.aborted === true) return { ok: false, id: task.id, reason: "stopped" };
    const listeners = laneOutputListeners.get(task.id) ?? new Set<(text: string) => void>();
    listeners.add(onOutput);
    laneOutputListeners.set(task.id, listeners);
    let stopped = false;
    let abort: (() => void) | undefined;
    try {
      const settled = task.promise.then(() => undefined);
      const stoppedPromise = signal === undefined
        ? undefined
        : new Promise<void>((resolve) => {
            abort = () => { stopped = true; resolve(); };
            signal.addEventListener("abort", abort, { once: true });
          });
      await (stoppedPromise === undefined ? settled : Promise.race([settled, stoppedPromise]));
      if (stopped) return { ok: false, id: task.id, reason: "stopped" };
      return { ok: true, id: task.id, status: task.status };
    } finally {
      if (abort !== undefined && signal !== undefined) signal.removeEventListener("abort", abort);
      listeners.delete(onOutput);
      if (listeners.size === 0) laneOutputListeners.delete(task.id);
    }
  };

  const releaseRegisteredWorktree = async (task: ChatBackgroundTask): Promise<void> => {
    if (task.worktree === undefined) {
      return;
    }
    try {
      if (await checkouts.mustStay(task.worktree.path) || !(await mayReleaseLane(task))) {
        return;
      }
      if (await removeLaneCheckout(task, task.worktree)) {
        delete task.worktree;
      }
    } catch {
      // A failed removal stays on the durable task record for a later explicit retry/sweep.
    }
  };

  /** Its checkout can hold work that is saved nowhere else, and /resume-task goes on in it. */
  const resumableAfterExit = (task: ChatBackgroundTask): boolean =>
    task.status === "stale" || (detachedForExit && task.status === "running");

  const checkoutsNotKept = (): ChatBackgroundTask[] =>
    backgroundTasks.filter((task) => task.worktree !== undefined && !keptCheckouts.has(task.worktree.path) && !checkouts.elsewhere.has(task.worktree.path));
  const checkoutsToRelease = (): ChatBackgroundTask[] => checkoutsNotKept().filter((task) => !resumableAfterExit(task));

  // Git starts slowly on Windows, so an exit with a finished lane has more time there. A lane whose last answer is being saved is one.
  let slowExit = false;
  const looksAtFinishedLaneOnWindows = (): boolean => process.platform === "win32" &&
    (checkoutsToRelease().some((task) => task.status !== "running") || checkoutsNotKept().some((task) => settlingForExit.has(task.id)));
  const exitLimitMs = (): number | undefined => slowExit ? 3_000 : undefined;
  const exitLookMs = (): number => slowExit ? 2_000 : 1_000;

  const keptWorkNote = (kept: readonly ChatBackgroundTask[], saved: readonly ChatBackgroundTask[] = []): string => formatKeptWorkAtExit(
    kept.filter((task) => task.worktree !== undefined && existsSync(task.worktree.path)),
    hasNoRecord(input.sessionRecord.id) ? undefined : input.sessionId,
    saved
  );
  /** The lanes this exit has neither named as kept nor removed yet. */
  let lanesLeft: readonly ChatBackgroundTask[] = []; const lookWhoHasThem = async (): Promise<void> => { await Promise.race([lookAtOtherWindows(), new Promise((resolve) => { setTimeout(resolve, 500).unref(); })]); await checkouts.look(backgroundTasks.flatMap((task) => task.worktree === undefined || task.status === "running" ? [] : [task.worktree.path])); }; // the exit names what it interrupts
  const nameLanesLeft = (): void => {
    process.off("exit", nameLanesLeft);
    process.off("SIGINT", leaveNow);
    const note = keptWorkNote(lanesLeft);
    lanesLeft = [];
    if (note.length === 0) return;
    // The process may end right after this.
    try { writeSync(2, note); } catch { process.stderr.write(note); }
  };
  /** A second Ctrl-C ends the exit at once. */
  const leaveNow = (): void => { process.exit(130); };

  /** One line on stderr at exit: which lanes leave work behind, where it is and how to get back to it. */
  const reportKeptWork = async (options: { readonly releasing?: boolean; readonly withinMs?: number } = {}): Promise<void> => {
    const releasing = options.releasing === true;
    if (!releasing) slowExit = looksAtFinishedLaneOnWindows();
    let looked = checkoutsNotKept();
    const isKept = (task: ChatBackgroundTask): boolean => task.worktree !== undefined && keptCheckouts.has(task.worktree.path) && !checkouts.elsewhere.has(task.worktree.path);
    lanesLeft = backgroundTasks.filter((task) => looked.includes(task) || isKept(task));
    if (lanesLeft.length > 0) process.once("exit", nameLanesLeft);
    // The full-screen chat ends the process some time after an exit: a lane git has not answered for by then stays, and is named.
    const withinMs = options.withinMs ?? exitLookMs(); await lookWhoHasThem(); looked = checkoutsNotKept(); lanesLeft = backgroundTasks.filter((task) => looked.includes(task) || isKept(task));
    await Promise.all(looked.map((task) => releasing && !resumableAfterExit(task) ? mayReleaseLane(task, withinMs) : mayRemoveCheckout(task.worktree!, { withinMs })));
    const saved = releasing ? checkoutsToRelease() : [];
    const note = keptWorkNote(backgroundTasks.filter(isKept), saved);
    lanesLeft = saved;
    if (note.length > 0) process.stderr.write(note);
    if (options.releasing !== true) { nameLanesLeft(); checkouts.end(); if (backgroundTasks.some(({ left }) => left === true)) await checkpointShutdownState(); } // the line chat saves nothing after this
  };

  const checkpointShutdownState = async (): Promise<void> => {
    // Teardown is fail-safe: durable persistence is attempted for both views, but an unavailable
    // store must not keep terminal/UI cleanup from completing.
    // The lists belong to the chat that this window was started with, also when it has another one open by now (`/new`, `/fork`,
    // `/rewind`, `/resume`). That chat was not used then, so it is written only when one of its tasks has changed.
    const isOpen = resolveLiveChatSessionRecordId(input.sessionStore, input.sessionRecord.id) === input.sessionRecord.id;
    const areSaved = isUnchangedSince(knownTasks, knownBackgroundTasks(backgroundTasks.map((task) => backgroundTaskToRecord(task)))) && isUnchangedSince(knownArtifacts, knownBackgroundArtifacts(artifactsNow()));
    if (isOpen || !areSaved) await Promise.allSettled([checkpointBackgroundArtifacts(), checkpointBackgroundTasks()]);
    if (!isOpen) await leaveOpenChatNewest(input.sessionStore, input.sessionRecord.id);
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }

    // This assignment is deliberately before any async teardown work. A lane that starts after
    // this point is rejected before it can create a worktree; a lane already launched has a task
    // record and is included in the cancellation/release pass below.
    acceptingBackgroundLaunches = false;
    launchGeneration += 1;

    slowExit = looksAtFinishedLaneOnWindows();
    if (checkoutsNotKept().length > 0) process.once("SIGINT", leaveNow);
    const settling: Promise<void>[] = [];
    for (const task of backgroundTasks) {
      if (task.status === "running" && detachedForExit) {
        settling.push(task.promise); // left for the next session, not cancelled
      } else if (task.status === "running" && waitsForReply(task)) {
        // Its run is in its own store and goes on when it is answered: the lane waits again in the next session.
        parkedAtExit.add(task.id); task.left = true;
        laneAborts.abort(task.id);
        settling.push(task.promise);
      } else if (task.status === "running") {
        task.status = "cancelled";
        task.completedAt = new Date().toISOString();
        task.error = "cancelled during background runtime shutdown";
        delete task.result;
        delete task.artifact;
        laneAborts.abort(task.id);
        settling.push(task.promise);
      }
    }

    // Let `stop()` return before invoking git filesystem work. The lifecycle entrypoints await this
    // promise, while the synchronous gate/abort above prevents a late background launch meanwhile.
    shutdownPromise = Promise.resolve().then(async () => {
      // Both fit in the time the full screen has: what an answered lane takes to save is left out of the time for git.
      const started = Date.now();
      await settleAnsweredForExit();
      await reportKeptWork({ releasing: true, withinMs: Math.max(250, exitLookMs() - (Date.now() - started)) });
      // A launch may be mid-`git worktree add` (it is async now). Give it the same bounded window the
      // settling lanes get; its own generation check then releases the checkout it just made.
      if (pendingWorktreeLaunches.size > 0) {
        await Promise.race([
          Promise.allSettled([...pendingWorktreeLaunches]).then(() => undefined),
          Promise.resolve().then(() => input.sleep(1_500)).catch(() => undefined)
        ]);
      }
      await stopContainersAtQuit(settling); for (const task of checkoutsToRelease()) {
        // A completed/stale/failed task can still hold a registered checkout. One whose work is saved goes with
        // the chat; one that holds more stays, and the exit has named it. A task the next session can resume keeps its own.
        await releaseRegisteredWorktree(task);
      }
      await checkpointShutdownState();
      if (settling.length > 0) {
        // A provider may ignore cancellation. Do not hold normal exit or a signal handler forever;
        // the admission barrier and first synchronous release pass make a late settlement harmless.
        await Promise.race([
          Promise.allSettled(settling).then(() => undefined),
          Promise.resolve().then(() => input.sleep(1_500)).catch(() => undefined)
        ]);
      }

      // A just-aborted child can briefly hold its checkout. Retry after the bounded settlement
      // window, then checkpoint the exact terminal record one final time.
      for (const task of checkoutsToRelease()) {
        await releaseRegisteredWorktree(task);
      }
      await checkpointShutdownState(); checkouts.end();
      nameLanesLeft();
    });
    return shutdownPromise;
  };

  const runsInAnotherWindow = async (task: ChatBackgroundTask): Promise<boolean> => { await lookAtOtherWindows(); return backgroundTasks.some((other) => other.elsewhere === true && (other === task || (task.bestOf !== undefined && other.bestOf?.groupId === task.bestOf.groupId))); }; const discardUnlaunchedTask = (record: ChatBackgroundTask): void => {
    const index = record.worktree === undefined ? backgroundTasks.indexOf(record) : -1; // a checkout that stayed holds somebody's work, and only the record says where
    if (index >= 0) {
      backgroundTasks.splice(index, 1);
    }
  };

  const launchBackgroundTask = (...launch: Parameters<typeof launchBackgroundTaskAsLane>) => runAsBackgroundLane(() => launchBackgroundTaskAsLane(...launch)); const launchBackgroundTaskAsLane = async ( // an artifact-only lane runs on the chat's runtime: its stop is the lane's, not the session's
    record: ChatBackgroundTask,
    descriptor: ChatSubAgentDescriptor,
    resume: boolean,
    capturedBudget?: CapturedBackgroundToolCallBudget,
    // F-TREE-08 — a dependent task-tree lane's checkout starts from its dependencies' work, and a
    // read-only lane with such a base gets a checkout too, so it reads that work instead of HEAD.
    laneBase?: { readonly commit: string; readonly from: string },
    extras?: ChatBackgroundLaunchExtras,
  ): Promise<ChatSubAgentDescriptor | undefined> => {
    const continuation = extras?.continuation;
    const laneOptions = extras === undefined ? undefined : ownField(extras, "laneOptions");
    const maxToolCalls = laneOptions === undefined ? undefined : ownField(laneOptions, "maxToolCalls");
    const carryHistory = laneOptions === undefined ? undefined : ownField(laneOptions, "carryHistory");
    const requestedBaseRef = laneOptions === undefined ? undefined : ownField(laneOptions, "baseRef");
    const approvedRoster = laneOptions === undefined ? undefined : ownField(laneOptions, "approvedScriptRoster");
    const scriptAgentFingerprint = laneOptions === undefined ? undefined : ownField(laneOptions, "scriptAgentFingerprint");
    const isScriptPermissionApprovalRequired = laneOptions === undefined ? undefined : ownField(laneOptions, "isScriptPermissionApprovalRequired");
    const requireReadOnly = approvedRoster !== undefined || scriptAgentFingerprint !== undefined || ownField(record, "scriptLane") !== undefined
      || (laneOptions !== undefined && ownField(laneOptions, "requireReadOnly") === true);
    const generation = launchGeneration;
    if (!acceptingBackgroundLaunches) {
      return undefined;
    }
    const allowsAutoEdit = input.permissionMode?.() === "auto-edit"; laneContainers.starts(record, record.worktree !== undefined);
    // P1 — the checkout runs off the event loop with a deadline (background-worktrees.ts); the TUI
    // keeps rendering and reading keys while git works.
    const preparing = checkouts.begin<ChatBackgroundWorktreeResult>(record.worktree !== undefined
      ? Promise.resolve({ ok: true as const, worktree: record.worktree })
      : continuation !== undefined // a continued lane never gets a new checkout: same worktree, or artifact-only again
        ? Promise.resolve({ ok: false as const, reason: record.worktreeUnavailableReason ?? "read_only_agent" })
        : descriptor.scope === "all" || laneBase !== undefined || requestedBaseRef !== undefined
        ? prepareBackgroundWorktree({
            workspaceRoot: input.workspaceRoot,
            sessionId: input.sessionId,
            taskId: record.id,
            ...(laneBase !== undefined ? { base: laneBase } : {}),
            ...(laneBase === undefined && requestedBaseRef !== undefined ? { baseRef: requestedBaseRef } : {})
          })
        : Promise.resolve({ ok: false as const, reason: "read_only_agent" }));
    pendingWorktreeLaunches.add(preparing);
    let worktreeResult: Awaited<typeof preparing>;
    try {
      worktreeResult = await preparing;
    } finally {
      pendingWorktreeLaunches.delete(preparing);
    }
    // Shutdown began, or the operator ran /cancel-task, while git was checking out. The launch never
    // registered this checkout, so it releases it itself — and a cancelled lane must stay cancelled
    // rather than start running unattended once the checkout lands.
    const cancelledDuringCheckout = record.status === "cancelled";
    if (!acceptingBackgroundLaunches || generation !== launchGeneration || cancelledDuringCheckout) {
      if (worktreeResult.ok) {
        try {
          // A person can have worked in it while its setup ran. A checkout that stays has to be on the record.
          // One line names it, because the receipt of the cancel, or the line of the exit, is out already.
          // Git is asked only here, where nobody waits for the answer.
          record.worktree = worktreeResult.worktree;
          if (await mayReleaseLane(record) && await removeLaneCheckout(record, worktreeResult.worktree)) {
            delete record.worktree;
          } else if (keptCheckouts.has(worktreeResult.worktree.path)) {
            sayOfCheckout(`\n${keptWorkNote([record])}`);
          }
          await checkpointBackgroundTasks();
        } catch {
          // The startup sweep reclaims a checkout this could not remove.
        } finally { await checkouts.rest(worktreeResult.worktree.path); }
      }
      return undefined;
    }
    const worktree = worktreeResult.ok ? worktreeResult.worktree : undefined;
    const worktreeUnavailableReason = worktreeResult.ok ? undefined : worktreeResult.reason;
    // A write-scoped ("all") lane that could not get an isolated worktree for an ENVIRONMENTAL
    // reason (e.g. the workspace is not a git repo) was blocked from its file deliverable. That
    // degradation must reach the operator — not just the sub-agent prompt — so record it and
    // warn once up-front (fail-closed reporting; the worktree safety gate itself is unchanged).
    const environmentalWorktreeBlock =
      worktreeUnavailableReason !== undefined && worktreeUnavailableReason !== "read_only_agent";
    if (environmentalWorktreeBlock && !warnedArtifactOnlyWorkspace) {
      warnedArtifactOnlyWorkspace = true;
      sayBeside(formatBackgroundArtifactOnlyWorkspaceNotice(worktreeUnavailableReason, input.json));
    }
    const backgroundDescriptor: ChatSubAgentDescriptor = {
      ...descriptor,
      scope: worktree === undefined ? "read-only" : descriptor.scope,
      instructions: worktree === undefined
        ? `${descriptor.instructions}\n\nFor background lanes without an isolated worktree, produce a reviewable artifact only. Do not modify files, do not run mutating commands, and do not assume changes can merge automatically.`
        : descriptor.scope === "read-only"
          ? `${descriptor.instructions}\n\nThis read-only background lane runs on a checkout of the work it depends on. Read and check that work; do not modify files and do not merge. Produce a reviewable artifact with what you checked, the evidence, risks, and next steps.`
          : `${descriptor.instructions}\n\nThis background lane runs inside an isolated git worktree. Work only in that worktree, do not touch the main checkout, do not push, and do not merge. Produce a reviewable artifact with changed files, verification, risks, and next steps.`
    };
    const provider = extras?.admittedModel?.provider ?? getProvider();
    // SEC-3: a lane's agent is not offered the lane-control tools (tool-surface.ts CHAT_LANE_WITHHELD_TOOL_NAMES).
    const sub = buildChatSubAgent(backgroundDescriptor, extras?.admittedModel?.base ?? input.getAgentSpec(), chatLaneTools(input.tools));
    const launchProvenance = {
      sessionId: input.sessionId,
      projectId: input.projectId,
      durableRunRecordId: input.sessionRecord.id,
      agentId: sub.spec.id,
      model: sub.spec.model,
      providerId: provider.id,
      mode: worktree === undefined ? "artifact-only" as const : "isolated-worktree" as const,
      resumed: resume
    };
    // A continued lane's history is its own transcript, never the parent chat's. So is that of a resumed one that has saved a step;
    // one that has not gets the chat's again, because the task alone does not say what the chat was about.
    // Own fields only: a record without its own transcript must not replay one a polluted Object.prototype holds.
    const ownTranscript = continuation !== undefined || resume ? ownField(record, "transcript") : undefined;
    const goesOn = continuation !== undefined || ownTranscript !== undefined;
    const carried = goesOn
      ? laneTranscriptToHistory(ownTranscript ?? legacyLaneTranscript(record))
      : carryHistory === false ? [] : [...input.getHistory()];
    const transcriptAttempts = goesOn ? (ownTranscript?.attempts ?? 1) + 1 : 1;
    const priorReceipt = goesOn ? record.executionReceipt : undefined;
    record.status = "running"; const ranAt = input.placeOfLane?.(); if (ranAt !== undefined) record.ranAt = ranAt;
    record.startedAt = new Date().toISOString();
    record.carriedTurns = carried.filter((message) => message.role === "user").length; record.chat = chatNow(); delete record.chatDeleted; if (goesOn) record.continued = true; else delete record.continued;
    record.promise = Promise.resolve();
    delete record.completedAt;
    delete record.result;
    delete record.error; delete record.endReason;
    delete record.answered;
    // The checkout changes again from here, so an earlier attempt's patch no longer covers it.
    delete record.recoveryPatch;
    delete record.artifact;
    if (worktree !== undefined) {
      record.worktree = worktree;
      delete record.artifactOnly;
      delete record.worktreeUnavailableReason;
    } else {
      delete record.worktree;
      record.artifactOnly = true;
      if (environmentalWorktreeBlock) {
        record.worktreeUnavailableReason = worktreeUnavailableReason;
      } else {
        delete record.worktreeUnavailableReason;
      }
    }
    try {
      input.onTaskStarted?.(record);
    } catch {
      // HUD observers are best-effort and must never prevent a lane from running.
    }
    const laneSignal = laneAborts.register(record.id);
    // Capture once, while the spawning tool still owns its outer turn. A later turn replaces the
    // controller pointer but cannot mutate this object, so the running lane is never replenished.
    const capturedTurnBudget = capturedBudget !== undefined ? capturedBudget.turn : input.getToolCallBudget?.();
    const laneToolCallBudget = capturedBudget !== undefined ? capturedBudget.lane : backgroundToolCallBudget(capturedTurnBudget);
    const executionRecorder = createBackgroundExecutionRecorder({
      availableTools: sub.spec.tools ?? [],
      knownTools: input.tools.map((tool) => String(tool.name)),
      budgetSnapshot: () => capturedTurnBudget?.snapshot(),
      ...(priorReceipt !== undefined ? { prior: priorReceipt, attemptKind: continuation !== undefined ? "continue" as const : "resume" as const } : {})
    });
    record.executionReceipt = executionRecorder.snapshot();
    const steerOwner = ++laneSteerSeq;
    laneSteerOwners.set(record.id, steerOwner);
    // Messages that waited when the lane was cut off: it gets them at its next step, as it would have then.
    for (const { text, source } of ownField(record, "pendingSteers") ?? []) laneSteers.register({ ownerId: steerOwner, text, target: { kind: "lane", taskId: record.id, source }, nowMs: Date.now() });
    const laneContextLines = (): string[] => [
        ...(worktree === undefined
          ? [
              "Return a concise reviewable artifact that can be inspected with /task and merged with /merge-task.",
              "This lane is artifact-only: do not modify files, do not run mutating commands, and do not assume you can ask follow-up questions.",
              worktreeUnavailableReason !== undefined && worktreeUnavailableReason !== "read_only_agent"
                ? `Worktree isolation unavailable: ${worktreeUnavailableReason}`
                : ""
            ].filter((part) => part.length > 0)
          : [
              "You are running in an isolated git worktree for this background lane.",
              `Worktree path: ${worktree.path}`,
              `Branch: ${worktree.branch}`,
              `Base: ${worktree.baseRef}`,
              ...(worktree.baseFrom !== undefined
                ? [`This checkout starts from the work of ${worktree.baseFrom}: its files already hold that work, uncommitted changes included.`]
                : []),
              descriptor.scope === "read-only"
                ? "This checkout is read-only for you: read and check it. Do not modify files, push, or merge."
                : "You may edit files and run verification in this worktree only. Do not push, merge, or modify the main checkout.",
              "Return a concise reviewable artifact that can be inspected with /task and merged with /merge-task."
            ])
    ];
    const laneInput = (continuation !== undefined
        ? [
            `Continue background ${descriptor.name} lane ${record.id}.`,
            continuation.source === "operator" ? "Follow-up from the operator:" : "Follow-up from the main chat agent:",
            continuation.message,
            "",
            ...laneContextLines()
          ]
        : [
            resume
              ? `Resume this background ${descriptor.name} lane from a durable stale record.`
              : `Run this as a background ${descriptor.name} lane.`,
            `Task id: ${record.id}`,
            `Task: ${record.task}`,
            "",
            ...laneContextLines()
          ]).join("\n");
    const runInput: RunInput = { input: laneInput, ...turnOriginRunFields(withTurnOrigin({ role: "user", content: laneInput }), laneInput),
      sessionId: input.sessionId,
      workspaceId: input.projectId,
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      ...(carried.length > 0 ? { history: carried.map((message) => withTurnOrigin(message)) } : {}),
      // W1-10 — the lane's abort signal: /cancel-task aborts THIS run's in-flight model fetch.
      signal: laneSignal
    };
    const createdLane = worktree === undefined
      ? undefined
      : createBackgroundApp({
          sandboxRoot: worktree.path,
          sub,
          provider,
          memory: input.memory,
          io: input.approvalIo ?? input.io,
          isTty: input.isTty,
          json: input.json,
          getSubagents: getScriptSubagents,
          ...(input.declinedWritePaths !== undefined ? { declinedWritePaths: input.declinedWritePaths } : {}),
          permissionMode: () => {
            const mode = levelInFolder(input.permissionMode?.() ?? "default", { workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env });
            return mode === "auto-edit" && !allowsAutoEdit ? "default" : mode;
          },
          ...(input.browserAutonomy !== undefined ? { browserAutonomy: input.browserAutonomy } : {}),
          browserOriginPolicy: input.browserOriginPolicy,
          ...(input.preActionAuthorizer !== undefined ? { preActionAuthorizer: input.preActionAuthorizer } : {}),
          // Keyed to the SESSION's workspace — the directory the operator actually answered the trust
          // ceremony for — not to `worktree.path`, which is a fresh temporary checkout with no decision.
          trustAllowsAutoApprovals: directoryTrustAutoApprovalGate({
            workspaceRoot: input.workspaceRoot,
            env: input.io.env ?? process.env
          }),
          laneEnvironment: createLaneEnvironment({ laneId: `${input.sessionId}/${record.id}` }).variables, onCommand: () => laneContainers.ranCommand(record.id),
          executionId: record.id, workspaceRoot: input.workspaceRoot
        });
    const backgroundApp = createdLane?.app ?? input.app;
    if (createdLane !== undefined) {
      // The isolated-worktree lane's own attestation, sealed against the controller it just built.
      // An artifact-only lane reuses the chat's app, whose controller the TUI attests every turn.
      record.surfaceParity = createdLane.surfaceParity;
    }
    let attemptLeftNoTrace = true;
    let lastCommitted: readonly Message[] | undefined;
    const captureTranscript = (messages: readonly Message[]): void => {
      try {
        // Omega's own instruction to go on is no word of the conversation.
        const asked = goesOn && continuation === undefined ? messages.map((message) => message.role === "user" && contentToText(message.content) === laneInput).lastIndexOf(true) : -1;
        record.transcript = captureLaneTranscript({
          messages: asked < 0 ? messages : messages.filter((_, at) => at !== asked),
          // A continued run's history IS the prior transcript, so the capture keeps all of it.
          prompt: contentToText(goesOn ? carried[0]?.content ?? "" : runInput.input),
          carriedCount: goesOn ? 0 : carried.length,
          attempts: transcriptAttempts
        });
      } catch {
        // A transcript is a convenience for /continue-task; it never fails the lane.
      }
    };
    const laneNotice = (text: string): void => {
      const line = text.endsWith("\n") ? text : `${text}\n`;
      if (input.json) {
        process.stderr.write(sanitizeExternalTerminalText(line));
      } else {
        sayBeside(line);
      }
    };
    const settleLaneSteers = (outcome: "done" | "failed" | "cancelled"): void => {
      if (laneSteerOwners.get(record.id) === steerOwner) {
        laneSteerOwners.delete(record.id);
      }
      const undelivered = laneSteers.flushOwner(steerOwner);
      delete record.pendingSteers;
      if (undelivered.length === 0 || outcome === "cancelled") {
        return;
      }
      // Judge scope cut: no auto-continue on settle. Report it with the command that sends it again.
      for (const steer of undelivered) {
        laneNotice(`↪ ${record.id} ${outcome} before your message reached a tool boundary — not delivered — /continue-task ${record.id} ${steer.text}`);
      }
    };
    // An artifact-only lane runs on the CHAT's runtime and would inherit its interactive adversarial
    // verifier: re-drives and a caveat no one is watching (measured: 4 verifier calls per lane, then
    // a failed lane). Lanes run without it — the isolated-worktree lane already wires none — unless
    // the operator opts in with OMEGA_BACKGROUND_LANE_VERIFY=1.
    const laneVerifies = (input.io.env ?? process.env).OMEGA_BACKGROUND_LANE_VERIFY === "1";
    // Both lane types label requests from shared tools; the worktree gate keeps its own grant policy.
    const onApproval = (origin: string | undefined): void => {
      if (origin === undefined) delete record.approvalOrigin;
      else record.approvalOrigin = origin;
    };
    const laneConfirm = createdLane === undefined
      ? laneScopeAtChatGate(input, record.id, sub.spec.name, laneSignal, onApproval)
      : laneOriginConfirm(record.id, sub.spec.name, laneSignal, onApproval);
    let dispatchAdmitted = false; const laneOf = laneHelper(record); const { watch, asks } = hearLane(record, laneOf, input.onTeamWatch), told = memberStepHooks(watch, laneOf);
    record.promise = callsOfChat(record.chat ?? chatNow(), () => besideTheTurns(input.memory, () => (input.atOnePlace ?? ((work) => work()))(() => runTurnWithRetry({
      run: () => laneAutoEditAtLaunch.run(allowsAutoEdit, () => askingAsLane(laneConfirm, () => inLaneTurn(record, provider, laneSignal, async (leftProvider) => { // each attempt waits its turn before `run` assembles context
        attemptLeftNoTrace = true;
        delete record.answered;
        if (requireReadOnly) {
          // The roster and workspace trust can change in the gate queue or during retry backoff.
          const checked = checkToolLaneAgent(descriptor.id, true, descriptor.id, approvedRoster, scriptAgentFingerprint);
          if (!checked.ok) {
            if (checked.reason === AGENT_DEFINITION_CHANGED) throw new OrchestrationRosterChangedError(checked.error);
            throw Object.assign(new Error(checked.reason), { retryable: false });
          }
        }
        // Automatic approval can lapse in the model gate queue, even with the same roster.
        if (isScriptPermissionApprovalRequired?.()) throw new ScriptPermissionApprovalRequiredError();
        const admitLaneDispatch = (): void => { if (isScriptPermissionApprovalRequired?.()) throw new ScriptPermissionApprovalRequiredError(); dispatchAdmitted = true; askedTheModel.add(record.id); asks("sent"); }; // charged once a model request is sent
        const { onLaneUsage } = input;
        // The lane's calls are its own spend, not the turn's that started it. A runtime whose provider is not metered has
        // no calls to count, and its responses are then the only reading.
        const noProgress = createNoProgressWatch(); const laneCalls = new ModelCallAccount((call) => onLaneUsage?.(call.usage, modelCallChild(record.id, call))); tellTurn(watch, record.id);
        if (laneVerifies) LOOKED_AT_RUNS.add(runInput);
        return asHelper(laneOf, () => laneCalls.run(() => backgroundApp.runtime.run(sub.spec, runInput, { beforeFirstModelDispatch: admitLaneDispatch, ...told,
          onModelResponse: (response, context) => {
            leftProvider(); asks("over"); // release the first-model-call gate before forwarding usage
            if ((response.toolCalls?.length ?? 0) === 0 && response.handoff === undefined) record.answered = true;
            else delete record.answered;
            if (laneCalls.calls.length === 0) onLaneUsage?.(response.usage, {
              id: record.id,
              model: context.model,
              providerId: context.providerId,
              ...(context.route !== undefined ? { route: context.route } : {})
            });
          },
          ...(laneToolCallBudget !== undefined ? { toolCallBudget: laneToolCallBudget } : {}),
          ...(maxToolCalls !== undefined ? { maxToolCalls } : {}),
          ...(laneVerifies ? {} : { skipAdversarialVerify: true }),
          // A background agent may execute only the schemas in its scoped sub-agent definition.
          strictToolAllowlist: true,
          onModelStreamEvent: (event) => {
            if (backgroundStreamEventLeavesTrace(event)) {
              attemptLeftNoTrace = false;
              asks("answers");
            }
            const content = event.kind === "model.stream.delta" || event.kind === "model.stream.reasoning"
              ? sanitizeExternalTerminalText(contentToText(event.content))
              : event.kind === "model.stream.tool_call" && event.toolCall !== undefined
                ? `\n▶ ${sanitizeExternalTerminalText(String(event.toolCall.name))}\n`
                : event.kind === "model.stream.failed"
                  ? "\n✗ background lane stream failed\n"
                  : "";
            if (content.length > 0) emitLaneOutput(record.id, content);
          },
          onToolExecutionStarted: (call) => { noProgress.began(call.id); told.onToolExecutionStarted?.(call); },
          onToolResult: (result, context) => {
            attemptLeftNoTrace = false;
            executionRecorder.observe(result);
            const wasStopped = noProgress.stopped(), stop = laneToolCallBudget === undefined && !personTypesLines(input.io) ? undefined : noProgressStop(noProgress, context?.call, result, undefined, context?.runId);
            if (stop !== undefined && !wasStopped) laneNotice(`${record.id} stops: its last ${noProgress.inARow()} steps brought nothing new.`);
            const deliveries = laneSteers.deliverLaneBoundary(steerOwner, record.id);
            if (deliveries.length > 0) {
              executionRecorder.noteSteerDelivered(deliveries.length);
            }
            record.executionReceipt = executionRecorder.snapshot();
            const question = noProgressQuestion(noProgress); if (deliveries.length === 0 && question.length === 0) {
              return stop;
            }
            for (const delivery of deliveries) {
              laneNotice(delivery.receipt);
            }
            const steers = [...deliveries.map(asSaidMeanwhile), ...question];
            return stop === undefined ? steers : { ...stop, messages: [...steers, ...stop.messages] };
          },
          onTurnCommitted: ({ messages }) => {
            lastCommitted = messages;
            // Each call stands here with its result, and a message that came meanwhile too: both are saved as one.
            captureTranscript(messages);
            keepPendingSteers(record, steerOwner);
            saveStepSoon();
            asks("sent"); // the results go to the model now
          },
        })), laneSignal);
      }))),
      maxRetries: input.maxRetries ?? DEFAULT_CHAT_MAX_RETRIES,
      signal: laneSignal,
      attemptLeftNoTrace: () => attemptLeftNoTrace,
      sleep: (ms, signal) => sleepForBackgroundRetry(input.sleep, ms, signal),
    })))).then(async (run) => {
      laneAborts.release(record.id); // settled on its own — drop the controller
      executionRecorder.settle();
      record.executionReceipt = executionRecorder.snapshot();
      captureTranscript(run.messages);
      if (leftForNextSession(record.id)) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (record.status === "cancelled") {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      // The lane stays "running" until its artifact exists. Git summarizes the checkout first, which
      // takes real time under load; reporting "done" before it made `/tasks` say done while `/task`
      // and `/merge-task` still answered no_artifact. A cancel or a shutdown that lands in that
      // window wins, and the lane never reports done.
      const cancelledMeanwhile = (): boolean => record.status === "cancelled";
      let result = answerOf(run).trim();
      // A deep-research lane is done only once its brief is on disk. The record owes the brief until then, so a failed
      // or interrupted lane still writes it after /resume-task, in this session or a later one.
      const briefQuestion = ownField(record, "briefQuestion");
      if (briefQuestion !== undefined) {
        const receipt = await writeDeepResearchBrief({ workspaceRoot: input.workspaceRoot, question: briefQuestion, result });
        result = `${result}\n\nDeep research file receipt: ${JSON.stringify(receipt)}`;
        delete record.briefQuestion;
      }
      if (record.bestOf?.role === "attempt" && record.worktree !== undefined) {
        const verification = await runBackgroundVerification({ command: record.bestOf.verifyCommand, cwd: record.worktree.path });
        record.bestOf = { ...record.bestOf, verification };
      }
      let completedWorktree: ChatBackgroundArtifact["worktree"];
      if (record.worktree !== undefined) {
        completedWorktree = await summarizeBackgroundWorktree(record.worktree);
        // Shutdown or a cancel may have released the checkout while git summarized it: never
        // re-attach a released checkout to the durable record.
        if (record.worktree !== undefined && !cancelledMeanwhile()) {
          record.worktree = completedWorktree;
          // A clean checkout has no merge payload. Release it immediately; the artifact below keeps
          // its branch and empty-diff evidence. Changed worktrees remain available for merge review.
          if (backgroundWorktreeIsClean(completedWorktree) && await recoveryPatchSecured(record)) {
            const released = await removeLaneCheckout(
              record,
              completedWorktree,
            );
            if (released) {
              delete record.worktree;
            }
          }
        }
      }
      if (leftForNextSession(record.id)) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (cancelledMeanwhile()) {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      record.status = "done"; delete record.pendingSteers;
      record.completedAt = new Date().toISOString();
      record.result = result;
      record.artifact = {
        id: `artifact-${record.id}`,
        taskId: record.id,
        agent: descriptor.id,
        scope: backgroundDescriptor.scope,
        task: record.task,
        result: record.result,
        createdAt: record.completedAt,
        carriedTurns: record.carriedTurns,
        executionStatus: "done",
        provenance: buildBackgroundArtifactProvenance({
          ...launchProvenance,
          runId: run.id,
          traceId: run.traceId
        }),
        ...(record.origin !== undefined ? { origin: record.origin } : {}),
        ...(record.bestOf !== undefined ? { bestOf: record.bestOf } : {}),
        ...(completedWorktree !== undefined ? { worktree: completedWorktree } : {}),
        ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
        ...(record.worktreeUnavailableReason !== undefined
          ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
          : {})
      };
      await checkpointBackgroundArtifacts();
      await checkpointBackgroundTasks();
      emitTaskSettled(record, "done");
      settleLaneSteers("done");
      void sweepOrphanedWorktrees(); // W2-00 — settle-time housekeeping; self-contained + non-fatal
    }).catch(async (error) => {
      laneAborts.release(record.id); // settled (incl. by abort) — drop the controller
      executionRecorder.settle();
      record.executionReceipt = executionRecorder.snapshot();
      if (lastCommitted !== undefined) {
        captureTranscript(lastCommitted); // a failed lane keeps its last committed turn
      }
      if (leftForNextSession(record.id)) {
        return; // exiting — keep the durable "running" record for stale/resume
      }
      if (record.status === "cancelled") {
        settleLaneSteers("cancelled");
        await checkpointBackgroundTasks();
        return;
      }
      record.status = "failed"; delete record.pendingSteers;
      record.completedAt = new Date().toISOString();
      const endReason = endReasonOf(error, dispatchAdmitted); if (endReason !== undefined) record.endReason = endReason;
      if (error instanceof OrchestrationRosterChangedError || error instanceof ScriptPermissionApprovalRequiredError) {
        record.scriptLaneRefusal = {
          reason: error instanceof OrchestrationRosterChangedError ? AGENT_DEFINITION_CHANGED : SCRIPT_NOT_APPROVED,
          error: error.message,
          dispatchAdmitted
        };
      }
      record.error = reducedDirectoryRunStop(error)?.message ?? (error instanceof Error ? error.message : String(error)).slice(0, 200); // a stop keeps its whole message: it names the way out
      await saveRecoveryPatch(record);
      await checkpointBackgroundTasks();
      emitTaskSettled(record, "failed");
      settleLaneSteers("failed");
      void sweepOrphanedWorktrees(); // W2-00 — settle-time housekeeping; self-contained + non-fatal
    }).finally(() => { delete record.silence; return leftForNextSession(record.id) ? undefined : checkouts.rest(worktree?.path); });
    watchLanes();
    await checkpointBackgroundTasks();
    return backgroundDescriptor;
  };

  /** Notes what waits for the lane, to be saved with it. */
  const keepPendingSteers = (task: ChatBackgroundTask, ownerId: number): void => {
    const waiting = laneSteers.pending(ownerId).flatMap(({ text, target }) => target.kind === "lane" ? [{ text, source: target.source }] : []);
    if (waiting.length > 0) task.pendingSteers = waiting; else delete task.pendingSteers;
  };

  const finalizeBestOfGroup = async (
    group: ChatBackgroundTask,
    attempts: readonly ChatBackgroundTask[],
    tries: number,
    verifyCommand: string
  ): Promise<void> => {
    if (group.status === "cancelled") return;
    const candidates = attempts
      .filter((attempt) => attempt.status === "done" && attempt.artifact?.worktree !== undefined)
      .map((attempt) => ({
        id: attempt.id,
        attempt: attempt.bestOf?.attempt ?? 0,
        status: attempt.status as "done" | "failed" | "cancelled",
        ...(attempt.bestOf?.verification !== undefined ? { verification: attempt.bestOf.verification } : {}),
        ...(attempt.artifact?.worktree?.diffStat !== undefined ? { diffStat: attempt.artifact.worktree.diffStat } : {})
      }));
    const ranked = rankBackgroundBestOfCandidates(candidates);
    const winner = ranked[0] === undefined ? undefined : attempts.find((attempt) => attempt.id === ranked[0]!.id);
    const summaries: readonly BackgroundBestOfAttemptSummary[] = ranked.map((candidate) => ({
      id: candidate.id,
      attempt: candidate.attempt,
      status: candidate.status,
      passed: candidate.verification?.passed === true,
      diffSize: diffSizeFromStat(candidate.diffStat)
    }));
    if (winner?.artifact !== undefined) {
      const winnerRank = ranked.findIndex((candidate) => candidate.id === winner.id) + 1;
      const bestOf: BackgroundBestOfMetadata = {
        groupId: group.id,
        role: "group",
        tries,
        verifyCommand,
        winnerId: winner.id,
        attempts: summaries
      };
      group.bestOf = bestOf;
      if (winner.worktree !== undefined) {
        group.worktree = winner.worktree;
      }
      group.result = [
        `Best-of-${tries} selected attempt ${winner.bestOf?.attempt ?? winnerRank} (${winner.id})`,
        winner.bestOf?.verification?.passed === true ? `verification passed: ${verifyCommand}` : `no attempt passed: ${verifyCommand}`,
        "",
        winner.result ?? ""
      ].join("\n").trim();
      group.artifact = {
        ...winner.artifact,
        id: `artifact-${group.id}`,
        taskId: group.id,
        task: group.task,
        result: group.result,
        bestOf
      };
      group.status = "done";
      group.completedAt = new Date().toISOString();
      group.bestOf = bestOf;
    } else {
      group.status = "failed";
      group.completedAt = new Date().toISOString();
      group.error = `best-of-${tries} produced no mergeable isolated worktree artifacts`;
      group.bestOf = {
        groupId: group.id,
        role: "group",
        tries,
        verifyCommand,
        attempts: summaries
      };
    }
    for (const attempt of attempts) {
      const rank = ranked.findIndex((candidate) => candidate.id === attempt.id) + 1;
      // The group can be reviewed and continued from the first wait below. So the winner's checkout is the group's alone by then.
      const priorBestOf = attempt.bestOf;
      attempt.bestOf = {
        groupId: priorBestOf?.groupId ?? group.id,
        role: "attempt",
        tries: priorBestOf?.tries ?? tries,
        verifyCommand: priorBestOf?.verifyCommand ?? verifyCommand,
        ...(priorBestOf?.attempt !== undefined ? { attempt: priorBestOf.attempt } : {}),
        ...(priorBestOf?.verification !== undefined ? { verification: priorBestOf.verification } : {}),
        ...(rank > 0 ? { rank } : {}),
        winner: winner?.id === attempt.id,
        hidden: true
      };
    }
    if (winner !== undefined) delete winner.worktree;
    const losers = attempts.filter((attempt) => attempt !== winner && attempt.worktree !== undefined), settledAs = group.status === "done" ? "done" : "failed";
    await releasing(losers, async () => {
      await checkpointBackgroundArtifacts();
      await checkpointBackgroundTasks();
      emitTaskSettled(group, settledAs); // before the losers go: their containers take seconds to stop, and a follow-up can come meanwhile
      for (const loser of losers) await releaseRegisteredWorktree(loser);
    });
    if (losers.length > 0) await checkpointBackgroundTasks();
    void sweepOrphanedWorktrees();
  };

  /** The tasks of this chat that have sent a request to the model. */
  const askedTheModel = new Set<string>();

  /**
   * The row under a starting task says "Esc stops", so `signal` cancels it: no further attempt starts, and those that work are
   * stopped as by /cancel-task. The command ends at once with one line; what has to be cleared away is cleared behind it.
   */
  const startBackgroundTask = async (args: string, commandJson: boolean, signal?: AbortSignal): Promise<void> => {
    const begun: { task?: ChatBackgroundTask } = {};
    const starting = startTypedTask(args, commandJson, begun, signal);
    if (signal === undefined) return starting;
    const stopped = new Promise<true>((resolve) => {
      if (signal.aborted) resolve(true);
      else signal.addEventListener("abort", () => resolve(true), { once: true });
    });
    if (await Promise.race([starting.then(() => false), stopped]) === false) return;
    starting.catch(() => undefined);
    const { task } = begun;
    if (task !== undefined && task.status !== "running") return; // /cancel-task was first, and has said it
    const asked = task === undefined ? 0 : bestOfAttempts(task, backgroundTasks).filter((attempt) => askedTheModel.has(attempt.id)).length;
    if (task !== undefined) void cancelBackgroundTask(task.id, commandJson).catch(() => undefined);
    if (commandJson) return;
    const were = asked === 1 ? "attempt had already asked the model and was" : "attempts had already asked the model and were";
    writeOut(input.io, asked === 0
      ? "  Cancelled, nothing was started.\n"
      : `  Cancelled. ${asked} ${were} stopped. /cost has the answers that came in; a request that was cut off is not in it. /task ${task!.id} names the work that was saved, if there was any.\n`);
  };

  /** Closes a command whose task was cancelled, by /cancel-task, before it had started; after Esc the command has its own line. */
  const sayCancelledAtStart = (task: ChatBackgroundTask, commandJson: boolean, signal: AbortSignal | undefined): void => {
    if (!commandJson && signal?.aborted !== true) writeOut(input.io, `  ${task.id} was cancelled during its start.\n`);
  };

  const startTypedTask = async (args: string, commandJson: boolean, begun: { task?: ChatBackgroundTask }, signal: AbortSignal | undefined): Promise<void> => {
    if (!acceptingBackgroundLaunches) {
      return;
    }
    const subagents = getSubagents();
    const parsed = parseBackgroundCommand(args, subagents);
    if (!parsed.ok) {
      writeOut(input.io, formatBackgroundUsage(subagents, commandJson, parsed.reason));
      return;
    }
    const verifyCommand = input.verificationCommand?.trim(); // runs code the attempts edited, so best-of also needs a trusted directory
    const bestOfRefusal = parsed.tries === 1 ? undefined : verifyCommand === undefined || verifyCommand.length === 0 ? "best_of_requires_verification_command" : directoryTrustAutoApprovalGate({ workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env })() ? undefined : "best_of_requires_trusted_directory";
    if (bestOfRefusal !== undefined) {
      writeOut(input.io, formatBackgroundUsage(subagents, commandJson, bestOfRefusal));
      return;
    }
    const laneExtras = parsed.baseRef === undefined ? undefined : { laneOptions: { baseRef: parsed.baseRef } }; // every attempt starts from the chosen ref
    if (parsed.tries === 1) {
      const id = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
      if (signal?.aborted === true) return;
      const record: ChatBackgroundTask = {
        id,
        target: parsed.agent.id,
        task: parsed.task,
        status: "running",
        startedAt: new Date().toISOString(),
        carriedTurns: 0,
        promise: Promise.resolve()
      };
      keepTask(record);
      begun.task = record;
      const backgroundDescriptor = await launchBackgroundTask(record, parsed.agent, false, undefined, undefined, laneExtras);
      if (backgroundDescriptor === undefined) {
        // A lane cancelled before its checkout landed keeps its record: its receipt already went out.
        if (record.status !== "cancelled") {
          discardUnlaunchedTask(record);
        } else sayCancelledAtStart(record, commandJson, signal);
        return;
      }
      writeOut(input.io, formatBackgroundStarted(record, backgroundDescriptor, commandJson));
      return;
    }

    const groupId = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
    if (signal?.aborted === true) return;
    const group: ChatBackgroundTask = {
      id: groupId,
      target: parsed.agent.id,
      task: parsed.task,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      bestOf: { groupId, role: "group", tries: parsed.tries, verifyCommand: verifyCommand! }
    };
    keepTask(group);
    begun.task = group;
    const attempts: ChatBackgroundTask[] = [];
    let descriptor: ChatSubAgentDescriptor | undefined;
    // A cancel can land while an attempt gets its checkout. No further attempt starts then: it would run on, and /tasks does not list it.
    const groupCancelled = (): boolean => group.status === "cancelled";
    for (let attempt = 1; attempt <= parsed.tries && !groupCancelled(); attempt += 1) {
      const id = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
      if (groupCancelled()) break;
      const record: ChatBackgroundTask = {
        id,
        target: parsed.agent.id,
        task: parsed.task,
        status: "running",
        startedAt: new Date().toISOString(),
        carriedTurns: 0,
        promise: Promise.resolve(),
        bestOf: { groupId, role: "attempt", attempt, tries: parsed.tries, verifyCommand: verifyCommand!, hidden: true }
      };
      attempts.push(record);
      keepTask(record);
      const launched = await launchBackgroundTask(record, parsed.agent, false, undefined, undefined, laneExtras);
      if (launched !== undefined) descriptor = launched;
    }
    if (attempts.length === 0 || descriptor === undefined) {
      if (groupCancelled()) sayCancelledAtStart(group, commandJson, signal);
      else discardUnlaunchedTask(group);
      return;
    }
    group.promise = Promise.allSettled(attempts.map((attempt) => attempt.promise)).then(async () => {
      await finalizeBestOfGroup(group, attempts, parsed.tries, verifyCommand!);
    }).catch(async (error) => {
      setOwn(group, "status", "failed");
      group.completedAt = new Date().toISOString();
      group.error = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      await checkpointBackgroundTasks();
    });
    if (groupCancelled()) sayCancelledAtStart(group, commandJson, signal);
    else writeOut(input.io, formatBackgroundBestOfStarted(group, descriptor, parsed.tries, verifyCommand!, commandJson));
  };

  const startDeepResearchTask = async (question: string, commandJson: boolean): Promise<void> => {
    if (!acceptingBackgroundLaunches) {
      return;
    }
    const trimmedQuestion = question.trim();
    const subagents = getSubagents();
    const researcher = subagents.find((agent) => agent.id === "researcher");
    if (trimmedQuestion.length === 0 || researcher === undefined) {
      writeOut(input.io, commandJson
        ? `${JSON.stringify({ deepResearch: { ok: false, reason: trimmedQuestion.length === 0 ? "missing_question" : "researcher_unavailable" } })}\n`
        : "\n  /deep-research <question> — start a cited research brief in the background.\n");
      return;
    }
    const id = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
    const prompt = buildDeepResearchPrompt(trimmedQuestion);
    const record: ChatBackgroundTask = {
      id,
      target: researcher.id,
      task: prompt,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      briefQuestion: trimmedQuestion,
      promise: Promise.resolve()
    };
    keepTask(record);
    const backgroundDescriptor = await launchBackgroundTask(record, researcher, false);
    if (backgroundDescriptor === undefined) {
      if (record.status !== "cancelled") {
        discardUnlaunchedTask(record);
      }
      return;
    }
    writeOut(input.io, formatBackgroundStarted(record, backgroundDescriptor, commandJson));
  };

  const startBackgroundTaskFromTool = async (spec: BackgroundTaskToolStartSpec): Promise<BackgroundTaskToolStartResult> => {
    if (!acceptingBackgroundLaunches) {
      return { ok: false, reason: "background_runtime_shutdown" };
    }
    // Host task-tree envelopes are identity data; preserve the exact canonical producer text.
    const taskText = spec.origin !== undefined ? spec.task : spec.task.trim();
    if (taskText.trim().length === 0) {
      return { ok: false, reason: "missing_task" };
    }
    // A script lane is read-only by its provenance too, so a direct caller that omits requireReadOnly is refused alike.
    const scriptLane = ownField(spec, "scriptLane");
    const approvedRoster = ownField(spec, "approvedScriptRoster");
    const scriptAgentFingerprint = ownField(spec, "scriptAgentFingerprint");
    const requireReadOnly = ownField(spec, "requireReadOnly") === true || scriptLane !== undefined || approvedRoster !== undefined || scriptAgentFingerprint !== undefined;
    // F-TREE-08 — a review node planned on the coder lane runs as the read-only researcher.
    const checked = checkToolLaneAgent(spec.agentId, requireReadOnly, taskTreeLaneAgentId(spec), approvedRoster, scriptAgentFingerprint);
    if (!checked.ok) return checked;
    const { descriptor } = checked;
    // A tool retry appends a new attempt, never reuses the slash resume's mutable failed record.
    // Recheck native ownership here so concurrent start/advance entry points share one barrier.
    if (spec.retryOfTaskId !== undefined) {
      const previous = findBackgroundTask(backgroundTasks, spec.retryOfTaskId);
      if (previous === undefined || !taskTreeBackgroundRetryEligible(previous)) return { ok: false, reason: "retry_requires_settled_background_execution" };
      if (previous.target !== descriptor.id || previous.task !== taskText
        || JSON.stringify(previous.origin) !== JSON.stringify(spec.origin)) return { ok: false, reason: "retry_node_mismatch" };
      const attempts = backgroundTasks.filter((task) => task.origin?.rootTask === previous.origin!.rootTask
        && task.origin?.node.id === previous.origin!.node.id);
      if (attempts.some((task) => task.status === "done")) return { ok: false, reason: "retry_node_already_done" };
      if (attempts.some((task) => task.status === "running")) return { ok: false, reason: "retry_node_already_running" };
      if (attempts.at(-1) !== previous) return { ok: false, reason: "retry_attempt_superseded" };
      const blocker = dependencyBlocker(previous.origin!.node, taskTreeEvidenceForRoot(backgroundTasks, previous.origin!.rootTask));
      if (blocker !== undefined) return { ok: false, reason: blocker };
    }
    let capturedBudget: CapturedBackgroundToolCallBudget;
    try {
      const turn = input.getToolCallBudget?.();
      capturedBudget = { turn, lane: backgroundToolCallBudget(turn) };
    } catch { return { ok: false, deferred: true, reason: "tool_budget_unavailable" }; }
    if (spec.retryOfTaskId !== undefined && capturedBudget.turn === undefined) {
      return { ok: false, deferred: true, reason: "retry_requires_active_turn_budget" };
    }
    if (!backgroundToolCallAllowanceAvailable(capturedBudget.lane)) return { ok: false, deferred: true, reason: "tool_budget_exhausted" };
    let admittedModel: ChatBackgroundLaunchExtras["admittedModel"];
    if (input.orgPolicy !== undefined) {
      // Workspace agent specs do not override the chat model. Check the session's effective
      // route and use that same selection for the launch, even if a checkout awaits I/O.
      const provider = getProvider();
      const base = input.getAgentSpec();
      const model = base.model;
      if (model !== provider.id) return { ok: false, reason: "model_blocked_by_policy: unresolved session route" };
      // Legacy provider ids can use vendor:model rather than declaring canonical route metadata.
      const legacy = /^([a-z][a-z0-9-]*):(.+)$/iu.exec(model);
      const ref = provider.route ?? { providerId: legacy?.[1]?.toLowerCase() ?? model, modelId: legacy?.[2] ?? model };
      const selection = resolveSelection({
        layers: [{ id: "conversation", policy: policyFromSelection({ ref }) }],
        orgPolicy: input.orgPolicy
      });
      if (selection.kind !== "resolved") {
        return { ok: false, reason: selection.kind === "blocked_by_policy"
          ? `model_blocked_by_policy: ${selection.reason}`
          : "model_blocked_by_policy: unresolved session model" };
      }
      admittedModel = { provider, base: { ...base, model } };
    }
    // F-TREE-08 — a lane whose node depends on lanes that changed files starts from their work, never
    // from HEAD; when that work is gone, or two inputs conflict, the lane does not start and says why.
    const base = taskTreeLaneBaseFor(spec.origin, backgroundTasks);
    if (base.kind === "refused") return { ok: false, reason: base.reason };
    let laneBase: { readonly commit: string; readonly from: string } | undefined;
    if (base.kind === "dependencies") {
      const committed = await commitTaskTreeLaneBase({ workspaceRoot: input.workspaceRoot, base });
      if (!committed.ok) return { ok: false, reason: committed.reason };
      laneBase = { commit: committed.commit, from: committed.from };
    }
    const id = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
    const record: ChatBackgroundTask = {
      id,
      target: descriptor.id,
      task: taskText,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      ...(spec.origin !== undefined ? { origin: spec.origin } : {}),
      ...(spec.worktreeScope !== undefined ? { worktreeScope: {
        ...(spec.worktreeScope.writeScope !== undefined ? { writeScope: [...spec.worktreeScope.writeScope] } : {}),
        ...(spec.worktreeScope.resourceClaims !== undefined ? { resourceClaims: [...spec.worktreeScope.resourceClaims] } : {}),
      } } : {}),
      ...(scriptLane !== undefined ? { scriptLane: { ...scriptLane } } : {})
    };
    keepTask(record);
    const backgroundDescriptor = await launchBackgroundTask(record, descriptor, false, capturedBudget, laneBase, {
      laneOptions: spec, ...(admittedModel !== undefined ? { admittedModel } : {})
    });
    if (backgroundDescriptor === undefined) {
      if (record.status === "cancelled") {
        return { ok: false, id: record.id, status: record.status, reason: "cancelled_before_start" };
      }
      discardUnlaunchedTask(record);
      return { ok: false, reason: "background_runtime_shutdown" };
    }
    return {
      ok: true,
      id: record.id,
      agent: record.target,
      task: record.task,
      status: record.status,
      scope: backgroundDescriptor.scope,
      ...(record.worktree !== undefined
        ? {
            worktree: {
              path: record.worktree.path,
              branch: record.worktree.branch,
              baseRef: record.worktree.baseRef
            }
          }
        : {}),
      inspectCommand: `/task ${record.id}`,
      mergeCommand: `/merge-task ${record.id}`,
      cancelCommand: `/cancel-task ${record.id}`,
      ...(record.origin !== undefined ? { origin: record.origin } : {}),
      ...(record.artifactOnly === true ? { artifactOnly: true } : {}),
      ...(record.worktreeUnavailableReason !== undefined
        ? { worktreeUnavailableReason: record.worktreeUnavailableReason }
        : {}),
    };
  };

  const resumeBackgroundTask = (id: string, commandJson: boolean): Promise<string> => oneAfterTheOther(id, () => resumeInTurn(id, commandJson)); const resumeInTurn = async (id: string, commandJson: boolean): Promise<string> => {
    const closed = (): string =>
      formatBackgroundLaneClosed({ protocolKey: "resumeTask", command: "/resume-task", id, json: commandJson });
    if (!acceptingBackgroundLaunches) {
      return closed();
    }
    const task = await asSavedNow(findBackgroundTask(backgroundTasks, id));
    if (task !== undefined && ownField(task, "scriptLane") !== undefined) {
      return commandJson
        ? `${JSON.stringify({ resumeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id, reason: "script_lane", status: task.status } })}\n`
        : `\n  Not resumed: ${task.id} — script lanes answer a journaled step and cannot be resumed in place (script_lane, status ${task.status}). To retry its step, ${scriptLaneRetryHint(task) ?? "relaunch its script run"}.\n`;
    }
    if (task?.workflowRun !== undefined && waitsForReply(task)) {
      const next = workflowReplyCommand(task.workflowRun);
      return commandJson
        ? `${JSON.stringify({ resumeTask: { protocol: BACKGROUND_LANE_PROTOCOL, ok: false, id: task.id, reason: "waits_for_reply", status: task.status, next: [next] } })}\n`
        : `\n  Not resumed: ${task.id} waits for a reply, and goes on by itself once it has one. To answer: ${next}\n`;
    }
    if (task === undefined || (task.status !== "stale" && task.status !== "failed")) {
      return formatBackgroundResumeUnavailable(id, task, commandJson);
    } if (await runsInAnotherWindow(task)) return formatLaneElsewhere("resumeTask", task.id, commandJson); if (releasingLanes.has(task)) return formatBackgroundReleasing(task, commandJson);
    const externalResumer = task.workflowRun !== undefined ? externalLaneResumers.get(task.target) : undefined;
    if (externalResumer !== undefined) {
      const spec = externalResumer(task);
      const relaunched = spec === undefined ? undefined : await relaunchExternalLane(task.id, spec);
      return relaunched?.ok === true
        ? formatBackgroundResumed(task, externalLaneDescriptor(task.target), commandJson)
        : formatBackgroundResumeUnavailable(id, task, commandJson);
    }
    const descriptor = getSubagents().find((candidate) => candidate.id === task.target);
    if (descriptor === undefined) {
      return formatBackgroundResumeUnavailable(id, task, commandJson);
    }
    const backgroundDescriptor = await launchBackgroundTask(task, descriptor, true);
    if (backgroundDescriptor === undefined) {
      // `launchBackgroundTask` declines while the session is closing, or when /cancel-task landed
      // while the lane's checkout was still being created.
      // (Read through the wide type: the status changed across the await, which narrowing cannot see.)
      return (task as ChatBackgroundTask).status === "cancelled"
        ? formatBackgroundResumeUnavailable(id, task, commandJson)
        : closed();
    }
    return formatBackgroundResumed(task, backgroundDescriptor, commandJson);
  };

  const cancelBackgroundTask = async (id: string, commandJson: boolean): Promise<string> => {
    const own = findBackgroundTask(backgroundTasks, id), task = own?.status === "stale" ? await asSavedNow(own) : own;
    if (task === undefined || (task.status !== "running" && task.status !== "stale" && !waitsForReply(task))) {
      return formatBackgroundCancelUnavailable(id, task, commandJson);
    } if (task.status === "stale" && await runsInAnotherWindow(task)) return formatLaneElsewhere("cancelTask", task.id, commandJson);
    if (task.bestOf?.role === "group") {
      const previousStatus = task.status;
      task.status = "cancelled";
      task.completedAt = new Date().toISOString();
      task.error = "cancelled by operator";
      const live = backgroundTasks.filter((candidate) => candidate.bestOf?.role === "attempt" && candidate.bestOf.groupId === task.bestOf?.groupId && (candidate.status === "running" || candidate.status === "stale"));
      // Every attempt is stopped before the first wait, and so is a follow-up that runs in the group itself.
      // Containers can take seconds to stop, and a run that went on in that time would go on spending.
      // The receipt calls them stopped only when they are.
      let abortedInFlight = laneAborts.abort(task.id);
      for (const attempt of live) {
        attempt.status = "cancelled";
        attempt.completedAt = task.completedAt;
        attempt.error = "cancelled with best-of group";
        abortedInFlight = laneAborts.abort(attempt.id) || abortedInFlight;
      }
      const { settled, waitedMs } = await runsEnded([task, ...live]);
      const worktreeReleased = await releaseStoppedAttempts(live);
      await checkpointBackgroundTasks();
      emitTaskSettled(task, "cancelled");
      return formatBackgroundCancelled(task, previousStatus, commandJson, { abortedInFlight, settled, waitedMs, worktreeReleased: worktreeReleased && task.worktree === undefined, ...(task.worktree !== undefined ? { worktreeKept: "it holds the work of the lane's earlier attempts" } : {}) }, bestOfAttempts(task, backgroundTasks));
    }
    const previousStatus = task.status;
    // W1-10 — mark cancelled BEFORE aborting so the run's rejection handler (a later microtask)
    // sees the cancel and preserves it; then abort the in-flight `runtime.run` (the model fetch
    // dies with the signal — the lane stops spending). A stale lane has no live run: abort()
    // honestly reports false and the receipt says so.
    task.status = "cancelled";
    task.completedAt = new Date().toISOString();
    task.error = "cancelled by operator";
    delete task.result; delete task.pendingSteers;
    delete task.artifact;
    const abortedInFlight = laneAborts.abort(task.id);
    // Wait for the aborted run to settle before claiming that the lane stopped. A provider that ignores
    // abort remains visible as "still stopping" rather than being reported as finished prematurely.
    const cancelWaitStarted = Date.now();
    let settled = previousStatus !== "running";
    if (abortedInFlight) {
      const cancellationDeadline = new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1_500);
        if (typeof timer.unref === "function") timer.unref();
      });
      settled = await Promise.race([task.promise.then(() => true), cancellationDeadline]);
    }
    const waitedMs = Math.max(0, Date.now() - cancelWaitStarted);
    // A stale lane has no run in this process, so nothing will ever settle its execution receipt: it is
    // final now. Settling it keeps a cancelled stale task-tree lane retryable. A lane with a live run
    // keeps its receipt open until the aborted run's rejection handler settles it.
    if (previousStatus === "stale" && !abortedInFlight && task.executionReceipt !== undefined && !task.executionReceipt.settled) {
      task.executionReceipt = { ...task.executionReceipt, settled: true };
    }
    // A cancelled lane's checkout has no merge future: release the ~136MB now (fail-soft), once a patch
    // has its files and unless it holds more than that. Then it stays, and the receipt says why and where. The
    // receipt reports the release attempt's ACTUAL result: when removal fails (e.g. the just-
    // aborted child still holds the checkout), the worktree stays on the record so /tasks keeps
    // showing the path and the startup sweep gets another chance — never a false "released".
    let worktreeReleased = false;
    const patchSecured = await recoveryPatchSecured(task);
    // A continued lane's checkout holds the earlier attempts' finished work, which can still be
    // reviewed and merged by hand, so cancelling the follow-up keeps it on the record.
    const continuedLane = continuedLaneIds.has(task.id) || (task.executionReceipt?.attempts ?? []).some(({ kind }) => kind === "continue");
    // No recovery patch could be written: removing the checkout would delete the lane's work.
    const worktreeKeptForRecovery = task.worktree !== undefined && !continuedLane && !patchSecured;
    const ignored = task.worktree === undefined ? "" : await ignoredInWorktree(task.worktree.path);
    const isElsewhere = task.worktree !== undefined && await checkouts.mustStay(task.worktree.path); if (task.worktree !== undefined && !continuedLane && patchSecured && !isElsewhere && await mayRemoveCheckout(task.worktree, { saved: Promise.resolve(true) })) {
      // P2 — `git worktree remove` and the recursive delete run off the event loop.
      worktreeReleased = await removeLaneCheckout(task, task.worktree);
      if (worktreeReleased) {
        delete task.worktree;
      }
    }
    const worktreeKept = task.worktree === undefined ? undefined
      : worktreeKeptForRecovery ? "its changes could not be saved as a patch"
      : continuedLane ? "it holds the work of the lane's earlier attempts" : isElsewhere ? "this chat is open in another window too" : keptCheckouts.get(task.worktree.path);
    await checkpointBackgroundTasks();
    emitTaskSettled(task, "cancelled");
    return formatBackgroundCancelled(task, previousStatus, commandJson, {
      abortedInFlight,
      settled,
      waitedMs,
      worktreeReleased,
      ...(worktreeKept !== undefined ? { worktreeKept } : {}),
      ...(worktreeReleased && ignored !== "" ? { ignored } : {}),
      ...(worktreeKeptForRecovery ? { worktreeKeptForRecovery: true } : {})
    });
  };

  const recordTaskTreeNodeArtifact = async (
    artifactInput: TaskTreeNodeArtifactInput
  ): Promise<TaskTreeNodeArtifactResult> => {
    const existing = backgroundTasks.find((task) =>
      task.origin?.source === "dispatch_task_tree" &&
      task.origin.rootTask === artifactInput.rootTask &&
      task.origin.node.id === artifactInput.node.id &&
      task.status === "done" &&
      task.artifact !== undefined
    );
    if (existing !== undefined) {
      return {
        ok: true,
        status: "done",
        taskId: existing.id,
        ...(existing.artifact?.id !== undefined ? { artifactId: existing.artifact.id } : {}),
        inspectCommand: `/task ${existing.id}`,
      };
    }

    const how = ownField(artifactInput, "status") ?? "done";
    tellPlanStep(input.onTeamWatch, artifactInput.node, how, how === "failed" ? ownField(artifactInput, "error") : taskTreeNodeArtifactAnswer(formatTaskTreeNodeArtifact(artifactInput)));
    const id = `bg-${numberAtOnce() ?? await nextTaskNumber()}`;
    const now = new Date().toISOString();
    const carriedTurns = input.getHistory().filter((message) => message.role === "user").length;
    const target = artifactInput.source === "task_tree_elastic"
      ? "elastic"
      : artifactInput.source === "task_tree_direct" ? "direct" : "society";
    const result = formatTaskTreeNodeArtifact(artifactInput);
    const origin = originForTaskPlanNode(artifactInput.rootTask, artifactInput.node);
    const artifact: ChatBackgroundArtifact = {
      id: `artifact-${id}`,
      taskId: id,
      agent: target,
      scope: "read-only",
      task: artifactInput.node.objective,
      result,
      createdAt: now,
      carriedTurns,
      executionStatus: artifactInput.status ?? "done",
      origin,
    };
    const record: ChatBackgroundTask = {
      id,
      target,
      task: artifactInput.node.objective,
      status: artifactInput.status ?? "done",
      ...(artifactInput.status === "failed" ? { error: artifactInput.error ?? "Task-tree node did not complete." } : {}),
      startedAt: now,
      carriedTurns,
      promise: Promise.resolve(),
      completedAt: now,
      result,
      origin,
      artifact,
    };
    keepTask(record);
    await checkpointBackgroundArtifacts();
    await checkpointBackgroundTasks();
    return {
      ok: true,
      status: record.status as "done" | "failed",
      ...(record.error !== undefined ? { reason: record.error } : {}),
      taskId: id,
      artifactId: artifact.id,
      inspectCommand: `/task ${id}`,
    };
  };

  const mergesAskedAt = new Map<string, number>(); const prepareMergeTask = (id: string): ChatBackgroundMergeRoute | ChatBackgroundMergeUnavailable => {
    const task = findBackgroundTask(backgroundTasks, id);
    const artifact = task?.artifact;
    if (task === undefined || task.status !== "done" || artifact === undefined) {
      return { id, ...(task !== undefined ? { task } : {}) };
    }
    const checkout = artifact.worktree === undefined ? undefined : backgroundMergeCheckout({ workspaceRoot: input.workspaceRoot, worktree: artifact.worktree, recoveryPatch: task.recoveryPatch }); if (!mergesAskedAt.has(task.id)) mergesAskedAt.set(task.id, Date.now()); return {
      taskId: task.id,
      artifactId: artifact.id,
      prompt: buildMergeBackgroundArtifactPrompt(artifact, checkout), ...(checkout?.readRoot !== undefined ? { readRoot: checkout.readRoot } : {})
    };
  };

  /** The level of the chat lets edits go by themselves, in a folder that the person trusts. */
  const writesUnasked = (): boolean => {
    const at = { workspaceRoot: input.workspaceRoot, env: input.io.env ?? process.env };
    const level = levelInFolder(input.permissionMode?.() ?? "default", at);
    return (level === "auto-edit" || level === "full-access") && directoryTrustAutoApprovalGate(at)();
  };
  const recordMergeReceipt = async (
    receiptInput: ChatBackgroundMergeReceiptInput
  ): Promise<ChatBackgroundArtifact | undefined> => {
    const task = findBackgroundTask(backgroundTasks, receiptInput.taskId);
    const artifact = task?.artifact;
    if (task === undefined || artifact === undefined || artifact.id !== receiptInput.artifactId) {
      return undefined;
    }
    // Only where the chat writes files without a question. Elsewhere the receipt names them, with the command that brings them.
    const binary = artifact.worktree === undefined || !writesUnasked() ? [] : (await (await import("./background-merge-binary.js")).mergeBinaryFiles({ workspaceRoot: input.workspaceRoot, worktree: artifact.worktree, hasMerged: receiptInput.deltas.length > 0 })).copied;
    const binaryDeltas = binary.map((file) => ({ path: file, before: null, after: "" }));
    const receiptArtifact = appendBackgroundMergeReceipt(artifact, receiptInput.turn, [...receiptInput.deltas, ...binaryDeltas], await (await import("./background-merge-check.js")).leftOutOfMerge({ workspaceRoot: input.workspaceRoot, task, recorded: artifact.worktree, askedAt: mergesAskedAt.get(task.id) ?? 0, savePatch: () => recoveryPatchSecured(task) }));
    task.artifact = receiptArtifact;
    task.result = receiptArtifact.result;
    // A no-change review leaves the source payload unmerged; keep it available for another review.
    // Only an applied receipt releases the checkout under the existing merge cleanup policy.
    const applied = receiptArtifact.mergeReceipts?.at(-1)?.status === "applied";
    if (task.worktree !== undefined && applied) {
      const mergedWorktree = task.worktree;
      const paths = [...new Set([...receiptInput.deltas, ...binaryDeltas].map((delta) => delta.path).filter((path) => path.length > 0))];
      const commit = mergedWorktree.commit ?? mergedWorktree.baseRef;
      const affectedTaskIds: string[] = [];
      const notification = `A different background lane merged ${mergedWorktree.branch} @ ${commit.slice(0, 12)} (${paths.length > 0 ? paths.join(", ") : "the merged changes"}). Rebase this lane onto the current workspace before continuing, or stop if its work is no longer needed.`;
      for (const other of backgroundTasks) {
        if (other.id === task.id || other.status !== "running" || other.worktree === undefined) continue;
        const refreshedWorktree = await summarizeBackgroundWorktree(other.worktree);
        other.worktree = refreshedWorktree;
        const otherPaths = refreshedWorktree.changedPaths ?? [];
        const hasOverlap = paths.some((path) => otherPaths.some((otherPath) => backgroundMergePathsOverlap(path, otherPath)));
        other.baseBehind = {
          mergedLaneId: task.id,
          branch: mergedWorktree.branch,
          commit,
          paths,
          overlaps: hasOverlap,
        };
        if (!hasOverlap) continue;
        const ownerId = laneSteerOwners.get(other.id);
        if (ownerId !== undefined) {
          laneSteers.register({
            ownerId,
            text: notification,
            target: { kind: "lane", taskId: other.id, source: "chat-agent" },
            nowMs: Date.now(),
          });
          keepPendingSteers(other, ownerId);
        }
        affectedTaskIds.push(other.id);
      }
      try {
        input.onBackgroundMerged?.({
          task,
          branch: mergedWorktree.branch,
          commit,
          paths,
          affectedTaskIds,
          eventNames: backgroundMergeEventNames(task),
        });
      } catch {
        // Merge notifications are advisory and must never block cleanup or receipt durability.
      }
      const released = await mayReleaseLane(task) &&
        await removeLaneCheckout(task, mergedWorktree, { branchStays: true });
      if (released) {
        delete task.worktree;
      }
      await checkpointBackgroundTasks();
    }
    await checkpointBackgroundArtifacts();
    return receiptArtifact;
  };

  // Lanes continued in this process: their checkout holds an earlier attempt's work (see cancel).
  const continuedLaneIds = new Set<string>();
  const continueBackgroundTask = (request: ChatBackgroundContinueRequest): Promise<ChatBackgroundContinueResult> => oneAfterTheOther(request.id.trim(), () => continueInTurn(request)); const continueInTurn = async (request: ChatBackgroundContinueRequest): Promise<ChatBackgroundContinueResult> => {
    const id = request.id.trim();
    const task = await asSavedNow(findBackgroundTask(backgroundTasks, id));
    if (task === undefined) {
      return { ok: false, id, reason: "not_found" };
    }
    const refuse = (reason: ChatBackgroundContinueRefusal): ChatBackgroundContinueResult =>
      ({ ok: false, id: task.id, reason, status: task.status });
    if (!acceptingBackgroundLaunches) return refuse("background_runtime_shutdown");
    // Task-tree lanes keep their governed retry rules; workflow lanes are driven by their run store.
    if (task.origin !== undefined) return refuse("task_tree_lane");
    if (task.workflowRun !== undefined) return refuse("workflow_lane");
    // The step's answer may already be committed to the script journal.
    if (ownField(task, "scriptLane") !== undefined) return refuse("script_lane");
    const message = request.message.trim();
    if (message.length === 0) return refuse("missing_message");
    if (request.source === "chat-agent" && input.mayReadLane?.(task) === false) return refuse("ran_on_own_model");
    if (task.status === "running") {
      const ownerId = laneSteerOwners.get(task.id);
      if (ownerId === undefined) return refuse("background_runtime_shutdown");
      const target: SteerTarget = { kind: "lane", taskId: task.id, source: request.source };
      laneSteers.register({ ownerId, text: message, target, nowMs: Date.now() });
      keepPendingSteers(task, ownerId); await checkpointBackgroundTasks();
      const boundaryReachable = (task.executionReceipt?.observedResults ?? 0) > 0;
      return {
        ok: true, mode: "steered", id: task.id, status: "running", boundaryReachable,
        receipt: formatSteerRegisteredReceipt(target, { boundaryReachable })
      };
    }
    // A cancelled lane stays cancelled: its checkout may be mid-release, and the launch path treats a
    // cancelled record as a cancel that landed during checkout. Start a new lane instead.
    if (task.status === "cancelled") return refuse("cancelled"); if (await runsInAnotherWindow(task)) return refuse("open_elsewhere");
    const descriptor = getSubagents().find((candidate) => candidate.id === task.target);
    if (descriptor === undefined) return refuse("unknown_agent");
    // Same worktree and scope: a write lane whose checkout was released cannot continue in place.
    if (releasingLanes.has(task) || (task.worktree === undefined && descriptor.scope === "all" && task.artifactOnly !== true)) {
      return refuse("worktree_released");
    }
    let capturedBudget: CapturedBackgroundToolCallBudget | undefined;
    if (request.source === "chat-agent") {
      try {
        const turn = input.getToolCallBudget?.();
        capturedBudget = { turn, lane: backgroundToolCallBudget(turn) };
      } catch {
        return refuse("tool_budget_exhausted");
      }
      if (!backgroundToolCallAllowanceAvailable(capturedBudget.lane)) return refuse("tool_budget_exhausted");
    }
    const ownTranscript = ownField(task, "transcript");
    const attempt = (ownTranscript?.attempts ?? 1) + 1;
    const carriedMessages = (ownTranscript ?? legacyLaneTranscript(task)).messages.length;
    continuedLaneIds.add(task.id);
    const launched = await launchBackgroundTask(task, descriptor, false, capturedBudget, undefined, {
      continuation: { message, source: request.source }
    });
    if (launched === undefined) {
      return refuse("background_runtime_shutdown");
    }
    return {
      ok: true, mode: "continued", id: task.id, status: "running", attempt, carriedMessages,
      ...(task.worktree !== undefined
        ? { worktree: { path: task.worktree.path, branch: task.worktree.branch, baseRef: task.worktree.baseRef } }
        : {}),
      ...(task.artifactOnly === true ? { artifactOnly: true as const } : {})
    };
  };

  /** Two calls for one task in the same moment: the second one finds what the first has started, so no message is lost. */
  const goingOn = new Map<string, Promise<unknown>>();
  const oneAfterTheOther = <T>(id: string, start: () => Promise<T>): Promise<T> => {
    const next = (goingOn.get(id) ?? Promise.resolve()).then(start, start);
    goingOn.set(id, next);
    void next.catch(() => undefined).then(() => goingOn.get(id) === next && goingOn.delete(id));
    return next;
  };

  /** Takes over what other windows saved of the tasks since, and notes which of them run there now. */
  const lookAtOtherWindows = async (): Promise<void> => {
    if (hasNoRecord(input.sessionRecord.id)) return;
    dropTasksOfDeletedChats();
    const { running } = await takeFromOtherWindows({ tasks: backgroundTasks, known: knownTasks, artifacts: knownArtifacts, store: input.sessionStore, recordId: savedUnder(input.sessionRecord.id) })
      .catch(() => ({ running: new Set<string>() })); // a list that cannot be read changes nothing here
    const isOpen = backgroundTasks.some(({ status }) => status === "stale") && await isChatOpenElsewhere();
    for (const task of backgroundTasks) {
      const isThere = isOpen && task.status === "stale" && (task.worktree === undefined ? running.has(task.id) : await checkouts.runsElsewhere(task.worktree.path));
      if (isThere) task.elsewhere = true;
      else delete task.elsewhere;
    }
  };
  /** The one way a lane's checkout goes, but for the sweep. Whoever asks has made sure that nothing in it is lost. */
  const removeLaneCheckout = async (
    task: ChatBackgroundTask,
    worktree: NonNullable<ChatBackgroundTask["worktree"]>,
    options: { readonly branchStays?: boolean } = {},
  ): Promise<boolean> => {
    return releasing([task], async () => {
      if (await checkouts.mustStay(worktree.path)) return false; // another open window has it
      // While Docker was asked, a container or a person could write in the checkout, and another window go on in it: both are looked at once more.
      if (await laneContainers.stop(task, worktree.path) && (await checkouts.mustStay(worktree.path) || !(await mayReleaseLane(task)))) return false;
      return removeBackgroundWorktree({
        workspaceRoot: input.workspaceRoot,
        worktree,
        ...(options.branchStays === true ? {} : { onBranchKept: () => sayOfCheckout(formatBackgroundBranchKept(task.id, worktree.branch)) })
      });
    });
  };

  /** A line about work that stays, said when the receipt is out already. A closing chat has given the screen back, and a script reads stdout. */
  const sayOfCheckout = (text: string): void => {
    if (input.json || !acceptingBackgroundLaunches) process.stderr.write(text);
    else sayBeside(text);
  };

  // Lanes whose checkout is about to be deleted. Stopping their containers can take seconds, and what starts there meanwhile would lose its work.
  const releasingLanes = new Map<ChatBackgroundTask, number>(); // how many releases of the lane are at work
  const releasing = async <T>(lanes: readonly ChatBackgroundTask[], work: () => Promise<T>): Promise<T> => {
    for (const lane of lanes) releasingLanes.set(lane, (releasingLanes.get(lane) ?? 0) + 1);
    try {
      return await work();
    } finally {
      for (const lane of lanes) {
        const left = releasingLanes.get(lane)! - 1;
        if (left === 0) releasingLanes.delete(lane);
        else releasingLanes.set(lane, left);
      }
    }
  };

  /** Waits for stopped runs, but not for long: a provider can ignore the stop. */
  const runsEnded = async (lanes: readonly ChatBackgroundTask[]): Promise<{ readonly settled: boolean; readonly waitedMs: number }> => {
    const started = Date.now();
    const limit = new Promise<false>((resolve) => { setTimeout(() => resolve(false), 1_500).unref(); });
    const settled = await Promise.race([Promise.allSettled(lanes.map((lane) => lane.promise)).then(() => true), limit]);
    return { settled, waitedMs: Math.max(0, Date.now() - started) };
  };

  function chatNow(): string {
    return liveChatSessionRef(input.sessionStore)?.sessionId ?? input.sessionId;
  }

  /** A task that was stopped counts as at work until its run is over: one that a program holds goes on after "cancelled". */
  const hasEnded = async (task: ChatBackgroundTask): Promise<boolean> =>
    await Promise.race([task.promise.then(() => true, () => true), new Promise<false>((resolve) => { setImmediate(resolve, false); })]);

  const isInGroup = (task: ChatBackgroundTask, group: ChatBackgroundTask): boolean =>
    task.bestOf?.role === "attempt" && group.bestOf?.role === "group" && task.bestOf.groupId === group.bestOf.groupId;

  const tasksWithMessagesOf = async (sessionId: string): Promise<readonly ChatBackgroundTask[]> => {
    await lookAtOtherWindows();
    const goesOn = await Promise.all(backgroundTasks.map(async (task) => task.status === "cancelled" && !(await hasEnded(task))));
    const atWork = backgroundTasks.filter((task, index) => worksWithMessagesOf(task, sessionId, goesOn[index]));
    // The attempts of a best-of task are shown and stopped as one.
    return backgroundTasks.filter((task) => atWork.some((one) => (one === task && one.bestOf?.role !== "attempt") || isInGroup(one, task)));
  };

  const stopTasks = async (wanted: readonly Pick<ChatBackgroundTask, "id">[]): Promise<StoppedTasks> => {
    const tasks = backgroundTasks.filter(({ id }) => wanted.some((one) => one.id === id));
    const runsOf = (task: ChatBackgroundTask): readonly ChatBackgroundTask[] => [task, ...backgroundTasks.filter((one) => isInGroup(one, task))];
    const ended = new Set<ChatBackgroundTask>();
    const runs = Promise.all(tasks.flatMap(runsOf).map((run) => run.promise.catch(() => undefined).then(() => void ended.add(run))));
    const notSaved = new Map<string, string>();
    await Promise.all(tasks.map(async ({ id }) => {
      const { ignoredFilesRemoved } = (JSON.parse(await cancelBackgroundTask(id, true)) as { readonly cancelTask?: { readonly ignoredFilesRemoved?: string } }).cancelTask ?? {};
      if (ignoredFilesRemoved !== undefined) notSaved.set(id, ignoredFilesRemoved);
    }));
    await Promise.race([runs, new Promise((resolve) => { setTimeout(resolve, STOPPED_WITHIN_MS).unref(); })]);
    return { left: tasks.filter((task) => !runsOf(task).every((run) => ended.has(run))), notSaved };
  };

  /** Gives back the checkouts of stopped attempts. Answers whether all of them went. */
  const releaseStoppedAttempts = async (attempts: readonly ChatBackgroundTask[]): Promise<boolean> => {
    const held = attempts.filter((attempt) => attempt.worktree !== undefined);
    await releasing(held, async () => {
      // All containers at once, because Docker gives each of them 10 seconds. The checkouts go one at a time: git locks
      // the repository's configuration for each branch it deletes.
      await Promise.all(held.map(async (attempt) => {
        if (await mayReleaseLane(attempt)) await laneContainers.stop(attempt, attempt.worktree!.path);
      }));
      for (const attempt of held) await releaseRegisteredWorktree(attempt);
    });
    return held.length > 0 && held.every((attempt) => attempt.worktree === undefined || !existsSync(attempt.worktree.path));
  };

  const stopContainersAtQuit = async (stoppedRuns: readonly Promise<void>[]): Promise<void> => {
    // The person waits for this, so Docker gets one second for all lanes together.
    const until = Date.now() + QUIT_DOCKER_MS;
    await Promise.all(checkoutsToRelease().map((task) => laneContainers.stop(task, task.worktree!.path, {
      withinMs: Math.max(300, until - Date.now()),
      ...(stoppedRuns.includes(task.promise) ? { stoppingRun: { run: task.promise, waitMs: 300 } } : {})
    })));
  };

  const runExternalLane = (record: ChatBackgroundTask, spec: ChatBackgroundExternalLaneSpec): void => {
    const signal = laneAborts.register(record.id);
    const job = input.onTeamWatch === undefined || record.workflowRun === undefined ? undefined : new WorkflowReports(input.onTeamWatch, record, record.workflowRun, signal);
    if (job === undefined) tellTurn(input.onTeamWatch, record.id); else job.began(spec.after);
    const ctx: ChatBackgroundExternalLaneContext = {
      taskId: record.id,
      signal,
      ...(job === undefined ? {} : { job }), ...(input.showsJobs === true ? { isShown: true as const } : {}),
      update: (patch) => {
        if (patch.workflowRun === undefined) return;
        record.workflowRun = patch.workflowRun; job?.changed(patch.workflowRun);
      },
      checkpoint: checkpointBackgroundTasks,
      notify: (text) => {
        if (input.json) {
          process.stderr.write(sanitizeExternalTerminalText(text));
        } else {
          sayBeside(text);
        }
      }
    };
    const approvalScope = laneScopeAtChatGate(input, record.id, spec.target, signal, (origin) => {
      if (origin === undefined) delete record.approvalOrigin;
      else record.approvalOrigin = origin;
    });
    const allowsAutoEdit = input.permissionMode?.() === "auto-edit";
    record.promise = Promise.resolve()
      .then(() => runAsBackgroundLane(() => laneAutoEditAtLaunch.run(allowsAutoEdit, () => askingAsLane(approvalScope, () => spec.run(ctx)))))
      .then(async (outcome) => {
        laneAborts.release(record.id);
        if (detachedForExit || parkedAtExit.has(record.id)) return;
        job?.ended(record.status === "cancelled" ? "stopped" : outcome.status, outcome.error ?? "");
        if (outcome.workflowRun !== undefined) record.workflowRun = outcome.workflowRun;
        if (record.status === "cancelled") {
          await checkpointBackgroundTasks();
          return;
        }
        settleExternal(record, outcome);
        await checkpointBackgroundTasks();
        emitTaskSettled(record, outcome.status);
      })
      .catch(async (error: unknown) => {
        laneAborts.release(record.id);
        if (detachedForExit || parkedAtExit.has(record.id)) return;
        job?.ended(record.status === "cancelled" ? "stopped" : "failed", record.status === "cancelled" ? "" : (error instanceof Error ? error.message : String(error)).slice(0, 200));
        if (record.status === "cancelled") {
          await checkpointBackgroundTasks();
          return;
        }
        record.status = "failed";
        record.completedAt = new Date().toISOString();
        const endReason = endReasonOf(error, true); if (endReason !== undefined) record.endReason = endReason;
        record.error = reducedDirectoryRunStop(error)?.message ?? (error instanceof Error ? error.message : String(error)).slice(0, 200);
        await checkpointBackgroundTasks();
        emitTaskSettled(record, "failed");
      });
  };

  /** Whoever watches hears of it before its first step. */
  const externalLaneBegins = (record: ChatBackgroundTask, spec: ChatBackgroundExternalLaneSpec): void => {
    try {
      input.onTaskStarted?.(record);
    } catch {
      // Watching must never keep a lane from running.
    }
    runExternalLane(record, spec);
  };

  const startExternalLane = async (spec: ChatBackgroundExternalLaneSpec): Promise<ChatBackgroundExternalLaneStart> => {
    if (!acceptingBackgroundLaunches) return { ok: false, reason: "background_runtime_shutdown" };
    if (spec.task.trim().length === 0) return { ok: false, reason: "missing_task" };
    const record: ChatBackgroundTask = {
      id: `bg-${numberAtOnce() ?? await nextTaskNumber()}`,
      target: spec.target,
      task: spec.task,
      status: "running",
      startedAt: new Date().toISOString(),
      carriedTurns: 0,
      promise: Promise.resolve(),
      ...(spec.workflowRun !== undefined ? { workflowRun: spec.workflowRun } : {})
    };
    keepTask(record);
    externalLaneBegins(record, spec); watchLanes();
    await checkpointBackgroundTasks();
    return { ok: true, id: record.id };
  };

  const relaunchExternalLane = async (id: string, spec: ChatBackgroundExternalLaneSpec): Promise<ChatBackgroundExternalLaneStart> => {
    if (!acceptingBackgroundLaunches) return { ok: false, reason: "background_runtime_shutdown" };
    const record = findBackgroundTask(backgroundTasks, id);
    if (record === undefined) return { ok: false, reason: "not_found" };
    if (ownField(record, "scriptLane") !== undefined) return { ok: false, reason: "script_lane" };
    if (record.status === "running") return { ok: false, reason: "running" };
    record.status = "running"; const ranAt = input.placeOfLane?.(); if (ranAt !== undefined) record.ranAt = ranAt;
    record.startedAt = new Date().toISOString();
    delete record.completedAt;
    delete record.result;
    delete record.error; delete record.endReason;
    if (spec.workflowRun !== undefined) record.workflowRun = spec.workflowRun;
    externalLaneBegins(record, spec); watchLanes();
    await checkpointBackgroundTasks();
    return { ok: true, id: record.id };
  };

  const registerExternalLaneResumer = (target: string, resumer: ChatBackgroundExternalLaneResumer): void => {
    externalLaneResumers.set(target, resumer);
  };

  return {
    tasks: backgroundTasks,
    getBackgroundTasks: () => backgroundTasks,
    housekeepingNotes: () => housekeepingNotes,
    continueBackgroundTask,
    startExternalLane, ...(input.showsJobs === true ? { showsJobs: true as const } : {}),
    relaunchExternalLane,
    registerExternalLaneResumer,
    waitForRunningBackgroundTasks,
    waitForBackgroundTask,
    followBackgroundTask,
    shutdown,
    exitLimitMs,
    nameLanesLeft,
    reportKeptWork,
    detachForExit,
    settleAnsweredForExit,
    startBackgroundTask,
    startDeepResearchTask,
    startBackgroundTaskFromTool,
    recordTaskTreeNodeArtifact,
    resumeBackgroundTask,
    cancelBackgroundTask, tasksWithMessagesOf, stopTasks, chatWasDeleted: async (sessionId, at) => { if (markTasksOfDeleted(backgroundTasks, sessionId, at)) await checkpointBackgroundTasks(); },
    prepareMergeTask,
    recordMergeReceipt: (receiptInput) => {
      const task = findBackgroundTask(backgroundTasks, receiptInput.taskId);
      // No follow-up may start in the checkout of a merged lane from here on.
      return releasing(task === undefined || task.status === "running" ? [] : [task], () => recordMergeReceipt(receiptInput));
    },
    checkpointBackgroundArtifacts,
    checkpointBackgroundTasks
  };
}

/** The descriptor a resumed external lane's receipt names (it has no sub-agent of its own). */
function externalLaneDescriptor(target: string): ChatSubAgentDescriptor {
  return { id: target, name: target, scope: "read-only", instructions: "" };
}

function backgroundWorktreeIsClean(
  worktree: Pick<NonNullable<ChatBackgroundArtifact["worktree"]>, "status" | "diffStat" | "diffSummary">
): boolean {
  return [worktree.status, worktree.diffStat, worktree.diffSummary]
    .every((value) => value === undefined || value.trim().length === 0);
}

function backgroundStreamEventLeavesTrace(event: ModelStreamEvent): boolean {
  return event.kind !== "model.stream.started" && event.kind !== "model.stream.failed";
}

function sleepForBackgroundRetry(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      outcome();
    };
    const onAbort = (): void => { settle(resolve); };
    signal.addEventListener("abort", onAbort, { once: true });
    void sleep(ms).then(
      () => { settle(resolve); },
      (error: unknown) => { settle(() => reject(error)); }
    );
  });
}

/**
 * The tasks as other windows have saved them since: started, finished or going on there. A task that runs here, or that
 * this window has changed itself, stays as it is. `running` are the ones another window saved as running.
 */
async function takeFromOtherWindows(input: {
  readonly tasks: ChatBackgroundTask[];
  readonly known: KnownEntries;
  readonly artifacts: KnownEntries;
  readonly store: DurableRunStore;
  readonly recordId: string;
}): Promise<{ readonly running: ReadonlySet<string> }> {
  const { tasks, known } = input;
  const running = new Set<string>();
  const textOf = (task: ChatBackgroundTask): string | undefined => knownBackgroundTasks([backgroundTaskToRecord(task)]).get(task.id);
  const record = await input.store.get(input.recordId).catch(() => undefined);
  if (record === undefined) return { running };
  const artifacts = new Map(restoreBackgroundArtifacts(record).map((artifact) => [artifact.taskId, artifact]));
  for (const saved of restoreBackgroundTaskRecords(record, { preserveRunning: true })) {
    const task = tasks.find(({ id }) => id === saved.id);
    if (task !== undefined && (task.status === "running" || known.get(task.id) !== textOf(task))) continue;
    if (task === undefined && known.has(saved.id)) continue; // removed here
    const now = backgroundTaskFromRecord(saved, artifacts.get(saved.id));
    if (saved.status === "running" && now.status === "stale" && await canStillRun(saved) !== false) running.add(saved.id);
    if (task === undefined) tasks.push(now);
    else {
      const { promise } = task; // what this window still does for the task, such as stopping containers, is waited for by it
      for (const key of Object.keys(task)) delete (task as unknown as Record<string, unknown>)[key];
      Object.assign(task, now, { promise });
    }
    known.set(saved.id, textOf(now)!);
    if (now.artifact !== undefined) for (const [id, text] of knownBackgroundArtifacts([now.artifact])) input.artifacts.set(id, text);
  }
  return { running };
}

interface CreateBackgroundAppInput {
  readonly sandboxRoot: string;
  /** Stable namespace inherited by shell commands in this isolated lane. */
  readonly laneEnvironment: Readonly<Record<string, string>>;
  /** Called before each command the lane runs. */
  readonly onCommand: () => void;
  readonly getSubagents: () => readonly ChatSubAgentDescriptor[];
  readonly sub: { readonly spec: AgentSpec; readonly tools: readonly ToolDefinition[] };
  readonly provider: ModelProvider;
  readonly memory: MemoryStore;
  /** The session's approval channel (`approvalIo ?? io`) — the only io this lane's gate asks through. */
  readonly io: ChatCommandIo;
  readonly isTty: boolean;
  readonly json: boolean;
  readonly permissionMode?: () => ChatPermissionMode;
  readonly browserAutonomy?: () => ChatBrowserAutonomy;
  /** The origin policy the lane's browser tools run with, attested on the lane's record. */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  /**
   * GATE-CT-018 — the conversation's declined write paths, shared with the chat session. Entries are
   * ABSOLUTE, so a decline in the chat's workspace does not silently gag the lane's own copy of a
   * file in its isolated worktree: those are genuinely different files and get their own decisions.
   */
  readonly declinedWritePaths?: string[];
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  /**
   * GATE-CMP-019 — the directory-trust posture for the SESSION's workspace (never this lane's
   * sandboxRoot: the lane's temporary git worktree has no trust decision of its own, so keying to it
   * would read the lane's empty record, not the decision the operator made for the session's directory).
   * REQUIRED, not optional: the whole defect was an assembly that could silently forget it.
   */
  readonly trustAllowsAutoApprovals: () => boolean;
  /** The lane's durable task id — the dispatch the attestation describes. */
  readonly executionId: string;
  /** The SESSION's workspace, which trust is keyed to; a stop names it (reduced-run-stop.ts). */
  readonly workspaceRoot?: string;
}

interface CreatedBackgroundApp {
  readonly app: OmegaApp;
  /** The lane's own surface parity attestation, sealed against this app's controller. */
  readonly surfaceParity: SurfaceParityAttestation;
}

/** A private grant scope with the same request provenance as an isolated lane. */
function laneScopeAtChatGate(
  input: ChatBackgroundRuntimeInput,
  executionId: string,
  name: string,
  signal: AbortSignal,
  onApproval?: (origin: string | undefined) => void,
): LaneApprovalScope {
  const io = input.approvalIo ?? input.io;
  return {
    io: { ...io, getControlPromptSignal: () => signal },
    isTty: input.isTty && (io.confirm !== undefined || (!input.json && hasControlPromptTransport(io))),
    confirm: laneOriginConfirm(executionId, name, signal, onApproval),
    answers: new SessionToolApprovals(),
    orchestration: { approved: false },
    grants: new WeakSet(),
  };
}

function laneOriginConfirm(
  executionId: string,
  name: string,
  signal: AbortSignal,
  onApproval?: (origin: string | undefined) => void,
): LaneConfirm {
  const origin = `background lane ${executionId} · ${name}`;
  return (confirm) => laneApprovalChannel({
    confirm: async (request) => {
      onApproval?.(origin);
      try {
        return !signal.aborted && (await confirm(withConfirmSignal(request, signal))) === true && !signal.aborted;
      } finally {
        onApproval?.(undefined);
      }
    }
  }, origin, { executionId, name }).io.confirm!;
}

/**
 * Attach lane provenance to an injected approval callback. Reader-only IO is returned as
 * non-interactive: the reader alone cannot carry request provenance. The shared-runtime line gate
 * supplies a request-level callback around its coordinated reader.
 */
export function laneApprovalChannel(
  io: ChatCommandIo,
  origin: string,
  originals?: { readonly executionId: string; readonly name: string }
): { readonly io: ChatCommandIo; readonly interactive: boolean } {
  // Capture before the callback: never split the already-composed origin to recover leaf boundaries.
  const source = originals === undefined ? undefined : { executionId: originals.executionId, name: originals.name };
  const confirm = io.confirm;
  if (confirm !== undefined) {
    return { io: { ...io, confirm: async (request) => {
      // Legacy callers remain legacy. A transport cannot turn their command label into a complete
      // semantic source; migrated consumers must still refuse a missing pair. No new grant authority.
      if (request.decisionIdentity === undefined && request.decisionDisplay === undefined) {
        return confirm({ ...request, origin });
      }
      try {
        const forwarded = laneK1Confirmation(request, origin, source);
        return (await confirm(forwarded)) === true && forwarded.decisionDisplay?.status === "complete";
      } catch {
        // No terminal fallback and no original-bearing diagnostics on snapshot/projection failures.
        return false;
      }
    } }, interactive: true };
  }
  return { io, interactive: false };
}

function laneK1Confirmation(
  request: ChatConfirmRequest,
  origin: string,
  source: { readonly executionId: string; readonly name: string } | undefined
): ChatConfirmRequest {
  const baseIdentity = request.decisionIdentity, base = request.decisionDisplay;
  if (baseIdentity === undefined || base === undefined || !isK1DisplayFor(baseIdentity, base)
    || baseIdentity.raw === null || typeof baseIdentity.raw !== "object" || Array.isArray(baseIdentity.raw)) {
    // Do not inspect or clone an unregistered envelope. Keep only known semantic leaves in a
    // locally blocked diagnostic pair; its structural resemblance can never supply provenance.
    const decisionIdentity = createK1Identity({ command: request.command, risk: request.risk, origin }, "tool", "background");
    const decisionDisplay = buildK1Display(decisionIdentity, { fields: [], sections: [], required: [], byteDomains: [],
      inheritedHidden: request.hasHiddenControlCharacters === true, problems: ["invalid-identity"] }, k1OriginalRedactions);
    return { ...request, origin, decisionIdentity, decisionDisplay,
      ...(decisionDisplay.hasHidden ? { hasHiddenControlCharacters: true } : {}) };
  }
  // Preserve every existing source path. The fresh namespace cannot collide with an upstream key.
  let ordinal = 0;
  while (Object.hasOwn(baseIdentity.raw, `k1Origin${ordinal}`)) ordinal++;
  const key = `k1Origin${ordinal}`;
  const captured = { origin, ...(source ?? {}), ...(request.origin === undefined ? {} : { previousOrigin: request.origin }) };
  const decisionIdentity = createK1Identity({ ...baseIdentity.raw, [key]: captured }, baseIdentity.semanticKind,
    baseIdentity.origin === "remote" ? "remote" : "background");
  const fields: K1FieldInput[] = [];
  const capture = (original: string, property: string): Extract<K1Part, { kind: "field" }> => {
    const fieldId = `f${fields.length}`;
    fields.push({ fieldId, original, source: { kind: "original", path: [key, property] }, role: "text" });
    return { kind: "field", encoding: "text", fieldId, sourceStart: 0, sourceEnd: original.length };
  };
  const completeOrigin = source !== undefined && origin === `background lane ${source.executionId} · ${source.name}`;
  const parts: K1Part[] = completeOrigin
    ? [{ kind: "literal", text: "background lane " }, capture(source.executionId, "executionId"),
      { kind: "literal", text: " · " }, capture(source.name, "name")]
    : [capture(origin, "origin")];
  const lines = [{ lineId: "l0", tone: "plain" as const, parts }];
  if (request.origin !== undefined) lines.push({ lineId: "l1", tone: "plain", parts: [capture(request.origin, "previousOrigin")] });
  const addition: K1DisplayInput = {
    fields, sections: [{ slot: "origin", lines }],
    required: lines.flatMap((line) => {
      const spans = line.parts.flatMap((part) => part.kind === "field" && part.sourceEnd > part.sourceStart
        ? [{ fieldId: part.fieldId, sourceStart: part.sourceStart, sourceEnd: part.sourceEnd }] : []);
      return spans.length === 0 ? [] : [{ requirementId: `r${line.lineId}`, lineIds: [line.lineId], spans }];
    }),
    byteDomains: [], inheritedHidden: request.hasHiddenControlCharacters === true,
    problems: completeOrigin ? [] : ["lost-boundary"]
  };
  const decisionDisplay = extendK1Display(decisionIdentity, baseIdentity, base, addition, k1OriginalRedactions);
  return { ...request, origin, decisionIdentity, decisionDisplay,
    ...(decisionDisplay.hasHidden ? { hasHiddenControlCharacters: true } : {}) };
}

function createBackgroundApp(input: CreateBackgroundAppInput): CreatedBackgroundApp {
  const backgroundSandbox = new LocalSandbox(chatSandboxPolicy(input.sandboxRoot, { laneEnvironment: input.laneEnvironment }));
  // The run's approval scope supplies provenance. The isolated gate still requires an injected channel.
  const interactive = input.isTty && input.io.confirm !== undefined;
  const backgroundApproveTool = enforceDeclinedWrites({
    approveTool: makeChatApproveTool(
      !interactive && chatNobodyCanAnswer(input.io, input.isTty) === undefined ? { ...input.io, operatorOutOfReach: true } : input.io,
      interactive,
      backgroundSandbox,
      input.json,
      () => [], // Foreground prefixes include copies of saved rule grants.
      undefined,
      undefined,
      input.permissionMode,
      undefined, // Worktree gates do not read the foreground rule store.
      input.trustAllowsAutoApprovals,
      input.browserAutonomy,
      undefined,
      input.getSubagents
    ),
    // GATE-CT-018 — a lane runs the same tools with the same model and no operator watching the
    // screen, so it is the LAST assembly that should be exempt from a decline.
    declinedWritePaths: input.declinedWritePaths ?? [],
    workspaceRoot: input.sandboxRoot,
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {})
  });
  const rotDetector = createContextRotDetector({
    interactive: true,
    dispositions: { empty_result_consumed: "continue_logged" }
  });
  // A lane nobody can answer (no terminal, a one-shot or scripted session) stops at its first command, network tool or
  // forge tool in a REDUCED directory, and the lane settles failed with the stop's message (reduced-run-stop.ts).
  const laneNobodyCanAnswer = chatNobodyCanAnswer(input.io, interactive);
  const permissionMode = input.permissionMode;
  const untrustedTurnRead = createUntrustedTurnReadTracker(input.sub.tools, { isTrusted: input.trustAllowsAutoApprovals });
  const trifectaEgress = trifectaEgressGate(permissionMode ?? (() => "default"), untrustedTurnRead, laneNobodyCanAnswer === undefined ? undefined : input.io);
  const backgroundApp = createOmega({
    providers: [input.provider],
    sandboxFactory: () => guardCompileCacheFrom(tellingCommands(leavingSecretsOut(searchingNoOwnStores(new LocalSandbox(chatSandboxPolicy(input.sandboxRoot, { laneEnvironment: input.laneEnvironment })), input.sandboxRoot), input.sandboxRoot, () => input.permissionMode?.() === "full-access"), input.onCommand)),
    // A sandbox per run (each retry is a run), disposed when the run ends, so its private temp directory goes when the task settles.
    disposeSandboxAfterRun: true,
    middleware: [homePathMiddleware(input.sub.tools, input.sandboxRoot), untrustedTurnRead.middleware],
    memory: input.memory,
    // Core reads a shell tool's own approval policy before approvalRequired, so the gate gets the trifecta reason here.
    approveTool: trifectaEgress.approveTool(laneNobodyCanAnswer === undefined
      ? backgroundApproveTool
      : stopReducedCallsNobodyCanAnswer(backgroundApproveTool, {
        trustAllowsAutoApprovals: input.trustAllowsAutoApprovals,
        directory: input.workspaceRoot ?? input.sandboxRoot,
        why: `a background lane: ${laneNobodyCanAnswer}`,
        ...(permissionMode !== undefined ? { fullAccess: () => permissionMode() === "full-access" } : {})
      })),
    approvalRiskThreshold: "high",
    // Plan mode routes writers to the lane gate; reduced directory trust routes network tools there.
    approvalRequired: firstApprovalRequirement(
      chatApprovalRequirement(input.permissionMode ?? (() => "default"), input.trustAllowsAutoApprovals, { hasUntrustedTurnRead: untrustedTurnRead.hasUntrustedTurnRead, hasOutsideText: untrustedTurnRead.hasOutsideText, env: input.io.env ?? process.env, profile: () => input.io.getPermissionProfile?.(), root: () => input.workspaceRoot ?? input.sandboxRoot }),
      trifectaEgress.approvalRequired
    ),
    rotDetector,
    ...(input.preActionAuthorizer !== undefined ? { preActionAuthorizer: input.preActionAuthorizer } : {})
  });
  backgroundApp.registerAgent({ spec: input.sub.spec, tools: [...input.sub.tools] }); endWithAnAnswer(backgroundApp.runtime); keepWhatIsTold(backgroundApp.runtime, input.io.env);
  // AUDIT §4 invariant 1: a surface must not be assemblable without becoming measurable. This lane
  // was the one local assembly left that built an agent runtime without attesting; the record rides
  // the lane's durable task record, so what composed the run survives the run.
  const attested = attestBackgroundLaneSurface({
    app: backgroundApp,
    agentSpec: input.sub.spec,
    executionId: input.executionId,
    provider: input.provider,
    memory: input.memory,
    mountedTools: input.sub.tools,
    organs: { rotDetector },
    sandboxRoot: input.sandboxRoot,
    browserOriginPolicy: input.browserOriginPolicy
  });
  return { app: backgroundApp, surfaceParity: attested.attestation };
}

/** Between two saves after a step passes at most so much time, however long a save takes. */
const LANE_SAVE_EVERY_MS = 2_000;
/** How often it is looked at whether a lane needs the person. */
const LOOK_AT_LANES_MS = 5_000;

/**
 * Lets a board of its own hear what the lane does, beside the one on the screen. So `/tasks`, the tray and the panel call a
 * lane silent by the same rule as the team page (`longWaitOf`), and in a chat without that page too.
 */
function hearLane(record: ChatBackgroundTask, of: WatchedHelper, onTeamWatch: TeamWatch | undefined): { readonly watch: TeamWatch; readonly asks: (is: "sent" | "answers" | "over") => void } {
  const board = new TeamBoardModel(record.task, Date.now(), true);
  const hear: TeamWatch = (event) => { try { board.watch(event); } catch { /* only the mark is missing */ } };
  new LaneReports(hear, () => [record]).began(record, "omega");
  const [lane] = board.helpers.values();
  record.silence = () => lane === undefined ? undefined : longWaitOf(lane, Date.now());
  let toldAt = 0;
  return {
    watch: (event) => { hear(event); onTeamWatch?.(event); },
    // The board on the screen hears this from the provider of the chat, which knows each request.
    asks: (is) => {
      const at = Date.now();
      if (is === "answers" && at - toldAt < 1_000) return; // words come in many pieces
      toldAt = is === "answers" ? at : 0;
      hear({ kind: "asks", at, of, is });
    },
  };
}

/** A provider that does not end its request at once is given so much time. */
const STOPPED_WITHIN_MS = 8_000;
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

// Imported last so the lines above keep their numbers.
import { liveChatSessionRef } from "./session-switch.js"; import { markTasksOfDeleted, type StoppedTasks, worksWithMessagesOf } from "./tasks-with-messages.js";
import { keepWhatIsTold } from "./kept-files.js"; import { answerOf, endWithAnAnswer } from "./last-answer.js";
import { createNoProgressWatch, noProgressQuestion, noProgressStop } from "./no-progress.js";
import { personTypesLines } from "./own-slash-commands.js";
// Imported last (imports are hoisted) so the lines above keep their numbers.
import { asHelper, memberStepHooks, tellTurn, type TeamWatch, type WatchedHelper } from "../society/member-watch.js";
import { laneHelper } from "./tui/team-lanes.js";
import { LOOKED_AT_RUNS } from "./interactive-verification.js";
import { hasNoRecord, savedUnder } from "./session-saves.js"; import { isOfDeletedChat } from "./erased-chats.js"; import { chatFileOf } from "./session-tool-approvals.js";
import { callsOfChat } from "./forget-calls.js";
import { tellPlanStep, WorkflowReports } from "./workflow-job.js";
import { taskTreeNodeArtifactAnswer } from "./task-tree-node-artifacts/index.js";
import { backgroundTaskAttention } from "./background-tasks.js"; import { workflowReplyCommand } from "./background-workflow-ref.js";
import { type ChildEndReason, endReasonOf, waitsForReply } from "./child-status.js"; import { LANE_STALL_NOTICE_MS } from "./lane-attention.js";
import { savedWorkflowSince } from "./saved-workflow-lane.js"; import type { TuiNotifyEvent } from "./tui/notify-policy.js";
import { longWaitOf, TeamBoardModel } from "./tui/team-rows.js"; import { LaneReports } from "./tui/team-lanes.js";

/** The agents of a swarm whose Omega has ended in the middle: what they left goes onto their branches, and the person hears where. */
export async function tellSavedSwarmWork(workspaceRoot: string, say: (text: string) => void, json: boolean): Promise<void> {
  if (!existsSync(defaultWorktreeSweepRoot())) return;
  const { saveOrphanedSocietyWorktrees } = await import("../society/society-worktrees.js");
  const saved = await saveOrphanedSocietyWorktrees({ workspaceRoot }).catch(() => []);
  if (saved.length === 0) return;
  const branches = saved.map(({ branch }) => branch);
  say(json
    ? `${JSON.stringify({ swarmWorkSaved: { protocol: "omega-chat-swarm-work/v0", branches } })}\n`
    : `\n  Omega ended while ${saved.length === 1 ? "an agent" : `${saved.length} agents`} of a swarm worked. What ${saved.length === 1 ? "it" : "they"} had written is saved on ${branches.join(", ")}.\n`);
}
import { defaultWorktreeSweepRoot } from "./worktree-sweep.js";
