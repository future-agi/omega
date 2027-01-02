import type { PersonsTerminal } from "../input-workflow.js";
import type { UndoPlan } from "../undo-plan.js"; import type { RewindFiles, RewindPoint } from "../rewind-list.js"; import type { OtherFolderChat } from "../session-controls.js"; import type { StandingYes } from "../take-back-yes.js";
import type { UnlistedService } from "../unlisted-service.js";
import type { ChatSpeed } from "../model-effort-profile.js";
import type { StartState } from "./bottom-rows.js";
import type { K1DisplayCarrier } from "../decision-surface-envelope.js";
/**
 * The data contract for the Ink chat TUI. Every component is a pure function of (its slice of this
 * state + the theme), so components can be built and render-tested in isolation, and the app/controller
 * wiring is separate. The backend bridge (ChatTuiController) feeds these shapes; the React app holds
 * them as state and passes slices down.
 */
import type { TuiTheme } from "./theme.js";
import type { rememberVerifiedUserFact } from "../memory-operator.js"; import type { ChatRules } from "../rules.js"; import type { OldRule } from "../old-rules.js";
import type { ConnectorStatus } from "../connectors.js";
import type { ForgetShown } from "../named-facts.js";
import type { McpServerEntry } from "../../mcp-command.js";
import type { McpAddProbeOutcome } from "../mcp-probe.js";
import type { McpToolChecklistItem, McpToolSelectionConfig } from "../mcp-tool-selection.js";
import type { ScheduledTask, ScheduledWorkflowTarget, ScheduleTrigger } from "../scheduler.js";
import type { ChatFailedTurnRecord, ChatSessionSummary } from "../session-controls.js";
import type { ChatCompletionListPathEntries } from "../input-completion.js"; import type { ProjectFiles } from "../project-files.js";
import type { ChatInputCostPreview } from "../input-cost-preview.js";
import type { ModelUsage, SocietyTreeStreamEvent } from "@omega/core";
import type { SocietyTree } from "../../society/contract.js"; import type { OutputEnds, OutputFacts } from "./whole-output.js";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { RunningProcess } from "../process-registry.js";
import type { ChatPermissionMode } from "../operator-state.js";
import type { LoadWorkspaceHooksResult } from "../lifecycle-hooks.js";
import type { ServerNow } from "../server-state.js";
import type { InstructionFile } from "./components/MemoryScreen.js";
import type { PluginNow, SkillsNow } from "./things.js";
import type { ChatRequestedModel } from "../session-model-label.js";
import type { ChatWorkflowRouteOverride } from "../workflow-route-override.js";
import type { ChatWorkflowMode, ChatWorkflowStatus } from "../workflow-route-status.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import type { TuiOAuthLoginHooks } from "./oauth-login-relay.js";
import type { PendingLoginInfo } from "./pending-login.js";
import type { TuiSignInCard } from "./use-sign-in-card.js";
import type { SocietyRetryWait } from "./society-retry-wait.js";
import type { DiffSummary } from "./markdown-format.js";

export type TuiRole = "user" | "assistant" | "system" | "tool";

/** A settled tool outcome, persisted either as one card or as part of an exploration group. */
export interface TuiToolCard {
  readonly name: string;
  readonly state: TuiToolState;
  readonly detail?: string;
  readonly output?: string;
  /** Absolute path to the complete body when the in-memory preview is bounded. */
  readonly outputPath?: string;
  /** The full untouched receipt behind a condensed `output`, shown by `/verbose` (evidence, never destroyed). */
  readonly raw?: string;
  readonly summary?: string;
  readonly elapsedMs?: number;
  /** Precomputed full-diff summary captured before settled-card truncation (preserves exact totals and file list). */
  readonly diffSummary?: DiffSummary;
  /** True when the diff payload was truncated before storage, so the card displays a visible preview-truncation notice. */
  readonly diffTruncated?: boolean;
  /** Total line count of the full diff before truncation. */
  readonly diffTotalLines?: number;
  /** The card of `/diff` shows every line: the whole diff fits the window. */
  readonly shownWhole?: true;
  /** Trusted controller-provided host where this tool executed. */
  readonly executionTarget?: string;
}

export interface TuiCompactionSummary {
  readonly label: string;
  readonly text: string;
  /** The turns the fold recorded it folded; absent when the summary was saved without that count. */
  readonly turns?: number;
}

/** One file as a message left it. */
export interface ChangedNow {
  readonly name: string;
  readonly added: number;
  readonly removed: number;
  /** As `git diff` writes them; only where a few files have few lines. */
  readonly diff?: string;
  /** False: the numbers in it are not those of the file as it is now. */
  readonly hasNumbers?: boolean;
}

/** Lifecycle of a user message echoed while Omega is busy: updated in place by `echoId`, never appended twice. */
export type TuiDeliveryState = "waiting" | "steering" | "delivered" | "restored" | "refused";

export interface TuiMessage {
  /** The line of a chat that was opened again and does not show all of it: the reader has the rest. */
  readonly hasEarlier?: true;
  readonly answerLinks?: readonly import("./answer-links.js").AnswerLink[];
  /** The files that a closing row names, each with its whole path: they open with a click (answer-files.ts). */
  readonly files?: readonly { readonly name: string; readonly path: string }[];
  /** On the row that closes a message: what it changed in its files, and the rows that this may take in the chat. */
  readonly changes?: { readonly files: readonly ChangedNow[]; readonly most: number };
  /** On the same row: what was done, in numbers. With them it is drawn as a card that opens (work-flow.ts). */
  readonly work?: import("./work-flow.js").WorkFacts;
  /** The work goes on: the row stands where it will stay, and says how far it is. It is only on the screen, in no list of messages. */
  readonly isAtWork?: true;
  readonly id: string;
  /**
   * This is a new version of the row with the same id, so it replaces that row in place. Without it a
   * message is always a new row, even when another row already uses its id.
   */
  readonly updatesRow?: true;
  readonly role: TuiRole;
  /** Markdown text (assistant) or plain text (user/system). */
  readonly text: string;
  /** When the person said it, in milliseconds; left out where nobody knows. */
  readonly at?: number;
  /** A message that a person sent into a running turn, saved or on the screen: `text` is what they typed. With "/" in front it is no command. */
  readonly steered?: true;
  /** Correlates an immediately echoed busy user message across queue/steer/drain/Esc transitions without duplicate rows. */
  readonly echoId?: string;
  /** Quiet inline delivery state for a message sent while Omega was busy. */
  readonly delivery?: TuiDeliveryState;
  /** Links a transient steer status/delivery receipt to its busy user echo (`echoId`). */
  readonly steerEchoId?: string;
  /** True while a busy-time echo (queued or mid-turn steer) belongs chronologically BELOW the active turn's live block. */
  readonly pendingTurn?: true;
  /** The provider's bounded reasoning stream, retained after an assistant turn settles. */
  readonly reasoning?: string;
  /** How long the provider spent emitting retained reasoning, when known. */
  readonly reasoningDurationMs?: number;
  /**
   * A restored `/compact` summary row: its label (`summary (turns 1–2)`) and the summary
   * text exactly as the session store holds it. Painted as a muted system block, not as a user turn.
   */
  readonly compactionSummary?: TuiCompactionSummary;
  /** A durable failed-turn card, with bounded evidence available to the pager/copy surface. */
  readonly failedTurn?: ChatFailedTurnRecord;
  /** For a `tool` card: the tool that ran and its outcome (persisted into the transcript). */
  readonly tool?: TuiToolCard;
  /** Consecutive successful read-only tools, coalesced into one transcript entry. */
  readonly toolGroup?: readonly TuiToolCard[];
  /** Immutable managed-workspace context recorded with this durable message. */
  readonly managedAttachments?: readonly TuiManagedAttachmentManifest[];
  /** Server-recorded research provenance for this durable managed message. */
  readonly managedSources?: readonly TuiManagedSourceManifest[];
  /**
   * What this message does to the answer text still streaming in the live region. Default: an
   * `assistant` message REPLACES it (a-seg / a-final carry the accepted text); any other role KEEPS it
   * live, so a mid-turn notice never erases what the operator is reading. `fold` settles the partial
   * text above this message first (a terminal error); `discard` drops it (a handoff's unresolved
   * narration).
   */
  readonly liveStream?: "keep" | "fold" | "discard";
  /**
   * Model-steering machinery (completion/verification gates, progress and repetition guards,
   * source-diversity and post-answer audit receipts). The App renders it only under `/verbose`; the
   * compact default never shows it. The status line still names the work while it runs.
   */
  readonly verboseOnly?: true;
  /** The connected tool that wants the person to sign in again: the list under Down begins with it. */
  readonly signInAgain?: string;
  /** Omega ended the work by itself before it was finished, and why, in plain words: the closing row says it. */
  readonly ownStop?: string;
  /** A second look found something wrong or missing in what was made, and the person reads it below: `Still open: ...`. */
  readonly stillOpen?: true;
  /** What failed, in a few words for the status line, when the turn ended with this message. */
  readonly failed?: string;
  /** The text has the ends of what an own `! command` printed: so many lines at its top, then a row that says what is missing, then its last ones. */
  readonly leftOut?: Omit<OutputEnds, "top" | "end" | "gap"> & { readonly top: number };
  /** The same as `text`, in its parts: Omega has stopped, and Enter goes on. */
  readonly trouble?: Trouble;
}

/** `awaiting-approval`: the call is held on an approval card the operator has not answered yet. */
export type TuiToolState = "queued" | "awaiting-approval" | "running" | "ok" | "failed";

export interface TuiTool {
  readonly id: string;
  readonly name: string;
  readonly state: TuiToolState;
  /** Short args/command preview shown on the card header (ST2b). */
  readonly detail?: string;
  /** All of what `detail` cuts, once, with the event that the call runs, or with the end of one that never ran. It is there to be read. */
  readonly whole?: string;
  /** Tells this very call from every other one (call-word.ts), once, with the event that it runs. It is no text. */
  readonly call?: string;
  /** The tool's output/result body (ST2c) — rendered truncated under the card. */
  readonly output?: string;
  /** Absolute path to the complete body when the in-memory preview is bounded. */
  readonly outputPath?: string;
  /** `output` is all that a command printed, or the beginning of it: what the rows say about the whole. */
  readonly facts?: OutputFacts;
  /** What a command had printed when it was stopped; `output` only says that it was. */
  readonly printed?: string;
  /** The full untouched receipt behind a condensed `output`, shown by `/verbose`. */
  readonly raw?: string;
  /** Short human-readable result summary for compact transcript rows. */
  readonly summary?: string;
  readonly elapsedMs?: number;
  /** The card shows every line of this diff: it fits the window. */
  readonly shownWhole?: true;
  /** Trusted controller-provided host where this tool executed. */
  readonly executionTarget?: string;
}

/** A call that the model is writing now. A whole file can take minutes, and nothing of it runs before it is complete. */
export interface TuiToolWriting {
  /** Another number for another call. */
  readonly id: number;
  readonly name: string;
  /** The file that a writing tool will write, as soon as the model has named it. */
  readonly file?: string;
  /** Characters so far of what the call holds, such as the text of the file or the command. */
  readonly chars: number;
  /** The parts of a team whose job is written: one agent for each. */
  readonly parts?: number;
}

export type TuiWorkflowMode = ChatWorkflowMode;
export type TuiWorkflowStatus = ChatWorkflowStatus;

/** The live status the bottom HUD renders. */
export interface TuiStatus {
  /** The id the session runs (`claude-fable-5-1`); the picker's current marker and the prices read it. */
  readonly model: string;
  /**
   * The name typed for the session's model and the id it named (`--model fable`, `/model fable`). The HUD shows it
   * beside {@link model} while that id is current: `fable-5-1 (from fable)`.
   */
  readonly requestedModel?: ChatRequestedModel | undefined;
  readonly providerId?: string;
  /**
   * F31 — the model-picker vendor (a {@link TuiModelOption.vendor}) the live route is bound to.
   * `providerId` is the provider INSTANCE id — on the OpenAI route it is the model id itself — so it
   * cannot tell the picker which vendor row is current; without this the vendor list opened on row 1.
   */
  readonly vendor?: string;
  /**
   * True only when chat silently fell back to the offline echo provider because NOTHING requested a
   * backend (no flag, no config, no login) — the HUD renders that as "offline echo — /login". An EXPLICIT
   * `--backend echo` run keeps this false and shows "echo" honestly. Mirrors
   * `ChatBackendResolution.keylessFallback` (backend-resolution.ts).
   */
  readonly keylessFallback?: boolean;
  /** Absolute directory the foreground agent writes in; rendered compactly in the always-on HUD. */
  readonly workspacePath?: string;
  readonly branch?: string;
  /** Number of running background lanes with isolated worktrees, which are editing somewhere else. */
  readonly backgroundWorktrees?: number;
  /** Approval/patch posture: "on-request" (asks per action) · "auto-edit" (pre-approved prefixes) · "read-only". */
  readonly mode?: string;
  /** How many things the person allowed for this chat; `/permissions` lists them. */
  readonly allowedInChat?: number;
  /** The person said yes to all edits of a folder for this chat. */
  readonly editsAllowed?: boolean;
  /** False while the person has not said yes to the folder. */
  readonly folderTrusted?: boolean;
  /** A check that the project ran before each step has changed or is gone: every step asks, whatever the level says. */
  readonly checkMissing?: boolean;
  /** An operator-requested task-only posture (`/mode full-access --task`), restored when that task settles, fails, or is canceled. */
  readonly temporaryPermissionMode?: {
    readonly mode: ChatPermissionMode;
    readonly restoreTo: ChatPermissionMode;
  } | undefined;
  /** Native reasoning effort in use: "low" · "medium" · "high" · "xhigh" · "max" (from operator state; change with `/effort`). */
  readonly effort?: string;
  /**
   * The effort levels the CURRENT model takes, lowest first (`model-effort-profile.ts`). Empty: the model takes
   * no effort setting. Undefined: not known (the `/effort` menu then offers the whole ladder).
   */
  readonly effortLevels?: readonly string[] | undefined;
  /** True when `/effort off` is available; it suppresses provider reasoning even on models with no native ladder. */
  readonly effortOff?: boolean | undefined;
  readonly effortSendsNone?: boolean | undefined;
  /** True when no level is sent and the model runs on its own default until one is picked. */
  readonly effortModelDecides?: boolean | undefined;
  /**
   * The current route's fast tier, present only when it offers one: its name, whether it is on, and the one-line
   * cost trade-off. The status line shows a `fast` tag while it is on.
   */
  readonly fast?: { readonly label: string; readonly on: boolean; readonly tradeoff: string } | undefined;
  /** The speed of the chat, for every model: whether Fast is on and what it does here. Undefined until the model is known. */
  readonly speed?: ChatSpeed | undefined;
  /**
   * False after `/statusline off`: the second row below the message box says less. The first row, with what Omega may do, what
   * runs and how much context is left, has no switch.
   */
  readonly statusline?: boolean;
  readonly sandbox: boolean;
  readonly turn: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly costPriced: boolean;
  /** Used by the chat up to this moment, its helpers included; the dollars only while every call has a known price. */
  readonly usedTokens?: number;
  readonly usedUsd?: number | undefined;
  /** A reply was read aloud by a voice whose cost nobody knows: it is not in those dollars. */
  readonly voiceNotCounted?: boolean;
  /** Some of it had no price, so it cost at least that much. */
  readonly usedUsdIsPart?: boolean | undefined;
  readonly cacheReadInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly cacheHitRate?: number;
  readonly cacheMissNotice?: string;
  readonly contextUsed?: number;
  readonly contextMax?: number;
  /** The prompt-cache lifetime declared by the current route, when it writes cache entries. */
  readonly cacheWriteTtl?: "5m" | "1h";
  /** Whether the current route writes prompt-cache entries (false clears stale route metadata). */
  readonly cacheWriteTracking?: boolean;
  /** Time of the most recent request for the current session and route. */
  readonly lastRequestAtMs?: number;
  /**
   * W1-01 — what fills `contextUsed`, in tokens (system/instructions · pinned files · history ·
   * tool schemas). `estimated` is true until provider-reported usage confirms the chars/4
   * estimate — display surfaces label such counts with `~`.
   */
  readonly contextSegments?: {
    readonly system: number;
    readonly pins: number;
    readonly history: number;
    readonly toolSchemas: number;
    readonly estimated: boolean;
    /**
     * For a window of unknown size: what the newest request takes along, until a whole turn is counted: the provider's count, or an estimate of what is
     * really sent. The parts hold every tool, also those that are only found by a search.
     */
    readonly request?: { readonly tokens: number; readonly isCounted: boolean };
    /** False when nothing says how large the model's window is. */
    readonly windowKnown?: boolean;
  };
  readonly bgTasks: number; /** Counts how often the rows of what runs beside the chat had news of their own (a `!` line that began, or its first words). */ readonly rowsChanged?: number;
  /** Shared background-lane attention summary used by the tray and terminal title. */
  readonly backgroundAttention?: import("../lane-attention.js").LaneAttentionSummary;
  /** True while a turn is in flight (drives the spinner). */
  readonly busy: boolean;
  /**
   * Marks THIS status frame as a genuine turn/command completion (the controller's settle path).
   * The App drains ONE queued item per settle frame — never on a bare busy:false edge, which also
   * fires on interrupt (Esc must HOLD the queue) and on a slash finishing mid-turn.
   */
  readonly settledTurn?: boolean;
  /** On the frame that ends a message: how it ended. Never on the frame of a command or of a stop. The window's title reads it. */
  readonly turnEnd?: "done" | "failed";
  /**
   * Marks the frame that ends the STARTUP busy period (the session just became ready). The HUD is
   * busy ("starting") while the session boots, so the App queues anything typed then; this frame
   * drains ONE of those items exactly like a settle frame, instead of leaving them parked until an
   * unrelated turn settles. Kept apart from `settledTurn` because startup is not a turn.
   */
  readonly sessionReady?: boolean;
  /** Marks the frame Esc/Ctrl-C emits after stopping the turn; one-shot like `settledTurn`. */
  readonly interrupted?: boolean;
  /**
   * TRANSIENT, on the frame that ends the busy period of a `!` line, `/test`, `/lint` or `/run` that ran and did not end well: `exit 7`,
   * `timed out`, `killed by SIGKILL`, `stopped`. The status line says that instead of "done".
   */
  readonly commandEnd?: string;
  /** The chat has no model yet, and this address of the person's own waits for the name of one. */
  readonly unlisted?: UnlistedService | undefined;
  /** A start that takes long says what it waits for; one that ended without a chat says so. Neither is known once the level is. */
  readonly start?: StartState | undefined;
  /** "ready" | "thinking" | "running tools" | "error" | … */
  readonly statusLabel: string;
  /** Last visible route choice: direct, organism/task-tree, or live society. */
  readonly workflow?: TuiWorkflowStatus;
  /** The society calls waiting to be sent again after a refusal; undefined while none waits. */
  readonly societyWait?: SocietyRetryWait | undefined;
  /** Last settled workflow route receipt for audit/debug surfaces. */
  readonly workflowReceipt?: ChatWorkflowTurnReceipt | undefined;
  /**
   * Managed-daemon truth for the active durable conversation. This is deliberately metadata-only:
   * bearer credentials and submitted prompts never enter the TUI status or transcript.
   */
  readonly managed?: TuiManagedState;
  /**
   * Live Future AGI AI Gateway session & credit billing telemetry (never contains raw tokens).
   */
  readonly gateway?: {
    readonly authenticated: boolean;
    readonly userEmail?: string;
    readonly userName?: string;
    readonly orgName?: string;
    readonly plan?: string;
    readonly balanceUsd?: number;
    readonly sessionSpendUsd?: number;
    readonly monthlySpendUsd?: number;
    readonly monthlyLimitUsd?: number;
    readonly monthlyLimitSource?: string;
    readonly monthlyRemainingUsd?: number;
    readonly monthlyQuotaWarning?: boolean;
    readonly topUpUrl?: string;
    readonly gatewayUrl?: string;
  };
  /** Live Memory Dreaming posture shown in the TUI status HUD. */
  readonly dreaming?: {
    readonly enabled: boolean;
    readonly status?: "idle" | "running" | "ready";
    readonly lastDreamAt?: string;
  };
  /** Number of available tools (Gateway + MCP + local) shown in the TUI HUD. */
  readonly toolCount?: number;
  /** True when opt-in automatic per-turn model selection is enabled. */
  readonly autoModel?: boolean;
}

/** A server-authoritative resource associated with a managed conversation. */
export interface TuiManagedLink {
  readonly href: string;
  readonly label: string;
}

/** A content-addressed artifact returned by the managed workspace API. */
export interface TuiManagedArtifactLink extends TuiManagedLink {
  readonly id: string;
  readonly sha256: string;
}

/** Immutable Library item provenance bound to a managed create or follow-up turn. */
export interface TuiManagedAttachmentManifest {
  readonly itemId: string;
  readonly hash: string;
  readonly title: string;
  readonly bytes: number;
  readonly mediaType?: string;
}

/** A durable source cited by a managed message. */
export interface TuiManagedSourceManifest {
  readonly url: string;
  readonly title: string;
  readonly via: "web_search" | "browser";
  readonly snippet?: string;
  readonly accessedAt?: string;
}

/** A caller-selected Library item, before the daemon resolves it into an immutable manifest. */
export interface TuiManagedAttachmentInput {
  readonly itemId: string;
}

/**
 * The durable managed-run projection carried in status frames. Consumers can render these links directly
 * without reconstructing them from a transcript or trusting model-generated URLs.
 */
export interface TuiManagedState {
  readonly transport: "managed";
  /** Left out while the conversation can be reached. */
  readonly place?: TuiManagedPlace;
  readonly conversationId?: string;
  /** Last accepted durable workspace-event sequence (the SSE resume cursor). */
  readonly sequence?: number;
  readonly runStatus?: "active" | "waiting_approval" | "done" | "error" | "canceled";
  readonly phase?: string;
  readonly currentTool?: string;
  readonly browser?: TuiManagedLink;
  readonly artifacts: readonly TuiManagedArtifactLink[];
  /** Current composer selection, applied to the next managed create or follow-up only. */
  readonly pendingAttachments?: readonly TuiManagedAttachmentInput[];
  /** Immutable manifests recovered from the conversation's durable messages. */
  readonly attachmentManifest?: readonly TuiManagedAttachmentManifest[];
  /** Durable source manifests recovered from the conversation's messages. */
  readonly sources?: readonly TuiManagedSourceManifest[];
  readonly taskTree?: TuiManagedLink & { readonly integrity?: string };
  readonly evidence?: TuiManagedLink & { readonly verified?: boolean; readonly integrity?: string };
}

/** Whether a managed conversation can be reached, and if not, why. `/resume` takes the way back that fits. */
export type TuiManagedPlace = "attached" | "asleep" | "unreachable" | "gone" | "rejected" | "refused";

export type TuiManagedControlAction = "cancel" | "pause" | "resume" | "stop";

export interface TuiManagedControlResult {
  readonly ok: boolean;
  readonly action: TuiManagedControlAction;
  /** True when a lost/ambiguous mutation response was resolved by the authoritative control status. */
  readonly reconciled?: boolean;
  readonly note: string;
}

export type TuiApprovalDecision = "once" | "session" | "always" | "deny";
export type TuiSocietyRoutingMode = "off" | "on" | "auto" | "elastic";

/** Terminal cleanup either completed, or timed out while ownership remains available for retry. */
export type TuiShutdownResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "TUI-CLEANUP-DEADLINE";
      readonly retryable: true;
      readonly pendingGovernedCommands: number;
    };

/** A managed browser login pause. The URL is a destination only, never a credential-bearing callback. */
export interface TuiBrowserLoginTakeover {
  readonly kind: "browser_login_takeover";
  /** Exact task-owned session used by browser-capable TUI hosts. */
  readonly sessionId?: string;
  readonly loginUrl?: string;
}

/** Why a deny was sent when the person did not choose it (see `TuiController.resolveApproval`). */
export type TuiApprovalDenyCause = "interrupted" | "timed_out";

export interface TuiApprovalRequest extends K1DisplayCarrier {
  /** The helper of a team whose run asks: for words on the screen only, no rule and no choice reads it. */
  readonly askedBy?: WatchedHelper;
  /** Display-only provenance, retained before previews remove or clip external text. */
  readonly hasHiddenControlCharacters?: boolean;
  /** Display-only count of sensitive spans masked when sanitizing this card for terminal display. */
  readonly maskedSpanCount?: number;
  /** More than the value of a secret is hidden: the card says so, and its mark stands on No. */
  readonly hidesPart?: true;
  readonly id: string;
  readonly command: string;
  /** Separate lane provenance, including legacy approvals; sanitize at paint, never join to command. */
  readonly origin?: string;
  /** Trusted controller-provided host where this approval will execute. */
  readonly executionTarget?: string;
  /** Whole sentences of Omega about the place, such as the path of a file outside the open folder. They stand on every card. */
  readonly standing?: readonly string[];
  readonly risk: string;
  readonly factor?: string;
  /** Server or gate context that supplements the actionable command preview. */
  readonly detail?: string;
  /** Structured action kind when the approval source provides one. */
  readonly kind?: string;
  /** Original request timestamp when available. */
  readonly requestedAt?: string;
  /** Explicit capabilities for this approval; omitted for the local once/session/always/deny flow. */
  readonly allowedDecisions?: readonly TuiApprovalDecision[];
  /** When false, the "always" option is hidden (no durable store for this gate). */
  readonly allowPermanent?: boolean; /** The folder is not trusted: no answer is remembered, and the card says so. */ readonly askedForLackOfTrust?: boolean;
  /** The folder is not trusted: an "always" answer is saved, but Omega can ask again until it is. */
  readonly permanentNeedsTrust?: boolean;
  /** What an answer for the chat covers, or why none does (`CardYes`); only the chat's own gate says it. */
  readonly yes?: import("../types.js").CardYes;
  /** Present only when a managed browser login has paused the agent for the operator. */
  readonly takeover?: TuiBrowserLoginTakeover;
  /**
   * The gate established that the path this action writes resolves inside the workspace (a file
   * edit/write under the workspace root). Only a file-edit card that carries `true` may open on `once`
   * (`approval-default-tier.ts`); absent means unknown, and unknown opens on `deny`.
   */
  readonly workspaceContained?: boolean;
  /**
   * Stamped ONLY by the live controller on a card its own approval gate raised (the local classifier
   * rated it; `workspaceContained` was computed here). A card without it — a managed agent's, a remote
   * workspace's — never opens on `once` (`approval-default-tier.ts`); the workspace relay strips it.
   */
  readonly fromLocalGate?: boolean;
}

export interface TuiModelOption {
  readonly vendor: string;
  readonly label: string;
  readonly defaultModel: string;
  readonly configured: boolean;
  readonly via?: "env" | "connect" | "local" | "none";
  /** OpenAI OAuth selects the Codex backend and its narrower model catalog. */
  readonly authMode?: "oauth" | "apiKey"; readonly sharedKey?: true; // found only under a name other services use too (GOOGLE_API_KEY): never chosen for the person
  /**
   * How this provider authenticates, when that is NOT "paste an API key". `service-account` is the house
   * Vertex model: a Google service-account JSON key FILE, so a row that reads "needs VERTEX key" is
   * telling the user to go find a thing that does not exist. `local-cli` is the local Claude Code CLI.
   */
  readonly credential?: "service-account" | "local-cli";
  /**
   * A keyless local server (Ollama, LM Studio) after the TUI asked it (TUI-B06): `running · 2 models`, or
   * `not running: start it with \`ollama serve\``. Absent until the server has been asked.
   */
  readonly serverStatus?: string;
  /** A provider of the project's models.json that is not in use until the person answers `/trust`. */
  readonly waiting?: true;
  /** What the provider ended about the saved sign-in or key, as the list says it: `sign-in ended`. */
  readonly ended?: string;
  /** The launch or the settings asked for this provider, for `model` of it, or for both. Setup starts what was asked. */
  readonly asked?: { readonly provider: boolean; readonly model?: string };
}

export type TuiOnboardingCompletion =
  | {
      readonly ok: true;
      readonly backend: string;
      readonly model: string;
      readonly completedAt: string;
      readonly providerId?: string;
      readonly liveRebound?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

export type TuiModelSwitchResult =
  | {
      readonly ok: true;
      readonly vendor: string;
      readonly model: string;
      readonly providerId: string;
      readonly liveRebound?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      /** The reason says all there is to say: no advice about the connection goes with it. */
      readonly isWhole?: true;
    };

/** Reasoning/thinking stream (when the model exposes it). */
export interface TuiThinking {
  readonly text: string;
  readonly streaming: boolean;
}

/**
 * F30 — the App-owned display settings, as the operator state reports them: the TUI theme name (one of
 * `TUI_THEME_NAMES`), vim editing mode, verbose output, and the `/raw` unstyled-source mode.
 */
export interface TuiDisplayPreferences {
  readonly theme: string;
  readonly vim: boolean;
  readonly verbose: boolean;
  readonly raw: boolean;
}

/** Common prop carried by every component. */
export interface WithTheme {
  readonly theme: TuiTheme;
}

/** Identifies which side owns backend truth for this TUI controller. */
export type TuiControllerIdentity =
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly origin: string };

export interface TuiTranscriptEditResult {
  readonly ok: boolean;
  readonly text?: string;
  readonly reason?: string;
}

/**
 * The backend bridge. The React app calls `start` once with handlers, then renders whatever flows in.
 * A real controller wraps the existing chat backend (agent runtime, slash registry, tools); a mock
 * controller (scripted events) powers render tests + the first integration milestone.
 */
export interface ChatTuiController {
  /**
   * Omitted by legacy/local controllers. Remote controllers expose a sanitized origin so the App never
   * falls back to local backend state for a remote conversation.
   */
  readonly controllerIdentity?: TuiControllerIdentity;
  start(handlers: TuiEventHandlers): void | Promise<void>;
  /** User submitted a line (a task or a /slash command). */
  submit(text: string): void;
  /**
   * Names the message that stands on the screen as sent and whose `submit` comes a moment later, so that closing the chat in
   * between keeps it. `undefined`: there is none any more.
   */
  willSubmit?(text: string | undefined): void;
  /** Before {@link submit}: the message begins with a pasted text, so its first words are no order to remember. */
  beginsWithPaste?(text: string): void;
  /** Before {@link submit}: these texts in the message were pasted, so they are not what the person typed (typed-rule.ts). */
  holdsPasted?(text: string, pasted: readonly string[]): void;
  /**
   * Submit a prompt from a local automation client without touching the visible composer. The reply is
   * an admission receipt, not a model completion receipt; the prompt may still be queued behind a turn.
   */
  submitExternal?(text: string): {
    readonly accepted: boolean;
    readonly turnId?: string;
    readonly error?: string;
  }; /** Why this chat takes no prompt from another program, when it takes none; null until that is known. */ externalRefusal?(): string | null | undefined;
  /** Ctrl-C / interrupt the active turn. Remote controllers may wait for server acknowledgement. */
  interrupt(): void | Promise<void>;
  /** RESUME-AFTER-CANCEL: re-run the most-recently-cancelled turn (e.g. a society run stopped by Esc).
   *  Returns true when there was cancelled work to resume; false so the caller can fall back (e.g. to
   *  the session picker). Local-only; remote/managed controllers omit it. */
  resumeInterrupted?(): boolean;
  /** Explicit `/continue` continuation for a paused long-horizon goal checkpoint (never auto-invoked). */
  resumeGoalCheckpoint?(): boolean;
  /** Another window works on the last message of this chat, and for how long. */
  workElsewhere?(): { readonly lasts?: string; readonly waits?: true } | undefined;
  /** RESUME-AFTER-CANCEL: whether a cancelled turn is available for `/continue` to pick up. */
  hasInterruptedTurn?(): boolean;
  /** Drop a cancelled-turn resumable (e.g. `/new` starts a fresh session — continue-after-cancel must not follow). */
  clearInterruptedTurn?(): void;
  /** False once the cost limit is used up, for a spoken reply costs money too, and under a limit when `silent` says why not. The chat says that once. */
  maySpeak?(silent?: () => string | undefined): boolean;
  /** Counts a spoken reply in `/cost` and the budgets; without `usage` its voice did not tell. Local-only; remote/managed controllers omit it. */
  /** Captures the active session generation so late async speech costs are dropped after /new or /resume. */
  speechCostScope?(): (speech: { readonly model: string; readonly usage?: ModelUsage }) => void;
  addSpeechCost?(speech: { readonly model: string; readonly usage?: ModelUsage }): void;
  /**
   * TUI-B08 — the directory-trust posture just changed (the trust card, `/trust`): rebuild the agent's
   * instructions from a fresh read so the next turn follows it, and say what that did to the instruction files.
   * Returns the files now withheld, or undefined when the runtime has not assembled its instructions yet (it reads
   * the decision itself then). Local-only; remote/managed controllers omit it.
   */
  applyDirectoryTrust?(): readonly string[] | undefined;
  /** Managed durable-run controls. Local controllers omit this surface. */
  controlManagedTask?(action: TuiManagedControlAction): Promise<TuiManagedControlResult>;
  /**
   * Resolve a pending approval. Remote controllers may wait for server acknowledgement. `cause` says
   * why a `deny` was sent when the person did NOT choose it — the turn was stopped at the card
   * (`interrupted`) or the unattended auto-deny fired (`timed_out`) — so the model is told "no answer",
   * not "the operator declined". Absent ⇒ the person chose deny. `words` are what they wrote on the card in place of a yes.
   */
  resolveApproval(id: string, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string): void | Promise<void>;
  /**
   * Dispatch a backend slash command against the controller's LIVE persistent session (the real
   * slash registry), rendering its output to the transcript. When present, the App routes backend
   * `/…` commands here so stateful commands mutate the same session as turns. Settles when the command has ended; one that waits for
   * the session to start has not.
   */
  dispatchSlash?(line: string): void | Promise<unknown>;
  /**
   * Does this name (`/pr-reviewer`) run a command right now? Also true for the skills, plugin commands, saved
   * workflows and project commands of this session, which no list of the App holds. False until the session started.
   */
  answersSlash?(token: string): boolean;
  /** Fork the current session, rewind through a selected user turn, and return its text for editing. */
  editTranscriptTurn?(turn: number): Promise<TuiTranscriptEditResult>;
  /** The person's own messages of this chat, oldest first, for `/rewind`. Undefined until the session started. */
  rewindPoints?(): readonly RewindPoint[] | undefined;
  /** What going back to before this message can do to the files, and what stays. Changes nothing. */
  rewindFiles?(point: RewindPoint): RewindFiles;
  /**
   * Go back to before this message and give its text. `files`: what {@link rewindFiles} said, when the files go back too. The
   * longer chat stays among the saved ones.
   */
  rewindTo?(point: RewindPoint, files?: RewindFiles): Promise<TuiTranscriptEditResult & { /** What was done, for the chat. */ readonly note?: string }>;
  /**
   * Takes the last message out of the chat, with its answer: another one comes in its place. The chat stays the same one, with what the
   * person allowed in it and what runs beside it. The files stay as they are. `note`: what the chat says of it, or why nothing was
   * taken out.
   */
  takeLastOut?(message: RewindPoint): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** The words of the messages that were taken out and that {@link bringBack} can bring back, the newest first. */
  replacedMessages?(): readonly string[];
  /** Brings one of them back with its answer, and takes out what came in its place, which can come back in the same way. */
  bringBack?(nth: number): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Run a `!cmd` quick-shell through the governed sandbox, rendering output to the transcript. */
  runShell?(cmd: string): void;
  /** Pick a model from the model picker (vendor id). */
  selectModel?(vendor: string): void;
  /** Switch to a concrete vendor/model pair in this live session. */
  switchModel?(vendor: string, modelId?: string, requestedName?: string): Promise<TuiModelSwitchResult>;
  /** Opt-in per-turn automatic model selection toggle. */
  setAutoModel?(enabled: boolean): void;
  /**
   * Ask each local model server (Ollama, LM Studio) whether it is running and which models it has, then push
   * the model options again (`onModelOptions`). The App calls it when the model picker or the first-run
   * chooser opens, so a running server shows as ready with its installed models (TUI-B06).
   */
  refreshModelOptions?(): void;
  /** The model options as they are now: another window may have saved or removed a key since the last `onModelOptions`. */
  modelOptionsNow?(): readonly TuiModelOption[];
  /** Complete first-run onboarding with a real provider/model and persist setup completion. `modelId`: the model that the person chose. */
  completeOnboarding?(vendor: string, modelId?: string): TuiOnboardingCompletion | Promise<TuiOnboardingCompletion>;
  /**
   * Read and persist an existing Codex login; never a Claude Code login.
   * Omitted vendors preserves unrestricted Codex reuse. An empty list reads and stores nothing.
   * The full-screen menu passes only the vendors allowed by its shared menu rule.
   */
  loginReuse?(vendors?: readonly import("../reusable-login.js").ReusableLoginVendor[]): Promise<{ ok: boolean; vendor?: string; reason?: string; readonly models?: readonly string[] }>;
  /** Refuse every menu sign-in before opening a browser, reading credentials or showing key entry. */
  readonly signInRefusal?: string;
  /** Label used when the App settles its own backend work; absent means the ordinary ready label. */
  readonly idleStatusLabel?: string;
  /**
   * Open the Anthropic Console's API-keys page in the system browser, so the user can create a key to
   * paste (F-L04-03: Omega has no Claude plan sign-in). Returns the page's address.
   */
  openAnthropicConsole?(): Promise<{ readonly url: string }>;
  /** Phase AUTH — persist a pasted API key for a vendor; refreshes the model list. A `notice` is shown as it is; with `keyRefused` the field opens again. `notInUse` says which key is used before the saved one, `notChecked` that the provider could not be asked about it, and `models` which models the provider names for this key. */
  /** `wait`: a key that may only be too new is asked about for a minute. `stop` is what the person types to end that. */
  loginApiKey?(vendor: string, key: string, wait?: { readonly stop: string; readonly onWaiting: (line: string) => void }): Promise<{ ok: boolean; /** The variable whose key the provider had refused: the saved key goes before it now. */ insteadOf?: string; vendor?: string; reason?: string; notice?: string; keyRefused?: true; /** Another key or sign-in for this company came later, so this one was not saved. */ replaced?: true; notInUse?: string; notChecked?: string; models?: readonly string[] }>;
  /**
   * Phase AUTH — browser OAuth login for a vendor (opens the system browser); refreshes the model list.
   * `hooks.confirmTerms` asks the subscription terms on the TUI's card and `hooks.onProceed` fires once they
   * are acknowledged, before the browser opens (X03). `declined` is set when the user went back from the card.
   * `hooks.onWaiting` fires as the browser or device step starts, so the TUI can show the waiting status;
   * `cancelled` (Esc or `/login cancel`, see {@link cancelOAuthLogin}) and `timedOut` say how a login ended
   * without a credential, with `reason` as the one line to show.
   */
  loginOAuth?(vendor: string, hooks?: TuiOAuthLoginWaitHooks): Promise<TuiOAuthLoginResult>;
  /** The sign-in to the Future AGI gateway: in the browser with a code, or with a key. Stopped like {@link loginOAuth}. */
  readonly gatewaySignIn?: import("./gateway-sign-in.js").GatewaySignIn;
  /** Phase AUTH — import the current official Azure CLI Entra token read-only. */
  loginAzureCli?(): Promise<{ ok: boolean; vendor?: string; reason?: string }>;
  /**
   * Stop the browser or device login that is waiting: its callback listener closes (or polling stops), nothing
   * is stored, and its `loginOAuth` settles with `cancelled`. `cancelled: false` when no login was waiting.
   */
  cancelOAuthLogin?(): { readonly cancelled: boolean; readonly vendor?: string };
  /** Phase AUTH — verify local Claude Code (`claude auth status --json`) and bind `claude-code` without storing any token. */
  loginClaudeCode?(): Promise<{ ok: boolean; vendor?: string; reason?: string }>;
  /** List the connector catalog with live connected status (for onboarding). */
  listConnectors?(): readonly ConnectorStatus[];
  /** Add a connector by id (writes the real MCP config). Returns an honest follow-up note. */
  addConnector?(id: string): { readonly ok: boolean; readonly note?: string } | Promise<{ readonly ok: boolean; readonly note?: string }>;
  /** Phase MCP — add an arbitrary MCP server in-chat (writes the real config, gated `trusted:false`). */
  addMcpServer?(entry: McpServerEntry): { readonly ok: boolean; readonly note?: string };
  /** W2-06 — probe-first `/mcp add`: connect + list tools BEFORE saving; failure saves `enabled:false`. */
  probeAddMcpServer?(entry: McpServerEntry): Promise<McpAddProbeOutcome>;
  /** MCP.4 — hot-reconnect: load a configured server's tools into THIS session (no restart). Omit target = all not-yet-loaded. */
  reconnectMcp?(target?: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Re-bridge a named MCP server (including the in-memory auto-attached Future AGI gateway) live without restart. */
  rebridgeMcpServer?(serverName: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** What the lists of `/mcp`, `/skills`, `/hooks` and `/plugins` show. Each is read when its list opens; `servers` is undefined while the session starts. */
  readonly thingsNow?: {
    servers(): readonly ServerNow[] | undefined;
    skills(): SkillsNow;
    hooks(): LoadWorkspaceHooksResult;
    plugins(): readonly PluginNow[];
    /** AGENTS.md and the like. */
    instructionFiles(): readonly InstructionFile[];
  };
  /** Re-authenticate an MCP server from the needs-re-auth HUD note, then re-bridge it in this session. */
  reauthMcp?(target: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** List and persist one server's per-tool selection, then re-bridge live. */
  mcpToolSelection?(target: string): Promise<{
    readonly ok: boolean;
    readonly note: string;
    readonly server?: string;
    readonly items?: readonly McpToolChecklistItem[];
    readonly selection?: McpToolSelectionConfig;
  }>;
  /** Apply a checklist selection to one server and re-bridge it live. */
  setMcpToolSelection?(target: string, selection: McpToolSelectionConfig): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Admit the latest pinned tools/prompts surface for one server. */
  trustMcpSurface?(target: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Phase MCP 3b — store a server secret (by env var) to the governed 0600 store; injected at next start. */
  storeMcpSecret?(envVarName: string, value: string): void;
  /** Add a named `/secret` value to this chat's shell after storing it. `waiting`: the shell gets it when it starts. */
  addChatSecret?(envVarName: string, value: string): "given" | "waiting" | "refused";
  /** Phase IMPORT.2 — copy provider keys from another CLI (hermes/openclaw) into the connect store (no echo). */
  importProviderKeys?(tool: string): Promise<{ readonly imported: readonly string[]; readonly note?: string }>;
  /**
   * W3-07 — `/import <tool>` world import: land another CLI's world as RESUMABLE session records,
   * instruction files as governed project memory, and MCP servers via the consent/probe path —
   * every write receipted in a hash-chained journal so `/import undo <id>` reverses the whole run.
   * The full arg tail is passed through (verbs: `<tool>` preview · `<tool> apply` · `undo [id]`).
   */
  importWorld?(rawTool: string | undefined): Promise<{ readonly text: string }>;
  /**
   * `/import agents` — import from REAL locally-installed agent CLIs (Claude Code, Codex, Gemini, Cursor).
   * `scan`/no verb SCANS the machine (read-only) and lists what's importable; `apply` lands their MCP
   * servers (probe-first, trusted:false) + custom instructions (a reversible .omega/instructions.md block).
   */
  importLocalAgents?(rawArgs: string | undefined): Promise<{ readonly text: string }>;
  /** UI-G4 — `/diff [args]`: compute the working-tree diff + render it into the transcript as a clean diff card. */
  /** `view` gets a diff first and says whether it shows it itself; otherwise it comes as a card with every line. */
  showDiff?(argv: readonly string[], view?: (diff: string, label: string) => boolean): void;
  /** The question before `/undo`. Undefined when there is nothing to take back: `undoEdits` then says why. Changes nothing. */
  undoPlan?(): UndoPlan | undefined;
  /** UI-G1 — `/undo`: takes back the file changes of the last message. `plan`: what the person said yes to; when it is no longer so, nothing changes. */
  undoEdits?(force?: boolean, plan?: UndoPlan): void;
  /** Selectively undo a single changed file while keeping all other edited files intact. */
  undoFile?(filePath: string, force?: boolean): { readonly ok: boolean; readonly note: string; readonly needsForce?: boolean };
  /** Re-apply a single previously undone file. */
  redoFile?(filePath: string): { readonly ok: boolean; readonly note: string };
  /** Whether a file currently has an entry to undo or redo in this chat's edit history. */
  canUndoFile?(filePath: string): "undo" | "redo" | undefined;
  /** UI-G1 — `/redo`: re-apply the last undone turn's file edits. */
  redoEdits?(force?: boolean): void;
  /**
   * Phase V — schedule a prompt to run later/recurring (persisted, fires through onScheduledFire). A
   * command monitor is inspected by the sandbox first and may be confirmed on the approval card; a
   * refusal REJECTS with the reason (`ScheduleRefusedError`) and nothing is scheduled.
   */
  scheduleTask?(spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }): Promise<ScheduledTask>;
  /** Phase V — list scheduled tasks (for `/schedule list` + the process panel). */
  listScheduledTasks?(): readonly ScheduledTask[];
  /** Phase V — cancel a scheduled task by id (and drop a fire of it still waiting in the turn queue). */
  cancelScheduledTask?(id: string): boolean;
  /** True when schedules live only in this session's memory (the folder is not trusted). */
  schedulesSessionOnly?(): boolean;
  /** The person closes the chat: the running scheduled task is over, not cut off. One that asks or waits its turn is left to the next window. */
  endScheduledRuns?(): void;
  /** Cancel a specific BACKGROUND task by id (R23, `/processes` per-process kill). `onlyWhatIsLeft`: the team board says that it stopped, so the chat says only what is left of it. */
  cancelBackgroundTask?(id: string, onlyWhatIsLeft?: boolean): void;
  /** W2-05 — kill ONE governed shell child (a `/processes` shell row, id `pid-<n>`) SIGTERM→SIGKILL; resolves an honest receipt. */
  killProcess?(id: string): Promise<{ readonly ok: boolean; readonly note: string }>;
  /** The chat waits no longer for a `!` line (id `qs-<n>`): it runs on beside it. */
  letGoProcess?(id: string): void;
  /** Phase V — fire a named event, running any tasks waiting on it (+ downstream chains). */
  fireSchedulerEvent?(name: string): readonly ScheduledTask[];
  /** Phase V — register the handler that runs a fired task's prompt (the App enqueues it as a turn). */
  /** `origin` is "scheduled" for every fired prompt: the host fired it, and it is not the operator's turn. */
  onScheduledFire?(cb: (prompt: string, origin: "scheduled", taskId: string, workflow?: ScheduledWorkflowTarget) => void): void;
  /** List this project's persisted sessions (for the resume picker, SE1). */
  listSessions?(): Promise<readonly ChatSessionSummary[]>;
  /** The chats of this folder in which these words were said, by id, each with a piece of that text. */
  searchInChats?(words: string): Promise<ReadonlyMap<string, string>>;
  /** The saved chats of the person's other folders, for the same list. */
  listOtherFolderChats?(): Promise<readonly OtherFolderChat[]>;
  /** Which folders are missing in it because the person said no to them, in one sentence. */
  foldersNotLookedInto?(): string | undefined;
  /** End this chat and open that one in its folder. Gives the reason when it cannot; this chat then stays open. */
  openOtherFolderChat?(chat: OtherFolderChat): Promise<string | undefined>;
  /** Why that chat cannot be opened from this window now, before anybody is asked; undefined when nothing speaks against it. */
  whyNotOtherFolderChat?(chat: OtherFolderChat): string | undefined;
  /** the id of the session this controller runs now (local controllers), for the live session view. */
  currentSessionId?(): string;
  /** Load a session's transcript as TUI messages (for resume reload, SE1b). */
  loadSessionTranscript?(id: string): Promise<readonly TuiMessage[]>;
  /** Attach this controller to an existing remote session and replay its governed event stream. */
  attachSession?(id: string): Promise<void>;
  /** Select a durable managed conversation, restore its state, and resume its stream when active. */
  resumeManagedSession?(id: string): Promise<readonly TuiMessage[]>;
  /** Stage ordered Library item ids for the next managed create or follow-up. */
  setManagedAttachments?(attachments: readonly TuiManagedAttachmentInput[]): readonly TuiManagedAttachmentInput[];
  /** List a directory's governed entries for `@`-path mention completion in the composer (I4). */
  listPathEntries?: ChatCompletionListPathEntries;
  /** Files anywhere in the project whose path holds the letters typed after `@`, the best first. */
  findPaths?: ProjectFiles["find"];
  /**
   * A question beside the conversation, for the panel of `/btw`: one model turn without tools on a copy of the chat and of `thread`, what was
   * asked and answered there before. Nothing of it is added to the chat. Rejects with why there is no answer. Without it `/btw` answers in
   * the chat, as in line mode.
   */
  askBeside?(question: string, options: { readonly thread: readonly SideThreadTurn[]; readonly signal?: AbortSignal }): Promise<string>;
  /** Estimate newly attached @file or /load content without sending it. */
  previewInputCost?: (input: string) => Promise<ChatInputCostPreview | undefined>;
  /** Toggle society mode (Phase F): when on, a turn runs through the multi-agent society + live tree. */
  setSocietyMode?(on: boolean): void;
  /** L4 dual-process AUTO routing: when on, the engagement gate decides per turn whether to engage the society. */
  setSocietyAuto?(on: boolean): void;
  /** Phase ELASTIC / EL1: route turns through the elastic fork–join (membership scales to the decomposition). */
  setSocietyElastic?(on: boolean): void;
  /** Whether society routing is currently active (fixed, auto, or elastic). */
  societyMode?(): boolean;
  /** The precise society routing mode for UI initialization/status. */
  societyRoutingMode?(): TuiSocietyRoutingMode;
  /** Current broad workflow route control: auto/direct/organism/society/elastic. */
  workflowMode?(): ChatWorkflowRouteOverride;
  /** Set the broad workflow route control. This composes society routing with the organism task-tree path. */
  setWorkflowMode?(mode: ChatWorkflowRouteOverride): void;
  /** The current society depth + agent budget (R17, `/society-config`) — see what the multi-agent run will use. */
  societyConfig?(): { readonly depth: number; readonly maxAgents?: number; readonly maxDepth?: number; readonly memberCopies?: boolean };
  /** Set the society recursion depth (0–4) for future turns (R17); returns the clamped value applied. */
  setSocietyDepth?(n: number): number;
  /** Set the society agent budget (max agents) for future turns (R17); returns the clamped value applied. */
  setSocietyAgents?(n: number): number; /** The limit of money of this chat, in dollars; undefined without one. */ chatLimitUsd?(): number | undefined;
  /** Turn the opt-in member copies on or off for future society turns (`/society-config member-copies on|off`); returns the setting applied. */
  setSocietyMemberCopies?(on: boolean): boolean;
  /** Address (Phase G): route the next society turn to a role/solver (undefined = the whole society). 1-in/1-out. */
  setAddressee?(solver: string | undefined): void;
  /** The current addressee, if any. */
  addressee?(): string | undefined;
  /** List running processes/tasks for the `/processes` manager (Phase U). */
  listProcesses?(): readonly RunningProcess[];
  /** False while this chat has no background task: its last text names only those, and then needs no look at the processes. */
  hasBackgroundTasks?(): boolean;
  /** Roots of live background worktrees, tried before the main workspace for `/links` file references. */
  answerLinkWorkspaces?(): readonly string[];
  /** Async process snapshot for the live panel; avoids running `ps` on the Ink event loop. */
  listProcessesAsync?(): Promise<readonly RunningProcess[]>;
  /** The same from memory, without a look at the table of processes: cheap enough for every second. */
  processesNow?(): readonly RunningProcess[];
  /** The chat says `line` about the end of a command beside it, and keeps it. False when the command belongs to another chat of this window. */
  noteCommandEnd?(jobId: string, line: string): boolean;
  /** The deliberate facts Omega remembers about the user in this workspace (R14, `/memory`) — inspectable
   *  governed memory. Resolves to the stored `user-fact` contents (newest-ish first), or [] if none / no store. */
  recallUserFacts?(): Promise<readonly string[]>;
  /** Those among them that no chat uses, each with why (who-saved-a-fact.ts). */
  unusedFacts?(): Promise<ReadonlyMap<string, string>>;
  /** The rules that go along with every message of this chat, and taking one of them away. */
  readonly keptRules?: ChatRules;
  /** Facts saved before there were rules that are rules: looked for once in a project (old-rules.ts). Undefined: no model could say yet. */
  findOldRules?(): Promise<readonly OldRule[] | undefined>;
  /** Makes rules of these facts. */
  followFacts?(facts: readonly { readonly words: string; readonly everyChat: boolean }[]): Promise<{ readonly now: readonly string[]; readonly stayed: readonly string[]; readonly why?: readonly string[] }>;
  /** Full project memory table (facts + conventions + session notes) — `/memory` / bare `/recall`. */
  inspectProjectMemory?(): Promise<string>;
  /** Search project memory — `/recall <query>` and `/memory search <query>`. */
  searchProjectMemory?(query: string): Promise<string>;
  /** Verifiably erase the remembered user-facts matching `query` (R15, `/forget`); resolves to what was erased +
   *  a SHA-256 proof per record (re-read-confirmed absent). Only facts with every asked word go (named-facts.ts). Rejects with the
   *  fixed value-free note "could not read memory; nothing was forgotten" when the memory cannot be read. */
  previewForgetUserFact?(query: string, isTold?: boolean): Promise<readonly ForgetShown[]>;
  /** `isWhole`: `query` is one fact, word for word, and no other fact goes. `ids`: only these facts, which the person marked or was shown. `kept`: what they saw beside them and left. */
  forgetUserFact?(query: string, isWhole?: boolean, ids?: ReadonlySet<string>, kept?: ReadonlySet<string>): Promise<readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean; readonly isInOthers?: true; readonly files?: readonly string[] }[]>;
  undoForgetUserFact?(): Promise<readonly { readonly content: string; readonly id: string }[]>;
  /** Durably persist a deliberate user-fact (D4, `/remember <fact>`) and read it back before reporting success;
   *  returns the stored content and optional masking notice; `ok` requires confirmed presence. */
  rememberUserFact?(fact: string): ReturnType<typeof rememberVerifiedUserFact>;
  /** The tools the society has forged for itself + persisted (R16, `/skills`) — concrete self-built capabilities
   *  that compound across sessions. Admission-gated (safe) only. */
  listForgedSkills?(): readonly { readonly name: string; readonly description: string }[];
  /** SW-TOOLS-11: the `/skills` rows of the learned skills and runbooks this session loaded (each marked LEARNED, with its source and admission), and those a store holds that did not load. */
  listLearnedSkills?(): readonly string[];
  /** Bare, slash-safe names the composer may offer as `@skill` mentions. */
  listSkillMentionNames?(): readonly string[];
  /** The current named permission mode (Phase Y): default | auto-edit | plan | full-access. */
  permissionMode?(): ChatPermissionMode;
  /** Set the named permission mode (Phase Y) — drives the approval-gate policy + HUD tag. */
  setPermissionMode?(mode: ChatPermissionMode): void;
  /** Why the managed settings do not allow this mode, or undefined when it may be set. One that is not allowed is not taken over. */
  permissionModeRefusal?(mode: ChatPermissionMode): string | undefined;
  /**
   * Operator-only `/mode full-access --task`: full access until the current (or next) task ends,
   * then the session mode returns. Refused from plan mode, by managed settings, or by an untrusted
   * directory; the string is the reason.
   */
  setTaskPermissionMode?(mode: "full-access"): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  /**
   * Cycle the permission mode (Phase W, Shift+Tab) through default→auto-edit→plan; returns the new mode.
   * Undefined while the session starts: the controller then says itself what happened to the choice.
   */
  cyclePermissionMode?(): ChatPermissionMode | undefined;
  /**
   * True while the session starts. The mode in force is not known yet, and the controller itself says
   * what happens to a mode chosen now.
   */
  permissionModePending?(): boolean;
  /** Messages that wait until a model is connected, or until somebody has chosen how to go on. */
  messagesHeld?(): readonly string[];
  /** Every yes that stands: of this chat, and saved for later ones. */
  standingYeses?(): readonly StandingYes[];
  /** That skills of this folder are not used because nobody has said yes to it; undefined when there are none. */
  skillsNotUsed?(): string | undefined;
  /** Ends a yes, in this chat and where it is saved, and says so in a sentence. */
  takeBackYes?(yes: StandingYes): string;
  /** Current browser-autonomy posture. */
  browserAutonomy?(): "auto" | "approve";
  /** Update browser autonomy without changing file or shell permission policy. */
  setBrowserAutonomy?(mode: "auto" | "approve"): void;
  /** True when initial provider startup failed (TUI-STARTUP-001) and no live session is active. */
  hasStartupFailure?(): boolean; /** The start only misses a service: the ways to connect one open by themselves. */ waitsForService?(): boolean; askedAtStart?(): StartAsked | undefined;
  /**
   * After a sign-out removed the credentials of `removedVendors`: stop every request that would still send one of them.
   * `note` says what the chat does now, and names an environment variable that still holds a key of these vendors.
   */
  invalidateCredentials?(removedVendors: readonly string[]): Promise<{
    readonly invalidatedActive: boolean;
    readonly note?: string;
  }>;
  /**
   * With a profile saved by `omega profiles use`: the home this chat reads its key for `vendor` from. Undefined after
   * it was signed out of that key.
   */
  keyHomeInUse?(vendor: string): string | undefined;
  /** The key or sign-in of this chat is gone and another one is left: the model in use has to be chosen again to use that one. */
  awaitsModelChoice?(): boolean;
  /** "Not now" to {@link TuiEventHandlers.onAccessQuestion}: nothing is sent, and the message goes back to the box. */
  dismissAccessQuestion?(): void;
  /** "Whenever this happens in this chat": `vendor` and the provider in use take over from each other by themselves from now on, and nobody else. */
  agreeToOther?(vendor: string): void;
  /** A higher cost limit chosen at {@link TuiEventHandlers.onAccessQuestion}: the work goes on, or the kept message is sent. */
  raiseLimit?(limitUsd: number): void;
  /** The cost limit of this chat, for the page of a team; undefined without one. */
  limitUsd?(): number | undefined;
  /** The replies are read aloud from now on although the voice is not in the limit: for this chat, not saved. */
  speakUncounted?(): void;
  /**
   * The cost limit of this chat, for the list under Down: its line, and what Enter opens. Undefined without a limit. `silent`: why
   * the voice that is on now stays silent under a limit; undefined without a voice, and for one whose price is known.
   */
  money?(silent?: string): { readonly line: string; readonly question: TuiAccessQuestion } | undefined;
  /** "Wait and try again" to {@link TuiEventHandlers.onAccessQuestion}: the message goes to the same provider once more. */
  repeatAfterAccessQuestion?(): void;
  /** "Go on by itself" to {@link TuiEventHandlers.onAccessQuestion}: the chat waits, and the message with it. */
  waitForLimit?(choice: WaitChoice): void;
  /** The chat whose work waited is open again: goes on with it, or waits on until its time. */
  takeUpWork?(work: WaitingWork, atOnce?: true): void;
  /** Whether this window takes the work up; false, with a line that says so, when another one has answered the question. */
  claimWork?(work: WaitingWork): boolean;
  /** A planned message comes round while the chat waits for a choice or a used-up limit: it is held, and nobody has to choose for it. True then. */
  holdScheduled?(text: string): boolean;
  /** A key was pressed on the question: waiting has to be chosen now. */
  holdLimitWait?(): void;
  /** Esc while the chat waits: it stays where it is, and the message goes back to the box. False when it did not wait. */
  stopLimitWait?(): boolean;
  /** A key was pressed: somebody is at the chat. */
  personIsHere?(): void;
  /** What to tell the person when the managed settings, as they are now, do not allow the model in use: no message is sent to it. */
  modelRuleRefusal?(): string | undefined;
  /** Retry provider startup in-process after fixing credentials (e.g. via /login or /retry-start). */
  retryStart?(overrideVendor?: string, overrideModel?: string): Promise<{ ok: boolean; reason?: string }>;
  /**
   * F30 — the display settings this screen owns (the App keeps them in React state + the preferences
   * file). The App calls this at mount and on every change so the backend receipts that report them
   * (`/status`, `/config`, `/terminal-setup`) describe the screen the user is looking at. Remote and
   * demo controllers may omit it.
   */
  syncDisplayPreferences?(prefs: TuiDisplayPreferences): void;
  /**
   * Await terminal resource cleanup after `stop()` has made the UI immediately non-interactive.
   * Older/demo/managed controllers may omit it when they have no local async resources to drain.
   */
  shutdown?(): Promise<TuiShutdownResult>;
  /**
   * After `stop()`: whether the conversation is in the session store. `now` is what is known at once, `done` settles
   * when the last write did. Undefined when the conversation has no turn, so there is nothing to resume.
   */
  savedOnExit?(): { readonly now: boolean; readonly done: Promise<boolean> } | undefined;
  /** How long an exit waits for a started `shutdown()`; undefined for the usual limit. */
  exitLimitMs?(): number | undefined;
  /** At the end of that wait: names on stderr the lanes that `shutdown()` has not dealt with. */
  nameLanesLeft?(): void;
  stop(): void;
  /** The session's title (`/title`, `/rename`, a resumed session's saved title); the terminal title shows it. */
  sessionTitle?(): string | undefined;
  /** The chat that is open, once it is, and the first message in it; the terminal title names a chat that is opened again by it. */
  openChat?(): { readonly id: string; readonly firstMessage: () => string | undefined } | undefined;
  /** `as before "add tax to the total"`, when the message that ends now left all these files as they were before. */
  filesLeftAs?(files: readonly string[]): string | undefined;
  /** The App cleared the view itself (`/clear`, `/cls`), without the controller; the terminal title starts its heading over. */
  noteViewCleared?(): void;
}

export interface TuiEventHandlers {
  /** The terminal of this screen, for a `!` line that needs the keyboard. Absent where the screen has none to give. */
  readonly terminal?: PersonsTerminal;
  onMessage(message: TuiMessage): void;
  onStreamDelta(text: string): void;
  onStreamEnd(): void;
  onTool(tool: TuiTool): void;
  onThinking(thinking: TuiThinking): void;
  onStatus(status: Partial<TuiStatus>): void;
  onApproval(request: TuiApprovalRequest): void;
  /** Remote-controller hook for a matching approval resolved by another client or a server acknowledgement. */
  onApprovalResolved?(id: string): void;
  onModelOptions(options: readonly TuiModelOption[]): void;
  /** Replace the visible transcript after a session edit or resume. */
  onTranscriptLoad?(messages: readonly TuiMessage[]): void;
  /** Canonical SocietyTreeStreamEvent for the incremental board model. */
  onSocietyBoardEvent?(event: SocietyBoardEvent): void;
  /** What the runs of the helpers themselves report: the steps that really run, and what they ask each other. */
  onTeamWatch?(event: TeamWatchEvent): void;
  /** Society live tree update (Phase F) — fired per event during a society turn; undefined when no tree. */
  onSocietyTree?(tree: SocietyTree | undefined): void;
  /** Canonical society stream event, preserved for board consumers before the legacy tree view is derived. */
  onSocietyEvent?(event: SocietyTreeStreamEvent): void;
  /**
   * F2 — the command registry had no command for this dispatched slash line (its "Unknown command"
   * card is already on the way). Lets the TUI give a sentence that merely began with `/` back to the
   * user instead of losing it. Not fired for hosted-backend refusals, which are real answers.
   */
  onUnknownSlash?(line: string): void;
  /**
   * The model sent output the controller does not stream: answer text or reasoning held behind the candidate-
   * resolution boundary until validated, or a provider chunk with nothing to show (Chat Completions reasoning is
   * kept, not streamed). Carries no text: it only tells the live activity line the stream is alive, never stalled.
   */
  onStreamHeld?(chars: number): void;
  /** The newest lines that the command of this step has printed while it runs, the last one at the end. */
  onToolOutput?(id: string, lines: readonly string[]): void;
  /** The model writes a call, piece by piece; undefined when it begins an answer anew. */
  onToolWriting?(writing: TuiToolWriting | undefined): void;
  /**
   * Text the user sent that did not run, because the session failed to start: put it back into the
   * message box, before what is there now. Called once per text, in the order they were sent.
   */
  onTextReturned?(text: string, hasFailed?: boolean, /** Because a key was refused. */ isKeyRefused?: boolean): void;
  /** Whether the person has words in the message box now, which nothing may push aside. */
  isWriting?(): boolean;
  /** The provider in use does not have this model, or not for this account: the models it has are listed, and the message is back in the box. */
  onModelRefused?(refused: { readonly vendor: string; readonly model: string }): void;
  /** Transition an immediately echoed user message in place when it is delivered, deferred, restored, or refused. */
  onLocalEchoUpdate?(echoId: string, delivery: TuiDeliveryState, text?: string): void;
  /**
   * The sign-in, key or plan of this chat ended: the ways on. No message is sent until one is chosen. Undefined when the
   * chat goes on with another connection.
   */
  onAccessQuestion?(question: TuiAccessQuestion | undefined): void;
  /** Until when the chat waits for a used-up plan or limit; undefined when it no longer waits. */
  onLimitWait?(until: number | undefined): void;
  /** The controller has finished binding the durable session identity. */
  onSessionId?(sessionId: string): void;
  /** `/connect` needs a key: it is typed unseen. `answer` gets it, or undefined when the person goes back. */
  onKeyWanted?(key: { readonly name: string; readonly help?: string; readonly answer: (value: string | undefined) => void }): void;
  /** Future AGI MCP Gateway returned `auth_required` or `approval_required`: open 1-click browser + retry card. */
  onGatewayActionWanted?(request: {
    readonly required: import("../futureagi-mcp-denials.js").FutureAgiMcpActionRequired;
    readonly signal?: AbortSignal;
    readonly resolve: (resolution: import("../futureagi-mcp-denials.js").FutureAgiMcpActionResolution) => void;
  }): void;
  /** `/connect` has loaded a server: what names the ones that do not answer looks again. */
  onServersChanged?(): void;
  onExit(): void;
}

/** The TUI's hooks for a browser or device login: the terms card and proceed line, plus the waiting status. */
export interface TuiOAuthLoginWaitHooks extends TuiOAuthLoginHooks {
  /** The browser or device step started (after the terms): show the waiting status until `loginOAuth` settles. */
  readonly onWaiting?: (info: PendingLoginInfo) => void;
  /** Shows the code for another device, and takes the code that a browser on another computer ended on. */
  readonly card?: TuiSignInCard | undefined;
  /** The browser is on another computer or a phone: a code takes the place of a page that opens here. */
  readonly isElsewhere?: boolean | undefined;
}

/** What `loginOAuth` settles with. */
export interface TuiOAuthLoginResult {
  readonly ok: boolean;
  readonly vendor?: string;
  /** The models that the company names for this account, where it tells them. */
  readonly models?: readonly string[];
  /** The one line to show when `ok` is false. */
  readonly reason?: string;
  /** The user went back from the subscription terms card. */
  readonly declined?: boolean;
  /** Stopped with Esc or `/login cancel`: the listener closed and nothing was stored. */
  readonly cancelled?: boolean;
  /** The browser never called back, or the device code was not approved, in time. */
  readonly timedOut?: boolean;
  /** What the model costs that it begins with, where the service says it. */
  readonly price?: string;
  /** What is said when it worked, where the name of the account is known. */
  readonly says?: string;
  /** This service has no sign-in in a browser: a key of it is needed, and this is why. */
  readonly asksKey?: string;
}

/** See {@link TuiEventHandlers.onAccessQuestion}. */
export interface TuiAccessQuestion {
  /** What a choice of the kind "other" shows in its place. */
  readonly other?: { readonly title?: string; readonly choices: readonly AccessChoice[] };
  /** The person opened it: no message waits for it. */
  readonly opened?: true;
  /** The provider that ended it. */
  readonly vendor: string;
  /** What is asked, when it is not how to go on after this provider ended something. Empty: the line above the card says it. */
  readonly title?: string;
  readonly choices: readonly AccessChoice[];
  /**
   * No card: this stands in the message box, and the next Enter is the first choice. Down shows the other ways, and `said`, what the
   * service itself said.
   */
  readonly inBox?: string;
  readonly said?: string;
  /** How often it was tried, from the second time on. */
  readonly tries?: number;
  /** How many messages wait for the choice: the refused one, and what the person typed after it. */
  readonly waits: number;
}

/** What a chat that did not start was asked for with a flag or in the settings. */
export interface StartAsked {
  /** As it was typed: `openai/gpt-4o`, `claude-sonnet-5-5`, or a provider when no model was named. */
  readonly name: string;
  /** False when only a provider was named. */
  readonly model: boolean;
  /** The provider answered that it has no such model, so setup does not ask for it again. */
  readonly unavailable: boolean;
}
import type { AccessChoice } from "../ended-access.js";
import type { WaitChoice } from "../limit-wait.js";
import type { WaitingWork } from "../waiting-work.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { TeamWatchEvent, WatchedHelper } from "../../society/member-watch.js";
import type { Trouble } from "../trouble.js";
import type { SideThreadTurn } from "../side-question-surface.js";
