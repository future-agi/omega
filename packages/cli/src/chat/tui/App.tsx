import { useComposerDraft, type ComposerDraft } from "./composer-draft.js";
import { backgroundComposerDraftStore, memoryComposerDraftStore, type ComposerDraftStore } from "./composer-draft-store.js";
import { getProviderCredential } from "../../auth/keyring.js";
import { resolveVendorArgument, unknownVendorMessage, withVendorIds } from "../../connect/vendor-argument.js";
import { parseAutoModelArgument } from "../auto-model-selector.js";
import { offlineSlashRefusal } from "./backend-bridge.js";
import { registerTuiExitEpilogue, registerTuiLastWords, waitingCommandsNotRun, type TuiExitSave } from "./exit-epilogue.js"; import { lastWords } from "./last-words.js"; import { guardTerminal, setTerminalGuard, TERMINAL_RESTORE, terminalGuard } from "./terminal-guard.js";
import { Box, Text, useApp, useInput, useStdin, useStdout, wrapsRows, type DOMElement, type Key } from "ink";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { detectReusableLoginEntries, reusableLoginPaths, type ReusableLoginEntry, type ReusableLoginVendor } from "../reusable-login.js";
import { ASKS_WHAT_TO_DO, Branding, HOW_TO_LEAVE, NOTICE_ROWS_BELOW, noticeStandsBeside, StartGap, WRITE_WHILE_IT_WORKS } from "./components/Branding.js"; import { MARKED } from "./components/choice-hint.js";
import { isClaudeCodeRoute } from "../claude-code-chat-only.js";
import { TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import { Transcript } from "./components/Transcript.js";
import { FindBar } from "./components/FindBar.js";
import { FullscreenTranscript } from "./components/FullscreenTranscript.js";
import { FULLSCREEN_WHEEL_ROWS, useFullscreenTranscript } from "./use-fullscreen-transcript.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { createLiveStreamStore, type LiveStreamSnapshot, type LiveStreamStore } from "./live-stream-store.js";
import { TipsBar } from "./components/TipsBar.js";
import { useLiveBlockBudget } from "./use-live-block-budget.js";
import { COMPOSER_ALT_ENTER_MS, disableKeyboardEnhance, enableKeyboardEnhance, isUnambiguousEscape, sanitizePastedText, writeTtyControlSequence } from "./terminal-input.js";
import { restoreTuiAfterStop, suspendTuiToShell } from "./suspend-to-shell.js";
import { Composer, type ComposerSubmitOptions } from "./components/Composer.js"; import { modelArgSource } from "./slash-arg-sources.js"; import { slashArgInUse } from "./slash-args.js";
import { QuickHelp } from "./components/QuickHelp.js";
import { StatusBar, type StatusBarProps } from "./components/StatusBar.js";
import { InsufficientCreditsCard, type InsufficientCreditsInfo } from "./components/InsufficientCreditsCard.js";
const GatewayCreditsCard = lazy(() => import("./components/GatewayCreditsCard.js").then((m) => ({ default: m.GatewayCreditsCard })));
const OwnServiceScreen = lazy(() => import("./components/OwnServiceScreen.js").then((m) => ({ default: m.OwnServiceScreen })));
const GatewayModelPicker = lazy(() => import("./components/GatewayModelPicker.js").then((m) => ({ default: m.GatewayModelPicker })));
const ToolsExplorerOverlay = lazy(() => import("./components/ToolsExplorerOverlay.js").then((m) => ({ default: m.ToolsExplorerOverlay })));
const McpToolsChecklistOverlay = lazy(() => import("./components/McpToolsChecklistOverlay.js").then((m) => ({ default: m.McpToolsChecklistOverlay })));
const MigrateWizardOverlay = lazy(() => import("./components/MigrateWizardOverlay.js").then((m) => ({ default: m.MigrateWizardOverlay })));
const SubscribeCardOverlay = lazy(() => import("./components/SubscribeCardOverlay.js").then((m) => ({ default: m.SubscribeCardOverlay })));
const AuthProvidersOverlay = lazy(() => import("./components/AuthProvidersOverlay.js").then((m) => ({ default: m.AuthProvidersOverlay })));
import { customThemeList, resolveDesignerTheme } from "./themes.js";
import type { MigrationPlan } from "../../migrate/index.js";
import {
  FUTURE_AGI_SUBSCRIBE_URL,
  FUTURE_AGI_TOPUP_URL,
  listProviderSummaries,
  loadAuthKeyring,
  loadAuthKeyringStrict,
  refreshProviderTokenIfNeeded,
  normalizeProviderId,
  removeGatewayCredentialOnly,
  removeProviderCredential,
  scrubAuthKeyringBackup,
  switchActiveProvider,
  type MultiProviderKeyring,
  type SubscribeViewData
} from "../../auth/index.js";
import {
  loadGatewayAuth,
  loadGatewayAuthStrict,
  resolveGatewayAuthPath,
  updateStoredGatewayBalance,
  type StoredGatewayAuth
} from "../../gateway-auth-store.js";
import {
  gatewayMonthlyQuota,
  type GatewayCatalogModel,
  type GatewayCatalogTool,
  type GatewayCreditsResponse
} from "../../gateway-client.js";
const loadGatewayClient = () => import("../../gateway-client.js");
const loadMigrate = () => import("../../migrate/index.js");
import {
  getLatestGatewayBillingSnapshot,
  subscribeGatewayBillingUpdates
} from "../gateway-billed-cost.js";
import { ApprovalOverlay, approvalTimeoutFromEnv } from "./components/ApprovalOverlay.js";
import { ApprovalWaitingBanner } from "./components/ApprovalWaitingBanner.js";
import { approvalReleaseReason, useApprovalSubmission } from "./useApprovalSubmission.js";
import { ModelPicker, hasAccount } from "./components/ModelPicker.js"; import { KEY_NOT_SHOWN, mayBeKey, wordsToShow } from "./open-field.js"; import { keyGoesTo } from "../../connect/own-address.js"; import { isConnectVendor } from "../../connect/store.js";
import { OnboardingWizard, type WizardState } from "./components/OnboardingWizard.js";
import { answerLinks, openAnswerLink } from "./answer-links.js"; import { lookForFilesIn } from "./answer-files.js"; import { chatFiles } from "./file-changes.js"; import { fileChoices, withoutScreen } from "./open-file.js"; import { useFileToOpen } from "./use-file-to-open.js";
import { TrustPrompt, trustCardOpensOn, trustCommandCard, type TrustCommandCard, type TrustPromptChoice } from "./components/TrustPrompt.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { WorkingIndicator } from "./components/WorkingIndicator.js";
import { SessionPicker } from "./components/SessionPicker.js";
import { PermissionPicker } from "./components/PermissionPicker.js"; import { MemoryScreen } from "./components/MemoryScreen.js"; import { ruleGoneLine, savedFactLine } from "../remember-said.js"; import type { Rule } from "../rules.js"; import { OldRulesQuestion } from "./components/OldRulesQuestion.js"; import type { OldRule } from "../old-rules.js"; import { followedLine, forgetAmongRules } from "../remember-said.js"; import { ResourceManager, type ResourceManagerItem, type ResourceManagerTab, type ResourceManagerTabId } from "./components/ResourceManager.js"; import { RewindList } from "./components/RewindList.js"; import type { RewindFiles, RewindPoint } from "../rewind-list.js"; import type { OtherFolderChat } from "../session-controls.js";
import { tuiSocietyControlOf } from "./society-control.js";

import { ProcessPanel, type ProcessPanelKeyAction } from "./components/ProcessPanel.js";
import { WorkflowReceiptPanel } from "./components/WorkflowReceiptPanel.js";
import { workflowReceiptSettledLine, workflowReceiptIsNotable } from "./workflow-receipt-chip.js";
import { TodoPanel } from "./components/TodoPanel.js";
import { annotateTodoChanges, formatTodoArchiveLine, loadResumedTodoModel, readLiveTaskTreeTodo, retireLiveTaskTreeTodo, todoModelFromSocietyTree, type TodoModel } from "./todo-feed.js";
import { AUTH_MENU_REUSABLE_LOGINS, AuthOverlay, SubscriptionTermsCard, authMenuOffers, oauthMethodToVendor, reuseMethodToVendor, type AuthMethod } from "./components/AuthOverlay.js";
import { checkManagedLoginPolicy, loadManagedSettings, type ManagedLoginMethod } from "../managed-settings.js";
import { CONNECT_OAUTH_PROVIDERS, configuredOAuthProviderLabel } from "../../connect/providers.js";
import { TERMS_DECLINED_LINE, type SubscriptionTermsRequest } from "./oauth-login-relay.js";
import { createStreamEventBatcher, isLabelOnlyStatusPatch } from "./stream-event-batcher.js";
import { createTuiSpeechOutput, speechFailureLine, type TuiSpeechOutput } from "./speech-output.js";
import { ApiKeyOverlay } from "./components/ApiKeyOverlay.js";
import { ProviderKeyOverlay } from "./components/ProviderKeyOverlay.js";
import { McpSecretOverlay } from "./components/McpSecretOverlay.js";
import { sameMcpToolSelection, selectionFromMcpChecklist, toggleMcpChecklistItem, type McpToolChecklistItem, type McpToolSelectionConfig } from "../mcp-tool-selection.js";
import { Configurator, type ConfiguratorOption } from "./components/Configurator.js";
import { ElicitationForm } from "./components/ElicitationForm.js";
import { tuiElicitationOf, acceptElicitation, declineElicitation, cancelElicitation, type ElicitationRequest, type ElicitationResult } from "../elicitation.js";
import { formatBrowserAutonomyChange, formatBrowserAutonomyStatus } from "./browser-command-intent.js";
import { clearViewOnlyReceipt } from "../transcript-deletion-copy.js";
import { slashQuestionHint, tuiSlashQuestionOf, type SlashQuestion } from "../slash-question-channel.js"; import { useSignWidths } from "./ink-widths.js";
import {
  formatSessionMutationRefusedReceipt,
  formatSteerEmptyNotice,
  formatSteerQueuedInsteadReceipt,
  resolveSessionMutationDisposition,
  sessionMutatingBackendSlash,
  STARTUP_STATUS_LABEL,
  resolveSteerDisposition,
} from "./busy-input-policy.js";
import { resolveResumeTarget } from "./resume-target.js";
import { resumeLine } from "../resume-line.js";
import type { RunningProcess } from "../process-registry.js";
import { createHostResourceSampler, type HostResourceUsage } from "../process-resource-usage.js";
/** Standing Society solver roles (mirrors `society/run-society.ts` without eagerly importing the Society runner). */
const SOCIETY_ROLES: readonly string[] = ["manager", "researcher", "implementer", "critic"];
import { formatChatEmptyStateReceipt } from "../empty-state-next-steps.js";
import { resolveTuiPermissionModeTarget, tuiHiddenFullAccessRefusal } from "./permission-mode-target.js";
import { NOTHING_ERASED, TUI_MEMORY_JSON_UNSUPPORTED } from "../memory-operator.js";
import { sessionCostBudgetFromEnv, stepChatEffort } from "../operator-effort.js";
import { isChatNativeEffortLevel } from "../model-effort-profile.js";
import { modelAwareSlashArgChoices } from "./effort-slash-args.js";
import type { ChatSessionSummary } from "../session-controls.js"; import { openAgainLine, resumedTurnCount } from "../transcript-turns.js";
import { becomesOpenChat, currentLiveChatSessionRef, isResumableSession } from "../session-switch.js"; import { anotherChatNotice, olderWindowExitNote } from "../live-sessions.js";
import { renderKeybindings } from "./keybindings.js";
import { editLineInEditor, type EditLineInEditorOptions } from "../input-source.js";
import { clipboardEmptyMessage, readSystemClipboard, type TuiClipboardContent, type TuiClipboardReader } from "./clipboard.js";
import {
  applyKeymapCommand,
  bindingMatches,
  describeTuiKeymap,
  effortDirectionForKeymap,
  fileTuiKeymapStore,
  metaChordActs,
  resolveTuiKeymap,
  type TuiKeymapStore
} from "./keymap.js";
import type { TuiSlashCommandInfo } from "./slash.js";
import type { TuiManagedControlAction } from "./types.js";
import { allSlashCommandEntries, registeredSlashTokens, unlistedSlashTokens, withOwnSlashCommands } from "./slash.js"; import { ownSlashCommands, setOwnSlashCommands } from "./slash-newer-commands.js"; import { readOwnSlashCommands } from "../own-slash-commands.js";
import { applyTuiEvent, initialTuiState, type TuiAppState, type TuiEvent } from "./state.js";
import { filesTouchedInDiffs, writerCardDiffs } from "./turn-summary.js";
import { formatBackgroundExitNotice } from "../background-tasks.js";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import { safeReportText, safeTuiError, safeTuiHandlers, safeTuiText } from "./error-safety.js";
import { signInFailureText } from "./sign-in-failure.js";
// W3-11 — first-touch hints (fire once at the behavior fork, from capabilities never exercised) +
// rotating welcome tips generated from the palette registry (can't rot). Pure logic + a durable
// fired-hints store; the used-command signal comes from the durable input history already loaded here.
import {
  fileFirstTouchHintStore,
  firstTouchHintsFilePath,
  isFileWritingToolCard,
  memoryFirstTouchHintStore,
  selectFirstTouchHint,
  type FirstTouchHintStore
} from "../first-touch-hints.js";
import { rotatingWelcomeTip, usedCommandTokens } from "../generated-tips.js";
import {
  REMOTE_MANAGED_COMMANDS,
  remoteUnsupportedSlashNotice,
  renderTuiHelp,
  routeChatSubmit,
  sessionMutationCommandOf,
  shouldDispatchSlashToRemoteController
} from "./slash.js"; import { projectSlashCommandEntries } from "./project-slash-commands.js";
import { slashCommandOpensArgumentComposer } from "./slash-command-preview.js";
import { parseMcpAddArgs } from "../mcp-add.js";
import { formatMcpBridgeOfferToolList, mcpBridgeOfferAnswer } from "../mcp-probe.js";
import { parseScheduleCommand, nextFireOf, scheduledLineRefusal, type ScheduledTask, type ScheduledWorkflowTarget } from "../scheduler.js";
import { isScheduleDaemonAlive, readScheduleDaemonHeartbeatLater, resolveScheduleDaemonHeartbeatPath } from "../../schedule-daemon.js";
import { detectImportSources, describeImportSource } from "../import-config.js";
import {
  completeTuiOnboardingSelection,
} from "./onboarding-completion.js";
import { persistOnboardingDismissal } from "../onboarding-persistence.js";
import { setupRecapModelLine } from "../onboarding-wizard.js";
import { modelPickNeedsApiKey } from "../auth-actions.js";
import {
  adoptDirectoryTrustDecision,
  buildTrustCeremony,
  directoryTrustUnchangedLine,
  directoryTrustSessionNote,
  directoryTrustUnsavedNote,
  DIRECTORY_TRUST_LATER_NOTE,
  forgetDirectoryTrustDecision,
  holdDirectoryTrustForSession,
  resolveDirectoryTrust,
  resolveGitRoot,
  savedDirectoryTrustDecision,
  type TrustCeremonyModel,
} from "../directory-trust.js";
import {
  FOLDER_NOT_SAID, nextStartHere, NOT_TRUSTED_ANY_MORE, NOT_TRUSTED_FROM_NOW_ON, startAnswerIsKept, TRUSTED_FROM_NOW_ON, yesForGood
} from "../trust-answer-kept.js";
import { persistSwitchOutcome, startTuiModelSwitch, typedModelName, type TuiModelSwitchOutcome } from "./model-switch-action.js";
const loadModelListRefresh = () => import("../../connect/model-list-refresh.js");
import {
  renderWorkflowModeInspect,
  renderWorkflowModeSetReceipt,
  workflowModeUiRoutingState,
} from "./workflow-mode-action.js";
import { renderTuiOverviewCard } from "./overview-card.js";
import {
  renderSocietyConfigInspect,
  renderSocietyConfigSetReceipt, renderSocietyMemberCopiesSetReceipt,
  renderSocietyModeSetReceipt,
  type TuiSocietyRoutingReceiptMode,
  WHO_WORKS,
} from "./society-mode-action.js";
import { defaultTuiTheme, detectColorCapability, plainTuiTheme, resolveTuiTheme, TUI_THEME_NAMES, TUI_SPINNER_FRAMES, SPINNER_STYLE_NAMES, SPINNER_STYLES, resolveSpinnerFrames, type TuiTheme } from "./theme.js";
import { applySkin, DEFAULT_SKIN_NAME, resolveSkin, SKIN_NAMES, TUI_SKINS } from "./skin.js";
import { TUI_SKIN_OPERATOR_GLOSSES, TUI_THEME_OPERATOR_GLOSSES } from "./theme-operator-copy.js";
import {
  fileTuiPreferencesStore,
  memoryTuiPreferencesStore,
  noColorThemeNotice,
  seedTuiAppearance, readChatConfigVimPreference,
  tuiPreferencesFilePath,
  type TuiPreferences,
  type TuiPreferencesStore,
} from "./preferences.js";
import { MOTION_LEVELS, type MotionLevel } from "./motion.js";
import { runFeaturesCommand } from "../../features/feature-slash.js";
import { accessAppearance, accessNotifyToggles, accessProfileReceipt, accessProfileStatusLine } from "./access-profile.js";
import {
  fileNotifySettingsStore,
  memoryNotifySettingsStore,
  notifySettingsFilePath,
  type NotifySettingsStore,
} from "../notify-sinks.js";
import { createTuiTurnQueue, formatQueuePreviewFooter, formatTuiTurnQueueAddRefusal, runNextTuiQueueItem, tuiTurnQueueOf, type TuiTurnQueue, type TuiTurnQueueAddOptions } from "./turn-queue.js";
import { tuiMcpToggleOf } from "./mcp-toggle.js";
import {
  parseSteerCommand,
  formatSteerIdleNotice,
  composeSteerFlushText,
  tuiSteerOf,
  type TuiSteerController,
} from "../steer-delivery.js";
import { isStillIn, SHORTEST_PASTE } from "../typed-rule.js"; import { expandPastePlaceholders, pasteInsert, pastesIn, renumberPastes, samePastes, type CollapsedPaste } from "./paste-collapse.js";
import { deliverClipboardText } from "../clipboard-delivery.js";
import { useLiveState } from "./live-state.js";
import {
  fileTuiInputHistoryStore,
  memoryTuiInputHistoryStore,
  tuiInputHistoryFilePath,
  type TuiInputHistoryStore,
} from "./input-history-store.js";
import type { ChatActiveTurnQueueItem } from "../active-turn-command-queue.js";
import type { ChatTuiController, TuiApprovalDecision, TuiApprovalDenyCause, TuiApprovalRequest, TuiModelOption, TuiStatus } from "./types.js";
import { TranscriptPager } from "./components/TranscriptPager.js";
import { MARKING_DISABLE, MARKING_ENABLE, MOUSE_ENABLE, MOUSE_DISABLE, parseMouseButton, parseMouseEvent } from "./mouse.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";
import { questionIsOnScreen } from "./terminal-input-guard.js";
import { YesNoQuestion } from "./components/YesNoQuestion.js";
import { resolveTypedModelTarget } from "./model-query.js";
import { vendorForBackend } from "../../connect/vendor-metadata.js";
import { focusMessages } from "./focus-view.js";
import {
  buildTranscriptEntries,
  codeBlockChoiceText,
  codeBlockReceiptJson,
  codeBlockReceiptLine,
  copyReceiptJson,
  copyReceiptLine,
  parsePagerCommand,
  rawModeJson,
  rawModeReceipt,
  rawModeStatusLine,
  resolveCodeBlockCopyTarget,
  resolveCopyTarget,
  type CopyDelivery,
  type TranscriptEntry,
  type TranscriptSource,
} from "./transcript-source.js";

/** Ink flushes a lone trailing ESC in its own immediate; submit only after that immediate runs. */
export function deferControllerSubmitUntilInkFlush(submit: () => void): void {
  queueMicrotask(() => { setImmediate(submit); });
}

const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
/**
 * Idle Ctrl-C is a DOUBLE press: the first arms + hints ("Ctrl+C again leaves"), only a
 * second within this window exits. One stray keystroke must never kill the session (the help text
 * already promised "a second Ctrl-C at an idle prompt exits" — the implementation now matches).
 */
export const IDLE_CTRL_C_EXIT_WINDOW_MS = 1_500;
/** A model switch that has not answered after this long says it is still working (network rebinds). */
export const MODEL_SWITCH_PENDING_NOTE_MS = 600;
/** …and after this long, that it is slow — the current model stays active until the switch lands. */
export const MODEL_SWITCH_SLOW_NOTE_MS = 20_000;
/** Ctrl-T waits this long for the durable session record, then opens the pager on the live view. */
export const PAGER_RECORD_TIMEOUT_MS = 2_500;
/** Ctrl-X / /sessions waits this long for the session list, then gives up and says so. */
export const SESSION_LIST_TIMEOUT_MS = 6_000;
/** The chats of other folders are no reason to wait for the list. */
const OTHER_FOLDERS_TIMEOUT_MS = 2_000;
/** A load that finishes sooner than this shows no "loading…" line at all. */
const OVERLAY_LOADING_NOTE_MS = 300;
/** Under the message box, while it holds a message that the managed rules did not let out. */
const REFUSED_MESSAGE_NOTE =
  "not sent: this model is not permitted · /model chooses another, and the message comes back";
/** The same, after "Not now" on the card of an ended sign-in. */
const KEPT_MESSAGE_NOTE = "not sent · ⏎ sends it · / types a command, and the message comes back";
/** How many collapsed pastes one draft's ledger keeps (a draft can't reasonably hold more). */
const PASTE_LEDGER_MAX = 32;
/** How many recent lines keep their paste payloads for ↑ recall in token form. */
const RECALLED_PASTE_LINES_MAX = 64;
/** How often an open `/ps` panel re-reads the live process list (f0000). Data, not animation. */
const PROCESS_PANEL_REFRESH_MS = 1_000;

/** A bounded wait ran out (the underlying work may still finish; its result is ignored). */
class DeadlineExceeded extends Error {}

/** Settle with `promise`, or reject with {@link DeadlineExceeded} after `ms`. */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineExceeded(`no answer after ${ms} ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}
/** An idle Esc this soon after an Esc that stopped a turn is the second tap of that gesture (ms). */
export const ESC_STOP_DOUBLE_TAP_MS = 1_000;

export interface ChatAppProps {
  readonly controller: ChatTuiController;
  readonly initialStatus: TuiStatus;
  readonly theme?: TuiTheme;
  readonly onboarding?: boolean; /** First run with no model and no saved login (`shouldAutoOpenLoginMenu`): open the login menu once trust is answered. */ readonly autoOpenLoginMenu?: boolean;
  /** W3-05 — the resolved directory trust ceremony to run before the first turn (undefined = the
   *  directory is already decided or demo). TUI-B08: asked FIRST, before the setup wizard (never double-prompted). */
  readonly trustCeremony?: TrustCeremonyModel;
  /** Test seam: fixed terminal width (defaults to the live stdout columns). */
  readonly columns?: number;
  /** Test seam: fixed terminal height (defaults to the live stdout rows) — used by full-screen mode. */
  readonly rows?: number;
  /** Test seam: start as `/verbose` does, with every step drawn in the chat. */
  readonly stepsOpen?: boolean;
  /** R3 — full-screen app mode: a contained alt-screen layout (fixed header, bounded auto-scroll transcript,
   *  pinned composer + status) instead of native scrollback. Opt-in (`--fullscreen`); default stays scrollback. */
  readonly fullscreen?: boolean; readonly plain?: boolean;
  readonly workspaceRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Speech provider flags shared with `omega serve`; output remains opt-in via OMEGA_SPEECH_OUTPUT=1. */
  readonly speechArgs?: readonly string[];
  /** Test/embedding seam for the configured speech provider's HTTP transport. */
  readonly speechFetch?: typeof fetch;
  /** Backend slash-command bridge (real registry). Injectable for tests; defaults to the live bridge. */
  readonly dispatchBackend?: (command: string, signal?: AbortSignal) => Promise<string>;
  /**
   * I3 — Ctrl-G "edit the draft in $EDITOR" round-trip. Injectable for tests; defaults to the real
   * {@link editLineInEditor} (temp file + $VISUAL/$EDITOR on the TTY, fail-soft to the unchanged line).
   */
  readonly editInEditor?: (line: string, options?: EditLineInEditorOptions) => Promise<string> | string;
  /** K1 — keymap override store. Injectable for tests; defaults to `~/.omega/tui-keymap.json`. */
  readonly keymapStore?: TuiKeymapStore;
  /**
   * WOW-5 — which coding-agent logins already exist on this machine, deciding whether the auth menu
   * leads with "reuse". Injectable for tests, which must NOT read the developer's real home (that
   * would make the menu order — and therefore every digit assertion against it — machine-dependent).
   * Defaults to the real two-`stat` probe.
   */
  readonly detectReusableLogins?: () => readonly ReusableLoginVendor[];
  /**
   * W2-03 — `/copy` clipboard delivery seam. Injectable for tests (never touch the real
   * clipboard); defaults to the real OSC-52 + OS-bridge path built in the component.
   */
  readonly copyToClipboard?: (text: string) => CopyDelivery;
  /**
   * The system clipboard READER behind ⌃V and `/paste`. Injectable for tests (never read the real
   * clipboard); defaults to the platform helpers in `clipboard.ts`.
   */
  readonly readClipboard?: TuiClipboardReader;
  /** Test seam: how long an approval decision may go unacknowledged (defaults to 15s). */
  readonly approvalSubmitTimeoutMs?: number;
  /** Draft typed during fast-boot before the full controller finished hydrating. */
  readonly initialDraft?: string; /** Where the cursor stood in it. */ readonly initialCursor?: number; /** Started by a person in a terminal, who may have typed ahead: the setup guide ignores Enter in its first moment. */ readonly fromTerminal?: boolean; /** What the model list of this launch may use instead of the environment. */ readonly modelListEnv?: NodeJS.ProcessEnv;
  /** Injectable draft persistence for tests; real launches use the per-session file store. */
  readonly composerDraftStore?: ComposerDraftStore;
  /** The first chat screen took keys before this app replaced it: a key meant for that screen must not answer the launch trust card. */
  /** This version, kept for the next start; and what is new since the last one (whats-new.ts). */ readonly version?: string; readonly news?: readonly string[]; /** The star of the start; without it the words stand alone. */ readonly show?: StartShow | undefined; /** A new chat, that nobody has asked anything yet: the folder's last one is named. */ readonly namesLastChat?: boolean;
  readonly keysWereTaken?: boolean; /** The draft holds lines that came without a mark, and the first screen said that they are not sent. */ readonly linesKept?: boolean;
  /** Prompts submitted during fast-boot before the full controller finished hydrating. */
  readonly initialSubmits?: readonly { readonly text: string; readonly options?: ComposerSubmitOptions }[];
  /** What was pasted into the first box in that time. */
  readonly initialPasted?: readonly string[];
  /** Begin with the list of chats (`omega chat --resume`). */
  readonly opensChatList?: boolean;
  /** When the first screen took a Ctrl-C (`Date.now()`): a second one inside the exit window ends the chat. */
  readonly firstCtrlCAt?: number;
  /** The launch's session-only motion level (`OMEGA_REDUCED_MOTION`, a non-TTY stdout); beats the saved `/motion`. */
  readonly motionOverride?: MotionLevel;
  /** Reports a render crash; the presentation boundary uses its first call for one in-session reset. */
  readonly onRenderCrash?: (detail: string, error?: unknown, recoverable?: boolean) => void;
}

interface AppBridgeTicket {
  readonly generation: number;
  readonly controller: AbortController;
  readonly claimsBusy: boolean;
}

/** A one-line human summary of a scheduled task (Phase V) — trigger + next-fire/condition + the prompt. */
function describeScheduledTask(task: ScheduledTask): string {
  const prompt = task.workflow === undefined
    ? (task.prompt.length > 60 ? task.prompt.slice(0, 57) + "…" : task.prompt)
    : `workflow ${task.workflow.command}${task.workflow.args.length > 0 ? ` ${task.workflow.args}` : ""}`;
  if (task.trigger.kind === "monitor") {
    const check = task.trigger.check;
    const cond = check.kind === "file-exists"
      ? `when file ${check.path} exists`
      : check.kind === "command"
        ? `when \`${check.command}\` succeeds`
        : `when ${check.url} is reachable`;
    return `${cond} · "${prompt}"`;
  }
  if (task.trigger.kind === "event") {
    return `on event "${task.trigger.event}" · "${prompt}"`;
  }
  const next = nextFireOf(task);
  const when = next !== undefined ? new Date(next).toLocaleString() : task.status;
  const cadence = task.trigger.kind === "every" ? "every " + Math.round(task.trigger.intervalMs / 1000) + "s · " : "";
  return `${cadence}next ${when} · "${prompt}"`;
}

/**
 * W4-02 — an open live-preview configurator (the `/theme`, `/skin`, or spinner picker). Carries the
 * appearance snapshot taken when the overlay opened so Esc can RESTORE it exactly (the preview mutates
 * the live theme/skin/spinner state as the highlight moves; a cancel replays this snapshot).
 */
interface ConfiguratorSession {
  readonly kind: "theme" | "skin" | "indicator";
  readonly theme: TuiTheme;
  readonly themeName: string;
  readonly skinName: string;
  readonly spinnerFrames: readonly string[];
}

/**
 * The Ink chat application. Composes the components into the Hermes-style layout:
 *   ┌ branding
 *   │ transcript (flexGrow — scrolls)
 *   │ live streaming assistant (in-flight turn)
 *   │ overlay (onboarding / model picker / approval) — mounts over the composer when active
 *   │ composer (input)
 *   └ status bar (pinned bottom)
 * State lives in a pure reducer fed by the controller's events; the controller owns the backend.
 */
function safeProcessRow(process: RunningProcess): RunningProcess {
  return {
    ...process,
    label: safeTuiText(process.label),
    ...(process.detail !== undefined ? { detail: safeTuiText(process.detail) } : {}),
    ...(process.output !== undefined ? { output: safeTuiText(process.output) } : {})
  };
}

/** Where a chosen model was saved, only when it was. */
function savedNote(outcome: TuiModelSwitchOutcome | undefined): string {
  if (outcome?.ok !== true || outcome.savedForProject !== true) return "";
  return outcome.savedForPerson === true ? " (saved)" : " (saved for this project)";
}

/** F26 — the one-line receipt when /model closes without a switch. With no model bound (the keyless
 *  fallback) there is nothing to keep, and its internal provider name must never be shown as a model. */
function modelKeptLine(status: TuiStatus, modelId: string): string {
  return status.keylessFallback === true
    ? `No model yet: ${status.unlisted === undefined ? "/login" : "/model"}`
    : `model unchanged — kept ${modelId}`;
}

/** A remote session's HUD never shows this machine's checkout: its path and branch are local facts. */
function withoutLocalWorkspace(status: TuiStatus): TuiStatus {
  const { branch: _branch, workspacePath: _workspacePath, ...rest } = status;
  return rest;
}

/** Resolved once the launch trust card is answered; the controller starts after it (the card blocks repo content). */
function launchTrustAnswerSignal(): { readonly answered: Promise<void>; readonly answer: () => void } {
  let answer: () => void = () => {};
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  return { answered, answer };
}

const OverlayStrayDraft = memo(function OverlayStrayDraft({
  theme,
  draftStore,
}: {
  readonly theme: TuiTheme;
  readonly draftStore: { readonly subscribe: (listener: () => void) => () => void; readonly getPaintedText: () => string };
}) {
  const draft = useSyncExternalStore(draftStore.subscribe, draftStore.getPaintedText);
  if (draft.trim().length === 0) return null;
  const words = wordsToShow(draft);
  if (words === undefined) return <Text color={theme.muted} wrap="truncate-end">{`${MARKED}${KEY_NOT_SHOWN}`}</Text>;
  return <Text color={theme.muted} wrap="truncate-start">{`${MARKED}${words}  · kept for your message`}</Text>;
});

/** The rows at the bottom. `offersList`: Down opens the list behind them; they say so while the message is empty. */
const BottomRows = memo(function BottomRows({
  draftStore,
  offersList,
  opens,
  ...rest
}: StatusBarProps & {
  readonly draftStore: { readonly subscribe: (listener: () => void) => () => void; readonly hasNonWhitespace: () => boolean };
  readonly offersList: boolean;
}) {
  const hasDraft = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  return <StatusBar {...rest} more={offersList && !hasDraft} opens={hasDraft ? undefined : opens} />;
});

const ApprovalOverlayWithDraft = memo(function ApprovalOverlayWithDraft({
  draftStore,
  baseRows,
  ...rest
}: Omit<Parameters<typeof ApprovalOverlay>[0], "rows"> & {
  readonly draftStore: { readonly subscribe: (listener: () => void) => () => void; readonly hasNonWhitespace: () => boolean; readonly read: () => string };
  readonly baseRows: number;
}) {
  const hasDraft = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  // The list of commands under a "/" has keys of its own, like every other window that a card can come up over.
  const overMenu = useRef(draftStore.read().startsWith("/")).current;
  return <ApprovalOverlay {...rest} preempted={rest.preempted === true || overMenu} rows={Math.max(6, baseRows - (hasDraft ? 1 : 0))} />;
});

const LiveStreamingRegion = memo(function LiveStreamingRegion({
  liveStreamStore,
  tally,
  liveRef,
  theme,
  tools,
  settledRun,
  frames,
  motion,
  columns,
  maxRows,
  fullscreen,
  messages,
  activityLine,
}: {
  readonly liveStreamStore: LiveStreamStore;
  /** Steps and thoughts are closed: only an answer that is being written is drawn, and the tally says when. */
  readonly tally?: RunTally;
  readonly liveRef?: RefObject<DOMElement | null>;
  readonly theme: TuiTheme;
  readonly tools: readonly import("./types.js").TuiTool[];
  readonly settledRun: readonly import("./types.js").TuiToolCard[];
  readonly frames: readonly string[];
  readonly motion: MotionLevel;
  readonly columns: number;
  /** Undefined in full screen: there the whole answer is part of the scrolling chat. */
  readonly maxRows?: number;
  readonly fullscreen: boolean;
  /** The messages above this answer. */
  readonly messages: readonly TuiMessage[];
  readonly activityLine: boolean;
}) {
  // The text comes from the one, and when it may be seen from the other.
  const followText = useCallback((listener: () => void) => {
    const ends = [liveStreamStore.subscribe(listener), tally?.subscribe(listener)];
    return () => { for (const end of ends) end?.(); };
  }, [liveStreamStore, tally]);
  const writtenText = useSyncExternalStore(
    followText,
    () => {
      const text = tally?.showsText() === true ? liveStreamStore.getSnapshot().streaming : "";
      if (tally?.isRepeat(text) === true) return "";
      return text !== "" && tally?.isWhole() === true ? `${text}\n` : text; // its last line waits for a line break
    },
  );
  const all = useSyncExternalStore(
    liveStreamStore.subscribe,
    tally === undefined ? liveStreamStore.getSnapshot : () => EMPTY_LIVE_LAYOUT_SNAPSHOT,
  );
  const current = tally === undefined ? all : { ...EMPTY_LIVE_LAYOUT_SNAPSHOT, streaming: writtenText };
  // The text goes one render before the message that takes its place comes. In full screen it stays until then:
  // without it the chat would jump down and up again, and who reads in it would lose the place.
  const [, forget] = useReducer((times: number) => times + 1, 0);
  const written = useRef<{ readonly live: LiveStreamSnapshot; readonly messages: readonly TuiMessage[] } | undefined>(undefined);
  if (current.streaming.length > 0) written.current = { live: current, messages };
  else if (written.current?.messages !== messages) written.current = undefined;
  const live = fullscreen && written.current !== undefined ? written.current.live : current;
  const waitsForMessage = fullscreen && live !== current;
  useEffect(() => {
    if (!waitsForMessage) return;
    const timer = setTimeout(() => { written.current = undefined; forget(); }, FINISHED_ANSWER_WAIT_MS);
    return () => { clearTimeout(timer); };
  }, [waitsForMessage]);
  const thinkingActive = live.thinking !== undefined && (live.thinking.text.length > 0 || live.thinking.streaming);
  const streamingActive = live.streaming.length > 0 || tools.length > 0 || settledRun.length > 0 || thinkingActive;
  if (!streamingActive) return null;
  return (
    <Box {...(liveRef !== undefined ? { ref: liveRef } : {})} flexDirection="column" {...(fullscreen ? { flexShrink: 0 } : { flexShrink: 1, overflowY: "hidden", justifyContent: "flex-end" })}>
      <Box flexDirection="column" flexShrink={0}>
        <StreamingAssistant
          theme={theme}
          streamingText={live.streaming}
          {...(live.thinking !== undefined ? { thinking: live.thinking } : {})}
          tools={tools}
          settledRun={settledRun}
          frames={frames}
          motion={motion}
          columns={columns}
          {...(maxRows !== undefined ? { maxRows } : {})}
          fullscreen={fullscreen}
          activityLine={activityLine}
        />
      </Box>
    </Box>
  );
});

/** What is said about text that was marked with the mouse: never more than is known. */
function copiedWord(delivery: CopyDelivery): readonly string[] {
  return delivery === "clipboard" ? ["Copied"] : delivery === "osc52" ? ["Copied, if your terminal allows it", "Copied?"] : ["Too long to copy"];
}

/** How long the text of a finished answer waits for its message. An answer that was taken back has none. */
const FINISHED_ANSWER_WAIT_MS = 100;

const LiveWorkingIndicator = memo(function LiveWorkingIndicator({
  liveStreamStore,
  activityLineShown,
  fallbackLabel,
  tools,
  theme,
  frames,
  motion,
  columns,
  buildActivity,
}: {
  readonly liveStreamStore: LiveStreamStore;
  readonly activityLineShown: boolean;
  readonly fallbackLabel: string;
  readonly tools: readonly import("./types.js").TuiTool[];
  readonly theme: TuiTheme;
  readonly frames: readonly string[];
  readonly motion: MotionLevel;
  readonly columns: number;
  readonly buildActivity: (input: { readonly statusLabel: string; readonly tools: readonly import("./types.js").TuiTool[]; readonly streaming: string; readonly thinking: import("./types.js").TuiThinking | undefined }) => ReturnType<ReturnType<typeof useLiveActivity>["handle"]["source"]>;
}) {
  const live = useSyncExternalStore(liveStreamStore.subscribe, liveStreamStore.getSnapshot);
  const label = live.statusLabel ?? fallbackLabel;
  if (!activityLineShown || label === "finalizing") {
    return null;
  }
  return (
    <WorkingIndicator
      theme={theme}
      label={label}
      frames={frames}
      motion={motion}
      columns={columns}
      activity={() => buildActivity({ statusLabel: label, tools, streaming: live.streaming, thinking: live.thinking })}
    />
  );
});

const EMPTY_LIVE_LAYOUT_SNAPSHOT = { streaming: "", thinking: undefined, statusLabel: undefined } as const;

/** The name of every chat until its session has an id. */
const STARTING_SESSION_ID = "tui-session";

export function ChatApp({ controller, initialStatus, theme: themeProp = defaultTuiTheme, onboarding = false, fromTerminal = false, modelListEnv, autoOpenLoginMenu = false, trustCeremony: launchTrustCeremony, columns, rows: rowsProp, stepsOpen = false, fullscreen: startedAtBottom = false, plain = false, workspaceRoot, env, speechArgs, speechFetch, dispatchBackend, editInEditor, keymapStore, copyToClipboard, readClipboard = () => readSystemClipboard({ env: env ?? process.env }), detectReusableLogins: detectReusableLoginsProp, approvalSubmitTimeoutMs, initialDraft, initialCursor, composerDraftStore, version, news = NO_NEWS, show, namesLastChat = false, keysWereTaken = false, linesKept = false, initialSubmits, initialPasted, opensChatList = false, firstCtrlCAt, motionOverride, onRenderCrash }: ChatAppProps) {
  // The message box stays at the bottom: the chat is on the terminal's second screen and scrolls itself. `/message-box`
  // changes it at once, and what was printed on the first screen stays there as it is.
  const [atBottom, setAtBottom] = useState(startedAtBottom);
  const cameBackRef = useRef(() => {});
  const chatPhase = useChatScreen(atBottom, { started: startedAtBottom, cameBack: () => cameBackRef.current() });
  const fullscreen = chatPhase === "view";
  const remoteIdentity = controller.controllerIdentity?.kind === "remote"
    ? controller.controllerIdentity
    : undefined;
  const speechOutputRef = useRef<TuiSpeechOutput | undefined>(undefined);
  if (speechOutputRef.current === undefined) {
    speechOutputRef.current = createTuiSpeechOutput({
      ...(speechArgs !== undefined ? { args: speechArgs } : {}),
      env: env ?? process.env,
      ...(speechFetch !== undefined ? { fetch: speechFetch } : {})
    });
  }
  const speechOutput = speechOutputRef.current!;
  const speechNoticeShownRef = useRef(false);
  const speakIfEnabled = (text: string): void => {
    if (!speechOutput.enabled) return;
    if (!speechOutput.configured) {
      if (!speechNoticeShownRef.current) {
        speechNoticeShownRef.current = true;
        dispatch({ type: "system", text: "speech output is enabled but no speech provider is configured — set OMEGA_SPEECH_BASE_URL and OMEGA_SPEECH_API_KEY, then restart." });
      }
      return;
    }
    void speechOutput.speak(text).catch((error: unknown) => {
      if (!speechNoticeShownRef.current) {
        speechNoticeShownRef.current = true;
        dispatch({ type: "system", text: speechFailureLine(error) });
      }
    });
  };
  const remoteOrigin = remoteIdentity?.origin;
  // Files that an answer names open with a click: only those of this computer, so in no chat that works on another one.
  useState(() => lookForFilesIn(workspaceRoot === undefined || remoteIdentity !== undefined ? undefined : {
    folders: () => [workspaceRoot, ...(controller.answerLinkWorkspaces?.() ?? [])], env: env ?? process.env,
  }));
  // Switchable theme (T1/K4). Seeded from the saved preferences (prop as fallback), or plain when NO_COLOR is set.
  // T3 — capability detection (NO_COLOR → mono keeps every surface hex-free, incl. /skin below).
  const colorCapability = detectColorCapability(env ?? process.env);
  const noColor = colorCapability === "mono";
  // W1-06 — durable terminal preferences (~/.omega/tui-preferences.json): theme/skin/indicator/vim/verbose
  // seed from the store at mount and persist on change. The file store engages only on real launches
  // (entry.tsx always passes workspaceRoot); bare mounts (tests) get a session-only memory store so they
  // never read or write the user's real preferences — and, being non-persistent, never print "(saved)".
  const preferencesStoreRef = useRef<TuiPreferencesStore | undefined>(undefined);
  const pendingForgetQueryRef = useRef<string | null>(null);
  if (preferencesStoreRef.current === undefined) {
    preferencesStoreRef.current = workspaceRoot !== undefined
      ? fileTuiPreferencesStore(tuiPreferencesFilePath(env ?? process.env), env ?? process.env)
      : memoryTuiPreferencesStore();
  }
  const preferencesRef = useRef<TuiPreferences | undefined>(undefined);
  if (preferencesRef.current === undefined) {
    preferencesRef.current = preferencesStoreRef.current.load();
  }
  const persistPreference = (patch: TuiPreferences): boolean => {
    preferencesRef.current = { ...preferencesRef.current, ...patch };
    return preferencesStoreRef.current!.save(preferencesRef.current);
  };
  // Receipts must be TRUE: "(saved)" is appended only when the write actually LANDED (finding 22 —
  // an unwritable ~/.omega used to still print "(saved)"). A failed durable write says so honestly;
  // a memory store (bare mounts/tests) never advertises durability either way.
  const savedSuffix = (saveOk: boolean): string =>
    !preferencesStoreRef.current!.persistent ? "" : saveOk ? " (saved)" : " (couldn't save — session only)";
  const [seeded] = useState(() => seedTuiAppearance(preferencesRef.current ?? {}, { noColor, fallbackTheme: themeProp, ...(workspaceRoot !== undefined ? { configVim: () => readChatConfigVimPreference(workspaceRoot, env ?? process.env).vim } : {}) })); // OT-FIX-TUI-2: once, at mount; terminalPreferences.vimMode/.keymap seed vim keys when no /vim choice is saved
  const [theme, setTheme] = useState<TuiTheme>(seeded.theme);
  const [themeName, setThemeName] = useState<string>(seeded.themeName);
  // T2 — branding skin (durable, like /theme). Applies accent overrides + Branding rebrand.
  const [skinName, setSkinName] = useState<string>(seeded.skinName);
  // Busy-spinner style (ST7).
  const [spinnerFrames, setSpinnerFrames] = useState<readonly string[]>(seeded.spinnerFrames);
  // W2-12 — animation motion level (durable, like /theme). `off` stops every routed animation timer;
  // threaded to the animated components below so `/access on` (and a saved `motion`) yields a still surface.
  const [motionLevel, setMotionLevel] = useState<MotionLevel>(motionOverride ?? seeded.motionLevel);
  // The hardware cursor option (durable): the terminal's own cursor stays at the composer's insertion
  // point so IME candidate windows follow the caret. It is on by default; `/ime` controls it independently,
  // while `/access` still snapshots and restores it with the accessibility profile.
  const [hardwareCursor, setHardwareCursor] = useState<boolean>(seeded.hardwareCursor);
  // W2-12 — the notify-settings store `/access` narrows to "focus-only". Same file the live controller's
  // notify router reads per event (so the mute is immediate); file store on real launches, memory on bare
  // mounts/tests so they never touch the user's real notify-settings.json.
  const notifySettingsStoreRef = useRef<NotifySettingsStore | undefined>(undefined);
  if (notifySettingsStoreRef.current === undefined) {
    notifySettingsStoreRef.current = workspaceRoot !== undefined
      ? fileNotifySettingsStore(notifySettingsFilePath(env ?? process.env))
      : memoryNotifySettingsStore();
  }
  const { exit } = useApp();
  const { stdout, write: writeAroundFrame, holdFrames, whenAnswered, forgetPrinted } = useStdout();
  // Resize-aware width: seed from the launch width, then track the terminal's `resize` events so the live chat
  // area (composer, status bar, overlays, streaming region) reflows when the window changes — Ink doesn't re-read
  // `stdout.columns` for us on resize. A fixed `columns` prop (tests) wins and skips the subscription.
  const [termCols, setTermCols] = useState(() => columns ?? stdout?.columns ?? 80);
  const [termRows, setTermRows] = useState(() => rowsProp ?? stdout?.rows ?? 24);
  const prevLiveColsRef = useRef(columns ?? stdout?.columns ?? 80);
  const firstRunCardActiveRef = useRef(false);
  const cursorInInputRef = useRef(false);
  useEffect(() => {
    if ((columns !== undefined && rowsProp !== undefined) || stdout === undefined) return; // fixed size (tests) → no live tracking
    const onPreResize = (): void => {
      const nextCols = stdout.columns ?? 80;
      const prevCols = prevLiveColsRef.current;
      prevLiveColsRef.current = nextCols;
      // When the terminal narrows in scrollback mode, the 3 full-width composer border/body lines wrap into
      // extra physical rows. In a terminal that is known to wrap, Ink counts them itself. In any other one erase
      // only those extra rows before Ink clears the frame, never emitting ESC[3J. They are counted from the line
      // below the frame. With the cursor in the input, Ink clears all that wrapped below it, and going up from there
      // would erase the answer above.
      if (!wrapsRows && !fullscreen && stdout.isTTY && !cursorInInputRef.current && nextCols > 0 && prevCols > nextCols) {
        const activeRows = firstRunCardActiveRef.current ? 20 : 3;
        const extraRows = Math.min(
          (Math.ceil(prevCols / nextCols) - 1) * activeRows,
          Math.max(0, (stdout.rows ?? 24) - 2),
        );
        if (extraRows > 0) {
          stdout.write(`\r\x1b[2K${"\x1b[1A\x1b[2K".repeat(extraRows)}`);
        }
      }
      // BUG-019: in a terminal that may cut its rows off, a window that was narrower than 64 columns leaves the banner
      // without its right side. Draw what can be seen anew (ESC[2J ESC[H, never ESC[3J). A terminal that is known to wrap
      // joins the rows again.
      if (!wrapsRows && !fullscreen && stdout.isTTY === true && prevCols > 0 && prevCols < 64 && nextCols >= 64) {
        stdout.write("\x1b[2J\x1b[H");
        setTranscriptKey((k) => k + 1);
      }
    };
    const onResize = (): void => { setTermCols(stdout.columns ?? 80); setTermRows(stdout.rows ?? 24); };
    onResize(); // sync once in case the size changed before this mounted
    prevLiveColsRef.current = stdout.columns ?? 80;
    stdout.prependListener("resize", onPreResize);
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onPreResize);
      stdout.off("resize", onResize);
    };
  }, [columns, rowsProp, stdout, fullscreen]);
  const cols = columns ?? termCols;
  const rows = rowsProp ?? termRows;
  // F16 — the live streaming block's row budget, derived from the measured layout of everything else in
  // Ink's repainting region, plus a hard Yoga cap on that region in scrollback mode (see
  // use-live-block-budget.ts). Applies in every mode, verbose included.
  const liveBudget = useLiveBlockBudget(rows, fullscreen);
  // W2-18 — session cost budget for the effort chip's amber state, sourced from the environment
  // (OMEGA_CHAT_COST_BUDGET_USD, then OMEGA_COST_BUDGET_USD). Undefined = no budget = the chip never
  // ambers. Wiring the `--cost-budget-usd` launch flag through the controller status is a separate seam.
  const sessionCostBudgetUsd = sessionCostBudgetFromEnv(env ?? process.env);
  // F5 — an interactive approval waits for the person. Only a session that declared itself unattended
  // (OMEGA_TUI_APPROVAL_TIMEOUT_MS, or a driver's unattended marker such as OMEGA_TUI_UNATTENDED=1)
  // gets the auto-deny + countdown.
  const approvalTimeoutMs = approvalTimeoutFromEnv(env ?? process.env);
  const [state, draw] = useReducer(applyTuiEvent, undefined, () => initialTuiState(initialStatus, onboarding));
  // The steps of the agent are counted and kept here, not printed (run-status.ts): four rows while it works, one or two
  // afterwards, all steps on Ctrl+O. With /verbose the chat draws every step as a row, as it always did.
  const modelActivityRef = useRef<NonNullable<RunTallyOptions["model"]>>(() => undefined);
  const tallyRef = useRef<RunTally | undefined>(undefined);
  if (tallyRef.current === undefined) {
    tallyRef.current = createRunTally({
      remote: remoteIdentity !== undefined,
      model: () => modelActivityRef.current(),
      print: (rows) => { if (!verboseRef.current) printRows(rows); },
      firstClosing: () => stepsClosedNotice(preferencesRef.current ?? {}, persistPreference),
      // A chat that could not be saved, and one that is not bound yet, keeps no steps either.
      place: () => (currentLiveChatSessionRef()?.recordId.startsWith("chat-ephemeral-") === false ? teamLogPlaceOf(controller) : undefined),
      leftAs: (files) => controller.filesLeftAs?.(files),
    });
  }
  const tally = tallyRef.current;
  useEffect(() => () => tally.dispose(), [tally]);
  useEffect(() => followAnswerChecks(tally.checking), [tally]);
  // The full screen makes room for the text when it may be seen, not only when it grows.
  useSyncExternalStore(tally.subscribe, () => fullscreen && tally.getSnapshot().showsText);
  const printRows = useCallback((rows: readonly TuiMessage[]): void => {
    for (const message of workBelowAnswer(rows)) draw({ type: "message", message: { ...message, liveStream: "keep" } });
  }, []);
  /** A command that the app itself runs is work too: the running rows name it. */
  const showStatus = (status: Partial<TuiStatus>): void => {
    printRows(tally.status(status));
    draw({ type: "status", status });
  };
  /** Long outputs of an earlier run of this chat: for the reader of the whole chat, not for the screen. */
  const restoredStepsRef = useRef<{ readonly after: number; readonly rows: readonly TuiMessage[] }>({ after: 0, rows: [] });
  const dispatch = useCallback((event: TuiEvent): void => {
    if (event.type === "localEcho") printRows(tally.asked(event.text));
    if (event.type === "system" && !tally.own(event.text)) return;
    if (event.type === "approvalResolved") tally.approvalDone(event.id);
    if (event.type === "loadTranscript") {
      tally.clear(event.goesOn);
      const saved = verboseRef.current ? [] : event.messages.filter((message) => message.id.startsWith("tool-output-"));
      const messages = tally.reopened(event.messages.filter((message) => !saved.includes(message)));
      // The steps that are kept have these outputs, too.
      restoredStepsRef.current = { after: messages.length, rows: tally.steps.total() > 0 ? [] : saved };
      draw({ ...event, messages });
      return;
    }
    draw(event);
  }, [printRows, tally]);
  // The live activity line, the settled summary and the background tray, fed where events arrive (use-live-activity.ts).
  const liveActivity = useLiveActivity({
    // The live controller exposes an async process snapshot: prefer it, so the tray never runs a
    // synchronous `ps` on the Ink event loop.
    listProcesses: controller.listProcessesAsync !== undefined
      ? async () => (await controller.listProcessesAsync!()).map(safeProcessRow)
      : controller.listProcesses !== undefined
        ? () => controller.listProcesses!().map(safeProcessRow)
        : undefined,
    busy: state.status.busy,
    bgTasks: state.status.bgTasks,
    env: env ?? process.env
  });
  const activeApproval = state.approvals[0];
  // P0 — the decision's round-trip to the controller is bounded and escapable (see the hook).
  const approvalSubmission = useApprovalSubmission({
    resolveApproval: (id, decision, cause, words) => words !== undefined
      ? controller.resolveApproval(id, decision, cause, words)
      : cause !== undefined
      ? controller.resolveApproval(id, decision, cause)
      : controller.resolveApproval(id, decision),
    onResolved: (id) => dispatch({ type: "approvalResolved", id }),
    ...(approvalSubmitTimeoutMs !== undefined ? { submitTimeoutMs: approvalSubmitTimeoutMs } : {})
  });
  const activeApprovalSubmission = approvalSubmission.state?.id === activeApproval?.id ? approvalSubmission.state : undefined;
  // T7 — the draft mirror. The Composer folds the real draft against its own authoritative ref and
  // hands each fold up through `onChange`, so this is one commit behind wherever a keypress reads it.
  // Painting a stale draft is invisible; CONSUMING one is the defect the owner reported — a follow-up
  // typed fast and queued immediately was queued a character or two short. So every consumer below
  // (busy-Tab queue, double-Esc steer flush, idle-Esc clear, `$EDITOR` round-trip) reads `liveInput()`,
  // which is exact at the instant of the keypress; `input` stays the painted copy that render uses.
  // Same hook as the Composer's folded state (`live-state.ts`) — deliberately one answer, not two.
  const composerDraftStoreRef = useRef<ComposerDraftStore | undefined>(undefined);
  if (composerDraftStoreRef.current === undefined) {
    composerDraftStoreRef.current = composerDraftStore ?? (workspaceRoot !== undefined
      ? backgroundComposerDraftStore(env ?? process.env)
      : memoryComposerDraftStore());
  }
  const draftStore = composerDraftStoreRef.current!; useEffect(() => () => draftStore.flush?.(), [draftStore]);
  const draftSessionId = controller.currentSessionId?.() ?? currentLiveChatSessionRef()?.sessionId ?? STARTING_SESSION_ID;
  const draftSessionIdRef = useRef(draftSessionId);
  const persistedDraftRef = useRef<{ readonly draft: ComposerDraft | undefined }>(undefined);
  if (persistedDraftRef.current === undefined) {
    persistedDraftRef.current = { draft: draftStore.load(draftSessionId) };
  }
  // What was typed on the first screen has the box. An unsent line of before then waits in the ↑ history. Under the name
  // every window starts with, only earlier versions saved one: it stays there until it is safe elsewhere.
  const typedFirst = initialDraft !== undefined && initialDraft.length > 0;
  // A chat that could not start gets no id: its text stays under the name of every start, for the next one. Often a key
  // is missing then, and this box is where somebody may paste one: a text that may hold a key is not kept here.
  const keepDraft = (draft: ComposerDraft): void => {
    const id = draftSessionIdRef.current;
    if (id === STARTING_SESSION_ID && controller.hasStartupFailure?.() !== true) return;
    if (id === STARTING_SESSION_ID && mayHoldKey(draft)) draftStore.clear(id);
    else draftStore.save(id, draft);
  };
  const composerDraft = useComposerDraft({
    subscribeToPaint: false,
    ...(typedFirst
      ? { initialText: initialDraft, ...(initialCursor !== undefined ? { initialCursor } : {}) }
      : persistedDraftRef.current.draft !== undefined ? { initialDraft: persistedDraftRef.current.draft } : {}),
    onDraftChange: (draft) => { keepDraft(draft); commandsLook.typed(draft.text); },
  });
  const syncDraftSession = (sessionId: string): void => {
    const previous = draftSessionIdRef.current;
    if (sessionId === previous) return;
    if (previous !== STARTING_SESSION_ID) keyQuestion.newChat();
    const current = composerDraft.snapshot();
    const hasDraft = current.text.length > 0 || current.held !== undefined || current.boundary !== undefined || current.pastes.length > 0;
    if (hasDraft) {
      draftStore.save(sessionId, current);
      draftStore.clear(previous);
    } else {
      const restored = draftStore.load(sessionId);
      if (restored !== undefined) composerDraft.restore(restored);
      if (previous === STARTING_SESSION_ID) draftStore.clear(previous);
    }
    draftSessionIdRef.current = sessionId;
  };
  const setInput = composerDraft.replace;
  const liveInput = composerDraft.read;
  /** The key field opens with a key in it, so it asks for its company at once. */
  const keyAsksCompanyRef = useRef(false);
  const saveApiKeyRef = useRef<((vendor: string, key: string, pick: { readonly vendor: string; readonly source: "login" }) => void) | undefined>(undefined);
  const keyQuestion = useKeyQuestion({
    box: composerDraft,
    canSignIn: () => controller.loginApiKey !== undefined && remoteIdentity === undefined,
    isStored: (vendor) => state.modelOptions.length === 0 ? undefined : state.modelOptions.some((option) => option.via === "connect" && option.configured && (vendor === undefined || option.vendor === vendor)),
    signIn: (key, vendor) => {
      if (vendor !== undefined) { saveApiKeyRef.current?.(vendor, key, { vendor, source: "login" }); return; }
      // Its beginning does not say whose key it is: the key field has it already, and asks for the company.
      keyAsksCompanyRef.current = true;
      keyFieldTextRef.current = key;
      keyFieldUnaskedRef.current = true;
      setApiKeyPick(undefined);
      setApiKeyOverlayOpen(true);
    },
  });
  const refusedMessage = useRefusedMessage({
    read: () => liveInput(),
    permitted: () => controller.modelRuleRefusal?.() === undefined,
    restore: (line, refused) => {
      keepUnsent(line);
      if (refused) holdRefused();
    },
  });
  /** The message in the box was not sent. */
  const holdRefused = (): void => {
    const text = liveInput();
    refusedMessage.hold({ text, pastes: pastesIn(text, composerDraft.pastes()) });
    setMessageDraft(text);
  };
  const liveStreamStoreRef = useRef<LiveStreamStore | undefined>(undefined);
  if (liveStreamStoreRef.current === undefined) {
    liveStreamStoreRef.current = createLiveStreamStore();
  }
  const liveStreamStore = liveStreamStoreRef.current;
  liveStreamStore.drawWhole(fullscreen);
  // F2 — a `/word …` line the registry did not know, put back in the composer; while the draft is
  // still exactly this text, the Composer offers (and Enter performs) "send it as a message".
  const [messageDraft, setMessageDraft] = useState<string | undefined>(undefined);
  // The last slash line handed to the backend, in its display and payload forms (paste tokens differ).
  const lastBackendSlashRef = useRef<{ readonly display: string; readonly payload: string } | undefined>(undefined);
  // Submitted-input history for ↑/↓ recall (I2), seeded from the durable cross-session store (W1-13:
  // ~/.omega/chat-input-history.jsonl, cap 1000, consecutive dups collapsed like shell `ignoredups`)
  // so ↑ and ⌃R search PRIOR sessions from the first launch. Includes prompts, `!shell`, and slash
  // commands so any prior input is recallable. Like the preferences store above, the file store
  // engages only on real launches (entry.tsx always passes workspaceRoot); bare mounts (tests) get
  // a session-only memory store so they never read or write the user's real history.
  const inputHistoryStoreRef = useRef<TuiInputHistoryStore | undefined>(undefined);
  if (inputHistoryStoreRef.current === undefined) {
    inputHistoryStoreRef.current = workspaceRoot !== undefined
      ? fileTuiInputHistoryStore(tuiInputHistoryFilePath(env ?? process.env))
      : memoryTuiInputHistoryStore();
  }
  const [history, setHistory] = useState<readonly string[]>(() => inputHistoryStoreRef.current!.load());
  // Keyboard handlers can run again before React commits the history state update (notably a fast
  // double-Esc immediately after submit). Keep the current value in a ref too so recall does not
  // depend on render timing under a busy event loop.
  const historyRef = useRef<readonly string[]>(history);
  const [olderHistory] = useState(history.length); // the lines of earlier chats
  // The payloads behind the paste tokens of `history[index]`, for lines THIS session remembered in token form (see
  // `rememberInputLine`). ↑/⌃R/double-Esc give back the short token, so the payload must come back with it or "sent in
  // full" would be a lie on the second send. By position, not by text: two lines can read the same and hold other pastes.
  const historyPastesRef = useRef(new Map<number, readonly CollapsedPaste[]>());
  const historyPastes = useCallback((index: number) => historyPastesRef.current.get(index) ?? [], []);
  const recordInputHistory = (entry: string, pastes: readonly CollapsedPaste[] = []): void => {
    const current = historyRef.current;
    if (current[current.length - 1] === entry && samePastes(historyPastes(current.length - 1), pastes)) {
      return;
    }
    const next = [...current, entry];
    if (pastes.length > 0) historyPastesRef.current.set(current.length, pastes);
    // Beyond the limit an old line keeps its paste as plain text, never a token with nothing behind it.
    for (const [index, held] of historyPastesRef.current) {
      if (historyPastesRef.current.size <= RECALLED_PASTE_LINES_MAX) break;
      next[index] = expandPastePlaceholders(next[index] ?? "", held).text;
      historyPastesRef.current.delete(index);
    }
    historyRef.current = next;
    setHistory(next);
  };
  // W3-11 — durable fired-hint set (never repeat a fired first-touch hint). Real launches persist to
  // `~/.omega/chat-first-touch-hints.json`; bare mounts (tests) stay session-only, same as the stores above.
  const firstTouchHintStoreRef = useRef<FirstTouchHintStore | undefined>(undefined);
  if (firstTouchHintStoreRef.current === undefined) {
    firstTouchHintStoreRef.current = workspaceRoot !== undefined
      ? fileFirstTouchHintStore(firstTouchHintsFilePath(env ?? process.env))
      : memoryFirstTouchHintStore();
  }
  // Distinct-files-touched seen so far — a settle whose count GREW is a turn that edited files (the
  // `/undo` first-touch fork). Seeded from the restored transcript so a resumed session's prior edits
  // don't re-trigger the hint on the first new turn.
  const firstTouchFilesSeenRef = useRef<number | undefined>(undefined);
  // W1-13 — payloads behind the composer's atomic `[pasted N lines — sent in full]` tokens, in
  // paste order (capped — a draft can't reasonably hold more). Swapped back in at submit; cleared
  // with the draft (submit always empties the composer, so leftover entries are dead either way).
  /**
   * Remember one line in the ↑ history and the durable store, and return what it stands for with every
   * paste token expanded. In THIS session the line is remembered as it was on screen: a big paste
   * stays its one-line token, so ↑ gives back `why does this fail: [pasted 301 lines — sent in full]`
   * rather than 301 raw lines taller than the terminal (flow-paste-big-log). The durable store keeps
   * the expanded text, so a later session still recalls the whole paste.
   */
  const rememberInputLine = (line: string, ledger = composerDraft.pastes()): string => {
    const expansion = expandPastePlaceholders(line, ledger);
    const full = expansion.text;
    if (expansion.expanded > 0) {
      recordInputHistory(line, pastesIn(line, ledger));
    } else {
      recordInputHistory(full);
    }
    inputHistoryStoreRef.current!.append(full);
    return full;
  };
  useEffect(() => {
    const draft = typedFirst ? persistedDraftRef.current?.draft : undefined;
    if (draft === undefined) return;
    rememberInputLine([draft.held, draft.text].filter(Boolean).join("\n"), draft.pastes);
    if (draftSessionId === STARTING_SESSION_ID) draftStore.clear(draftSessionId);
    dispatch({ type: "message", message: { id: "unsent-line-kept", role: "system", text: "Your unsent line from before is kept: ↑ brings it back." } });
  }, []);
  // The failure is known after the text was typed: its card is a message, and no letter need follow it.
  useEffect(() => {
    if (draftSessionIdRef.current === STARTING_SESSION_ID && liveInput().length > 0) keepDraft(composerDraft.snapshot());
  }, [state.messages.length]);
  const clearComposerDraft = (): void => {
    const draft = liveInput();
    if (draft.trim().length > 0) rememberInputLine(draft);
    composerDraft.clear();
    draftStore.clear(draftSessionIdRef.current);
  };
  /**
   * A recalled line's paste payloads go back in the ledger, so its tokens expand when it is sent. `later`: how many
   * lines that read the same were sent after it.
   */
  const restoreRecalledPastes = (line: string, later = 0): void => {
    const lines = historyRef.current.flatMap((entry, index) => (entry === line ? [index] : []));
    composerDraft.setPastes(historyPastes(lines.at(-1 - later) ?? -1));
  };
  /** The first words of a pasted text at the start of the draft: they are often somebody else's (beginsWithPaste). */
  const pastedStartRef = useRef<string | undefined>(undefined);
  const namesCommand = (name: string): boolean => [...commandNames, ...(unlistedCommandTokens ?? [])].includes(name) || answersCommand(name);
  /** All that was pasted into the draft, and before it: it is not what the person typed. */ const pastedRef = useRef<readonly string[]>(initialPasted ?? []), pastedEarlierRef = useRef<readonly string[]>([]);
  const notePasted = useCallback((text: string, atStart: boolean): void => { pastedRef.current = [...pastedRef.current, text]; if (atStart) pastedStartRef.current = text.trim().slice(0, 200); }, []);
  const addPaste = (paste: CollapsedPaste): void => {
    const draft = liveInput();
    const pastes = [...composerDraft.pastes(), paste];
    // Entries whose token left the draft go first; what the draft shows always keeps its payload.
    composerDraft.setPastes(pastes.filter((entry, index) => index >= pastes.length - PASTE_LEDGER_MAX || draft.includes(entry.placeholder)));
  };
  // W2-06 — a probed `/mcp add` success leaves a one-shot "bridge now? [Y/n/select]" offer; the
  // NEXT submitted line answers it (any non-answer input dismisses it and routes normally).
  const pendingMcpBridgeRef = useRef<{ readonly name: string; readonly toolNames: readonly string[] } | undefined>(undefined);
  const [signInAgain, setSignInAgain] = useState<string | undefined>(undefined); // the connected tool that wants it
  const [signsInLater, setSignsInLater] = useState(false);
  const [signInSays, setSignInSays] = useState<TuiMessage | undefined>(undefined); // what is said about it, once no card can take the keys that it names
  const sessionVendorRef = useRef<string | undefined>(undefined); const [providerKeyPrompt, setProviderKeyPrompt] = useState<{ readonly provider: string; readonly prompt: string; readonly optional: boolean } | undefined>(undefined); const [registryAsks, setRegistryAsks] = useState<string | undefined>(undefined); const modelRegistrySlash = useRef(createModelRegistrySlash(() => ({ asks: setRegistryAsks, echo: (text) => dispatch({ type: "localEcho", text }), say: (text) => dispatch({ type: "system", text: safeTuiText(text) }), requestSecret: (prompt, provider, optional = false) => setProviderKeyPrompt({ provider: provider ?? sessionVendorRef.current ?? "provider", prompt, optional }), run: (argv, stdin) => runModelRegistryArgv(argv, { env: env ?? process.env, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}), ...(sessionVendorRef.current !== undefined ? { sessionProvider: sessionVendorRef.current } : {}), ...(stdin !== undefined ? { stdin } : {}) }) }))).current; // `/model add`, `/models import`, `/provider add`: inline prompts; the next line answers
  const [commandNames, setCommandNames] = useState<readonly string[]>([]);
  const [commandEntries, setCommandEntries] = useState<readonly TuiSlashCommandInfo[]>([]);
  // OT-FIX-TUI-1-d: the maintainer commands and their aliases, in both settings (the lists offer them only with OMEGA_MAINTAINER=1); Enter runs them as typed.
  /** The command names no list offers; undefined while they load. The slash menu waits for them, see the Composer. */
  const [unlistedCommandTokens, setUnlistedCommandTokens] = useState<readonly string[] | undefined>(undefined);
  const [connectors, setConnectors] = useState(() => remoteIdentity === undefined ? controller.listConnectors?.() ?? [] : []);
  // W2-08 — "⏰ daemon armed" HUD chip: true only while the `omega personal` schedule daemon's
  // heartbeat file is FRESH (written every daemon tick), so the claim "schedules fire without this
  // terminal" is verifiable, never decorative. Polled at a slow cadence; bare mounts (tests, no
  // workspaceRoot) never touch the filesystem and never show the chip.
  const [scheduleDaemonArmed, setScheduleDaemonArmed] = useState(false);
  useEffect(() => {
    if (remoteIdentity !== undefined || workspaceRoot === undefined) {
      setScheduleDaemonArmed(false);
      return;
    }
    const heartbeatFile = resolveScheduleDaemonHeartbeatPath(workspaceRoot); let isOpen = true; let isAsking = false;
    const check = () => {
      if (isAsking) return; // a drive in the network can take a while: no key waits for it
      isAsking = true;
      void readScheduleDaemonHeartbeatLater(heartbeatFile).then((beat) => {
        isAsking = false; if (isOpen) setScheduleDaemonArmed(isScheduleDaemonAlive(beat, Date.now()));
      });
    };
    check();
    const timer = setInterval(check, 30_000);
    if (typeof timer.unref === "function") timer.unref();
    return () => { isOpen = false; clearInterval(timer); };
  }, [remoteIdentity, workspaceRoot]);
  // Output verbosity (ST4): compact (default) truncates tool output + thinking; verbose shows full.
  // Applies to subsequent output (settled <Static> cards keep their original render).
  const [verbose, setVerbose] = useState(seeded.verbose || stepsOpen);
  // Answer-first transcript projection. Like verbose, this is a durable display preference rather
  // than session data: the full record remains available through Ctrl-T.
  // The focus view needs the full-screen layout's bounded viewport. In scrollback mode it would be an
  // unbounded live region (every repaint a full clear once it passes the terminal's height), so a
  // saved `focus: true` applies only to full-screen launches.
  const [focusMode, setFocusMode] = useState(fullscreen && seeded.focus === true);
  // Read at message arrival by the controller handlers (bound once), so a `verboseOnly` receipt is
  // admitted exactly when /verbose is on at that moment; settled <Static> rows never re-render.
  const verboseRef = useRef(verbose);
  verboseRef.current = verbose;
  useEffect(() => tally.setOpen(verbose), [tally, verbose]);
  /** Steps that the chat began to draw while /verbose was on: they are finished there too. */
  const drawnStepsRef = useRef(new Set<string>());
  // K2 — vim editing mode for the composer (`/vim`). Durable, like /theme (W1-06).
  const [vimEnabled, setVimEnabled] = useState(seeded.vimEnabled);
  const [progressGrouping, setProgressGrouping] = useState(seeded.progressGrouping);
  const [tipsEnabled, setTipsEnabled] = useState(seeded.tips);
  // K1 — rebindable keymap: overrides persist via the store; the RESOLVED map drives dispatch below.
  const keymapStoreRef = useRef<TuiKeymapStore | undefined>(undefined);
  if (keymapStoreRef.current === undefined) {
    keymapStoreRef.current = keymapStore ?? fileTuiKeymapStore();
  }
  const [keymapOverrides, setKeymapOverrides] = useState<Readonly<Record<string, string>>>(() => keymapStoreRef.current!.load());
  const resolvedKeymap = (() => {
    const r = resolveTuiKeymap(keymapOverrides);
    if (r.ok) return r.keymap;
    const defaults = resolveTuiKeymap({});
    return defaults.ok ? defaults.keymap : new Map();
  })();
  const initialSocietyRouting = controller.societyRoutingMode?.() ?? "off";
  // Society routing (Phase F): when on, turns run through the multi-agent society + live tree. Mirrors the
  // controller's own flag (the controller owns the routing); this copy drives the status/echo.
  const [societyMode, setSocietyMode] = useState(initialSocietyRouting === "on" || initialSocietyRouting === "elastic");
  // L4 dual-process AUTO routing (mutually exclusive with explicit on/off): the engagement gate decides per turn.
  const [societyAuto, setSocietyAuto] = useState(initialSocietyRouting === "auto");
  // Address (Phase G): the role/solver the user is addressing (undefined = the whole society). Routes society
  // turns; shown as a composer pill. Still 1 input / 1 output.
  const [addressee, setAddresseeState] = useState<string | undefined>(undefined);
  // Running-process / task manager (Phase U).
  const [processPanelOpen, setProcessPanelOpen] = useState(false); const [bottomPage, setBottomPage] = useBottomList(); const cameFrom = useRef<string | undefined>(undefined);
  const [processes, setProcesses] = useState<readonly RunningProcess[]>([]);
  const [processResources, setProcessResources] = useState<HostResourceUsage | undefined>(undefined);
  const processResourceSamplerRef = useRef(createHostResourceSampler());
  // Selected row in the process panel (Phase V.4 — per-row cancel), held as the row's ID, never an index.
  // f0000 — the open panel re-reads the live list every second, and rows appear, vanish and re-sort as
  // work starts and finishes. An index then slid a destructive `k` onto a row the user never picked (a
  // `! sleep` that finished left the cursor on a background agent lane). The highlight follows the id;
  // when that row is gone nothing is highlighted and `k` stops nothing. The ref is what the key handler
  // reads, so two keys that land before a re-render still see each other.
  const [processSelId, setProcessSelIdState] = useState<string | undefined>(undefined);
  const processSelIdRef = useRef<string | undefined>(undefined);
  const selectProcessRow = (id: string | undefined): void => {
    processSelIdRef.current = id;
    setProcessSelIdState(id);
  };
  // The rows on screen, for the same reason; every read of the live list goes through here.
  const processesRef = useRef<readonly RunningProcess[]>([]);
  // Every caller refreshes the `/ps` panel, so the host sample rides along: it is one resource
  // read and one statfs, taken only while the panel asks for rows.
  const refreshProcessesAsync = async (): Promise<readonly RunningProcess[]> => {
    const rows = (controller.listProcessesAsync !== undefined
      ? await controller.listProcessesAsync()
      : controller.listProcesses?.() ?? []).map(safeProcessRow);
    processesRef.current = rows;
    setProcesses(rows);
    setProcessResources(processResourceSamplerRef.current(workspaceRoot));
    return rows;
  };
  const [authOverlayOpen, setAuthOverlayOpen] = useState(false); const setupOptions = useMemo(() => optionsWithoutRefusedKeys(state.modelOptions, env ?? process.env), [state.modelOptions, env]); const loginMenuUnaskedRef = useRef(false); const keyFieldUnaskedRef = useRef(false); const keyFieldTextRef = useRef(""); const openLoginMenuUnasked = (): void => { loginMenuUnaskedRef.current = true; keyFieldTextRef.current = ""; setAuthOverlayOpen(true); }; const pendingLogin = usePendingLogin(controller.cancelOAuthLogin !== undefined ? () => controller.cancelOAuthLogin!() : undefined); // the waiting browser/device login's status line, Esc and /login cancel
  const [pendingLogoutConfirm, setPendingLogoutConfirm] = useState<
    | {
        readonly dropGateway: boolean;
        readonly currentGateway: StoredGatewayAuth | undefined;
        readonly vendorsToRemove: readonly string[];
        readonly summaryLabels: readonly string[];
        readonly requestedAll: boolean; readonly homes: readonly string[];
      }
    | undefined
  >(undefined);
  const [undoQuestion, setUndoQuestion] = useState<UndoPlan | undefined>(undefined);
  const [rewindPoints, setRewindPoints] = useState<readonly RewindPoint[] | undefined>(undefined);
  const [gatewayAuth, setGatewayAuth] = useState<StoredGatewayAuth | undefined>(() => loadGatewayAuth(env));
  const [gatewayBillingSnap, setGatewayBillingSnap] = useState(() => getLatestGatewayBillingSnapshot());
  const [creditsOverlay, setCreditsOverlay] = useState<GatewayCreditsResponse | undefined>(undefined);
  const [gatewayModelPicker, setGatewayModelPicker] = useState<{
    readonly models: readonly GatewayCatalogModel[];
    readonly loading: boolean;
    readonly initialQuery?: string;
  } | undefined>(undefined);
  const [toolsExplorer, setToolsExplorer] = useState<{
    readonly tools: readonly GatewayCatalogTool[];
    readonly total: number;
    readonly loading: boolean;
    readonly initialQuery?: string;
  } | undefined>(undefined);
  // Live copy: Space and Enter can come in one read, and Enter must save what Space just changed.
  const [mcpToolsChecklist, setMcpToolsChecklist, liveMcpToolsChecklist] = useLiveState<{
    /** Distinct per open: a second probe's result mounts a new checklist, never one already armed. */
    readonly opened: number;
    readonly server: string;
    readonly items: readonly McpToolChecklistItem[];
    /** The configured selection the checklist opened with: its mode (allowlist or blocklist) is kept. */
    readonly selection?: McpToolSelectionConfig;
  } | undefined>(undefined);
  const mcpToolsChecklistOpens = useRef(0);
  const [insufficientCredits, setInsufficientCredits] = useState<InsufficientCreditsInfo | undefined>(undefined);
  const [migrateOverlay, setMigrateOverlay] = useState<{
    readonly plan: MigrationPlan;
    readonly statusMessage?: string;
    readonly lastBackupId?: string;
  } | undefined>(undefined);
  const [subscribeOverlay, setSubscribeOverlay] = useState<SubscribeViewData | undefined>(undefined);
  const [authProvidersOverlay, setAuthProvidersOverlay] = useState<{ readonly statusMessage?: string } | undefined>(undefined);

  useEffect(() => {
    const unsubscribe = subscribeGatewayBillingUpdates((snap) => {
      setGatewayBillingSnap(snap);
      if (snap.creditsRemainingUsd !== undefined) {
        updateStoredGatewayBalance({ balanceUsd: snap.creditsRemainingUsd }, env);
        setGatewayAuth((prev) =>
          prev !== undefined ? { ...prev, cachedBalanceUsd: snap.creditsRemainingUsd! } : prev
        );
      }
    });
    return unsubscribe;
  }, [env]);

  // Detect `[TUI-CREDITS-402]` system/error messages and surface the inline 402 card gracefully.
  useEffect(() => {
    const last = state.messages[state.messages.length - 1];
    if (last !== undefined && last.text.includes("[TUI-CREDITS-402]")) {
      const balMatch = last.text.match(/balance:\s*\$([0-9.]+)/i);
      const reqMatch = last.text.match(/required:\s*\$([0-9.]+)/i);
      const urlMatch = last.text.match(/Top up:\s*(\S+)/i);
      setInsufficientCredits({
        balanceUsd: balMatch ? Number(balMatch[1]) : 0,
        requiredUsd: reqMatch ? Number(reqMatch[1]) : 0,
        topUpUrl: urlMatch?.[1] ?? gatewayAuth?.topUpUrl ?? FUTURE_AGI_TOPUP_URL,
        message: last.text
      });
    }
  }, [state.messages, gatewayAuth?.topUpUrl]);
  // X03 — the subscription terms card the ChatGPT browser login waits on (its answer resolves the login's prompt).
  const [termsCard, setTermsCard] = useState<{ readonly request: SubscriptionTermsRequest; readonly answer: (acknowledged: boolean) => void } | undefined>(undefined);
  const [apiKeyOverlayOpen, setApiKeyOverlayOpen] = useState(false);
  /** The questions about a service with its own address are open; Esc goes back to where they were opened. */
  const [ownService, setOwnService] = useState<"menu" | "chat" | { readonly saved: UnlistedService; readonly from: "chat" | "models" } | undefined>(undefined);
  /** The model that a person named for an address without one is used at once. */
  const keepModelOf = (id: string, model: string): void => {
    nameUnlistedModels(id, [model], env ?? process.env, { replaces: true });
    typedModelRef.current = { id, model };
  };
  // A name can have a slip in it, so it is saved once the server has answered with it.
  const typedModelRef = useRef<{ readonly id: string; readonly model: string } | undefined>(undefined);
  useEffect(() => {
    const typed = typedModelRef.current;
    if (typed === undefined || state.status.turnEnd !== "done" || state.status.vendor !== typed.id || state.status.model !== typed.model) return;
    typedModelRef.current = undefined;
    void import("./own-service.js").then(async ({ saveModelOf }) => {
      const saved = await saveModelOf(typed.id, typed.model, { env: env ?? process.env, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}) });
      if (!saved.ok) dispatch({ type: "system", text: `${typed.model} could not be added to your models.json.` });
    }).catch(() => undefined);
  }, [state.turnsSettled]);
  /** The address of the person's own that waits for the name of its model, while the chat has none. */
  const unlistedNow = state.status.keylessFallback === true ? state.status.unlisted : undefined;
  // It is asked once by itself, as soon as nothing else is asked.
  const unlistedAskedRef = useRef(false);
  useEffect(() => {
    if (unlistedNow === undefined || unlistedAskedRef.current || trustCeremonyOpen || overlayActiveRef.current || composerDraft.hasNonWhitespace()) return;
    unlistedAskedRef.current = true;
    setOwnService({ saved: unlistedNow, from: "chat" });
  });
  /** The account whose models are listed because it was just connected. */
  const [modelsOf, setModelsOf] = useState<{ readonly vendor: string; readonly listed?: readonly string[]; readonly refused?: readonly string[] } | undefined>(undefined);
  /** How many lines were sent, and whether a screen stands over the message box: what somebody does while an answer is awaited. */
  const sentCountRef = useRef(0);
  const overlayActiveRef = useRef(false);
  const modelRefusedRef = useRef<(refused: { readonly vendor: string; readonly model: string }) => void>(() => undefined);
  /** The models that a provider refused in this window, the last one first: no list of its models offers them again by itself. */
  const refusedModelsRef = useRef<readonly string[]>([]);
  /** The account whose list was opened last: while no model is chosen, a message leads there again and not to the ways to connect. */
  const authOverlayOpenRef = useRef(false);
  authOverlayOpenRef.current = authOverlayOpen;
  const lastConnectedRef = useRef<{ readonly vendor: string; readonly listed: readonly string[] | undefined } | undefined>(undefined);
  /** The models that were in use in this window, the latest first. */
  const usedModelsRef = useRef<readonly string[]>([]);
  const usedNow = `${state.status.vendor ?? ""}:${state.status.model}`;
  if (state.status.keylessFallback !== true && usedModelsRef.current[0] !== usedNow) usedModelsRef.current = [usedNow, ...usedModelsRef.current.filter((one) => one !== usedNow && !refusedModelsRef.current.some((id) => one.endsWith(`:${id}`)))].slice(0, 5);
  /** The list of models from which the ways to connect, or the field for a key, were opened: Esc goes back to it. */
  const modelListBehindRef = useRef(false);
  /** The way to connect that was chosen last: a step back marks it again. */
  const wayRef = useRef<AuthMethod | undefined>(undefined);
  // A key that was pasted while the chat started, before anything asked for one: it leaves the message box before that is drawn, and the
  // field for a key has it already when it opens.
  const earlyKeyRef = useRef("");
  const takeEarlyKey = (): void => {
    const text = composerDraft.read().trim();
    if (text === "" || /\s/u.test(text) || !mayBeKey(text)) return;
    composerDraft.clear();
    earlyKeyRef.current = text;
  };
  useEffect(() => {
    if (!authOverlayOpen || !loginMenuUnaskedRef.current) return;
    takeEarlyKey();
    if (earlyKeyRef.current === "") return;
    keyFieldTextRef.current = earlyKeyRef.current;
    earlyKeyRef.current = "";
    dispatch({ type: "system", text: "The key that you pasted is not shown. \"Paste an API key\" has it already." });
  }, [authOverlayOpen]);
  /** A first start opened the ways to connect by itself: the setup guide is not shown behind them. `/getstarted` shows it. */
  const [guideHidden, setGuideHidden] = useState(autoOpenLoginMenu);
  const guideShown = state.onboarding && !guideHidden;
  /** What was typed in the list of models: a step back shows the list as it was left. */
  const modelSearchRef = useRef("");
  const loginStoppedByCommandRef = useRef(false);
  // The ways on after the sign-in, key or plan of this chat ended. The card stands aside while one of them is tried.
  const [accessQuestion, setAccessQuestion] = useState<TuiAccessQuestion | undefined>(undefined);
  const [accessTried, setAccessTried] = useState(false);
  const accessCardOpen = accessQuestion !== undefined && !accessTried;
  const [authPicked, setAuthPicked] = useState<AuthMethod | undefined>(undefined);
  // TUI-B06 (FR-03): a /model pick of a provider with no key opens the key field for THAT provider; once
  // the key is saved, the switch goes on to the model already chosen.
  const [apiKeyPick, setApiKeyPick] = useState<{ readonly vendor: string; readonly modelId?: string; readonly requestedName?: string; readonly source?: "login" | "model" | "retry" } | undefined>(undefined);
  // WOW-5 — detection stats a known Codex store without reading credentials. The shared menu rule
  // filters the result, so a detected store cannot restore the hidden reuse action.
  // A sign-in that managed settings refuse is offered nowhere, neither on the start screen nor in the login menu.
  const readFoundLogins = useCallback((): readonly ReusableLoginEntry[] =>
    (detectReusableLoginsProp?.().map((vendor) => ({ vendor, source: "file" as const })) ?? detectReusableLoginEntries({ ...(env !== undefined ? { env } : {}) }))
      .filter((entry) => authMenuOffers({ reuse: entry.vendor }) && foundLoginRefusal(entry.vendor, env) === undefined), [detectReusableLoginsProp, env]);
  const reusableLogins = useMemo(readFoundLogins, [readFoundLogins]);
  // A transient one-line note shown INSIDE the onboarding wizard (never the transcript, so it can't
  // linger in scrollback). Cleared on the wizard's next step change and when the wizard closes.
  const [onboardingNotice, setOnboardingNotice] = useState<string | undefined>(undefined);
  const wizardStateRef = useRef<WizardState | undefined>(undefined); const setupStandsAsideRef = useRef(false); // setup steps aside (keeping its step) while a browser login waits
  useEffect(() => { if (!state.onboarding && !setupStandsAsideRef.current) wizardStateRef.current = undefined; }, [state.onboarding]);
  // W3-05 — the directory trust card: at launch iff entry.tsx resolved one (no verified decision, non-demo), and on
  // `/trust` (TUI-B08, `trustCommand`). X16: asked FIRST, ahead of the setup wizard (which keys on its own W1-11 dismissal).
  // Rulings 270, 307: each card's opening is `trustCardOpensOn`; `trustCeremony` is whichever card is up.
  const [trustCeremonyOpen, setTrustCeremonyOpen] = useState<boolean>(launchTrustCeremony !== undefined);
  // A record that fails its check is not replaced by one reflex key: there the person switches "remember" on.
  const [launchAnswerIsKept] = useState(() => startAnswerIsKept(workspaceRoot, env, launchTrustCeremony?.escalation.gitRoot));
  // The launch card blocks the controller's start (below): it starts once the card is answered. Undefined with no launch card.
  const [launchTrustGate] = useState(() => (launchTrustCeremony !== undefined ? launchTrustAnswerSignal() : undefined));
  const [trustCommand, setTrustCommand] = useState<(TrustCommandCard & { readonly ceremony: TrustCeremonyModel; readonly leftOut?: LeftOutQuestion | undefined; /** A yes holds that would not last today (`yesForGood`). */ readonly isForGood: boolean }) | undefined>(undefined);
  const trustCeremony = trustCommand?.ceremony ?? launchTrustCeremony; const folderBrings = useFolderBrings(trustCeremonyOpen ? trustCeremony : undefined, env); const launchTrustOpensOn = trustCardOpensOn({ card: "launch", isKept: launchAnswerIsKept.kept, mayMarkYes: folderBrings.mayMarkYes }); const trustReach = useTrustReach(trustCeremonyOpen ? trustCeremony : undefined); useFirstRunLoginMenu(autoOpenLoginMenu && state.onboarding && !(trustCeremonyOpen && trustCeremony !== undefined) && controller.signInRefusal === undefined && state.modelOptions.length > 0, () => { const keyLine = dotenvKeyLine(workspaceRoot, env ?? process.env); if (keyLine !== undefined) dispatch({ type: "system", text: keyLine }); setGuideHidden(true); openLoginMenuUnasked(); }); // what the open card's folder brings; first run with nothing to talk to: the login menu opens by itself, after trust
  const foundLogins = useFoundLogins({ atLaunch: reusableLogins, read: readFoundLogins, places: detectReusableLoginsProp === undefined ? reusableLoginPaths().map(({ file }) => file) : undefined, watching: state.onboarding && !trustCeremonyOpen && controller.signInRefusal === undefined, menuOpen: authOverlayOpen, options: state.modelOptions, env, onStoreChanged: () => controller.refreshModelOptions?.(), say: (text) => dispatch({ type: "system", text }) });
  // Phase MCP 3b — when set, the masked secret overlay is open for this env var.
  const [mcpSecretEnvVar, setMcpSecretEnvVar] = useState<string | undefined>(undefined);
  const [chatSecretOverlay, setChatSecretOverlay] = useState(false); const [chatKeyHomes] = useState(() => keyHomes(env ?? process.env)); /* the profile of the start, as in the controller */ const withKeyHome = (what: "deletes" | "deleted", from: readonly string[], removed: readonly string[] = []): string => { const notes = [keyHomeNote(what, chatKeyHomes, from), keyLeftNote(removed, chatKeyHomes, from)].filter((note) => note !== undefined); return notes.map((note) => ` ${note}`).join(""); }; const sayKeyHome = (what: "start" | "stores" | "stored"): void => { const text = keyHomeNote(what, chatKeyHomes); if (text !== undefined) dispatch({ type: "system", text }); }; useEffect(() => { if (fullscreen) sayKeyHome("start"); }, []); // an ignored OMEGA_PROFILE name (key-homes.ts)
  // W4-02 — the open live-preview configurator (`/theme`, `/skin`, or the busy-spinner picker), or
  // undefined when none is open. Set by `openConfigurator` (snapshots the current appearance for the
  // Esc-restore), cleared on commit/cancel.
  const [configurator, setConfigurator] = useState<ConfiguratorSession | undefined>(undefined);
  const openConfigurator = (kind: ConfiguratorSession["kind"]): void => {
    setConfigurator({ kind, theme, themeName, skinName, spinnerFrames });
  };
  // Build the picker's options + live preview/commit/restore closures for the open configurator. The
  // named-argument paths (`/theme nebula`, …) still commit directly below — this only powers the no-arg
  // pickers. Preview applies the look WITHOUT persisting; commit persists via the boolean-returning
  // store and prints the same "(saved)" receipt; cancel replays the open-time snapshot (nothing saved).
  const buildConfigurator = (session: ConfiguratorSession): {
    readonly title: string;
    readonly options: readonly ConfiguratorOption[];
    readonly currentName: string;
    readonly onPreview: (name: string) => void;
    readonly onCommit: (name: string) => void;
    readonly onCancel: () => void;
  } => {
    const close = (): void => setConfigurator(undefined);
    if (session.kind === "theme") {
      // TRUE one-line glosses (NAMES stay in theme.ts; designer themes carry live TrueColor swatches).
      const options = TUI_THEME_NAMES.map((name) => {
        const designer = resolveDesignerTheme(name);
        const custom = customThemeList().find((theme) => theme.id === name);
        const adjustment = custom !== undefined && custom.adjustments.length > 0
          ? `contrast adjusted: ${custom.adjustments.join(", ")}`
          : undefined;
        return {
          name,
          label: custom?.label ?? name,
          ...(designer !== undefined ? { swatches: designer.swatches } : custom !== undefined ? { swatches: custom.swatches } : {}),
          ...(adjustment !== undefined ? { detail: adjustment } : TUI_THEME_OPERATOR_GLOSSES[name] !== undefined ? { detail: TUI_THEME_OPERATOR_GLOSSES[name] } : {})
        };
      });
      return {
        title: "Colours",
        options,
        currentName: session.themeName,
        onPreview: (name) => { setTheme(resolveTuiTheme(name)); setThemeName(name); },
        onCommit: (name) => {
          setTheme(resolveTuiTheme(name)); setThemeName(name);
          const saveOk = persistPreference({ theme: name });
          close();
          dispatch({ type: "system", text: `✓ theme → ${name}${savedSuffix(saveOk)}` });
        },
        onCancel: () => {
          setTheme(session.theme); setThemeName(session.themeName);
          close();
        },
      };
    }
    if (session.kind === "skin") {
      const options = TUI_SKINS.map((s) => ({
        name: s.name,
        label: s.label,
        detail: TUI_SKIN_OPERATOR_GLOSSES[s.name] ?? s.description
      }));
      const applyPreview = (name: string): void => {
        const skin = resolveSkin(name);
        if (skin === undefined) { return; }
        const base = resolveTuiTheme(session.themeName); // skins ride on the active theme (snapshot)
        setTheme(colorCapability === "mono" ? base : applySkin(base, skin));
        setSkinName(skin.name);
      };
      return {
        title: "Look",
        options,
        currentName: session.skinName,
        onPreview: applyPreview,
        onCommit: (name) => {
          applyPreview(name);
          const saveOk = persistPreference({ skin: name });
          close();
          dispatch({ type: "system", text: `✓ skin → ${name}${savedSuffix(saveOk)}` });
        },
        onCancel: () => {
          setTheme(session.theme); setSkinName(session.skinName);
          close();
        },
      };
    }
    // indicator — the busy spinner shown in the status line. The "preview" is the STATIC frame sample
    // on each row (no animation, so no motion primitive is introduced); committing changes the live
    // spinner used the next time a turn is busy.
    const options = SPINNER_STYLE_NAMES.map((name) => ({
      name,
      label: name,
      sample: (SPINNER_STYLES[name] ?? []).join(" "),
    }));
    const openFrames = session.spinnerFrames.join("");
    const currentName = SPINNER_STYLE_NAMES.find((n) => (SPINNER_STYLES[n] ?? []).join("") === openFrames) ?? SPINNER_STYLE_NAMES[0]!;
    return {
      title: "The sign while Omega works",
      options,
      currentName,
      onPreview: (name) => { setSpinnerFrames(resolveSpinnerFrames(name)); },
      onCommit: (name) => {
        setSpinnerFrames(resolveSpinnerFrames(name));
        const saveOk = persistPreference({ indicator: name });
        close();
        dispatch({ type: "system", text: `✓ spinner → ${name}${savedSuffix(saveOk)}` });
      },
      onCancel: () => {
        setSpinnerFrames(session.spinnerFrames);
        close();
        dispatch({ type: "system", text: "spinner unchanged" });
      },
    };
  };
  // W1-03 — ONE queue: tasks submitted while a turn is in-flight go into the controller's active-turn
  // queue (the SAME instance the backend /queue command lists + mutates, in the line-mode snapshot
  // shape with real ids), shown to the user + auto-run one per turn completion. A controller without
  // a queue (mock/demo) gets a local instance of the same implementation — never a second queue.
  const turnQueueRef = useRef<TuiTurnQueue | undefined>(undefined);
  if (turnQueueRef.current === undefined) {
    turnQueueRef.current = tuiTurnQueueOf(controller) ?? createTuiTurnQueue();
  }
  const turnQueue = turnQueueRef.current;
  // W2-02 — the controller's steering surface (Enter-while-busy steer / `/steer` / society steering /
  // Esc flush). Undefined for mock/demo controllers without it — those keep the queue-while-busy
  // fallback below, so there is never a behavior gap, only a graceful degrade.
  const steerControllerRef = useRef<TuiSteerController | undefined>(undefined);
  if (steerControllerRef.current === undefined) {
    steerControllerRef.current = tuiSteerOf(controller);
  }
  const steerController = steerControllerRef.current;
  const societyControl = tuiSocietyControlOf(controller);
  // I10 — queue PREVIEW: a state mirror of the queue's items so the panel above the composer re-renders
  // on change (the queue stays the source of truth for the run-next logic; count drives the indicator).
  const [queuedItems, setQueuedItems] = useState<readonly ChatActiveTurnQueueItem[]>(() => [...turnQueue.snapshot().items]);
  useEffect(() => turnQueue.onChanged((snap) => setQueuedItems([...snap.items])), [turnQueue]);
  const queuedCount = queuedItems.length;
  // Live mirror of busy, so the (once-registered) scheduled-fire handler can decide enqueue-vs-run without stale state.
  const busyRef = useRef(false);
  const bridgeGenerationRef = useRef(0);
  const bridgeTicketsRef = useRef(new Set<AppBridgeTicket>());
  const bridgeBusyOwnerRef = useRef<AppBridgeTicket | undefined>(undefined);
  // Where the person put this chat, the last one at the end. During a turn or `/model auto` Omega may pick another provider itself.
  const usedRoutesRef = useRef<readonly { readonly vendor: string; readonly model: string }[]>([]);
  const { vendor: routeVendor, model: routeModel } = state.status, lastRoute = usedRoutesRef.current.at(-1);
  if (routeVendor !== undefined && (routeVendor !== "echo" || routeModel === "echo") && !state.status.busy && state.status.autoModel !== true && (lastRoute?.vendor !== routeVendor || lastRoute.model !== routeModel))
    usedRoutesRef.current = [...usedRoutesRef.current, { vendor: routeVendor, model: routeModel }];
  busyRef.current = state.status.busy; sessionVendorRef.current = state.status.keylessFallback === true ? "echo" : (state.status.vendor ?? "echo"); // `/model edit <id>` edits this provider's model (on echo, gateway or vertex, --provider names one)
  // `/rewind` · `/checkpoint` · `/delete confirm` rewrite the live model history in place and settle
  // like any command. Armed when one is dispatched; the settle frame reloads the visible transcript
  // from the session record the command just persisted (see the effect after the queue drain).
  const pendingTranscriptReloadRef = useRef<{
    readonly sessionId: string;
    readonly settledAtArm: number;
    readonly firstReceiptIndex: number;
    readonly hadConversation: boolean;
  } | undefined>(undefined);
  // Session resume picker (SE1).
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false); const [permissionsOpen, setPermissionsOpen] = useState(false); const [memoryShown, setMemoryShown] = useState<{ readonly rules: readonly Rule[]; readonly facts: readonly string[] } | undefined>(undefined); const memoryAsTextRef = useRef(false); const [oldRules, setOldRules] = useState<readonly OldRule[]>([]); const [oldRulesShown, setOldRulesShown] = useState(false); const openPermissions = (): void => setPermissionsOpen(true);
  const [sessions, setSessions] = useState<readonly ChatSessionSummary[]>([]);
  const [otherFolderChats, setOtherFolderChats] = useState<readonly OtherFolderChat[]>([]);
  // One browse surface for the resources that used to each require a different command.
  const [resourceManagerOpen, setResourceManagerOpen] = useState(false);
  const [resourceManagerTabs, setResourceManagerTabs] = useState<readonly ResourceManagerTab[]>([]);
  // Bumped to remount the transcript's <Static> (clear / resume reload, SE1b).
  const [transcriptKey, setTranscriptKey] = useState(0);
  // Clear the screen + scrollback so /clear and resume redraw fresh; full-screen has Ink repaint its whole frame instead.
  const ESC = String.fromCharCode(27);
  // Ctrl+L. What stood in the terminal before stays above, in the chat and before it.
  const drawAgain = useCallback((): void => {
    if (fullscreen) { writeAroundFrame(""); return; }
    // Some terminals erase what is cleared, such as the one of VS Code: first it goes up, out of the window. From the last row,
    // for the other program can have left the cursor anywhere. Ink clears the rest and draws its frame there, also an unchanged one.
    forgetPrinted(); stdout?.write(`\x1b[${rows};1H${"\n".repeat(Math.max(0, rows - 1))}`);
    writeAroundFrame("\x1b[2J\x1b[H");
    setTranscriptKey((k) => k + 1);
  }, [fullscreen, forgetPrinted, stdout, writeAroundFrame, rows]);
  const clearScreen = (): void => { if (fullscreen) { writeAroundFrame(""); return; } forgetPrinted(); stdout?.write(ESC + "[2J" + ESC + "[3J" + ESC + "[H"); };

  // W2-04 — the plan/todo checklist anchored under the prompt. Fed ONLY by task-tree execution
  // receipt events (the folded society tree; never model prose) while a plan runs; archived into
  // the transcript when the turn settles; rebuilt from PERSISTED receipts on resume.
  const [todoModel, paintTodoModel, liveTodoModel] = useLiveState<TodoModel | undefined>(undefined);
  const setTodoModel = (next: TodoModel | undefined | ((previous: TodoModel | undefined) => TodoModel | undefined)): void => {
    const previous = liveTodoModel();
    const value = typeof next === "function" ? next(previous) : next;
    if (value === undefined && previous !== undefined) retireLiveTaskTreeTodo(controller, previous);
    paintTodoModel(value);
  };

  // W2-03 — transcript pager (Ctrl-T): an overlay (same mount grammar as the session picker)
  // rendered from the DURABLE session record — exact saved source, survives screen clears — with
  // the live-only cards (tool output, system lines) woven in; truncated tool cards show their FULL
  // output there. `/copy [n]` copies an entry's raw source (OSC-52 + OS clipboard bridge); `/raw`
  // flips the pager to exact unstyled source. All entry/line/search math is pure (transcript-source.ts).
  const [pagerSource, setPagerSource] = useState<TranscriptSource | undefined>(undefined);
  const pagerOpen = pagerSource !== undefined;
  const [rawMode, setRawSourceMode] = useState(false);
  // F30 — theme / vim / verbose / raw live HERE (React state + the preferences file), but `/status`,
  // `/config` and `/terminal-setup` report the controller's operator state. Hand it every value this
  // screen uses — at mount and on each change, whichever path made it (a picker, a typed command,
  // `/access`) — so a receipt never contradicts the screen (`✓ theme → color` then `theme=auto`).
  useEffect(() => {
    controller.syncDisplayPreferences?.({ theme: themeName, vim: vimEnabled, verbose, raw: rawMode });
  }, [controller, themeName, vimEnabled, verbose, rawMode]);
  // W2-13 — the `?`-on-empty-composer quick-help sheet: an overlay over the composer that lists the
  // keys live in the CURRENT state + the commands this user under-uses. Mounted like every overlay.
  const [quickHelpOpen, setQuickHelpOpen] = useState(false);
  // The team of a message: who works for whom, what each one does and what they say (/team, use-team-board.ts).
  const teamMessagesRef = useRef(state.messages);
  teamMessagesRef.current = state.messages;
  const team = useTeamBoard({
    chat: () => draftSessionId,
    place: teamLogPlaceOf(controller),
    messages: () => teamMessagesRef.current,
    control: societyControl,
    say: (text) => dispatch({ type: "system", text }),
    copy: (text) => { deliverCopy(text); }, wait: state.status.societyWait,
    stopAll: () => stopTurnAndFlushHeldWork(), stopLane: (id) => controller.cancelBackgroundTask?.(id, true),
  });
  // W3-02 — the open MCP elicitation, if any. Mounted like every overlay (local state, not the
  // reducer). The controller both durably queues the request and surfaces it here; answering in the
  // form and answering out-of-band via `omega permissions` are two doors onto one queue record.
  // Every open request is QUEUED here and answered in order: a second elicitation used to overwrite the
  // first, whose server call (and the turn behind it) then waited forever for an answer nobody could give.
  const [elicitations, setElicitations] = useState<readonly ElicitationRequest[]>([]);
  const elicitation = elicitations[0];
  const finishElicitation = (id: string, result: ElicitationResult): void => {
    const surface = tuiElicitationOf(controller);
    surface?.resolveElicitation(id, result);
    // Drop the answered request, plus any the controller already settled out-of-band.
    const open = surface !== undefined ? new Set(surface.pendingElicitations().map((request) => request.id)) : undefined;
    setElicitations((queue) => queue.filter((request) => request.id !== id && (open === undefined || open.has(request.id))));
  };
  // The composer draft stays parked while a slash question owns a separate, initially empty editor.
  const [slashAnswer, setSlashAnswer, liveSlashAnswer] = useLiveState<{
    readonly question: SlashQuestion;
    readonly draft: string;
  } | undefined>(undefined);
  const slashQuestion = slashAnswer?.question;
  /** The rows of the chat with the steps that are not drawn in it, for the reader on Ctrl-T and /copy. */
  const wholeChat = (): readonly TuiMessage[] => {
    const { after, rows: saved } = restoredStepsRef.current;
    return tally.withSteps(saved.length === 0 ? state.messages : [...state.messages.slice(0, after), ...saved, ...state.messages.slice(after)]);
  };
  const [stepsRequested, setStepsRequested] = useState<StepsRequest | undefined>(undefined);
  const [diffShown, setDiffShown] = useState<{ readonly diff: string; readonly label: string; readonly ofChat?: { readonly hasNumbers: boolean }; readonly back?: typeof bottomPage } | undefined>(undefined);
  const resolveTranscriptSource = async (): Promise<TranscriptSource> => {
    // The durable record is reachable only with a real backend session bound (same guard as the
    // exit epilogue); demo/mock runs honestly render the live view without record provenance.
    const liveRef = controller.dispatchSlash !== undefined ? currentLiveChatSessionRef() : undefined;
    if (liveRef !== undefined && controller.loadSessionTranscript !== undefined) {
      try {
        const record = await withDeadline(controller.loadSessionTranscript(liveRef.sessionId), PAGER_RECORD_TIMEOUT_MS);
        return buildTranscriptEntries(wholeChat(), record);
      } catch (error) {
        // unreadable (or stalled) record → fall through to the live-only view (the header says so)
        if (error instanceof DeadlineExceeded) {
          dispatch({ type: "system", text: "the saved session record did not load in time — showing the live view." });
        }
      }
    }
    return buildTranscriptEntries(wholeChat(), undefined);
  };
  // Ctrl-T used to await the record with no loading state, no timeout, no dedupe and no catch: a slow
  // store made the key look dead, every press started another load, and a late result mounted the
  // pager over whatever the user had moved on to.
  const pagerLoadingRef = useRef(false);
  const openTranscriptPager = (): void => {
    if (pagerLoadingRef.current) { return; }
    pagerLoadingRef.current = true;
    const note = setTimeout(() => dispatch({ type: "system", text: "loading the transcript…" }), OVERLAY_LOADING_NOTE_MS);
    void resolveTranscriptSource()
      .then((src) => setPagerSource(src))
      .catch(() => dispatch({ type: "system", text: safeTuiError("TUI-PAGER-001", "Opening the transcript") }))
      .finally(() => {
        clearTimeout(note);
        pagerLoadingRef.current = false;
      });
  };
  const editTranscriptEntry = (entry: TranscriptEntry): void => {
    if (state.status.busy) {
      dispatch({ type: "system", text: "a turn is running — stop it first, then edit a prior message." });
      return;
    }
    setPagerSource(undefined);
    if (entry.turn === undefined) {
      return;
    }
    const editTurn = controller.editTranscriptTurn;
    const later = pagerSource?.entries.filter((other) => other.n > entry.n && other.role === "user" && other.rawText === entry.rawText).length;
    if (editTurn === undefined) {
      restoreRecalledPastes(entry.rawText, later);
      setMessageDraft(undefined);
      setInput(entry.rawText);
      dispatch({ type: "system", text: `loaded turn ${entry.turn} into the composer; fork first if you need to keep the old branch.` });
      return;
    }
    void editTurn(entry.turn)
      .then((result) => {
        if (!result.ok || result.text === undefined) {
          dispatch({ type: "system", text: result.reason ?? "couldn't edit that turn — the conversation was unchanged." });
          return;
        }
        restoreRecalledPastes(result.text, result.text === entry.rawText ? later : 0);
        setMessageDraft(undefined);
        setInput(result.text);
        dispatch({ type: "system", text: `forked before turn ${entry.turn}; edit it and press Enter to continue.` });
      })
      .catch(() => dispatch({ type: "system", text: "couldn't edit that turn — the conversation was unchanged." }));
  };
  // Raw source → the terminal: the OSC-52 escape first (SSH/tmux-safe; skipped over its size cap),
  // then the OS clipboard bridges (pbcopy/xclip/…). Returns which delivery actually LANDED — the
  // receipt claims exactly that. Tests inject `copyToClipboard` so they never touch a real clipboard.
  // OMEGA-QA-043 — the same probe `/copy-context` uses, so the two copy paths cannot report
  // different clipboards in one terminal.
  const deliverCopy = copyToClipboard ?? ((text: string): CopyDelivery =>
    deliverClipboardText(text, { env: env ?? process.env, writeEscape: (sequence: string) => { stdout?.write(sequence); } }));

  // I3 — Ctrl-G: hand the draft to $VISUAL/$EDITOR, then reload the edited text into the composer.
  // Ink's raw mode is suspended while the editor owns the TTY; afterwards the screen is cleared and
  // the transcript <Static> remounted (the editor scribbled over the frame). Re-entry guarded;
  // `editLineInEditor` is fail-soft (missing editor / IO error returns the draft unchanged).
  const { stdin, setRawMode, isRawModeSupported } = useStdin();
  const editorOpenRef = useRef(false);
  const mouseOverlayActiveRef = useRef(false);
  const chatHasMouseRef = useRef(false);
  const preAccessSnapshotRef = useRef<{
    readonly motion: MotionLevel;
    readonly theme: string;
    readonly skin: string;
    readonly indicator: string;
    readonly hardwareCursor: boolean;
    readonly notifyEvents: ReturnType<typeof accessNotifyToggles>;
  } | undefined>(undefined);
  // Suspend terminal modes before handing the TTY to $VISUAL/$EDITOR so vi/nano does not
  // receive CSI-u/modifyOtherKeys or drop alt-screen, mouse tracking, or bracketed paste on return.
  const suspendTerminalForEditor = (): void => {
    holdFrames(true); if (isRawModeSupported) setRawMode(false);
    if (stdout?.isTTY) {
      disableKeyboardEnhance(stdout);
      writeTtyControlSequence(stdout, `${BRACKETED_PASTE_DISABLE}${chatHasMouseRef.current ? MARKING_DISABLE : MOUSE_DISABLE}`);
      if (fullscreen) {
        writeTtyControlSequence(stdout, "\x1b[?1049l");
      }
    }
  };
  // Give the terminal back to Ink and repaint over whatever the editor drew.
  const resumeTerminalAfterEditor = (): void => {
    if (stdout?.isTTY) {
      if (fullscreen) {
        writeTtyControlSequence(stdout, "\x1b[?1049h");
      }
      writeTtyControlSequence(stdout, BRACKETED_PASTE_ENABLE); enableKeyboardEnhance(stdout);
      if (mouseOverlayActiveRef.current) {
        writeTtyControlSequence(stdout, chatHasMouseRef.current ? MARKING_ENABLE : MOUSE_ENABLE);
      }
    }
    if (isRawModeSupported) setRawMode(true);
    holdFrames(false); clearScreen();
    setTranscriptKey((k) => k + 1);
  };
  const editDraftInEditor = async (): Promise<void> => {
    if (editorOpenRef.current) return;
    editorOpenRef.current = true;
    const edit = editInEditor ?? editLineInEditor;
    try {
      await new Promise<void>(whenAnswered); suspendTerminalForEditor();
      // T7 — hand $EDITOR the LIVE draft with collapsed paste tokens expanded so large pastes can be edited.
      const draftForEditor = expandPastePlaceholders(liveInput(), composerDraft.pastes()).text;
      const edited = await edit(draftForEditor, {
        onNoEditor: () => dispatch({ type: "system", text: "⌃G edits the draft in your editor — set $VISUAL or $EDITOR (e.g. `export EDITOR=\"code --wait\"`)." }),
        onError: (detail) => dispatch({ type: "system", text: `couldn't open your editor (${safeTuiText(detail)}) — the draft is unchanged.` })
      });
      setInput(edited);
    } finally {
      resumeTerminalAfterEditor();
      editorOpenRef.current = false;
    }
  };
  // `/links open` with a terminal editor ($EDITOR=vim): the same hand-over as Ctrl-G, and only while
  // idle, because the editor holds the event loop until it exits.
  const runTerminalEditor = <T,>(run: () => T): T | undefined => {
    if (busyRef.current || editorOpenRef.current) return undefined;
    editorOpenRef.current = true;
    suspendTerminalForEditor();
    try {
      return run();
    } finally {
      resumeTerminalAfterEditor();
      editorOpenRef.current = false;
    }
  };

  // Ctrl-Z is a terminal control key, not a composer edit. Leave raw mode and the alternate screen
  // before SIGTSTP so the shell is usable; SIGCONT restores them and forces Ink to repaint the frame.
  const stopNow = (): boolean => suspendTuiToShell({
    stdout,
    isRawModeSupported,
    setRawMode: (enabled) => { stdin.setRawMode(enabled); },
    holdFrames,
    fullscreen,
    mouseEnabled: mouseOverlayActiveRef.current,
    marking: chatHasMouseRef.current,
    onResume: () => {
      clearScreen();
      setTranscriptKey((key) => key + 1);
    },
  }); const suspendToShell = (): boolean => { let isStopped = true; whenAnswered(() => { isStopped = stopNow(); }); return isStopped; };

  useEffect(() => !isRawModeSupported || stdout?.isTTY !== true ? undefined : restoreTuiAfterStop({
    stdout,
    setRawMode: (enabled) => { stdin.setRawMode(enabled); },
    ownsTerminal: () => !editorOpenRef.current,
  }), [stdout, stdin, isRawModeSupported]);

  // A session-replacing command (/new, /clear, resume, /rewind, /delete confirm, /undo, /redo) never
  // runs under live work: it would change the transcript or history the running turn still writes to.
  // Returns true when it refused (and said so in one line).
  const refuseSessionMutationWhileBusy = (command: string): boolean => {
    if (resolveSessionMutationDisposition({ busy: busyRef.current }) === "run") { return false; }
    dispatch({ type: "system", text: formatSessionMutationRefusedReceipt(command, liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel) });
    return true;
  };

  // SE1b — resume a saved session: switch the live session server-side, reload its transcript into the
  // TUI and redraw fresh. ONE path for the picker (Enter), Ctrl-X → Enter, and typed `/resume <n|id>` /
  // `/continue <id>` — typed resume used to switch only the backend, so the model history and the
  // visible transcript described two different conversations.
  const resumeSessionInTui = (id: string, options: { readonly json?: boolean } = {}): void => {
    if (refuseSessionMutationWhileBusy("/resume")) { return; }
    cancelBridgedCommands();
    const opening = (openingRef.current += 1);
    setLeftOpen(undefined);
    // A pending /rewind re-sync belongs to the session being left.
    pendingTranscriptReloadRef.current = undefined;
    const previousMessages = state.messages;
    const openingId = `opening-${crypto.randomUUID()}`;
    let isSaid = false;
    const reload = (msgs: readonly import("./types.js").TuiMessage[]): void => {
      clearScreen();
      liveStreamStore.clearAll();
      dispatch({ type: "loadTranscript", messages: msgs, after: openingId });
      if (!isSaid) dispatch({ type: "system", text: openAgainLine(resumedTurnCount(msgs)) }); // turns, not rows
      setTranscriptKey((k) => k + 1);
    };
    if (remoteIdentity !== undefined && controller.attachSession !== undefined) {
      clearScreen();
      liveStreamStore.clearAll();
      dispatch({ type: "loadTranscript", messages: [] });
      setTodoModel(undefined);
      setTranscriptKey((key) => key + 1);
      // The attach can be slow; a blank screen with no line read as a hang.
      dispatch({ type: "system", text: `attaching remote session ${id}…` });
      void liveActivity.handle.track("attaching the remote session", controller.attachSession(id))
        .then(() => dispatch({ type: "system", text: `attached remote session ${id}` }))
        .catch((error: unknown) => {
          reload(previousMessages);
          dispatch({
            type: "system",
            text: `remote session attach failed: ${error instanceof Error ? error.message : String(error)}`
          });
        });
      return;
    }
    dispatch({ type: "message", message: { id: openingId, role: "system", text: "Opening your chat…" } });
    const command = controller.resumeManagedSession === undefined ? controller.dispatchSlash?.(resumeLine(id, options.json === true)) : undefined;
    isSaid = command instanceof Promise; // the command says that it is open, in the same words
    // A chat that stays closed is not shown: the command has said why, and the next message goes to the chat that stands here.
    const opens = command instanceof Promise ? becomesOpenChat(id, command) : Promise.resolve(true);
    // W2-04 — re-render the resumed session's plan with completed steps CHECKED, rebuilt
    // from its persisted task-tree receipts (fail-soft: no receipts → no panel). Demo/mock
    // runs have no durable record to read, same guard as the pager/exit epilogue.
    if (controller.dispatchSlash !== undefined && workspaceRoot !== undefined) {
      void loadResumedTodoModel({ sessionId: id, workspaceRoot }).catch(() => undefined).then(async (m) => { if (await opens) setTodoModel(m); });
    } else {
      setTodoModel(undefined);
    }
    if (controller.resumeManagedSession !== undefined) {
      void controller.resumeManagedSession(id).then(reload)
        .catch(() => dispatch({ type: "system", text: safeTuiError("TUI-SESSION-002", "Session resume") }));
    } else if (controller.loadSessionTranscript !== undefined) {
      void controller.loadSessionTranscript(id).then(async (msgs) => { if (await opens) { reload(msgs); nameWhatIsLeft(id, msgs, opening); } })
        .catch(() => dispatch({ type: "system", text: safeTuiError("TUI-SESSION-002", "Session resume") }));
    } else {
      reload([]);
    }
  };

  // Typed `/resume <n|id>` / `/continue <id>`: resolve against the picker's own newest-first list,
  // then take the one resume path above. A controller without a session list (demo/mock) keeps the
  // backend command.
  const resumeTypedSession = (target: string, json: boolean, fallbackLine: string): void => {
    if (refuseSessionMutationWhileBusy("/resume")) { return; }
    if (controller.listSessions === undefined) {
      runBackendSlash(fallbackLine);
      return;
    }
    void controller.listSessions().then((list) => {
      const resolved = resolveResumeTarget(list ?? [], target);
      if (!resolved.ok) {
        dispatch({ type: "system", text: resolved.message });
        return;
      }
      resumeSessionInTui(resolved.id, { json });
    }).catch(() => dispatch({ type: "system", text: safeTuiError("TUI-SESSION-001", "Session list") }));
  };

  // Open the session resume/switch picker (SE1 via /sessions, SE2 via Ctrl-X). One load at a time,
  // a "loading…" line when it is not instant, and a bounded wait that says so when it runs out.
  // Keep the underlying request after the UI deadline: retrying a slow list must not start a second
  // full store scan while the first one is still reading records.
  const cutOffChatRef = useRef<string | undefined>(undefined), lastChatSince = useRef(0);
  /** The message that the chat which was opened last had left in the middle, and the row it stands behind: anything said since takes it away. */
  const [leftOpen, setLeftOpen] = useState<{ readonly chat: LastChat; readonly behind: string | undefined; readonly since: number } | undefined>(undefined);
  const openingRef = useRef(0);
  const nameWhatIsLeft = (id: string, msgs: readonly import("./types.js").TuiMessage[], opening: number): void => {
    if (controller.listSessions === undefined) return;
    void withDeadline(controller.listSessions(), LAST_CHAT_WAIT_MS).then((chats) => {
      const chat = leftInTheMiddle(chats, id);
      // Another window that has it open is at work on it: going on here would do the same work twice.
      if (chat !== undefined && opening === openingRef.current && !isOpenElsewhere(id, env ?? process.env)) setLeftOpen({ chat, behind: lastSpoken(msgs), since: performance.now() });
    }).catch(() => undefined); // the chat itself says where it ended
  };
  const goesOnRef = useRef<number | undefined>(undefined);
  const lastEnterRef = useRef(-Infinity);
  const sessionListLoadingRef = useRef(false);
  const sessionListRequestRef = useRef<Promise<readonly ChatSessionSummary[]> | undefined>(undefined);
  // `/rewind` alone: the person's own messages to go back to. With options it is the command that it always was.
  const openRewindList = (): void => {
    if (refuseSessionMutationWhileBusy("/rewind")) { return; }
    const points = controller.rewindPoints?.();
    if (points !== undefined && points.length > 0) { setRewindPoints([...points].reverse()); return; }
    dispatch({ type: "system", text: points === undefined ? "Omega still starts. Send /rewind again in a moment." : "There is no message to go back to yet." });
  };
  const rewindTo = (point: RewindPoint, files: RewindFiles | undefined): void => {
    setRewindPoints(undefined);
    // A scheduled message can have begun meanwhile.
    if (refuseSessionMutationWhileBusy("/rewind")) { return; }
    void controller.rewindTo!(point, files).then((result) => {
      dispatch({ type: "system", text: result.note ?? result.reason ?? "The chat could not go back, and nothing was changed." });
      if (!result.ok || result.text === undefined || liveInput().length > 0) { return; }
      // As it was typed: a pasted text stands in the box as one short word again.
      const { text } = result, at = historyRef.current.reduce((last, entry, index) => entry === text || expandPastePlaceholders(entry, historyPastes(index)).text === text ? index : last, -1);
      composerDraft.setPastes(historyPastes(at));
      setMessageDraft(undefined);
      setInput(historyRef.current[at] ?? text);
    }).catch(() => dispatch({ type: "system", text: "Something went wrong while the chat went back. The longer chat is still there: /resume shows it. Look at your files too." }));
  };
  const openOtherFolderChat = (chat: OtherFolderChat): void => {
    if (refuseSessionMutationWhileBusy("/resume")) { return; }
    const failed = "The other chat could not be opened. This one stays open.";
    void controller.openOtherFolderChat?.(chat).then((reason) => { if (reason !== undefined) dispatch({ type: "system", text: reason }); }, () => dispatch({ type: "system", text: failed }));
  };
  const openSessionPicker = (): void => {
    const listSessions = controller.listSessions?.bind(controller); // bound: the remote controller reads private fields
    if (listSessions === undefined) {
      dispatch({ type: "system", text: "session list unavailable (still starting up)" });
      return;
    }
    if (sessionListLoadingRef.current) { return; }
    sessionListLoadingRef.current = true;
    let request = sessionListRequestRef.current;
    if (request === undefined) {
      request = Promise.resolve().then(() => listSessions());
      sessionListRequestRef.current = request;
      void request.then(
        () => { if (sessionListRequestRef.current === request) sessionListRequestRef.current = undefined; },
        () => { if (sessionListRequestRef.current === request) sessionListRequestRef.current = undefined; },
      );
    }
    const note = setTimeout(() => dispatch({ type: "system", text: "loading sessions…" }), OVERLAY_LOADING_NOTE_MS);
    // Those of other folders come with it, or not at all: a folder that does not answer holds up no list.
    const others = withDeadline(Promise.resolve().then(() => controller.listOtherFolderChats?.() ?? []), OTHER_FOLDERS_TIMEOUT_MS).catch(() => []);
    void withDeadline(request, SESSION_LIST_TIMEOUT_MS).then(async (list) => {
      const elsewhere = await others;
      if (elsewhere.length === 0 && !(list ?? []).some(isResumableSession)) { dispatch({ type: "system", text: "There are no saved chats yet." }); return; }
      setOtherFolderChats(elsewhere);
      setSessions(list ?? []);
      setSessionPickerOpen(true);
    }).catch((error: unknown) => dispatch({
      type: "system",
      text: error instanceof DeadlineExceeded
        ? "the session list is taking too long — nothing opened. Press Ctrl-X (or /sessions) to try again."
        : safeTuiError("TUI-SESSION-001", "Session list"),
    })).finally(() => {
      clearTimeout(note);
      sessionListLoadingRef.current = false;
    });
  };

  // `omega chat --resume` begins with the list, once this chat stands and the folder question is answered.
  const beganWithListRef = useRef(!opensChatList);
  useEffect(() => {
    if (beganWithListRef.current || state.turnsSettled === 0) { return; }
    beganWithListRef.current = true;
    openSessionPicker();
  }, [state.turnsSettled]);

  const updateResourceManagerTab = (id: ResourceManagerTabId, patch: Partial<ResourceManagerTab>): void => {
    setResourceManagerTabs((current) => current.map((tab) => tab.id === id ? { ...tab, ...patch } : tab));
  };

  const resourceManagerItemsFromMemory = (text: string): readonly ResourceManagerItem[] => {
    const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
    return lines.map((line, index) => {
      const clean = safeTuiText(line.replace(/^[•*-]\s*/u, ""));
      return { id: `memory-${index}`, label: clean.length > 80 ? `${clean.slice(0, 77)}…` : clean, detail: clean };
    });
  };

  const openResourceManager = (): void => {
    const schedules = schedulesForPanel(controller)
      .filter((task) => task.status === "pending" || task.status === "recurring" || task.status === "monitoring" || task.status === "waiting")
      .map((task) => ({ id: task.id, label: task.id, detail: describeScheduledTask(task), status: task.status }));
    const forged = controller.listForgedSkills?.() ?? [];
    const learned = controller.listLearnedSkills?.() ?? [];
    const skills: ResourceManagerItem[] = [
      ...forged.map((skill) => ({ id: `forged:${skill.name}`, label: skill.name, detail: skill.description, status: "stored" })),
      ...learned.map((skill, index) => ({ id: `learned:${index}`, label: skill, status: "learned" })),
    ];
    setResourceManagerTabs([
      {
        id: "agents",
        label: "Agents",
        items: SOCIETY_ROLES.map((role) => ({ id: role, label: role })),
        canCreate: true,
        canEdit: true,
        editLabel: "Talk to it",
        emptyLabel: "This chat has no agents.",
      },
      {
        id: "skills",
        label: "Skills",
        items: skills,
        canCreate: true,
        canEdit: true,
        emptyLabel: "No skills yet.",
      },
      {
        id: "memory",
        label: "What Omega remembers",
        items: [],
        canCreate: true,
        canEdit: true,
        createLabel: "Remember something new",
        loading: controller.inspectProjectMemory !== undefined || controller.recallUserFacts !== undefined,
        emptyLabel: "Nothing yet.",
      },
      {
        id: "schedules",
        label: "Planned for later",
        items: schedules,
        canCreate: true,
        canEdit: true,
        createLabel: "Plan something new",
        canDelete: controller.cancelScheduledTask !== undefined,
        deleteLabel: "Stop it",
        emptyLabel: "Nothing is planned.",
      },
      {
        id: "sessions",
        label: "Chats",
        items: [],
        canCreate: true,
        canEdit: true,
        createLabel: "Start a new chat",
        canDelete: true,
        openLabel: "Go on with it",
        deleteLabel: "Empty this chat",
        loading: controller.listSessions !== undefined,
        emptyLabel: "No saved chats yet.",
      },
    ]);
    setResourceManagerOpen(true);

    if (controller.listSessions !== undefined) {
      void withDeadline(controller.listSessions(), SESSION_LIST_TIMEOUT_MS).then((list) => {
        const next = list ?? [];
        setSessions(next);
        updateResourceManagerTab("sessions", {
          loading: false,
          items: next.map((session) => ({
            id: session.id,
            label: session.title ?? session.firstMessage ?? session.id,
            detail: `${session.turns} turn${session.turns === 1 ? "" : "s"}`,
            // `/delete` clears the open session only, so no other row offers delete.
            ...(session.current ? { status: "current" } : { canDelete: false }),
          })),
        });
      }).catch(() => updateResourceManagerTab("sessions", { loading: false, emptyLabel: "The chats cannot be read now: /resume tries again." }));
    }

    const inspect = controller.inspectProjectMemory?.();
    if (inspect !== undefined) {
      void inspect.then((text) => updateResourceManagerTab("memory", { loading: false, items: resourceManagerItemsFromMemory(text) }))
        .catch(() => updateResourceManagerTab("memory", { loading: false, emptyLabel: "This cannot be read now: /memory tries again." }));
    } else if (controller.recallUserFacts !== undefined) {
      void controller.recallUserFacts().then((facts) => updateResourceManagerTab("memory", {
        loading: false,
        items: facts.map((fact, index) => ({ id: `fact-${index}`, label: fact, status: "saved fact" })),
      })).catch(() => updateResourceManagerTab("memory", { loading: false, emptyLabel: "This cannot be read now: /memory tries again." }));
    } else {
      updateResourceManagerTab("memory", { loading: false });
    }
  };

  const handleResourceManagerAction = (tab: ResourceManagerTabId, item: ResourceManagerItem, action: "open" | "create" | "edit" | "delete"): void => {
    setResourceManagerOpen(false);
    const commandFor = (command: string): void => {
      setInput(command);
      dispatch({ type: "system", text: `manager → ${command}  · press enter to run` });
    };
    if (action === "delete") {
      if (tab === "schedules" && controller.cancelScheduledTask !== undefined) {
        cancelSchedule(item.id);
      } else if (tab === "sessions" && item.canDelete !== false) {
        commandFor("/delete confirm");
      } else if (tab === "sessions") {
        dispatch({ type: "system", text: "only the open session can be cleared here; open it first, then delete. Nothing was deleted." });
      } else {
        dispatch({ type: "system", text: `${tab} items are managed by their existing command surface; nothing was deleted.` });
      }
      return;
    }
    if (action === "create") {
      const createCommands: Record<ResourceManagerTabId, string> = {
        agents: "/talk ",
        skills: "/skills",
        memory: "/remember ",
        schedules: "/schedule in ",
        sessions: "/new",
      };
      commandFor(createCommands[tab]);
      return;
    }
    if (action === "edit") {
      const editCommands: Record<ResourceManagerTabId, string> = {
        agents: "/talk ",
        skills: "/skills",
        memory: "/remember ",
        schedules: "/schedule in ",
        sessions: "/title ",
      };
      commandFor(editCommands[tab]);
      return;
    }
    if (tab === "sessions") {
      resumeSessionInTui(item.id);
      return;
    }
    dispatch({ type: "system", text: `${tab} · ${item.label}${item.detail !== undefined ? ` — ${item.detail}` : ""}` });
  };

  // The session puts what it has loaded in this place when it has started, which can be after the trust question.
  // Until then a line typed early goes to the right command.
  const loadOwnSlashCommands = (): void => setOwnSlashCommands(remoteIdentity === undefined && workspaceRoot !== undefined ? readOwnSlashCommands(workspaceRoot, env ?? process.env) : undefined); useState(loadOwnSlashCommands);
  const toldRefused = useRef(new Set<string>()); const answersCommand = useCallback((token: string): boolean => controller.answersSlash?.(token) === true || ownSlashCommands().names().has(token), [controller]); const commandsLook = useCommandsLook(); // before the session starts, what is on the disk

  // Load native/backend commands plus trusted project commands. Project metadata is re-read so edits and
  // trust decisions are reflected in both the composer picker and Ctrl-P without restarting the chat.
  useEffect(() => {
    let live = true;
    let lastProjectSignature: string | undefined;
    const refresh = (baseEntries: readonly TuiSlashCommandInfo[]): readonly string[] => {
      const places = workspaceRoot === undefined ? [] : [resolveSkillsStorePath(workspaceRoot)];
      const projectEntries = remoteIdentity === undefined
        ? projectSlashCommandEntries(workspaceRoot, env ?? process.env, new Set(baseEntries.flatMap((entry) => [entry.name, ...(entry.aliases ?? [])])), places)
        : [];
      const { read, refused } = ownSlashCommands();
      const own = read();
      for (const text of refused) if (!toldRefused.current.has(text)) { toldRefused.current.add(text); dispatch({ type: "system", text }); }
      const projectSignature = JSON.stringify([...projectEntries.map((entry) => [entry.name, entry.summary, entry.usage]), ...own.map((entry) => [entry.name, entry.summary]), ...ownSlashCommands().names()]);
      if (projectSignature === lastProjectSignature) return places;
      lastProjectSignature = projectSignature;
      const entries = [...withOwnSlashCommands(baseEntries, own), ...projectEntries];
      const names = entries.map((entry) => entry.name).sort();
      setCommandNames(remoteIdentity === undefined
        ? names
        : [...new Set([
            ...names.filter((name) => !shouldDispatchSlashToRemoteController(name)),
            ...REMOTE_MANAGED_COMMANDS.map((entry) => entry.name)
          ])].sort());
      setCommandEntries(remoteIdentity === undefined
        ? entries
        : [
            ...entries.filter((entry) =>
              !shouldDispatchSlashToRemoteController(entry.name) &&
              !REMOTE_MANAGED_COMMANDS.some((remote) => remote.name === entry.name)
            ),
            ...REMOTE_MANAGED_COMMANDS
          ]);
      return places;
    };
    void allSlashCommandEntries().then((baseEntries) => {
      if (!live) return;
      commandsLook.start(() => refresh(baseEntries));
    }).catch(() => {
      if (live) { dispatch({ type: "system", text: safeTuiError("TUI-PALETTE-001", "Loading the command palette") }); }
    });
    // A remote session sends every name it drops from the lists above to the server; `/connect` is no half of `/connectors`.
    void (remoteIdentity === undefined ? unlistedSlashTokens() : registeredSlashTokens()).then((tokens) => {
      if (live) { setUnlistedCommandTokens(tokens); }
    }).catch(() => {
      if (!live) return;
      setUnlistedCommandTokens((tokens) => tokens ?? []);
      dispatch({ type: "system", text: safeTuiError("TUI-PALETTE-001", "Loading the command list") });
    });
    return () => { live = false; commandsLook.stop(); };
  }, [remoteIdentity, workspaceRoot, env]);
  useEffect(() => { commandsLook.look(quickHelpOpen); }, [quickHelpOpen, state.turnsSettled]); // the sheet lists them too

  // Best-effort model-list refresh on mount (models.dev plus each connected provider's own list, at most every
  // 6 hours; connect/model-list-refresh.ts) so the picker shows new models without a release. Fire-and-forget:
  // the picker reads the SYNC accessor, which serves the cached/bundled list until this refresh lands, then the
  // fresher ids. Never blocks and never throws (refreshModelList is fail-soft; OMEGA_OFFLINE=1 makes no request).
  useEffect(() => {
    if (remoteIdentity === undefined) {
      void loadModelListRefresh().then((m) => m.refreshModelList({ trigger: "startup", env: modelListEnv ?? withoutRefusedEnvKeys(process.env) }));
    }
  }, [remoteIdentity]);

  useEffect(() => {
    const out = process.stdout;
    if (out.isTTY !== true) return;
    writeTtyControlSequence(out, BRACKETED_PASTE_ENABLE); enableKeyboardEnhance(out);
    return () => { disableKeyboardEnhance(out); writeTtyControlSequence(out, BRACKETED_PASTE_DISABLE); };
  }, []);

  // Backend slash commands (the ~250 real registry commands) run through the real chat machinery and
  // render their output into the transcript. Resolved lazily so the bridge module only loads on use.
  // F2 — the registry did not know a slash line this composer sent. A lone `/token` is a typo the
  // "Unknown command" card already answers. A `/word` followed by more words is a SENTENCE that began
  // with `/` — a leftover menu trigger turned `fix the bug` into `/fix the bug` — and used to be lost
  // outright. It goes back into the composer, where Enter now sends it as a message (see Composer
  // `messageDraft`), unless the user has already started typing something else (↑ still recalls it).
  const unknownSlashRestoreConsumedRef = useRef(false);
  const unknownSlashRef = useRef<(line: string) => void>(() => {});
  unknownSlashRef.current = (line: string): void => {
    const trimmed = line.trim();
    const sent = lastBackendSlashRef.current;
    // Only the line this composer sent, and only when it carried no paste tokens: their payloads
    // were spent at submit, so a restored token could no longer be expanded.
    if (sent === undefined || sent.payload.trim() !== trimmed || sent.display.trim() !== trimmed) {
      return;
    }
    if (!/\s/.test(trimmed)) {
      return;
    }
    // SC-002 — never trap the composer in a self-reinforcing restore loop across consecutive unknown
    // slash submissions (or concatenated lines like `/approval hack/status`).
    if (unknownSlashRestoreConsumedRef.current || /\s[^\s]*\/[a-z]/i.test(trimmed)) {
      unknownSlashRestoreConsumedRef.current = false;
      return;
    }
    unknownSlashRestoreConsumedRef.current = true;
    // Deferred past the current keypress, so "is the user already typing something else?" reads the
    // draft after the Composer's own submit-clear (a controller may answer synchronously).
    queueMicrotask(() => {
      if (liveInput().trim().length > 0) {
        return;
      }
      setMessageDraft(trimmed);
      restoreRecalledPastes(trimmed);
      returnText(() => setInput(trimmed));
    });
  };

  const releaseBridgeBusy = (ticket: AppBridgeTicket, render = true): void => {
    if (bridgeBusyOwnerRef.current !== ticket) {
      return;
    }
    bridgeBusyOwnerRef.current = undefined;
    controllerBusyRef.current = false;
    if (!render) {
      return;
    }
    lastBusyCtrlCRef.current = 0;
    clearTimeout(busyCtrlCHintTimerRef.current);
    busyCtrlCHintTimerRef.current = undefined;
    clearTimeout(ctrlCExitHintTimerRef.current);
    ctrlCExitHintTimerRef.current = undefined;
    setCtrlCExitHint(false);
    disarmCtrlCExitRef.current();
    liveStreamStore.setStatusLabel(controller.idleStatusLabel ?? "ready");
    showStatus({ busy: false, statusLabel: controller.idleStatusLabel ?? "ready", settledTurn: true });
  };

  // The bridge can wait on a command that chatCommand itself cannot abort. Disown every ticket before
  // releasing App-owned busy state; generation + membership checks below then make late settlements inert.
  const cancelBridgedCommands = (renderBusy = true): void => {
    bridgeGenerationRef.current += 1;
    const tickets = [...bridgeTicketsRef.current];
    bridgeTicketsRef.current.clear();
    for (const ticket of tickets) {
      ticket.controller.abort();
    }
    const owner = bridgeBusyOwnerRef.current;
    if (owner !== undefined) {
      releaseBridgeBusy(owner, renderBusy);
    }
  };

  const runBackendSlash = (command: string): void => {
    // Preferred: the controller's LIVE persistent session (stateful commands mutate the real session,
    // output rendered by the controller's own handlers). Fallback: the fresh-session bridge (read-only).
    if (controller.dispatchSlash !== undefined) {
      controller.dispatchSlash(command);
      return;
    }
    if (remoteIdentity !== undefined) {
      dispatch({ type: "system", text: remoteUnsupportedSlashNotice(command, remoteIdentity.origin) });
      return;
    }
    // Command-busy is not turn-busy (same rule the live controller enforces): a slash fired while a
    // turn streams runs quietly beside it — settling busy:false here would flip the HUD mid-turn and
    // the settle frame would drain the queue into a concurrent turn.
    const ticket: AppBridgeTicket = {
      generation: bridgeGenerationRef.current,
      controller: new AbortController(),
      claimsBusy: !busyRef.current,
    };
    bridgeTicketsRef.current.add(ticket);
    if (ticket.claimsBusy) {
      bridgeBusyOwnerRef.current = ticket;
      // The busy Ctrl-C exit keys on controllerBusyRef: a hung bridge command is busy work the
      // controller's interrupt() cannot stop, so App owns an abortable busy claim for it.
      controllerBusyRef.current = true;
      liveStreamStore.setStatusLabel(`running ${command.split(/\s+/)[0]}`);
      showStatus({ busy: true, statusLabel: `running ${command.split(/\s+/)[0]}` });
    }
    const isCurrentTicket = (): boolean =>
      bridgeGenerationRef.current === ticket.generation &&
      bridgeTicketsRef.current.has(ticket) &&
      !ticket.controller.signal.aborted;
    // The real chatCommand still takes no signal, so this aborts App's wait and drops its result;
    // the underlying command may continue until its own work finishes.
    const bridge = Promise.resolve().then(() => dispatchBackend
      ? dispatchBackend(command, ticket.controller.signal)
      : import("./backend-bridge.js").then((m) =>
          m.dispatchBackendSlashCommand(command, { workspaceRoot: workspaceRoot ?? process.cwd(), ...(env !== undefined ? { env } : {}), signal: ticket.controller.signal })
        ));
    void bridge
      .then((output) => {
        if (isCurrentTicket()) dispatch({ type: "system", text: safeTuiText(output) });
      })
      .catch(() => {
        if (isCurrentTicket()) dispatch({ type: "system", text: safeTuiError("TUI-BRIDGE-002", "The backend command") });
      })
      .finally(() => {
        if (!isCurrentTicket()) {
          return;
        }
        bridgeTicketsRef.current.delete(ticket);
        releaseBridgeBusy(ticket);
      });
  };

  useEffect(() => {
    // Stream deltas, reasoning frames and per-token status labels render once per frame, not once per
    // chunk; every other event flushes them first so ordering (a-seg / a-final / streamEnd / settle)
    // is exactly what the controller emitted.
    const streamBatcher = createStreamEventBatcher({
      delta: (text) => liveStreamStore.appendDelta(text),
      thinking: (thinking) => liveStreamStore.setThinking(thinking),
      statusLabel: (statusLabel) => liveStreamStore.setStatusLabel(statusLabel),
    });
    const flushStream = streamBatcher.flush;
    const statusFrames = createStatusFrames((status) => dispatch({ type: "status", status }));
    let unmounted = false;
    const sayHowToOpen = ({ role, id, text }: TuiMessage): void => {
      const words = role === "assistant" && id.startsWith("a-final-") ? clickNotice(preferencesRef.current ?? {}, persistPreference, text, env ?? process.env) : undefined;
      if (words !== undefined) dispatch({ type: "system", text: words });
    };
    /** The rows of a chat that is opened again come one by one, all in one go: the rows about its work belong between them. */
    let again: TuiMessage[] = [];
    const drawAgain = (): void => {
      const rows = again;
      again = [];
      if (rows.length > 0) for (const row of tally.reopened(rows)) dispatch({ type: "message", message: row });
    };
    const startController = (): void => { void controller.start(safeTuiHandlers({
      onMessage: (message) => {
        if (message.id.startsWith("resumed-")) { if (again.push(message) === 1) queueMicrotask(drawAgain); return; }
        drawAgain();
        if (message.signInAgain !== undefined) {
          setSignInAgain(message.signInAgain);
          setSignInSays(message);
          return;
        }
        // Model-steering machinery (gates, guards, audit receipts) is /verbose-only: the compact
        // transcript is the conversation, not the controller's notes to the model.
        liveActivity.handle.message(message.role, message.text, message.failed);
        if (message.ownStop !== undefined) liveActivity.handle.message("system", "", "stopped by itself"); // the status line does not say "done"
        team.onMessage(message);
        if (message.role === "assistant" && message.id.startsWith("a-final-")) {
          speakIfEnabled(safeReportText(message.text)); // the voice service is another computer
        }
        if (message.role === "system" && message.liveStream === "discard" && message.text === "") {
          // The text goes without a word: what takes its place comes next.
          flushStream();
          tally.message(message);
          liveStreamStore.clearStream();
          return;
        }
        if (!verboseRef.current) {
          if (message.verboseOnly === true) return;
          flushStream();
          const rows = tally.message(message, liveStreamStore.getStreamText());
          if ((message.liveStream ?? (message.role === "assistant" ? "discard" : "keep")) !== "keep") liveStreamStore.clearStream();
          printRows(rows); sayHowToOpen(message);
          return;
        }
        if (message.verboseOnly !== true) tally.message(message);
        flushStream();
        const disposition = message.liveStream ?? (message.role === "assistant" ? "discard" : "keep");
        if (disposition === "fold") {
          const buffered = liveStreamStore.getStreamText();
          if (buffered.trim().length > 0) {
            dispatch({ type: "streamDelta", text: buffered });
          }
        }
        if (disposition !== "keep") {
          liveStreamStore.clearStream();
        }
        dispatch({ type: "message", message }); sayHowToOpen(message);
      },
      onStreamDelta: (text) => { liveActivity.handle.delta(text); tally.delta(text); streamBatcher.delta(text); },
      onStreamEnd: () => {
        flushStream();
        const buffered = liveStreamStore.getStreamText();
        const rows = tally.streamEnd(buffered);
        if (!verboseRef.current) printRows(rows);
        else if (buffered.length > 0) {
          dispatch({ type: "streamDelta", text: buffered });
        }
        liveStreamStore.clearStream();
        dispatch({ type: "streamEnd" });
      },
      onTool: (tool) => {
        liveActivity.handle.tool(tool);
        const drawn = drawnStepsRef.current;
        const isRow = tally.step(tool) || verboseRef.current || drawn.has(tool.id);
        if (tool.state !== "queued" && tool.state !== "running") drawn.delete(tool.id);
        else if (isRow) drawn.add(tool.id);
        if (!isRow) return;
        flushStream();
        dispatch({ type: "tool", tool });
      },
      onThinking: (thinking) => { liveActivity.handle.thinking(thinking); streamBatcher.thinking(thinking); },
      onStreamHeld: () => liveActivity.handle.touch(),
      onToolWriting: (writing) => tally.writing(writing),
      onToolOutput: (id, lines) => tally.printing(id, lines),
      onStatus: (status) => {
        liveActivity.handle.status(status);
        printRows(tally.status(status));
        team.onStatus(status);
        if (typeof status.busy === "boolean") {
          const wasBusy = controllerBusyRef.current;
          controllerBusyRef.current = status.busy;
          if (pendingTurnSubmitRef.current) {
            // Any explicit controller status ends the submit-to-status window. A normal busy edge
            // clears the optimistic paint before the real busy frame; an immediate idle edge means
            // the controller rejected the submit without starting a turn.
            pendingTurnSubmitRef.current = false;
            setPendingTurnSubmit(false);
          }
          if (wasBusy && !status.busy) {
            // Once a busy turn interrupted by Ctrl-C settles cleanly, disarm both App-level and
            // inputGuard-level double-Ctrl-C timers so a single Ctrl-C on the next turn (or back at
            // idle) interrupts/arms normally instead of exiting the session. Do NOT disarm when
            // startup itself settles with no busy Ctrl-C (e.g. right after Ctrl-C #1 dismissed the
            // launch trust card), so 2x Ctrl-C on fresh launch exits reliably.
            const hadBusyCtrlC = lastBusyCtrlCRef.current !== 0;
            lastBusyCtrlCRef.current = 0;
            clearTimeout(busyCtrlCHintTimerRef.current);
            busyCtrlCHintTimerRef.current = undefined;
            if (hadBusyCtrlC) {
              clearTimeout(ctrlCExitHintTimerRef.current);
              ctrlCExitHintTimerRef.current = undefined;
              setCtrlCExitHint(false);
              disarmCtrlCExitRef.current();
            }
          }
        }
        if (isLabelOnlyStatusPatch(status)) {
          streamBatcher.statusLabel(status.statusLabel);
          return;
        }
        flushStream();
        if (typeof status.statusLabel === "string") {
          liveStreamStore.setStatusLabel(status.statusLabel);
        }
        const backgroundTodo = readLiveTaskTreeTodo(controller);
        const current = liveTodoModel();
        if (backgroundTodo !== undefined && (current === undefined || current.source !== "live" || current.background === true)) {
          setTodoModel(annotateTodoChanges(backgroundTodo, current));
        }
        // One model call reports its tokens several times: while the steps are closed the bar below follows once a second.
        if (verboseRef.current || changesTheState(status)) {
          statusFrames.flush();
          dispatch({ type: "status", status });
        } else statusFrames.add(status);
      },
      onApproval: (request) => {
        liveActivity.handle.touch();
        flushStream();
        speakIfEnabled(`Approval requested. ${request.command}`);
        printRows(tally.approval(request.id, request.askedBy !== undefined || (request.origin !== undefined && request.origin !== "foreground")));
        dispatch({ type: "approval", request });
      },
      onApprovalResolved: (id) => {
        liveActivity.handle.touch();
        flushStream();
        dispatch({ type: "approvalResolved", id });
        approvalSubmission.clear(id);
      },
      onModelOptions: (options) => { flushStream(); dispatch({ type: "modelOptions", options }); },
      onTranscriptLoad: (messages) => {
        flushStream();
        clearScreen();
        setTranscriptKey((key) => key + 1);
        dispatch({ type: "loadTranscript", messages, goesOn: true });
      },
      onSocietyBoardEvent: team.onEvent,
      onTeamWatch: team.onWatch,
      onSocietyTree: (tree) => {
        flushStream();
        team.onTree(tree);
        dispatch({ type: "societyTree", tree });
        // W2-04 — fold the execution-event tree into the anchored todo checklist. Only a real
        // decomposition produces a model, so trivial turns never flash a plan line.
        const todo = todoModelFromSocietyTree(tree);
        if (todo !== undefined) {
          const previous = liveTodoModel();
          if (previous?.background === true && !previous.steps.some(step => step.state === "running" || step.state === "pending")) {
            dispatch({ type: "system", text: formatTodoArchiveLine(previous) });
            retireLiveTaskTreeTodo(controller, previous);
          }
          setTodoModel(annotateTodoChanges(todo, previous?.background === true ? undefined : previous));
        }
      },
      onAccessQuestion: setAccessQuestion,
      onUnknownSlash: (line) => unknownSlashRef.current(line), onTextReturned: (text) => queueMicrotask(() => returnText(() => composerDraft.giveBack(text))), onModelRefused: (refused) => modelRefusedRef.current(refused),
      onSessionId: syncDraftSession,
      onExit: () => { preserveDraftOnExit(); flushStream(); dispatch({ type: "exit" }); }
    })); };
    // The launch trust card blocks: the controller's start reads the directory's instruction files, `.omega/agents`
    // specs, stored skills and project config, so it waits for the card's answer (any answer, Esc included).
    const dispatchInitialSubmits = (): void => {
      if (initialSubmits !== undefined && initialSubmits.length > 0 && !consumedInitialSubmitsRef.current) {
        consumedInitialSubmitsRef.current = true;
        queueMicrotask(() => {
          if (unmounted) return; const held = liveInput(); const heldPastes = composerDraft.pastes(); // text not sent yet: each submit empties the message box
          returnText(() => {
            for (const item of initialSubmits) {
              submitRef.current(item.text, item.options);
            }
          }); if (held.length > 0) queueMicrotask(() => { returnText(() => setInput([liveInput(), held].filter((part) => part.length > 0).join("\n"))); composerDraft.setPastes([...composerDraft.pastes(), ...heldPastes]); }); // after what a `/stop` among them puts back
        });
      }
    };
    if (launchTrustGate === undefined) {
      startController();
      dispatchInitialSubmits();
    } else {
      void launchTrustGate.answered.then(() => {
        if (!unmounted) {
          loadOwnSlashCommands(); startController(); // a folder that is trusted now has its workflows
          dispatchInitialSubmits(); setImmediate(() => { if (!unmounted) sendWhatWaited(); });
        }
      });
    }
    // TUI-B06 (FR-02): the first-run chooser can offer a local model server only once it has been asked.
    if (onboarding) controller.refreshModelOptions?.();
    // W3-02 — register the elicitation form surface: the controller pushes each newly-opened MCP
    // elicitation here (it is durably queued in the same step). Answering closes the form; the
    // controller resolves the blocked server call + writes the queue decision + receipt.
    const elic = tuiElicitationOf(controller);
    elic?.onElicitation((request) => setElicitations((queue) => queue.some((open) => open.id === request.id) ? queue : [...queue, request]));
    // OMEGA-QA-011 — an interactive slash command (today `/setup wizard`) asks for one line at a
    // time through the question channel. Each open question carries everything the command wrote
    // since the last one — its prompt — so it renders here and the composer answers it.
    const questions = tuiSlashQuestionOf(controller);
    const showSlashQuestion = (question: SlashQuestion | undefined): void => {
      setSlashAnswer(question === undefined ? undefined : { question, draft: "" });
      if (question === undefined) return;
      cancelIdleEscClear();
      cancelBusyEsc();
      if (question.prompt.trim().length > 0) {
        dispatch({ type: "system", text: `${question.prompt.trimEnd()}\n${slashQuestionHint()}` });
      }
    };
    questions?.onChange(showSlashQuestion);
    showSlashQuestion(questions?.pending());
    return () => {
      unmounted = true;
      elic?.onElicitation(undefined);
      questions?.onChange(undefined);
      streamBatcher.dispose();
      statusFrames.dispose();
      cancelBridgedCommands(false);
      preserveDraftOnExit();
      controller.stop();
    };
  }, [controller]);

  /** Distinct files Omega's own edits changed: from the steps the chat drew, the ones it only counted, and restored ones. */
  const filesTouched = (mainOnly: boolean, isWriter: (tool: { readonly name?: string }) => boolean): number =>
    new Set([
      ...filesTouchedInDiffs(writerCardDiffs([...restoredStepsRef.current.rows, ...state.messages], isWriter)),
      ...tally.touched(mainOnly),
    ]).size;

  /** Work that is stopped or paused gets its closing row below the last screen: the window is gone before one is drawn. */
  const closedAtExitRef = useRef<readonly string[] | undefined>(undefined);
  const closedAtExit = (): readonly string[] =>
    (closedAtExitRef.current ??= tally.leave().map((row) => `${row.text.replace(/ · (?:\/diff(?= ·|$)|Ctrl\+O |\/steps ).*$/gmu, "")}\n`));

  // Read the epilogue before unmount; entry prints it after restoring the main screen.
  const exitEpilogue = (save: TuiExitSave = "saved"): readonly string[] => {
    const parts: string[] = [...closedAtExit(), ...waitingCommandsNotRun(turnQueue)];
    const runningBackgroundTasks = (controller.listProcesses?.() ?? [])
      .filter((process) => process.kind === "background-task" && process.status === "running")
      .map((process) => ({ id: process.id, target: "background", task: process.label, status: "running" as const }));
    const backgroundExitNotice = formatBackgroundExitNotice(runningBackgroundTasks, false);
    if (backgroundExitNotice.length > 0) {
      parts.push(backgroundExitNotice);
    }
      // W1-12 — exit epilogue: a paste-ready resume hint for the saved LIVE session (post-/resume·
      // /fork switch truth). Printed only when a real backend session was bound this process
      // (never for --demo/mock runs) AND a durable record with at least one saved turn exists —
      // the same guard line mode applies (turn > 0 && not chat-ephemeral-*, chat-command.ts).
      // Finding 32: an ephemeral record (session store unwritable) or a zero-turn session saved
      // nothing --continue could find, so claiming "session saved" there would lie.
      const liveSession = controller.dispatchSlash !== undefined ? currentLiveChatSessionRef() : undefined;
      if (liveSession !== undefined) {
        const durable = !liveSession.recordId.startsWith("chat-ephemeral-");
        // A persisted turn shows up as a plain user message (typed tasks + restored transcripts);
        // slash/! lines never become turns, so they don't count.
        const hasSavedTurn = state.messages.some(
          (message) => message.role === "user" && !opensNoTurn(message.text)
        );
        if (durable && save === "failed") {
          parts.push("Not saved: writing did not finish, so your last message may be missing.\n");
        } else if (durable && hasSavedTurn && save === "saved") {
          parts.push(`${savedChatLine(liveSession.sessionId, anotherChatNotice(workspaceRoot ?? process.cwd(), { env: env ?? process.env, ownSession: liveSession.sessionId }) !== undefined)}${olderWindowExitNote(liveSession.sessionId)}`);
        } else if (!durable && hasSavedTurn) {
          parts.push("Not saved: Omega could not write to its folder of saved chats.\n");
        }
        // Zero turns: stay silent (line-mode parity) — nothing durable worth resuming, no claim to make.
      }
    return parts;
  };
  const exitEpilogueRef = useRef(exitEpilogue);
  exitEpilogueRef.current = exitEpilogue;
  useEffect(() => registerTuiExitEpilogue(controller, (save) => exitEpilogueRef.current(save).join("")), [controller]);
  // The full screen goes away with everything on it; the last question and answer stay in the shell.
  const lastWordsRef = useRef<() => string>(() => "");
  lastWordsRef.current = () => {
    const last = state.messages.filter((message) => message.role === "assistant").at(-1);
    // Said before the chat went to the bottom: it stands in the shell already.
    return last !== undefined && printed.current?.messages.includes(last) === true && liveStreamStore.getStreamText() === "" ? "" : lastWords(state.messages, liveStreamStore.getStreamText(), fsTranscript.drawn);
  };
  useEffect(() => (fullscreen ? registerTuiLastWords(controller, () => lastWordsRef.current()) : undefined), [controller, fullscreen]);
  // A crash that ends the program at once leaves them there too (terminal-guard.ts).
  useEffect(() => {
    if (!fullscreen || process.stdout.isTTY !== true) return;
    setTerminalGuard(guardTerminal(TERMINAL_RESTORE));
    return () => { setTerminalGuard(); };
  }, [fullscreen]);
  useEffect(() => { if (fullscreen && !state.status.busy) terminalGuard().keep(lastWordsRef.current()); }, [fullscreen, state.status.busy, state.messages]);

  // Standalone renderers (without entry's terminal owner) retain the ordinary Ink exit path.
  useEffect(() => {
    if (state.exited) {
      const epilogue = exitEpilogueRef.current().join(""); exit(); // first, so the text goes below the last frame
      if (epilogue !== "") stdout?.write(epilogue);
    }
  }, [state.exited, exit]);

  // Scrollback rows are printed once, so a row replaced in place is only visible after a redraw.
  useEffect(() => {
    if (state.rowRewrites === 0 || fullscreen) { return; }
    clearScreen();
    setTranscriptKey((k) => k + 1);
  }, [state.rowRewrites, fullscreen]);

  // Transcript re-sync after a history rewrite (`/rewind`, `/checkpoint`, `/delete confirm`). The
  // command settles through the ordinary settle frame; only then is the session record the command
  // persisted the truth, so the screen is rebuilt from it — the same source the picker resume reads.
  // The command's own receipt (already on screen) is carried across the reload. The reload flattens to
  // the record's user/assistant text, exactly like a picker resume: tool cards and notes before the
  // rewind point are not re-rendered. If a queued turn claimed this settle, the reload waits for the
  // next one rather than wiping a live stream.
  useEffect(() => {
    const pending = pendingTranscriptReloadRef.current;
    if (pending === undefined || state.turnsSettled === pending.settledAtArm) { return; }
    const live = currentLiveChatSessionRef();
    if (live?.sessionId !== pending.sessionId || controller.loadSessionTranscript === undefined) {
      pendingTranscriptReloadRef.current = undefined;
      return;
    }
    const receipts = state.messages.slice(pending.firstReceiptIndex).filter((message) => message.role === "system");
    // SC-013 — a no-op `/rewind` on an empty conversation (or aborted rewind) must leave prior
    // command receipts visible in place instead of clearing the screen and re-printing the banner.
    const isNoOpRewind = receipts.some((receipt) =>
      /Nothing to rewind|Rewind aborted:|"removedTurns"\s*:\s*0\b/i.test(receipt.text)
    );
    if (isNoOpRewind) {
      pendingTranscriptReloadRef.current = undefined;
      return;
    }
    void controller.loadSessionTranscript(pending.sessionId).then((msgs) => {
      if (pendingTranscriptReloadRef.current !== pending) { return; } // superseded (resume, /new, …)
      if (busyRef.current) {
        pendingTranscriptReloadRef.current = { ...pending, settledAtArm: state.turnsSettled };
        return;
      }
      pendingTranscriptReloadRef.current = undefined;
      if (!pending.hadConversation && msgs.length === 0) {
        return;
      }
      clearScreen();
      liveStreamStore.clearAll();
      dispatch({ type: "loadTranscript", messages: msgs, goesOn: true });
      for (const receipt of receipts) {
        dispatch({ type: "message", message: receipt });
      }
      setTranscriptKey((k) => k + 1);
    }).catch(() => {
      pendingTranscriptReloadRef.current = undefined;
      dispatch({ type: "system", text: safeTuiError("TUI-SESSION-003", "Reloading the transcript") });
    });
  }, [state.turnsSettled]);

  // Keep /queue's activeTurn/status honest — mirrors busy on every edge (a mid-turn slash no longer
  // flips busy, so /queue reports "active" for the whole live turn).
  // SC-014 — an idle slash command (`running /status`, etc.) is not an active model turn; excluding
  // `running /` prevents `/status` from observing itself as `active-turn-snapshot (active=yes)`.
  useEffect(() => {
    turnQueue.noteTurnActive(state.status.busy && !state.status.statusLabel.startsWith("running /"));
  }, [state.status.busy, state.status.statusLabel, turnQueue]);

  // W1-03 drain — ONE queued item runs per GENUINE end of a busy period: a turn/command completion
  // (`settledTurn`) or the startup ready frame (`sessionReady` — messages typed while the session
  // was "starting" queue like any busy-time input and must run once it is ready). Both bump
  // state.turnsSettled in the reducer. A bare busy:false edge is NOT a completion — it also fires on
  // Esc/Ctrl-C interrupts, where held work goes back to the composer instead (returnHeldWorkToComposer),
  // and on a slash/shell settling, where draining under a live turn ran a CONCURRENT turn that
  // corrupted shared turn state. A failed turn still emits its settle frame, so later items stay
  // isolated from an earlier error. The echo keeps the item's SHORT display line (W1-13) — a queued
  // 300-line paste drains without flooding the scrollback; the model gets the full payload.
  const drainedSettleRef = useRef(0); const startupWorkRef = useRef(true); const trustAfterStartRef = useRef(false); const startupWorkRunning = (): boolean => startupWorkRef.current && (turnQueue.waiting().length > 0 || controller.permissionModePending?.() === true || state.status.busy || controllerBusyRef.current);
  useEffect(() => {
    if (state.turnsSettled === drainedSettleRef.current) { return; } // mount / no new completion
    drainedSettleRef.current = state.turnsSettled;
    if (state.status.busy || controllerBusyRef.current) { return; } // a newer turn already claimed this settle (e.g. slash→turn chain), painted or not
    runNextTuiQueueItem(turnQueue, {
      isBusy: () => controllerBusyRef.current,
      echo: (text) => { dispatch({ type: "localEcho", text }); },
      submit: (text) => { controller.submit(text); },
      slash: (line) => { controller.dispatchSlash?.(line); },
      shell: (command) => { controller.runShell?.(command); }
    });
  }, [state.turnsSettled, state.status.busy, controller, turnQueue]); useEffect(() => { if (!startupWorkRunning() && startupWorkRef.current) { startupWorkRef.current = false; if (trustAfterStartRef.current) runTrustCommand(false); } }, [state.turnsSettled, state.status.busy]); // the first idle moment of the session: a `/trust` sent before it opens now

  // W2-04 — todo archive: when a turn GENUINELY settles (same settledTurn frames the drain keys on;
  // never a bare busy edge — Esc/interrupt keeps the panel, "your next message steers from here")
  // with a live plan on screen, its final checked state folds into the transcript as a durable-
  // looking trace line and the anchored panel clears. Resumed checklists never re-archive — their
  // truth already lives in the persisted receipts they were rebuilt from.
  const todoArchiveSettleRef = useRef(0);
  useEffect(() => {
    if (state.turnsSettled === todoArchiveSettleRef.current) { return; } // mount / no new completion
    todoArchiveSettleRef.current = state.turnsSettled;
    const current = liveTodoModel();
    if (current === undefined || current.source !== "live") { return; }
    if (current.background === true && current.steps.some(step => step.state === "running" || step.state === "pending")) return;
    dispatch({ type: "system", text: formatTodoArchiveLine(current) });
    setTodoModel(undefined);
  }, [state.turnsSettled, todoModel]);

  // W3-11 — snapshot the distinct-files-edited count at each turn START, so the settle check below can tell
  // whether THIS turn edited files. Rising busy-edge only (mid-turn message churn is ignored), so a turn that
  // touches files is measured against its own pre-turn baseline — correct for both a fresh (0→N) and a
  // resumed (M→M+k) session.
  const firstTouchTurnActiveRef = useRef(false);
  const firstTouchBaselineRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (state.status.busy && !firstTouchTurnActiveRef.current) {
      // The SAME writer-only read as the settle count below (GATE-CT-013). Counting every card here let
      // an earlier shell `git diff` lift the baseline past the settle count and silence a real edit.
      // Main-agent writers only (no `society:` lane): /undo reverts only the main turn's evidence diffs.
      firstTouchBaselineRef.current = filesTouched(true, isFileWritingToolCard);
    }
    firstTouchTurnActiveRef.current = state.status.busy;
  }, [state.status.busy, state.messages]);

  // W3-11 — one-shot first-touch hint: when a turn GENUINELY settles having edited files (count grew past its
  // pre-turn baseline) and the user has never run the relevant command, print the hint ONCE and mark it fired
  // (never repeats — durably across sessions when the store persists). Keys on the same `settledTurn` frames
  // the queue drain uses, never a bare busy edge; a plain answer or a no-edit turn stays silent.
  const firstTouchSettleRef = useRef(0);
  useEffect(() => {
    if (remoteIdentity !== undefined) {
      firstTouchSettleRef.current = state.turnsSettled;
      return;
    }
    if (state.turnsSettled === firstTouchSettleRef.current) { return; } // mount / no new completion
    firstTouchSettleRef.current = state.turnsSettled;
    if (state.status.busy) { return; } // a newer turn already claimed this settle
    const store = firstTouchHintStoreRef.current;
    const baseline = firstTouchBaselineRef.current;
    if (store === undefined || baseline === undefined || !verboseRef.current) { return; } // nobody asked: /verbose only
    // GATE-CT-013 — only a diff from a tool that WRITES counts. Any tool output can parse as a
    // unified diff (`shell` running `git diff`, a review printing the diff it reviewed), and counting
    // those made `/review` end a read-only run by offering to undo an edit that never happened.
    if (filesTouched(true, isFileWritingToolCard) <= baseline) { return; } // this turn edited nothing new
    const hint = selectFirstTouchHint({
      fork: "file-edited",
      used: usedCommandTokens(history),
      fired: store.load(),
    });
    if (hint === undefined) { return; }
    store.markFired(hint.id); // best-effort persist; the in-session set still dedups if the write fails
    dispatch({ type: "system", text: hint.text });
  }, [remoteIdentity, state.turnsSettled, state.status.busy, state.messages, history]);

  // W3-11 — rotating welcome tip: for a RETURNING user (durable input history exists), surface ONE tip for a
  // capability they've never exercised, generated from the palette registry (can't rot) and rotated by their
  // history depth so each launch is fresh. Core-tier commands are excluded, so it never double-advertises the
  // W1-16 discovery copy; a first-run/onboarding launch has no history yet, so nothing shows. Fires once at mount.
  const welcomeTipShownRef = useRef(false);
  useEffect(() => {
    if (welcomeTipShownRef.current) { return; }
    welcomeTipShownRef.current = true;
    if (onboarding || remoteIdentity !== undefined || !seeded.tips) { return; }
    const lines = inputHistoryStoreRef.current?.load() ?? [];
    if (lines.length === 0) { return; }
    const tip = rotatingWelcomeTip({ historyLines: lines, seed: lines.length });
    if (tip !== undefined) { dispatch({ type: "system", text: tip }); }
  }, [onboarding, remoteIdentity]);

  // Phase V — when a scheduled task fires, run its prompt as a real turn (or queue it if a turn is in flight),
  // reusing the same queue a typed task uses. Registered once; busyRef keeps the decision current.
  useEffect(() => {
    controller.onScheduledFire?.((prompt, _origin, workflow?: ScheduledWorkflowTarget) => {
      if (workflow !== undefined) {
        const command = `${workflow.command}${workflow.args.length > 0 ? ` ${workflow.args}` : ""}`;
        dispatch({ type: "system", text: `⏰ scheduled workflow starting: ${command}` });
        controller.dispatchSlash?.(command);
        return;
      }
      const refusal = scheduledLineRefusal(prompt);
      if (refusal !== undefined) {
        dispatch({ type: "system", text: refusal });
        return;
      }
      if (busyRef.current || controllerBusyRef.current) { // the second task of one tick: the first is not painted yet, and a second submit would stop it
        // Settle lane — a recurring schedule shorter than the turn it waits behind used to add one
        // queued copy per fire, then drain them back-to-back. One pending
        // copy per prompt is all a schedule can mean: a fire that finds its prompt still queued is
        // coalesced into it — silently, since the first fire already announced it.
        if (turnQueue.snapshot().items.some((item) => item.input === prompt.trim())) { return; }
        const queued = turnQueue.add(prompt);
        dispatch({ type: "system", text: queued.accepted
          ? `⏰ scheduled task queued — runs after the current turn: ${prompt}`
          : formatTuiTurnQueueAddRefusal(queued) });
        return;
      }
      dispatch({ type: "system", text: `⏰ scheduled task firing: ${prompt}` });
      dispatch({ type: "localEcho", text: prompt });
      controller.submit(prompt);
    });
  }, [controller, turnQueue]);

  const cancelSchedule = (id: string, kind = ""): void => {
    let text: string;
    try { text = controller.cancelScheduledTask?.(id) === true ? `cancelled ${kind}${id}.` : `no scheduled task "${id}".`; } catch (error) { text = `⚠ ${(error as Error).message}`; }
    dispatch({ type: "system", text });
  };

  /** What the person wrote on a card goes to Omega at once: into the running turn, or as the next message. */
  const sendWish = (text: string): void => {
    if (keyQuestion.asks(text, () => sendWishRef.current(text), true)) return;
    const intoTurn = steerController?.steer(text, text).registered === true;
    dispatch({ type: "localEcho", text, ...(intoTurn ? { steered: true } : {}) });
    if (intoTurn) { return; }
    if (!state.status.busy) {
      controller.submit(text);
      return;
    }
    const queued = turnQueue.add(text, text, { echoOnDrain: false });
    if (!queued.accepted) { dispatch({ type: "system", text: formatTuiTurnQueueAddRefusal(queued) }); }
  };
  const sendWishRef = useRef(sendWish);
  sendWishRef.current = sendWish;
  const decideApproval = (request: TuiApprovalRequest, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string): void => {
    if (words !== undefined && keyQuestion.asks(words, () => decideApproval(request, decision, cause, words), true)) return;
    team.onAnswer(request.id, decision);
    approvalSubmission.decide(request, decision, cause, words);
  };

  // Ctrl-C at an approval card — "stop": deny the card (the safe outcome) and interrupt the turn. The
  // global Ctrl-C handler is inactive while the card owns the keyboard, so without this there was no key
  // that stopped a turn blocked on an approval (Esc only answers the card and the model carries on).
  // Every other parked card is DENIED here too, explicitly, before it is dismissed. Leaning on the live
  // controller's interrupt() to deny them was not enough: interrupt is skipped when no turn is busy (an
  // idle slash command raised the cards), and a managed cancel can fail — either way the cards left
  // the screen while their requests stayed pending with nobody able to answer them.
  const interruptFromApproval = (request: TuiApprovalRequest): void => {
    const offersDeny = (card: TuiApprovalRequest): boolean => card.allowedDecisions === undefined || card.allowedDecisions.includes("deny");
    const stopping = state.status.busy;
    if (!offersDeny(request) && !stopping) {
      // Nothing to deny and no turn to stop: refuse on the card (the submission's visible "not
      // supported" copy re-opens it) rather than dismissing a request that would then wait forever.
      approvalSubmission.decide(request, "deny", "interrupted");
      return;
    }
    // "interrupted", not a plain deny: the person stopped the turn; they did not answer the card, and
    // the tool result must not tell the model the operator declined it.
    if (offersDeny(request) && !approvalSubmission.inFlight(request.id)) {
      approvalSubmission.decide(request, "deny", "interrupted");
    }
    for (const parked of state.approvals) {
      if (parked.id !== request.id) {
        if (offersDeny(parked)) {
          void Promise.resolve()
            .then(() => controller.resolveApproval(parked.id, "deny", "interrupted"))
            .catch(() => undefined); // already settled (the interrupt got there first) or unreachable
        } else if (!stopping) {
          continue; // no deny to send and no stop to settle it: leave it for its own answer
        }
      }
      dispatch({ type: "approvalResolved", id: parked.id });
      approvalSubmission.clear(parked.id);
    }
    if (stopping) {
      dispatch({ type: "system", text: "⏹ approval denied (ctrl-c) — nothing ran. Stopping the turn." });
      cancelBridgedCommands();
      tally.stopping();
      if (!requestManagedControl("cancel")) {
        controller.interrupt();
        returnHeldWorkToComposer();
      }
    } else {
      dispatch({ type: "system", text: "⏹ approval denied (ctrl-c) — nothing ran." });
    }
  };

  // Every overlay that owns the keyboard, other than an approval card. A card that takes over from any
  // of them opens behind the arrival barrier below, so this one list keeps the two in step.
  const coversChat = keyQuestion.question !== undefined || memoryShown !== undefined || oldRulesShown || rewindPoints !== undefined || diffShown !== undefined || (guideShown && slashQuestion === undefined) || state.showModelPicker || state.showCommandPalette || sessionPickerOpen || permissionsOpen || resourceManagerOpen || processPanelOpen || authOverlayOpen || ownService !== undefined || pendingLogoutConfirm !== undefined || undoQuestion !== undefined || termsCard !== undefined || accessCardOpen || apiKeyOverlayOpen || providerKeyPrompt !== undefined || mcpSecretEnvVar !== undefined || mcpToolsChecklist !== undefined || elicitation !== undefined || pagerOpen || stepsRequested !== undefined || quickHelpOpen || team.open || (trustCeremonyOpen && trustCeremony !== undefined) || configurator !== undefined || creditsOverlay !== undefined || gatewayModelPicker !== undefined || toolsExplorer !== undefined || insufficientCredits !== undefined || migrateOverlay !== undefined || subscribeOverlay !== undefined || authProvidersOverlay !== undefined;
  const otherOverlayActive = coversChat || bottomPage !== undefined;
  const overlayActive = otherOverlayActive || activeApproval !== undefined;
  overlayActiveRef.current = overlayActive;
  const listOpen = memoryShown !== undefined || oldRulesShown || rewindPoints !== undefined || diffShown !== undefined || pagerOpen || stepsRequested !== undefined || quickHelpOpen || state.showModelPicker || state.showCommandPalette || sessionPickerOpen || permissionsOpen || resourceManagerOpen || processPanelOpen || bottomPage !== undefined || gatewayModelPicker !== undefined || toolsExplorer !== undefined || configurator !== undefined || authProvidersOverlay !== undefined;
  useOverTheChat(listOpen && activeApproval === undefined);
  const followFacts = (facts: readonly { readonly words: string; readonly everyChat: boolean }[]): void => {
    void controller.followFacts?.(facts).then((done) => dispatch({ type: "system", text: followedLine(done) }), () => dispatch({ type: "system", text: "Nothing was changed: Omega could not read its memory just now." }));
  };
  // Looked for once in a project, behind the first answer; asked when nothing else is on the screen and nothing is typed.
  const answered = state.status.busy ? 0 : state.status.outputTokens;
  const oldRulesLook = useRef({ mayLook: true, tries: 0 });
  useEffect(() => {
    const look = oldRulesLook.current; if (answered === 0 || !look.mayLook) return;
    look.mayLook = false; look.tries += 1; // its answer counts also when the next message has begun meanwhile
    void controller.findOldRules?.().then((found) => {
      if (found === undefined) look.mayLook = look.tries < 2; // no model could say: once more behind the next answer, and then not in this chat
      else if (found.length > 0) setOldRules(found);
    }, () => undefined);
  }, [answered]);
  const mayAskOldRules = oldRules.length > 0 && !oldRulesShown && !overlayActive && !state.status.busy && !composerDraft.hasNonWhitespace();
  useEffect(() => { if (mayAskOldRules) setOldRulesShown(true); }, [mayAskOldRules]);
  // The escape hatch under every handler (terminal-input-guard.ts): escape sequences that crash Ink's
  // key parser are dropped (a colored paste used to kill the process), a key handler that throws
  // costs one key instead of the session, and a second Ctrl-C inside the window exits from ANY
  // state — an open overlay, a wedged overlay, or a running turn included.
  firstRunCardActiveRef.current = (guideShown && slashQuestion === undefined) || (trustCeremonyOpen && trustCeremony !== undefined);
  const [ctrlCExitHint, setCtrlCExitHint] = useState(false);
  const [pasteIsSlow, setPasteIsSlow] = useState(false);
  const ctrlCExitHintTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const disarmCtrlCExitRef = useRef<() => void>(() => undefined);
  useEffect(() => () => { clearTimeout(ctrlCExitHintTimerRef.current); }, []);
  const reportedInputErrorsRef = useRef(new Set<string>());
  // R3/F35 — full-screen has NO native scrollback, so the transcript scrolls itself, a ROW at a time (a
  // single answer taller than the screen reads top to bottom): PageUp/PageDown page it (handler below),
  // the wheel scrolls it, a new turn jumps back to the newest line. See use-fullscreen-transcript.ts.
  const drawnMessages = useMemo(() => (fullscreen && !verbose ? drawnOnOwnScreen(state.messages, !state.messages.some(({ role }) => role === "user" || role === "assistant")) : state.messages), [state.messages, fullscreen, verbose]); const focusedMessages = useMemo(() => focusMessages(drawnMessages), [drawnMessages]);
  const fsTranscript = useFullscreenTranscript({
    enabled: fullscreen,
    messages: fullscreen && focusMode ? focusedMessages : drawnMessages, // a note that is not drawn is no "older message"
    columns: cols,
    layoutKey: verbose ? "verbose" : "compact",
    fallbackViewportRows: rows - (overlayActive ? 16 : 10),
    regionRef: liveBudget.windowRef,
    copy: (text) => copiedWord(deliverCopy(text)),
  });
  // Whatever comes meanwhile waits behind the search: a letter that was meant for it must never answer a question.
  const findIsOpen = fullscreen && bottomPage?.kind === "find", [findWaits, setFindWaits] = useState(false), openFindRef = useRef<() => FindAnswer>(() => "not here");
  openFindRef.current = () => {
    // The reader, the steps, the changes and the team have a screen and keys of their own.
    if (findIsOpen || searchActiveRef.current || pagerOpen || stepsRequested !== undefined || diffShown !== undefined || team.open || quickHelpOpen) return "not here";
    if (coversChat) { setFindWaits(true); return "waits"; }
    setBottomPage({ kind: "find" });
    return "opens";
  };
  const findIsHereRef = useRef(false);
  const [findDoor] = useState(() => new FindDoor({ isHere: () => findIsHereRef.current, open: () => openFindRef.current() }));
  useEffect(() => { if (!findWaits) return undefined; const timer = setTimeout(() => setFindWaits(false), WORD_IS_OVER_MS * 2); return () => clearTimeout(timer); }, [findWaits]);
  useEffect(() => {
    if (!findIsOpen) { fsTranscript.find.close(); return; }
    fsTranscript.find.open();
    const ahead = findDoor.opened();
    if (ahead !== "") fsTranscript.find.type(ahead);
  }, [findIsOpen]);
  // Fullscreen has no native scrollback, and with mouse reporting off the terminal's alternate-scroll
  // mode turns the wheel into ↑/↓ — which recalled HISTORY into the composer instead of scrolling. In
  // the main fullscreen view the mouse is captured: the wheel scrolls the transcript, and a held button marks
  // text and copies it (chat-selection.ts). Opt out with OMEGA_TUI_FULLSCREEN_MOUSE=0. See `chatHasMouse` below.
  // flow-idle-exit-with-draft — an exit never takes an unsent draft with it silently: whatever is
  // still in the composer goes into the durable input history first, so ↑ recalls it next launch.
  // Best effort: a history write that fails must never stand between the person and the exit.
  const preserveDraftOnExit = (): void => {
    try {
      const draft = liveInput();
      if (draft.trim().length === 0) { return; }
      inputHistoryStoreRef.current?.append(expandPastePlaceholders(draft, composerDraft.pastes()).text);
    } catch {
      // the exit still goes ahead
    }
  };
  const exitSession = (): void => {
    cancelBridgedCommands();
    preserveDraftOnExit(); controller.endScheduledRuns?.();
    controller.stop();
    dispatch({ type: "exit" });
  };
  // `/exit`: the last frame stays in the terminal. One more is drawn before the end, without the command and its list.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => { if (leaving) exitSession(); }, [leaving]);
  const isLastFrame = (leaving || state.exited) && !fullscreen;
  const enterAgain = useEnterAgain(linesKept); const inputGuard = useTerminalInputGuard({
    // With something marked on the screen, Ctrl+C copies it and nothing else. The next one is an ordinary one.
    onCopy: () => { const copied = fsTranscript.selection.copySeen(); fsTranscript.selection.clear(); return copied; },
    onKey: () => { fsTranscript.selection.clear(); }, find: findDoor,
    exitWindowMs: IDLE_CTRL_C_EXIT_WINDOW_MS, onSlowPaste: setPasteIsSlow, onEnterDropped: () => { trustEnterHold.dropped(); if (!overlayActive && composerDraft.hasNonWhitespace()) enterAgain.say(); },
    ...(firstCtrlCAt !== undefined ? { firstCtrlCAt } : {}),
    onExit: exitSession,
    onArmed: () => {
      // Idle at the prompt the global handler prints its own hint; everywhere else, say it here.
      if (!overlayActive && !state.status.busy) { return; }
      setCtrlCExitHint(true);
      clearTimeout(ctrlCExitHintTimerRef.current);
      ctrlCExitHintTimerRef.current = setTimeout(() => setCtrlCExitHint(false), IDLE_CTRL_C_EXIT_WINDOW_MS);
    },
    onMouse: (event) => {
      if (!chatHasMouse) { return false; }
      const mouse = parseMouseEvent(event);
      if (mouse?.kind === "wheel-up" || mouse?.kind === "wheel-down") fsTranscript.selection.wheel();
      if (mouse?.kind === "wheel-up") {
        fsTranscript.scrollBy(FULLSCREEN_WHEEL_ROWS);
      } else if (mouse?.kind === "wheel-down") {
        fsTranscript.scrollBy(-FULLSCREEN_WHEEL_ROWS);
      }
      const button = parseMouseButton(event);
      if (button !== undefined && fsTranscript.selection.mouse(button) === "click" && button.button === "left" && !verboseRef.current && isClosingRow(textInRow(liveBudget.rootRef.current, button.row))) {
        if (team.ownsKey && textInRow(liveBudget.rootRef.current, button.row)?.includes("Ctrl+O team") === true) team.openBoard(); else setStepsRequested({ kind: "all" });
      }
      return true; // nothing reaches the composer as text
    },
    // Esc and the next key read as one Alt+key event stay Alt+key only when that chord acts;
    // otherwise the guard delivers Esc, then the key. The LIVE draft decides (a submit in the same read
    // has already emptied it before React repaints).
    // At a question Esc and a digit in one read are Option and that digit, and no answer.
    metaChordIsLive: (ch) => (questionIsOnScreen() && /\d/u.test(ch)) || metaChordActs(ch, { composerFocused: !overlayActive, draft: liveInput(), keymap: resolvedKeymap }), takesText: () => !overlayActive,
    onListenerError: (error) => {
      const text = safeTuiError("TUI-INPUT-001", "Handling that key", error);
      if (reportedInputErrorsRef.current.has(text)) { return; }
      reportedInputErrorsRef.current.add(text);
      if (reportedInputErrorsRef.current.size > 128) {
        const oldest = reportedInputErrorsRef.current.values().next().value;
        if (oldest !== undefined) reportedInputErrorsRef.current.delete(oldest);
      }
      dispatch({ type: "system", text });
    },
  });
  disarmCtrlCExitRef.current = inputGuard.disarmCtrlCExit;
  // P1 — WHERE a pending approval goes. It used to rank below nine other overlays in the render chain,
  // so a card raised while the palette, a picker, /ps, /theme or /login was open was never mounted and
  // the turn blocked invisibly. It now PREEMPTS all of them — except the two overlays collecting a
  // SECRET and the setup wizard. Preempting a secret prompt would unmount the half-typed key and route
  // the rest of it into the card's stray-text path, i.e. into the composer draft and the next model
  // turn; the wizard keeps its step state only while mounted. Those three keep the keyboard and show
  // the waiting approval as a banner above them instead (see {@link ApprovalWaitingBanner}).
  const approvalHeldBehind = activeApproval !== undefined
    && (apiKeyOverlayOpen || ownService !== undefined || providerKeyPrompt !== undefined || mcpSecretEnvVar !== undefined || team.open || findIsOpen || (guideShown && !authOverlayOpen));
  useTeamCards(team, state.approvals, approvalTimeoutMs !== undefined);
  useQuietEsc(team, overlayActive);
  const approvalShown = activeApproval !== undefined && !approvalHeldBehind;
  /** The question about the folder is what stands there now, and nothing before it. */
  const isFolderAsked = trustCeremonyOpen && trustCeremony !== undefined && !(approvalShown && keyQuestion.question === undefined) && termsCard === undefined && !state.showCommandPalette
    && !authOverlayOpen && !apiKeyOverlayOpen && ownService === undefined && mcpSecretEnvVar === undefined;
  // While Omega asks, the chat above the card can still be read and marked. The mouse never reaches the card.
  const chatHasMouse = fullscreen && (approvalShown || !overlayActive || findIsOpen) && (env ?? process.env).OMEGA_TUI_FULLSCREEN_MOUSE !== "0";
  // Something else owned the keyboard when the card took over, and the keys on their way were aimed at THAT
  // (↓↓⏎ in a picker would otherwise walk the card to a grant), so the card waits longer before it takes keys.
  const cardAfterBoard = useCardAfterBoard(team.open || findIsOpen, activeApproval?.id), approvalOverOtherOverlay = approvalShown && (otherOverlayActive || cardAfterBoard);
  // Only the FIRST card of a takeover waits longer. The overlay underneath stays open (so it comes back
  // after the cards), but the person has turned to the cards by then. Cleared once no card is shown.
  const takeoverCardIdRef = useRef<string | undefined>(undefined);
  const approvalPreempting = approvalOverOtherOverlay
    && (takeoverCardIdRef.current === undefined || takeoverCardIdRef.current === activeApproval?.id);
  useEffect(() => {
    if (!approvalShown) {
      takeoverCardIdRef.current = undefined;
    } else if (approvalOverOtherOverlay && takeoverCardIdRef.current === undefined) {
      takeoverCardIdRef.current = activeApproval?.id;
    }
  }, [approvalShown, approvalOverOtherOverlay, activeApproval?.id]);
  // f0000 — the `/ps` panel follows the live list while it is ON SCREEN. It used to be the snapshot
  // taken when it opened: a `!` shell or tool command that started meanwhile never showed ("nothing
  // running right now" beside a busy HUD), one that finished stayed listed, and the panel came back
  // stale after a preempting approval card (the panel stays open underneath the card). Re-read at
  // once when it (re)appears, then on a slow tick; a plain interval because this is data, not
  // motion — it must refresh with animations off too.
  const processPanelVisible = processPanelOpen && !approvalShown;
  useEffect(() => {
    if (!processPanelVisible || (controller.listProcesses === undefined && controller.listProcessesAsync === undefined)) { return; }
    // The selection is an id, so a refresh never moves it (see processSelId). Process-table reads use
    // the async controller path so a busy host cannot freeze Ink once per refresh.
    void refreshProcessesAsync();
    const timer = setInterval(() => { void refreshProcessesAsync(); }, PROCESS_PANEL_REFRESH_MS);
    return () => { clearInterval(timer); };
  }, [processPanelVisible, controller]);
  // At 20x40 the welcome (14 rows), managed summary (2), trust card (14), and status (1)
  // cannot coexist in the fixed-height fullscreen root. The first-run ceremony is modal: give its
  // safety choices the viewport, then restore the welcome and managed summary after the decision.
  const fullscreenTrustCeremony = fullscreen && trustCeremonyOpen && trustCeremony !== undefined;
  const compactFullscreen = fullscreen && (rows <= 20 || cols <= 50);
  // W4-03 — terminal mouse reporting is on ONLY while a mouse-driving overlay (the transcript pager,
  // the session picker, the model picker, the process panel) is open, and is turned OFF the instant it
  // closes. This is deliberate: capturing the pointer at the prompt would steal the terminal's own
  // drag-to-select-and-copy, so it must never linger there. The effect's cleanup fires on both the
  // close (dependency flips false) and unmount, guaranteeing the disable sequence is always emitted.
  // P2 — an approval that preempts the pager/pickers turns the pointer OFF: left on, wheel reports reached
  // the card as `[<65;10;5M` text and landed in the draft that is sent to the model.
  const mouseOverlayActive = chatHasMouse || !approvalShown && (pagerOpen || stepsRequested !== undefined || diffShown !== undefined || sessionPickerOpen || state.showModelPicker || processPanelOpen || team.open);
  mouseOverlayActiveRef.current = mouseOverlayActive;
  chatHasMouseRef.current = chatHasMouse;
  useEffect(() => {
    // Write the mode-set sequences straight to process.stdout (the same channel entry.tsx uses for the
    // alt-screen enter/exit), NOT Ink's stdout — routing them through Ink would splice them into the
    // rendered frame. Guarded on a real TTY so non-tty runs (tests, pipes) stay untouched. The cleanup
    // fires on both close and unmount, so the pointer is never left captured at the prompt.
    const out = process.stdout;
    if (!mouseOverlayActive || out.isTTY !== true) { return; }
    writeTtyControlSequence(out, chatHasMouse ? MARKING_ENABLE : MOUSE_ENABLE);
    return () => { fsTranscript.selection.letGo(); writeTtyControlSequence(out, chatHasMouse ? MARKING_DISABLE : MOUSE_DISABLE); };
  }, [mouseOverlayActive, chatHasMouse]);
  // Leaving the wizard (finish or exit) prints a one-line recap of what remains, so "setup closed"
  // never silently strands a keyless user in front of a chat that can't answer.
  // W1-11 — the decline STICKS: exiting without completing persists `setup.dismissedAt`, so the next
  // launch never re-opens a declined wizard (explicit /getstarted · --onboarding still do). The recap
  // only promises "won't auto-open again" when the write actually landed.
  // Shared by the Esc/skip recap AND the finish path (finding 27) — both are explicit exits, and
  // W1-11's promise ("never auto-opens again") holds only when this write lands. `completedAt` (a
  // model actually picked) is preserved by the dismissal write, so stamping both is safe.
  const persistOnboardingDecline = (): boolean => {
    if (workspaceRoot === undefined) {
      return false;
    }
    try {
      persistOnboardingDismissal({ workspaceRoot });
      return true;
    } catch {
      // fail-soft: the wizard still closes; only the "won't auto-open again" claim is dropped
      return false;
    }
  };
  const closeOnboardingWithRecap = (): void => {
    setOnboardingNotice(undefined);
    dispatch({ type: "onboarding", show: false });
    const declineSaved = persistOnboardingDecline();
    const closed = declineSaved
      ? "setup closed — won't auto-open again (finish anytime: /getstarted)."
      : "setup closed — /getstarted reopens setup anytime.";
    dispatch({ type: "system", text: `${closed} ${setupRecapModelLine(state.modelOptions, state.status, env ?? process.env)}` });
  };
  // W3-05 — apply the directory trust choice and close the card. Fail-soft: a failed write still closes the overlay
  // (the user is never trapped); a tampered prior log is surfaced by its quarantine.
  // TUI-B08 (X15) — Esc is "decide later": at launch, reduced for THIS session and nothing saved (it used to record
  // `reduced`, so every later launch dropped AGENTS.md with no word); on `/trust`, no change. A choice with
  // "remember" off applies to this session only. Every outcome is applied at once: the controller rebuilds the
  // instructions from the fresh posture (it used to read it once at startup, so the deciding session kept AGENTS.md).
  // F29 — a remembered decision is ADOPTED: held in hand for this process before the write, so a write that fails
  // still applies the choice just made and the card is never re-asked this session; the failure is said once.
  const trustEnterHold = useRef(createTrustEnterHold()).current; const holdsEnter = useCallback((draft: string): boolean => { const isHeld = trustEnterHold.holds(draft); if (isHeld) enterAgain.say(); return isHeld; }, []);
  /** Every way the App itself changes the text in the composer around unsent messages: an Enter still held on the trust card must not send it. */
  const returnText = (change: () => void): void => {
    const before = composerDraft.editable();
    change();
    trustEnterHold.returned(before, composerDraft.editable());
  };
  /** Words that were sent with Enter while the question about the folder stood there, as they stand in the draft: they go out once it is answered. */
  const sentAtTrust = useRef<string | undefined>(undefined);
  const sendWhatWaited = (): void => {
    const [sent, draft] = [sentAtTrust.current, liveInput()];
    sentAtTrust.current = undefined;
    if (sent === undefined || sent.trim() === "" || !(draft === sent || draft.startsWith(`${sent}\n`))) return; // changed since: it stays in the box
    returnText(() => submitRef.current(sent));
    const rest = draft.slice(sent.length + 1); // typed behind it and not sent
    if (rest.length > 0) queueMicrotask(() => returnText(() => setInput([liveInput(), rest].filter((part) => part.length > 0).join("\n"))));
  };
  /** What was sent in the first box, or with the command that started the chat. It goes out once the question is answered. */
  const sentBefore = trustCommand === undefined && initialSubmits !== undefined && initialSubmits.length > 0 ? initialSubmits.map(({ text }) => text).join(" ") : undefined;
  const decideDirectoryTrust = (choice: TrustPromptChoice): void => {
    if (choice.kind === "decide" || choice.wrote === true) trustEnterHold.answered(composerDraft.editable());
    const fromCommand = trustCommand !== undefined; // the answer at a start is not repeated: the start's safety line follows
    if (fromCommand) setImmediate(sendWhatWaited); // at a start it follows the first messages, once the controller has started
    const sayTrust = (text: string): void => dispatch(fromCommand ? { type: "system", text } : { type: "message", message: { id: "start-detail-trust", role: "system", text } });
    setTrustCeremonyOpen(false);
    setTrustCommand(undefined);
    if (workspaceRoot === undefined || trustCeremony === undefined) {
      if (!fromCommand) launchTrustGate?.answer();
      return;
    }
    // A yes keeps the list that the question drew, not what the folder says by now.
    const shown = trustCommand?.leftOut?.review ?? folderBrings.review;
    const came = trustCommand?.leftOut;
    if (choice.kind === "decide" && choice.id === LEAVE_OUT && came !== undefined) {
      refuseFolder({ workspaceRoot, review: came.all, save: choice.remember, ...(env !== undefined ? { env } : {}) });
      sayTrust(came.afterNo);
      return;
    }
    // A yes covers what its question named; what had no room there has a question of its own.
    if (came !== undefined && came.later > 0 && choice.kind === "decide" && choice.decision === "trusted") setImmediate(() => runTrustCommand(false));
    if (!fromCommand) {
      // The decision is applied below before the controller starts and reads the directory (`launchTrustGate`).
      queueMicrotask(() => launchTrustGate?.answer());
    }
    if (choice.kind === "later") {
      if (fromCommand) {
        const trustEnv = env !== undefined ? { env } : {};
        dispatch({ type: "system", text: directoryTrustUnchangedLine({ workspaceRoot, ...trustEnv }, nextStartHere(workspaceRoot, env)) });
        return;
      }
      // A dismissed launch card saves nothing: `reduced` is held for this session only, so the card is not asked again
      // here, and the next launch, which holds nothing, asks again.
      holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", ...(env !== undefined ? { env } : {}) });
      if (choice.wrote === true) dispatch({ type: "system", text: FOLDER_NOT_SAID });
      else sayTrust(DIRECTORY_TRUST_LATER_NOTE);
      controller.applyDirectoryTrust?.();
      return;
    }
    const { decision } = choice; const noteUnconfirmedProviders = (made: string): void => { const text = made === "trusted" ? unconfirmedProvidersNotice(workspaceRoot, env) : undefined; if (text !== undefined) dispatch({ type: "system", text }); }; const startAfterAnswer = (): void => { if (fromCommand) void startAfterTrustAnswer(controller, decision, (text) => dispatch({ type: "system", text })); };
    // Where a yes never lasts none is written, whatever the card gives back. A no is: it ends a yes that was saved there before.
    if (!choice.remember || (decision === "trusted" && launchAnswerIsKept.never === true)) {
      holdDirectoryTrustForSession({ workspaceRoot, decision, ...(env !== undefined ? { env } : {}) }); confirmProjectProviders({ workspaceRoot, entries: choice.providers ?? [], save: false, ...(env !== undefined ? { env } : {}) }); if (decision === "trusted" && shown !== undefined) allowFolder({ workspaceRoot, review: shown, save: false, ...(env !== undefined ? { env } : {}) });
      sayTrust(directoryTrustSessionNote(decision, savedDirectoryTrustDecision({ workspaceRoot, ...(env !== undefined ? { env } : {}) }), nextStartHere(workspaceRoot, env)) + sessionProvidersNote(choice.providers ?? [], savedDirectoryTrustDecision({ workspaceRoot, ...(env !== undefined ? { env } : {}) }))); noteUnconfirmedProviders(decision);
      controller.applyDirectoryTrust?.(); startAfterAnswer();
      return;
    }
    let sessionId = "tui";
    try {
      sessionId = (controller.dispatchSlash !== undefined ? currentLiveChatSessionRef()?.sessionId : undefined) ?? "tui";
    } catch {
      // the receipt is still worth writing without a live session id
    }
    const adopted = adoptDirectoryTrustDecision({
      workspaceRoot,
      decision,
      sessionId,
      ...(trustCeremony.escalation.gitRoot !== undefined ? { gitRoot: trustCeremony.escalation.gitRoot } : {}),
      ...(env !== undefined ? { env } : {}),
    });
    confirmProjectProviders({ workspaceRoot, entries: choice.providers ?? [], save: adopted.recorded, ...(env !== undefined ? { env } : {}) }); if (decision === "trusted" && shown !== undefined) allowFolder({ workspaceRoot, review: shown, save: adopted.recorded, ...(env !== undefined ? { env } : {}) }); if (!adopted.recorded) {
      dispatch({ type: "system", text: directoryTrustUnsavedNote(decision, adopted.error) });
      controller.applyDirectoryTrust?.(); startAfterAnswer();
      return;
    }
    const refused = fromCommand ? NOT_TRUSTED_ANY_MORE : NOT_TRUSTED_FROM_NOW_ON;
    dispatch({ type: "system", text: decision === "trusted" ? came?.afterYes ?? TRUSTED_FROM_NOW_ON : refused });
    if (adopted.receipt.quarantinedTo !== undefined) {
      dispatch({ type: "system", text: `Omega's list of your answers had been damaged or changed by something else, so it was moved aside to ${adopted.receipt.quarantinedTo}. Answers from before are asked again.` });
    }
    noteUnconfirmedProviders(decision);
    controller.applyDirectoryTrust?.(); startAfterAnswer();
  };
  // TUI-B08 (X15) — `/trust` opens the card for this directory, saying what applies now; `/trust reset` forgets a saved
  // trust so the next launch asks again (keeps a saved `reduced`, ruling 307), and this session keeps its posture.
  const runTrustCommand = (reset: boolean): void => {
    if (workspaceRoot === undefined) {
      dispatch({ type: "system", text: "/trust needs a local workspace — this session has none." });
      return;
    }
    const trustEnv = env !== undefined ? { env } : {};
    if (reset) {
      const result = forgetDirectoryTrustDecision({ workspaceRoot, ...trustEnv }); const forgotten = forgetProjectProviders(workspaceRoot, env); forgetFolderThings(workspaceRoot, env); // asked about again with the folder
      dispatch({ type: "system", text: (result.outcome === "forgotten"
        ? `Forgot the saved trust decision for this directory (it was ${result.decision}). This session stays ${result.session}; the next launch here ${nextStartHere(workspaceRoot, env)}.`
        : result.outcome === "nothing-saved"
          ? `${forgotten.ids.length > 0 ? "No trust decision is saved for this directory" : "Nothing is saved for this directory, so there is nothing to forget"}; the next launch here ${nextStartHere(workspaceRoot, env)}.`
          : `Not changed: ${result.reason}.`) + forgottenProvidersNote(forgotten) });
      return;
    }
    if (startupWorkRunning() && (turnQueue.waiting().length > 0 || controller.permissionModePending?.() !== true)) { trustAfterStartRef.current = true; dispatch({ type: "system", text: "/trust opens once everything you sent is done, also what you send after it. Until then nothing changes." }); return; } const gitRoot = resolveGitRoot(workspaceRoot);
    const card = trustCommandCard(resolveDirectoryTrust({ workspaceRoot, ...trustEnv }), savedDirectoryTrustDecision({ workspaceRoot, ...trustEnv }));
    const leftOut = leftOutQuestion({ workspaceRoot, ...trustEnv });
    const forGood = yesForGood(workspaceRoot, env, leftOut === undefined ? '"Not now"' : "/trust reset");
    const says = forGood === undefined ? card.current : card.opensOn === "trusted" ? forGood : `${card.current} ${forGood}`;
    setTrustCommand({
      ceremony: buildTrustCeremony({ workspaceRoot, ...(gitRoot !== undefined ? { gitRoot } : {}) }),
      ...card, current: reviewFolder({ workspaceRoot, ...trustEnv }).isTakenOver ? `${says} ${TAKEN_OVER}` : says, leftOut, isForGood: forGood !== undefined
    });
    setTrustCeremonyOpen(true);
  };
  const isInUse = (vendor: string): boolean =>
    state.status.keylessFallback !== true && (state.status.vendor ?? state.status.providerId ?? "").toLowerCase() === vendor.toLowerCase();
  const runningServers = state.modelOptions.filter((option) => option.configured && option.via === "local" && option.vendor !== "echo" && option.credential === undefined);
  const completeOnboardingModel = async (vendor: string): Promise<boolean> => {
    const completed = await completeTuiOnboardingSelection(controller, vendor);
    if (!completed.ok) {
      // Not a failure — the user just doesn't have a connected model yet (e.g. they skipped login).
      // Shown inside the wizard as a transient note, cleared on the next step, never in scrollback.
      setOnboardingNotice(signInFailureText(completed.reason, "No model connected yet — you can /login later."));
      return false;
    }
    return true;
  };
  /** Opens the list of the models of an account that was just connected. */
  const openModelsOf = (vendor: string, listed?: readonly string[]): void => {
    lastConnectedRef.current = { vendor, listed };
    setModelsOf({ vendor, ...(listed !== undefined ? { listed } : {}) });
    dispatch({ type: "showModelPicker", show: true });
  };
  /** The words that opened the list of models, and the same after Esc. */
  const modelWish = useRef<string | undefined>(undefined), modelWordsBack = useRef<string | undefined>(undefined);
  const closeModels = (): void => {
    modelWish.current = undefined;
    setModelsOf(undefined);
    dispatch({ type: "showModelPicker", show: false });
  };
  /**
   * After every way in: `said`, then the models of that account, `listed` by its company where that told them. None of them is used
   * before it is chosen there, so Esc is one step back and changes nothing.
   */
  const goOnWith = (vendor: string | undefined, said?: string, listed?: readonly string[]): void => {
    const waitsToStart = controller.hasStartupFailure?.() === true;
    if (said !== undefined) dispatch({ type: "system", text: said });
    if (vendor === undefined) return;
    if (!state.onboarding && waitsToStart && controller.retryStart === undefined) {
      dispatch({ type: "system", text: `Restart with \`omega chat --backend ${vendor}\`.` });
      return;
    }
    // The account in use, connected again, goes on with the model of now, and so does a message whose key or sign-in had ended: no list
    // comes between.
    if (!state.onboarding && !waitsToStart && (isInUse(vendor) || accessQuestion !== undefined)) switchModelFromPicker(vendor);
    // An account that is in no list begins with the model that Omega takes there by itself.
    else if (controller.modelOptionsNow !== undefined && !hasAccount(controller.modelOptionsNow().filter((option) => option.vendor === vendor))) takeModelOf(vendor);
    else openModelsOf(vendor, listed);
  };
  /** Whether the person can use this provider: a key, a sign-in, or a server of their own, also one that does not run now. */
  const providerWorks = (backend: string): boolean => {
    const vendor = vendorForBackend(backend) ?? backend;
    return (controller.modelOptionsNow?.() ?? state.modelOptions).some((option) => option.vendor === vendor && (option.configured || option.via === "local"));
  };
  const waitsForModel = (): boolean =>
    lastConnectedRef.current !== undefined && hasAccount((controller.modelOptionsNow?.() ?? state.modelOptions).filter((option) => option.vendor === lastConnectedRef.current!.vendor));
  /** A message came and no model is in use: the models of the account that is connected already, else the ways to connect one. */
  const askForModel = (): void => {
    if (unlistedNow !== undefined) { setAuthOverlayOpen(false); setOwnService({ saved: unlistedNow, from: "chat" }); }
    else if (waitsForModel()) { setAuthOverlayOpen(false); openModelsOf(lastConnectedRef.current!.vendor, lastConnectedRef.current!.listed); }
    else if (!authOverlayOpenRef.current) openLoginMenuUnasked();
  };
  /** A way in that failed: one plain line about what happened, and the ways to connect stand open again (a guide underneath keeps its step). */
  const pickAnotherWay = (what: string): void => {
    dispatch({ type: "system", text: `${what} Pick another way to connect below.` });
    openLoginMenuUnasked();
  };
  /** The model in use is one that its provider does not have (any more): the ones it has, instead of the same refusal with every Enter. */
  modelRefusedRef.current = ({ vendor, model }) => {
    if (!hasAccount((controller.modelOptionsNow?.() ?? state.modelOptions).filter((option) => option.vendor === vendor))) return;
    refusedModelsRef.current = [model, ...refusedModelsRef.current.filter((one) => one !== model)];
    const show = (): void => {
      setModelsOf({ vendor, refused: refusedModelsRef.current });
      dispatch({ type: "showModelPicker", show: true });
    };
    const places = env ?? process.env, own = ownAddress(vendor, places);
    if (own === undefined) { show(); return; }
    // An own service: its list is asked for now. Where that leaves nothing to choose, the name of a model is asked for, never an empty list.
    if (typedModelRef.current?.id === own.id) typedModelRef.current = undefined;
    const sent = sentCountRef.current;
    void askUnlistedService(own.id, { env: places, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}), saves: true }).catch(() => "silent" as const).then((answer) => {
      controller.refreshModelOptions?.();
      if (sentCountRef.current !== sent || overlayActiveRef.current) return; // the person has gone on
      if (customProviderModels(own.id, places).some((id) => canChat(id) && !refusedModelsRef.current.includes(id))) show();
      else setOwnService({ saved: { ...own, answer: answer === "models" ? "no-list" : answer, refused: model }, from: "chat" });
    });
  };
  /** The model that was chosen in the list of a new account: it completes setup, starts a chat that had not started, or is switched to. */
  const takeModelOf = (vendor: string, modelId?: string): void => {
    const { listed, refused } = modelsOf ?? {};
    modelListBehindRef.current = false;
    wayRef.current = undefined;
    closeModels();
    if (refused !== undefined) { switchModelFromPicker(vendor, modelId, undefined, true, "same-provider"); return; }
    if (!state.onboarding && controller.hasStartupFailure?.() !== true) { pickModelOrAskForKey(vendor, modelId); return; }
    const notYet = (why: string): void => {
      dispatch({ type: "system", text: why });
      if (modelId === undefined) setAuthOverlayOpen(true);
      else openModelsOf(vendor, listed);
    };
    const pendingNote = setTimeout(() => dispatch({ type: "system", text: `starting with ${modelId ?? vendor}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
    void (state.onboarding ? completeTuiOnboardingSelection(controller, vendor, modelId) : startWith(vendor, modelId)).then((done) => {
      if (!done.ok) { notYet(signInFailureText(done.reason, safeTuiError("TUI-PROVIDER-002", "Provider setup"))); return; }
      dispatch({ type: "onboarding", show: false });
      const model = done.model ?? modelId;
      const kept = modelId === undefined || model === undefined || workspaceRoot === undefined
        ? undefined
        : persistSwitchOutcome({ ok: true, vendor, model, providerId: vendor }, { workspaceRoot, savesFor: "person", env: env ?? process.env, works: providerWorks }, true);
      dispatch({ type: "system", text: `✓ model → ${model ?? vendor}${savedNote(kept)}` });
      if (listed !== undefined) void import("../newest-model-of-key.js").then(({ priceOfNewest }) => {
        const price = priceOfNewest(vendor as ConnectVendor, modelId, env ?? process.env, listed);
        if (price !== undefined) dispatch({ type: "system", text: price });
      });
    }).catch(() => { notYet(safeTuiError("TUI-PROVIDER-002", "Provider setup")); }).finally(() => { clearTimeout(pendingNote); });
  };
  /** Starts the chat that could not start, now with this model. */
  const startWith = async (vendor: string, model: string | undefined): Promise<{ readonly ok: true; readonly model: string | undefined } | { readonly ok: false; readonly reason: string | undefined }> => {
    const started = await controller.retryStart?.(vendor, model);
    return started?.ok === true ? { ok: true, model } : { ok: false, reason: started?.reason };
  };
  const switchModelFromPicker = (vendor: string, modelId?: string, requestedName?: string, saves = true, everywhere = state.status.keylessFallback === true ? "person" as const : undefined as "person" | "same-provider" | undefined): void => {
    modelListBehindRef.current = false;
    // W1-06 — a successful live switch persists to the project chat config (next launch starts on it);
    // the receipt only claims "(saved …)" when the write actually landed.
    const action = startTuiModelSwitch(controller, vendor, modelId, saves && workspaceRoot !== undefined ? { workspaceRoot, ...(everywhere !== undefined ? { savesFor: everywhere, env: env ?? process.env, works: providerWorks } : {}) } : {}, requestedName);
    if (action.kind === "controller-switch") {
      // A rebind can wait on credentials or the network. It used to show nothing while pending, print
      // nothing on an unsaved success, and float a rejection into the process-level handler (a raw
      // stderr line over the frame). Now: a pending note if it is not instant, a slow note if it
      // stalls, and exactly one outcome line.
      const target = modelId ?? vendor;
      const pendingNote = setTimeout(() => dispatch({ type: "system", text: `switching model → ${target}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
      const slowNote = setTimeout(() => dispatch({
        type: "system",
        text: `the switch to ${target} is still waiting on the provider — ${state.status.model} stays active until it lands.`,
      }), MODEL_SWITCH_SLOW_NOTE_MS);
      void action.result.then((result) => {
        if (!result.ok) {
          // Surface the REAL reason ("… is not configured; log in before switching to it.") — the
          // generic "couldn't complete" alone left the operator guessing why the switch refused.
          dispatch({ type: "system", text: result.isWhole === true ? result.reason : /^provider \S+ is not in use: /u.test(result.reason) ? `${result.reason}.` : safeTuiError("TUI-PROVIDER-001", "Model switch", result.reason) });
        } else {
          dispatch({ type: "system", text: `✓ model → ${result.model}${savedNote(result)}` });
        }
      }).catch((error: unknown) => {
        dispatch({ type: "system", text: safeTuiError("TUI-PROVIDER-001", "Model switch", error) });
      }).finally(() => {
        setAccessTried(false);
        clearTimeout(pendingNote);
        clearTimeout(slowNote);
      });
      return;
    }
    if (action.kind === "backend-slash") {
      dispatch({ type: "localEcho", text: action.line });
      controller.dispatchSlash?.(action.line);
      return;
    }
    if (action.kind === "unavailable") {
      dispatch({ type: "system", text: safeTuiText(action.reason) });
    }
  };
  /**
   * A model picked in `/model` (the picker or the typed form). A provider with no key opens the key field for
   * that provider (FR-03): it used to refuse with "not configured; log in before switching to it", a dead end
   * for every provider the API-key field did not list. Everything else switches as before.
   */
  const pickModelOrAskForKey = (vendor: string, modelId?: string, requestedName?: string): void => { const waiting = state.modelOptions.find((o) => o.vendor === vendor)?.waiting === true ? overlayBackendUnavailable(vendor, env) : undefined; if (waiting !== undefined) { dispatch({ type: "system", text: `${waiting}.` }); return; }
    if (controller.signInRefusal === undefined && controller.loginApiKey !== undefined && modelPickNeedsApiKey((controller.modelOptionsNow?.() ?? state.modelOptions).find((o) => o.vendor === vendor))) {
      setApiKeyPick({ vendor, ...(modelId !== undefined ? { modelId } : {}), ...(requestedName !== undefined ? { requestedName } : {}) });
      setApiKeyOverlayOpen(true);
      return;
    }
    if (state.status.autoModel === true) {
      controller.setAutoModel?.(false);
    }
    switchModelFromPicker(vendor, modelId, requestedName);
  };
  /**
   * `/paste` — the clipboard lands in the composer (appended to whatever is there), under the same rules
   * as ⌃V: escape sequences stripped, a big paste collapsed to one "sent in full" token, an image
   * attached as an `@file` mention where this session can attach files. Nothing is sent: the person
   * reads it, edits it, and presses Enter. The reader may be asynchronous; the text lands when it answers.
   */
  const pasteClipboardIntoPrompt = (): void => {
    const land = (content: TuiClipboardContent): void => {
      const draft = composerDraft.editable();
      const lead = draft.length > 0 && !/\s$/.test(draft) ? " " : "";
      if (content.kind === "image") {
        if (remoteIdentity !== undefined) {
          dispatch({ type: "system", text: "/paste — an image is on the clipboard, but this session cannot attach files" });
          return;
        }
        composerDraft.edit(`${draft}${lead}@${JSON.stringify(content.path)} `);
        dispatch({ type: "system", text: "✓ clipboard image attached to the prompt as an @file — ⏎ sends it" });
        return;
      }
      const text = content.kind === "text"
        ? sanitizePastedText(content.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"))
        : "";
      if (text.length === 0) {
        dispatch({
          type: "system",
          text: `/paste — ${content.kind === "empty" ? clipboardEmptyMessage(content) : "nothing to paste (the clipboard is empty or unreadable here)"}`
        });
        return;
      }
      const landed = pasteInsert(text, liveInput(), namesCommand);
      if (landed.paste !== undefined) {
        addPaste(landed.paste);
      }
      notePasted(text, draft.length === 0);
      composerDraft.edit(`${draft}${lead}${landed.text}`);
      dispatch({ type: "system", text: `✓ clipboard pasted into the prompt (${text.length} chars) — edit it, then ⏎ to send` });
    };
    let content: ReturnType<TuiClipboardReader>;
    try {
      content = readClipboard();
    } catch {
      content = { kind: "empty" };
    }
    if (content instanceof Promise) {
      void content.then(land, () => land({ kind: "empty" }));
    } else {
      land(content);
    }
  };
  const requestManagedControl = (action: TuiManagedControlAction): boolean => {
    const control = controller.controlManagedTask;
    if (control === undefined) { return false; }
    void liveActivity.handle.track(`managed ${action}`, control(action))
      .then((result) => dispatch({ type: "system", text: safeTuiText(result.note) }))
      .catch(() => dispatch({ type: "system", text: safeTuiError("TUI-MANAGED-001", `Managed ${action}`) }));
    return true;
  };
  // W2-02 / settle lane — what an interrupt does with HELD work. Esc and Ctrl-C both call this right
  // after interrupting, so the two keys can never disagree about the queue:
  //   - queued follow-ups and pending steers come back into the composer as editable text, joined
  //     with the live draft, and leave the queue — "your next message steers from here" is literal;
  //   - nothing held runs automatically after an interrupt (the controller's interrupt frame never
  //     carries `settledTurn`, and the queue is empty by the time any later settle could drain it).
  // Ctrl-C used to skip this: its queued items stayed parked in the ⏳ panel with no drain point and
  // ran only after some LATER turn settled — out of order, behind whatever the user typed next.
  // Deferred a microtask so the Composer's own handling of the same key can't re-set the old draft
  // over the restored text. Controllers without steering (mock/demo) keep the queue as it was.
  const returnHeldWorkToComposer = (onlyIds?: ReadonlySet<number>): void => {
    if (steerController === undefined) { return; }
    const steers = steerController.takePendingSteers();
    const queuedItems = turnQueue.snapshot().items.filter((item) => turnQueue.commandOf(item.id) === undefined); // a command joined to a message is no command
    const heldItems = onlyIds === undefined ? queuedItems : queuedItems.filter((item) => onlyIds.has(item.id));
    const queued = heldItems.map((it) => it.input);
    if (onlyIds === undefined && queued.length === turnQueue.size()) {
      if (queued.length > 0) { turnQueue.clear(); }
    } else {
      for (const item of heldItems) { turnQueue.remove(item.id); }
    }
    // T7 — the draft this composes with is the LIVE one. The key lands straight off the last
    // keystroke, and the flush then WRITES the composer: composing with the painted copy meant the
    // uncommitted tail was not merely left out of the restored text, it was overwritten by it.
    // Losing the draft is the one thing this path exists to prevent.
    const draft = liveInput();
    const restored = composeSteerFlushText({ queued: [draft, ...queued], steers });
    if (restored.length > 0 && restored !== draft) {
      queueMicrotask(() => returnText(() => setInput(restored)));
    } if (queued.length > 0) { dispatch({ type: "message", message: { id: `queue-returned-${crypto.randomUUID()}`, role: "system", text: queued.length === 1 ? "Your waiting message is back in the input box." : `Your ${queued.length} waiting messages are back in the input box.` } }); }
  };
  // Phase R — Escape: tracks the last Esc time so a quick double-Esc (when idle) rewinds the previous
  // message into the composer for editing (Claude-Code-style). The Composer reducer treats Esc as a no-op,
  // so claiming it here causes no double-handling.
  const lastEscRef = useRef(0); const escAgain = useEscAgain(composerDraft);
  // ⌥⏎ is ESC then CR on two stdin events. Clearing the draft on the Esc half made Alt+Enter submit.
  const idleEscClearTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The draft clear that timer is waiting to run. `escOnly`: the terminal sent Esc under its own key
  // code, so no Return after it can be the other half of ⌥⏎ and there is nothing to wait for.
  const idleEscClearRef = useRef<{ readonly at: number; readonly escOnly: boolean; readonly run: () => boolean } | undefined>(undefined);
  const idleEscClearIsDue = (): boolean => {
    const waiting = idleEscClearRef.current;
    return waiting !== undefined && (waiting.escOnly || Date.now() - waiting.at >= COMPOSER_ALT_ENTER_MS);
  };
  const cancelIdleEscClear = (): void => {
    if (idleEscClearTimerRef.current === undefined) {
      return;
    }
    clearTimeout(idleEscClearTimerRef.current);
    idleEscClearTimerRef.current = undefined;
    idleEscClearRef.current = undefined;
  };
  useEffect(() => () => cancelIdleEscClear(), []);
  // The busy Esc (interrupt + steer flush) is deferred by the same ⌥⏎ window, for two reasons that
  // both used to stop a running turn by accident. (1) ⌥⏎ arrives as ESC then CR on many PTYs; its ESC
  // half interrupted the turn. (2) Ink hands the same Esc to the Composer AND to this handler, in an
  // order neither controls: when the Composer used it (closing a `/` or `@` menu, leaving vim INSERT)
  // this handler still aborted the turn. Waiting one window lets the CR cancel it and lets the
  // Composer's claim (`composerEscAtRef`) land before the decision is made.
  const busyEscTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busyEscAtRef = useRef(0);
  const busyEscOnlyRef = useRef(false);
  const cancelBusyEsc = (): void => {
    if (busyEscTimerRef.current === undefined) {
      return;
    }
    clearTimeout(busyEscTimerRef.current);
    busyEscTimerRef.current = undefined;
  };
  useEffect(() => () => cancelBusyEsc(), []);
  // When the Composer last USED an Esc for itself (see `onEscapeConsumed`).
  const composerEscAtRef = useRef(0);
  const composerClaimedEscSince = (escAt: number): boolean =>
    composerEscAtRef.current >= escAt - COMPOSER_ALT_ENTER_MS;
  // When the last Esc that STOPPED a turn arrived. The instinctive gesture is a double-tap; the turn
  // settles between the taps, so the second one used to take the idle branch and wipe the draft —
  // which by then held the queued follow-ups the first tap had just flushed back into the composer.
  const lastBusyEscAtRef = useRef(0);
  // I7 — mirrors the Composer's reverse-history-search state (a ref: read inside useInput without re-registering).
  const searchActiveRef = useRef(false);
  const [isSearching, setIsSearching] = useState(false); // the same, for what is drawn
  const sendWaitingEnterRef = useRef<(input: string, key: Key) => void>(undefined);

  // Audit fix — idle Ctrl-C is a double press: the first arms + hints, only the second (within
  // IDLE_CTRL_C_EXIT_WINDOW_MS) exits. A stray keystroke must never kill the session.
  const lastIdleCtrlCRef = useRef(0);
  // Busy Ctrl-C: the first press interrupts; a second press inside the same window while the
  // CONTROLLER still reports busy exits, so a turn or slash that interrupt() cannot stop is never a
  // trap. `controllerBusyRef` is written synchronously in onStatus — a quick double-tap that lands
  // before React re-renders still sees the busy:false a successful interrupt emitted, and stays put.
  const lastBusyCtrlCRef = useRef(0);
  const controllerBusyRef = useRef(initialStatus.busy === true);
  const [pendingTurnSubmit, setPendingTurnSubmit] = useState(false);
  const busyCtrlCHintTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // A model submit can synchronously start setup before its first busy status reaches React. Keep
  // the turn-owned state in refs so an Esc coalesced with that submit still interrupts the new turn.
  const pendingTurnSubmitRef = useRef(false);
  const pendingTurnSubmitSeqRef = useRef(0);
  useEffect(() => () => { clearTimeout(busyCtrlCHintTimerRef.current); }, []); useUpdateLine({ enabled: controller.dispatchSlash !== undefined && remoteIdentity === undefined, cwd: workspaceRoot ?? process.cwd(), env: env ?? process.env, busy: state.status.busy || pendingTurnSubmit || state.status.bgTasks > 0 || queuedCount > 0 || overlayActive || slashQuestion !== undefined, readDraft: liveInput, savedChat: () => savedChatId(currentLiveChatSessionRef(), state.messages), say: (text) => { dispatch({ type: "system", text }); } });

  // Esc on a running turn: interrupt it, and flush held work back into the composer (W2-02).
  const stopTurnAndFlushHeldWork = (queuedAtEsc?: ReadonlySet<number>): void => {
    pendingTurnSubmitRef.current = false;
    setPendingTurnSubmit(false);
    cancelBridgedCommands();
    // Return only the work that was already held when Esc arrived. A follow-up submitted after Esc
    // belongs to the next turn and must stay queued while the interrupted turn is flushed.
    returnHeldWorkToComposer(queuedAtEsc);
    tally.stopping();
    if (!requestManagedControl("cancel")) { controller.interrupt(); }
    lastEscRef.current = 0;
    lastBusyEscAtRef.current = Date.now();
  };

  // Global keys when no overlay owns input: Ctrl-C / Esc interrupt an active turn (Ctrl-C exits when idle);
  // Ctrl-P opens the fuzzy command palette (moved off Ctrl-K, which the composer owns for kill-to-EOL);
  // Ctrl-X quick-switches sessions. These are the ONLY composer-surface keys this global handler claims —
  // the composer's reducer ignores all Ctrl combos it doesn't own, so there's no double-handling.
  /** Signs in to the connected tool that wants it, once Omega does not work: its tools are loaded anew then. */
  const openSignInAgain = (): void => {
    const server = signInAgain;
    if (server === undefined || controller.reauthMcp === undefined) return;
    const name = safeTuiText(server);
    if (state.status.busy) {
      setSignsInLater(true);
      dispatch({ type: "system", text: `Your browser opens for ${name} when this answer is finished.` });
      return;
    }
    setSignInAgain(undefined);
    dispatch({ type: "system", text: `Your browser opens. Sign in to ${name} there.` });
    void liveActivity.handle.track(`signing in to ${name}`, controller.reauthMcp(server))
      .then((result) => { if (!result.ok) setSignInAgain(server); dispatch({ type: "system", text: safeTuiText(result.note) }); })
      .catch(() => { setSignInAgain(server); dispatch({ type: "system", text: safeTuiError("TUI-MCP-007", "MCP sign-in") }); });
  };
  useEffect(() => {
    if (!signsInLater || state.status.busy) return;
    setSignsInLater(false);
    openSignInAgain();
  }, [signsInLater, state.status.busy]);
  useEffect(() => {
    if (signInSays === undefined || state.status.busy || state.approvals.length > 0) return;
    setSignInSays(undefined);
    if (signInAgain !== undefined && !signsInLater) dispatch({ type: "system", text: signInSays.text });
  }, [signInSays, state.status.busy, state.approvals.length, signInAgain, signsInLater]);
  useInput((_input, key) => {
    const isSameEnter = key.return && performance.now() - lastEnterRef.current < SAME_ENTER_MS;
    if (key.return) lastEnterRef.current = performance.now();
    const liveQuestion = liveSlashAnswer()?.question;
    if (slashQuestion !== undefined || liveQuestion !== undefined) {
      if (slashQuestion !== undefined && slashQuestion.id === liveQuestion?.id && (key.escape || (key.ctrl && _input === "c"))) {
        if (tuiSlashQuestionOf(controller)?.cancel(slashQuestion.id) === true) {
          dispatch({ type: "system", text: "cancelled — nothing was written." });
        }
        lastEscRef.current = 0;
      }
      // Keep ordinary composer shortcuts from clearing, queuing or steering the parked draft.
      if (!(fullscreen && (key.pageUp || key.pageDown))) return;
    }
    // I7 — while the composer's reverse-history-search is open it owns the keyboard (incl. Esc and
    // Ctrl-G); this global handler stands down entirely for that key.
    if (searchActiveRef.current) {
      return;
    }
    sendWaitingEnterRef.current?.(_input, key);
    // Return after a lone Esc is Option/Alt+Enter — Composer inserts a newline. Do not clear the draft,
    // and do not stop the turn.
    if (key.return) {
      // A clear that is due but queued behind this input belongs to the Esc: the Composer runs it
      // before it handles this Return.
      if (!idleEscClearIsDue()) { cancelIdleEscClear(); }
      // A Return inside the window is Alt+Enter and cancels the deferred stop. Once the window has
      // elapsed, keep the timer armed: the stop may already be due but queued behind this input.
      if (!busyEscOnlyRef.current && Date.now() - busyEscAtRef.current < COMPOSER_ALT_ENTER_MS) {
        cancelBusyEsc();
      }
    }
    // W1-03 — alt+↑ pops the MOST RECENT queued item back into the composer for editing (its queue
    // slot is released; submitting queues it again while busy). Deferred a microtask so the composer's
    // plain-↑ history recall (which also sees this keypress) can never overwrite the popped text.
    // With nothing queued the key falls through to the composer's normal ↑ handling.
    if (key.upArrow && key.meta && queuedCount > 0) {
      const popped = turnQueue.popLast();
      if (popped !== undefined) {
        queueMicrotask(() => setInput(popped));
      }
      return;
    }
    // W2-18 — step reasoning effort with the active keymap. Ctrl punctuation is the portable default:
    // it works when macOS Option produces characters instead of sending Meta. Keep the original Alt
    // chords as backwards-compatible aliases for existing muscle memory.
    const effortDirection = effortDirectionForKeymap(resolvedKeymap, _input, key);
    if (effortDirection !== undefined) {
      // Model-aware: step through the levels THIS model takes; a model with none says so.
      const levels = state.status.effortLevels?.filter(isChatNativeEffortLevel);
      if (levels !== undefined && levels.length === 0) {
        dispatch({ type: "system", text: `${state.status.model ?? "this model"} takes no effort setting, so there is no level to step. /effort says more.` });
        return;
      }
      const outcome = stepChatEffort(state.status.effort, effortDirection, levels);
      if (outcome.changed && controller.dispatchSlash !== undefined) {
        controller.dispatchSlash(`/effort ${outcome.to}`);
      } else {
        dispatch({ type: "system", text: outcome.feedback });
      }
      return;
    }
    // R3 — full-screen transcript scroll (no native scrollback in the alt-screen). PageUp pages toward older
    // history, PageDown back toward the newest; clamped. (Scrollback mode uses the terminal's own scroll.)
    // Enter in an empty box does it too: a message that is sent is seen at the end.
    if (fullscreen && (key.end || (key.return && !fsTranscript.atEnd() && !composerDraft.hasNonWhitespace()))) {
      fsTranscript.toLatest();
      return;
    }
    if (fullscreen && (key.pageUp || key.pageDown)) {
      fsTranscript.page(key.pageUp ? "up" : "down");
      return;
    }
    if (fullscreen && key.ctrl && _input === "f" && findKey) { setBottomPage({ kind: "find" }); return; }
    // W2-03 — Ctrl-T: open the transcript pager (renders the durable session record + full tool output).
    if (key.ctrl && _input === "t") {
      openTranscriptPager();
      return;
    }
    // The team of the newest message, otherwise all steps. An action that /keymap put on this key keeps it.
    if (key.ctrl && _input === "o" && stepsKey) {
      if (team.ownsKey) team.openBoard();
      else setStepsRequested({ kind: "all" });
      return;
    }
    // Ctrl-A opens the team board only while a team of the running message works and nothing is typed. Otherwise the key
    // falls through to the composer, which owns it for the start of the line.
    if (key.ctrl && _input === "a" && team.boards.message?.exists === true && liveInput().length === 0) {
      team.openBoard();
      return;
    }
    // Ctrl-D (EOF) on an empty idle composer exits cleanly, matching `--help` ("End with /exit, /quit or EOF.").
    if (key.ctrl && _input === "d" && !state.status.busy) {
      if (liveInput().length === 0) {
        exitSession();
        return;
      }
    }
    if (key.ctrl && _input === "c") {
      if (state.status.busy) {
        lastIdleCtrlCRef.current = 0;
        const now = Date.now();
        if (controllerBusyRef.current && now - lastBusyCtrlCRef.current < IDLE_CTRL_C_EXIT_WINDOW_MS) {
          lastBusyCtrlCRef.current = 0;
          exitSession();
          return;
        }
        lastBusyCtrlCRef.current = now;
        cancelBridgedCommands();
        tally.stopping();
        if (!requestManagedControl("cancel")) { controller.interrupt(); }
        // Settle lane — Ctrl-C holds the queue exactly like Esc (see returnHeldWorkToComposer).
        returnHeldWorkToComposer();
        // An ordinary interrupt settles at once and says nothing more; only a turn still busy a
        // moment later names the way out.
        clearTimeout(busyCtrlCHintTimerRef.current);
        busyCtrlCHintTimerRef.current = setTimeout(() => {
          busyCtrlCHintTimerRef.current = undefined;
          if (controllerBusyRef.current && lastBusyCtrlCRef.current === now) {
            dispatch({ type: "system", text: "Still stopping. Ctrl+C again leaves." });
          }
        }, 300);
      } else {
        // flow-idle-exit-with-draft — Ctrl-C at a prompt holding a draft clears the LINE, the way every
        // shell and agent CLI does, and says how to get it back. It used to leave the draft, arm the
        // exit ("Ctrl+C again leaves"), and let the reflexive second press quit and drop it.
        // Clearing arms nothing (the guard forgets this press too), so exiting from a draft takes an
        // explicit Ctrl-C on the now-empty prompt, and the hint that comes with it.
        const draft = liveInput();
        if (draft.length > 0) {
          lastIdleCtrlCRef.current = 0;
          inputGuard.disarmCtrlCExit();
          // Undoable too: the Composer records the replaced draft, so ⌃⇧Z brings it back.
          clearComposerDraft();
          setMessageDraft(undefined);
          dispatch({ type: "system", text: "Cleared. Up brings it back." });
          return;
        }
        const now = Date.now();
        if (now - lastIdleCtrlCRef.current < IDLE_CTRL_C_EXIT_WINDOW_MS) {
          lastIdleCtrlCRef.current = 0;
          exitSession();
        } else {
          lastIdleCtrlCRef.current = now;
          dispatch({ type: "system", text: "Ctrl+C again leaves." });
        }
      }
      return;
    }
    // Esc — the universal "stop / undo" key. Busy: interrupt the turn (parity with Ctrl-C, the most felt
    // use). Idle with a draft: the second one clears the composer. Idle + empty: a quick double-Esc rewinds the last
    // submitted message back into the composer for editing (single Esc primes the rewind).
    if (key.escape) {
      idleEscClearRef.current?.run(); cancelIdleEscClear(); // two quick taps: the first one counts too
      if (state.status.busy || pendingTurnSubmitRef.current || controllerBusyRef.current) {
        lastEscRef.current = 0;
        const escAt = Date.now();
        const queuedAtEsc = new Set(turnQueue.snapshot().items.map((item) => item.id));
        busyEscAtRef.current = escAt;
        busyEscOnlyRef.current = isUnambiguousEscape(key);
        cancelBusyEsc();
        busyEscTimerRef.current = setTimeout(() => {
          busyEscTimerRef.current = undefined;
          // The Composer closed a menu / left vim INSERT with this Esc, or the turn settled on its
          // own inside the window (stopping it now would only fake an "interrupted" and pull the
          // queue back out from under the drain).
          if (composerClaimedEscSince(escAt) || (!busyRef.current && !controllerBusyRef.current && !pendingTurnSubmitRef.current)) {
            return;
          }
          // A helper that was stopped cannot go on, so with helpers at work the first Esc asks and the second one stops.
          if (team.holdsEsc(escAt)) return;
          pendingTurnSubmitRef.current = false;
          stopTurnAndFlushHeldWork(queuedAtEsc);
        }, COMPOSER_ALT_ENTER_MS);
        return;
      }
      // K2 — with vim mode on, idle Esc belongs to the composer (INSERT → NORMAL); never clear/rewind.
      if (!vimEnabled && pendingLogin.view !== undefined && liveInput().length === 0) { lastEscRef.current = 0; const escAt = Date.now(); idleEscClearTimerRef.current = setTimeout(() => { idleEscClearTimerRef.current = undefined; if (!composerClaimedEscSince(escAt)) pendingLogin.cancel(); }, COMPOSER_ALT_ENTER_MS); return; } if (vimEnabled) { // a waiting browser login: Esc stops it (deferred like the draft clear, so ⌥⏎ or a menu's Esc never does)
        lastEscRef.current = 0;
        return;
      }
      // The second tap of a double-tap STOP. The first tap interrupted the turn and may have flushed
      // queued follow-ups into the composer; this one must not destroy them. And an Esc the Composer
      // already used (it closed a menu and took back its lone `/`) must not prime the history rewind.
      if (Date.now() - lastBusyEscAtRef.current < ESC_STOP_DOUBLE_TAP_MS || composerClaimedEscSince(Date.now())) {
        lastEscRef.current = 0;
        return;
      }
      // T7 — the LIVE draft decides. Reading the painted copy here made Esc-straight-after-typing
      // fall through to the rewind branch below, which arms a double-Esc that pastes an old message
      // over text the user is still looking at — and mis-reads a half-typed `/command` as a plain
      // draft, so the very guard on the next line was evaluated against the wrong string.
      const draft = liveInput();
      // Further up in the chat it goes down, and a message that was begun stays. As the first of two it counts all the same.
      if (fullscreen && !fsTranscript.atEnd()) {
        const escAt = Date.now();
        idleEscClearTimerRef.current = setTimeout(() => { idleEscClearTimerRef.current = undefined; if (!composerClaimedEscSince(escAt)) fsTranscript.toLatest(); }, COMPOSER_ALT_ENTER_MS);
        if (draft.length > 0) return;
      }
      if (draft.length > 0) {
        // An open slash / argument / mention panel owns this Esc — it closes, the text stays — and the
        // Composer says so through `onEscapeConsumed`, which the deferred clear below checks. That claim
        // is the ONLY exemption. It used to be guessed from the text: every `/…` draft (and every
        // `@word` tail) counted as "menu likely open", so once the menu had closed, the next Esc did
        // nothing and a slash draft could only be cleared with ⌃U or Backspace (flow-slash-discovery).
        cancelIdleEscClear();
        const escAt = Date.now();
        const clear = (): boolean => {
          cancelIdleEscClear();
          // The Composer used this Esc (closed its panel): the draft stays.
          if (composerClaimedEscSince(escAt)) return false;
          if (!escAgain.clears()) return false; // the first one only says what the next one does
          // Undoable: the Composer records the replaced draft, so ⌃⇧Z brings it back.
          clearComposerDraft();
          setMessageDraft(undefined);
          lastEscRef.current = 0;
          return true;
        };
        idleEscClearRef.current = { at: escAt, escOnly: isUnambiguousEscape(key), run: clear };
        idleEscClearTimerRef.current = setTimeout(clear, COMPOSER_ALT_ENTER_MS);
        return;
      }
      const now = Date.now();
      const currentHistory = historyRef.current;
      if (now - lastEscRef.current < 600 && currentHistory.length > 0) {
        const rewound = currentHistory[currentHistory.length - 1] ?? "";
        restoreRecalledPastes(rewound);
        setInput(rewound);
        lastEscRef.current = 0;
      } else {
        lastEscRef.current = now;
      }
      return;
    }
    // Alt+R is the short way to the first line of the list under Down. Only while the message is empty, so that no text is lost.
    if (key.meta && (_input === "r" || _input === "R") && signInAgain !== undefined && liveInput().trim().length === 0) {
      openSignInAgain();
      return;
    }
    // An Enter with nothing written does what the row above the box says: at the start it opens the chat that was left in the middle of a
    // message, and in that chat it goes on. Two rows and two Enters, because people press Enter twice, and to go on costs money.
    const readFor = (since: number): boolean => performance.now() - since >= LAST_CHAT_READABLE_MS;
    if (key.return && !isSameEnter && !key.shift && !key.meta && !key.ctrl && !state.status.busy && liveInput().trim().length === 0) {
      if (cutOffChatRef.current !== undefined && readFor(lastChatSince.current)) {
        const id = cutOffChatRef.current;
        cutOffChatRef.current = undefined;
        setLastChat(undefined);
        resumeSessionInTui(id);
        return;
      }
      if (goesOnRef.current !== undefined && readFor(goesOnRef.current)) {
        goesOnRef.current = undefined;
        setLeftOpen(undefined);
        if (leftOpen !== undefined && isOpenElsewhere(leftOpen.chat.id, env ?? process.env)) return;
        if (controller.resumeInterrupted?.() !== true) submit("go on");
        return;
      }
    }
    // K1 — the palette / editor chords come from the ACTIVE keymap (rebindable via /keymap).
    const paletteBinding = resolvedKeymap.get("palette");
    if (paletteBinding !== undefined && bindingMatches(paletteBinding, _input, key)) {
      dispatch({ type: "showCommandPalette", show: true });
      return;
    }
    // I3 — edit the draft in $EDITOR (idle only — suspending the TUI mid-turn would hide live output).
    const editorBinding = resolvedKeymap.get("editor");
    if (editorBinding !== undefined && bindingMatches(editorBinding, _input, key)) {
      if (state.status.busy || pendingTurnSubmitRef.current || controllerBusyRef.current) {
        // Suspending the TUI mid-turn would hide live output — but say so instead of ignoring the key.
        dispatch({ type: "system", text: "the editor opens once this turn finishes — Esc stops the turn now." });
        return;
      }
      void editDraftInEditor();
      return;
    }
    // Kimi/Codex-style explicit immediate injection. Normal Enter while busy queues; Ctrl+S is the
    // unambiguous "steer now" action. With an empty composer it promotes the newest pinned queue item.
    if (key.ctrl && _input === "s" && state.status.busy && steerController !== undefined) {
      // OMEGA-QA-003 — EVERY path out of this handler now writes something to the transcript. It used
      // to dispatch only `if (ack.registered)`, so a Ctrl-S pressed while a shell or slash command
      // held the HUD (busy, but no model turn to steer) silently dropped the user's text while the
      // footer was promising `⌃S steer now`. The disposition is the shared policy the footer reads.
      const draft = liveInput();
      const queued = draft.trim().length === 0 ? turnQueue.popLast({ messagesOnly: true }) : undefined;
      const display = draft.trim().length > 0 ? draft : queued;
      if (display === undefined || display.trim().length === 0) {
        dispatch({ type: "system", text: formatSteerEmptyNotice() });
        return;
      }
      const payload = draft.trim().length > 0
        ? expandPastePlaceholders(draft, composerDraft.pastes()).text
        : display;
      if (draft.trim().length > 0 && keyQuestion.asks(draft, () => submitRef.current(`/steer ${draft}`))) return;
      const disposition = resolveSteerDisposition({
        busy: state.status.busy,
        modelTurnSteerable: steerController.canSteerNow?.() ?? true,
      });
      if (disposition === "steer") {
        const ack = steerController.steer(payload, display);
        if (ack.registered) {
          dispatch({ type: "system", text: ack.receipt });
          composerDraft.setPastes([]);
          queueMicrotask(composerDraft.clear);
          return;
        }
        // The controller declined after all (the turn settled between the read and the call). Fall
        // through to the queue path rather than exiting silently, which is the defect itself.
      }
      // Not steerable: keep the text as the next turn instead of dropping it, and say so.
      dispatch({ type: "localEcho", text: display });
      const added = turnQueue.add(payload, display, { echoOnDrain: false });
      dispatch({ type: "system", text: added.accepted
        ? formatSteerQueuedInsteadReceipt(liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel)
        : formatTuiTurnQueueAddRefusal(added) });
      composerDraft.setPastes([]);
      queueMicrotask(composerDraft.clear);
      return;
    }
    // Phase W — Shift+Tab cycles the permission posture (default→auto-edit→plan) in-place; the HUD tag updates
    // and a one-line confirmation lands in the transcript. (full-access is reachable only via `/mode full-access`.)
    if (key.tab && key.shift) {
      if (controller.hasStartupFailure?.()) {
        dispatch({ type: "system", text: offlineSlashRefusal("/mode") ?? "permission mode requires an active session." });
        return;
      }
      const next = controller.cyclePermissionMode?.();
      if (next !== undefined) {
        dispatch({ type: "system", text: levelChanged(next) });
      }
      return;
    }
    const sessionsBinding = resolvedKeymap.get("sessions");
    if (sessionsBinding !== undefined && bindingMatches(sessionsBinding, _input, key)) {
      openSessionPicker(); // SE2: quick-switch to a saved session
    }
  }, { isActive: !overlayActive });

  const formatLogoutStoreError = useCallback(
    (action: string, label: string, filePath: string, error: unknown): string => {
      const detail = error instanceof SyntaxError ? "not valid JSON" : (error instanceof Error ? error.message : String(error));
      return `Could not ${action} ${label} (${filePath}): ${detail}`;
    },
    []
  );

  const executeLogoutPlan = useCallback(
    (plan: {
      readonly dropGateway: boolean;
      readonly currentGateway: StoredGatewayAuth | undefined;
      readonly vendorsToRemove: readonly string[];
      readonly requestedAll: boolean; readonly homes: readonly string[];
    }): void => {
      void (async () => {
        const removedNotes: string[] = [];
        const removedVendors: string[] = [];
        const storeErrors: string[] = [];
        let gatewayRemoteWarning = false;
        const authPath = resolveGatewayAuthPath(env);

        const [
          { canChatOn, connectHomeDir, scrubConnectStoreBackup },
          { keyStores },
          { repairDefaultUserChatBackendOnLogout, repairProjectChatBackendOnLogout },
          { CONNECT_VENDORS, DEFAULT_MODELS },
          { scrubConnectBackups }
        ] = await Promise.all([
          import("../../connect/store.js"),
          import("../key-stores.js"),
          import("../config.js"),
          import("../../connect/backend.js"),
          import("../../user-data-migration.js")
        ]);
        // The keys are in the homes that the chat reads (key-homes.ts), the default backend is in the config of the base home.
        const stores = keyStores(plan.homes, env ?? process.env);
        const configHome = connectHomeDir(env);


        if (plan.dropGateway && plan.currentGateway !== undefined) {
          const revokedRemote = await loadGatewayClient()
            .then((gw) => gw.logoutGatewaySession({ gatewayUrl: plan.currentGateway!.gatewayUrl, accessToken: plan.currentGateway!.accessToken }))
            .catch(() => false);
          let removedGateway = false;
          try {
            removedGateway = removeGatewayCredentialOnly(env);
          } catch (error) {
            storeErrors.push(formatLogoutStoreError("update", "auth store", authPath, error));
          }
          try {
            scrubAuthKeyringBackup("future-agi", env);
          } catch (error) {
            storeErrors.push(formatLogoutStoreError("update", "auth store backup", `${authPath}.bak`, error));
          }
          if (removedGateway) {
            setGatewayAuth(undefined);
            setCreditsOverlay(undefined);
            setInsufficientCredits(undefined);
            repairDefaultUserChatBackendOnLogout(configHome, "gateway", undefined);
            if (workspaceRoot !== undefined) {
              repairProjectChatBackendOnLogout(workspaceRoot, "gateway");
            }
            removedNotes.push(`Future AGI AI Gateway (${plan.currentGateway.user.email})`);
            removedVendors.push("gateway", "future-agi");
            if (!revokedRemote) {
              gatewayRemoteWarning = true;
            }
          }
        }

        // Remove stored provider API key / OAuth credentials from connect.json, providers.json, and auth.json
        // and clear any stale user/project default backend pointing at a removed provider.
        const shouldInspectProviderStores = plan.requestedAll || plan.vendorsToRemove.length > 0;
        for (const { connectStore, providerStore } of shouldInspectProviderStores ? stores : []) {
          let loadedCredentials: Record<string, unknown> | undefined;
          try {
            const loaded = await connectStore.load();
            loadedCredentials = loaded.credentials as Record<string, unknown>;
          } catch (error) {
            storeErrors.push(formatLogoutStoreError("read", "connect store", connectStore.file, error));
          }

          let allNativeAccounts: Awaited<ReturnType<typeof providerStore.list>>["accounts"] | undefined;
          try {
            allNativeAccounts = (await providerStore.list()).accounts.filter(
              (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
            );
          } catch (error) {
            storeErrors.push(formatLogoutStoreError("read", "providers store", providerStore.file, error));
          }

          let authKeyring: MultiProviderKeyring | undefined;
          try {
            authKeyring = loadAuthKeyringStrict(env);
          } catch (error) {
            storeErrors.push(formatLogoutStoreError("read", "auth store", authPath, error));
          }

          for (const vendorKey of plan.vendorsToRemove) {
            let removedAny = false;
            const lowerVendor = vendorKey.toLowerCase();
            if (loadedCredentials !== undefined && Object.hasOwn(loadedCredentials, lowerVendor)) {
              try {
                await connectStore.clearCredential(lowerVendor as Parameters<typeof connectStore.clearCredential>[0]);
                removedAny = true;
              } catch (error) {
                storeErrors.push(formatLogoutStoreError("update", "connect store", connectStore.file, error));
              }
            }
            if (allNativeAccounts !== undefined) {
              const matchingAccounts = allNativeAccounts.filter((a) => a.providerId.toLowerCase() === lowerVendor);
              for (const acct of matchingAccounts) {
                try {
                  if (await providerStore.removeAccount(acct.id)) {
                    removedAny = true;
                  }
                } catch (error) {
                  storeErrors.push(formatLogoutStoreError("update", "providers store", providerStore.file, error));
                }
              }
            }
            const authId = normalizeProviderId(lowerVendor);
            if (authId !== undefined && authId !== "future-agi" && authKeyring !== undefined && authKeyring.providers[authId] !== undefined) {
              try {
                if (removeProviderCredential(authId, env).removed) {
                  removedAny = true;
                }
              } catch (error) {
                storeErrors.push(formatLogoutStoreError("update", "auth store", authPath, error));
              }
            }
            if (!plan.requestedAll) {
              try {
                await scrubConnectStoreBackup(connectStore.file, lowerVendor as Parameters<typeof scrubConnectStoreBackup>[1]);
              } catch (error) {
                storeErrors.push(formatLogoutStoreError("update", "connect store backup", `${connectStore.file}.bak`, error));
              }
              try {
                await providerStore.scrubBackupForProvider(lowerVendor);
              } catch (error) {
                storeErrors.push(formatLogoutStoreError("update", "providers store backup", `${providerStore.file}.bak`, error));
              }
              if (authId !== undefined && authId !== "future-agi") {
                try {
                  scrubAuthKeyringBackup(authId, env);
                } catch (error) {
                  storeErrors.push(formatLogoutStoreError("update", "auth store backup", `${authPath}.bak`, error));
                }
              }
              if (scrubConnectBackups(connectStore.dir, lowerVendor) > 0 && !removedAny) {
                removedNotes.push(`${vendorKey} upgrade backup`);
                removedVendors.push(lowerVendor);
              }
            }
            if (removedAny) {
              const remaining = await connectStore.load().catch(() => ({
                version: 1 as const,
                credentials: {} as Record<string, { authMode: string }>
              }));
              let fallbackVendor = CONNECT_VENDORS.find(
                (v) => v !== lowerVendor && canChatOn(v, remaining.credentials[v], env ?? process.env)
              );
              if (fallbackVendor === undefined) {
                const remainingProviderAccounts = (await providerStore.list().catch(() => ({ accounts: [] }))).accounts.filter(
                  (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
                );
                for (const candidate of CONNECT_VENDORS) {
                  if (candidate === lowerVendor) continue;
                  if (remainingProviderAccounts.some((a) => a.providerId.toLowerCase() === candidate && canChatOn(candidate, { authMode: a.authMethod }, env ?? process.env))) {
                    fallbackVendor = candidate;
                    break;
                  }
                  const cAuthId = normalizeProviderId(candidate);
                  const cKey = cAuthId !== undefined ? getProviderCredential(cAuthId, env) : undefined;
                  if (cKey !== undefined && canChatOn(candidate, { authMode: cKey.authMethod }, env ?? process.env)) {
                    fallbackVendor = candidate;
                    break;
                  }
                }
              }
              const keyLeft = connectStore.dir !== configHome && keyHomeOf(lowerVendor, chatKeyHomes) === configHome; /* the base home still has a key for its default */ if (!keyLeft) repairDefaultUserChatBackendOnLogout(
                configHome,
                lowerVendor,
                fallbackVendor !== undefined && chatKeyHomes.own === configHome /* a key of only one profile is no default for all */ ? { backend: fallbackVendor, model: DEFAULT_MODELS[fallbackVendor] } : undefined
              );
              if (!keyLeft && workspaceRoot !== undefined) {
                repairProjectChatBackendOnLogout(workspaceRoot, lowerVendor);
              }
              if (!removedVendors.includes(lowerVendor)) removedNotes.push(`${vendorKey} credential`);
              removedVendors.push(lowerVendor);
            }
          }

          if (plan.requestedAll) {
            try {
              await scrubConnectStoreBackup(connectStore.file, "all");
            } catch (error) {
              storeErrors.push(formatLogoutStoreError("update", "connect store backup", `${connectStore.file}.bak`, error));
            }
            try {
              await providerStore.scrubBackupForProvider("all");
            } catch (error) {
              storeErrors.push(formatLogoutStoreError("update", "providers store backup", `${providerStore.file}.bak`, error));
            }
            try {
              scrubAuthKeyringBackup("all", env);
            } catch (error) {
              storeErrors.push(formatLogoutStoreError("update", "auth store backup", `${authPath}.bak`, error));
            }
            if (scrubConnectBackups(connectStore.dir) > 0 && removedNotes.length === 0) {
              removedNotes.push("upgrade backup credentials");
            }
          }
        }

        const yes = (plan.requestedAll ? [undefined] : plan.vendorsToRemove).map((vendor) => takeBackEnvKeys(env ?? process.env, vendor));
        storeErrors.push(...yes.flatMap(({ error }) => error ?? []));
        const yesSuffix = yes.flatMap(({ line }) => line ?? []).map((line) => ` ${line}`).join("");
        if (removedNotes.length === 0 && storeErrors.length === 0) {
          dispatch({
            type: "system",
            text: "Not logged in to any stored provider or Future AGI AI Gateway. Use /login to sign in."
          });
          return;
        }
        const invalidation = removedNotes.length > 0
          ? await controller
              .invalidateCredentials?.(plan.requestedAll ? ["all", ...removedVendors] : removedVendors)
              .catch(() => undefined)
          : undefined;
        const sessionSuffix = invalidation?.note !== undefined ? ` ${invalidation.note}` : "";
        const remoteWarningSuffix = gatewayRemoteWarning
          ? " Warning: local gateway credential removed, but remote session revocation failed; the session may still be active on the server."
          : "";
        if (storeErrors.length > 0) {
          const header = removedNotes.length > 0
            ? `⚠ Partial sign-out — removed ${removedNotes.join(" and ")} from disk, but some credential stores could not be read or updated.${withKeyHome("deleted", plan.homes, removedVendors)}${yesSuffix}${sessionSuffix}${remoteWarningSuffix}`
            : "⚠ Sign-out could not complete — some credential stores could not be read or updated.";
          dispatch({
            type: "system",
            text: `${header}\n${storeErrors.join("\n")}`
          });
          return;
        }
        dispatch({
          type: "system",
          text: `✓ Signed out — removed ${removedNotes.join(" and ")} from disk.${withKeyHome("deleted", plan.homes, removedVendors)}${yesSuffix}${sessionSuffix}${remoteWarningSuffix}`
        });
      })();
    },
    [controller, env, formatLogoutStoreError, workspaceRoot]
  );

  // W2-05 — `k` acts on the SELECTED row ONLY (never falls through to the global interrupt):
  // scheduled → cancel it; background task → cancel THAT task (R23); a governed shell child →
  // kill THAT process tree (SIGTERM→SIGKILL, receipted); mcp/society rows explain their real control.
  const killSelectedProcess = (proc: RunningProcess | undefined): void => {
    if (proc === undefined) { return; }
    if (proc.kind === "scheduled" && controller.cancelScheduledTask !== undefined) {
      sayWhatFailed((text) => dispatch({ type: "system", text }), () => { controller.cancelScheduledTask?.(proc.id);
      dispatch({ type: "system", text: `cancelled scheduled ${proc.id}.` }); });
    } else if (proc.kind === "background-task" && controller.cancelBackgroundTask !== undefined) {
      controller.cancelBackgroundTask(proc.id);
      dispatch({ type: "system", text: `cancelled background task ${proc.id}.` });
    } else if (proc.kind === "shell" && controller.killProcess !== undefined) {
      void liveActivity.handle.track("stopping a process", controller.killProcess(proc.id))
        .then((res) => {
          dispatch({ type: "system", text: safeTuiText(res.note) });
          if (res.ok) tally.stays(safeTuiText(res.note));
          void refreshProcessesAsync();
        })
        .catch(() => {
          dispatch({ type: "system", text: safeTuiError("TUI-PROCESS-001", "Process cancellation") });
        });
    } else if (proc.kind === "mcp") {
      dispatch({ type: "system", text: `MCP servers aren't killed here — /mcp disable ${proc.label} unloads its tools.` });
    } else if (proc.kind === "society") {
      dispatch({ type: "system", text: "the society runs inside the active turn — esc interrupts it." });
    }
    void refreshProcessesAsync();
  };
  // f0000 — `k` acts on the row the user PICKED, by id. The row must still be on screen AND still be in
  // the live list: one that finished (or turned into a different row) since stops nothing and says so.
  const cancelProcessRow = (id: string | undefined): void => {
    if (processesRef.current.length === 0) { return; }
    if (id === undefined) {
      dispatch({ type: "system", text: "no row selected — ↑/↓ picks one; nothing was stopped." });
      return;
    }
    const onScreen = processesRef.current.find((p) => p.id === id);
    if (onScreen === undefined) {
      dispatch({ type: "system", text: "that row is no longer listed — it finished or changed; nothing was stopped." });
      return;
    }
    if (controller.listProcessesAsync !== undefined) {
      void refreshProcessesAsync().then((rows) => {
        const live = rows.find((p) => p.id === id);
        if (live === undefined) {
          dispatch({ type: "system", text: "that row is no longer listed — it finished or changed; nothing was stopped." });
          return;
        }
        killSelectedProcess(live);
      }).catch(() => dispatch({ type: "system", text: safeTuiError("TUI-PROCESS-001", "Process cancellation") }));
      return;
    }
    killSelectedProcess(onScreen);
  };

  // Process-manager overlay (Phase U) input: Esc/Ctrl-C close; bare `k`/`c` cancel the SELECTED row
  // (W2-05). The keys are owned by the mounted ProcessPanel (`processPanelKeyAction`), so they follow
  // what is actually on screen.
  const handleProcessPanelKey = (action: Exclude<ProcessPanelKeyAction, { readonly kind: "noop" }>): void => {
    if (action.kind === "close") {
      setProcessPanelOpen(false);
    } else if (action.kind === "followSelected") {
      const selected = processesRef.current.find((p) => p.id === processSelIdRef.current);
      if (selected?.kind !== "background-task") {
        dispatch({ type: "system", text: "only background tasks have live output to follow." });
        return;
      }
      setProcessPanelOpen(false);
      controller.dispatchSlash?.(`/task ${selected.id} --follow`);
    } else if (action.kind === "move") {
      const rows = processesRef.current;
      if (rows.length === 0) { return; }
      const at = rows.findIndex((p) => p.id === processSelIdRef.current);
      // From a vanished (or no) selection, ↓ lands on the first row and ↑ on the last — on screen before any `k`.
      const next = at === -1
        ? (action.delta > 0 ? 0 : rows.length - 1)
        : Math.min(rows.length - 1, Math.max(0, at + action.delta));
      selectProcessRow(rows[next]?.id);
    } else {
      cancelProcessRow(processSelIdRef.current);
    }
  };

  /** Text that comes in one piece while a question stands there was pasted, or could have been. */
  const noteStray = (chunk: string): void => { if (chunk.length >= SHORTEST_PASTE) notePasted(chunk, liveInput().length === 0); };
  const captureOverlayDraft = useCallback((chunk: string): void => { noteStray(chunk); composerDraft.capture(chunk); }, [composerDraft]);
  const addStray = (chunk: string): void => { noteStray(chunk); setInput((draft) => draft + chunk); };
  /** A paste into a screen that stands in the place of the box: as in the box, behind what is written there. */
  const pasteIntoDraft = (text: string): void => {
    const draft = liveInput();
    const { text: landed, paste } = pasteInsert(text, draft, namesCommand);
    notePasted(text, draft.length === 0);
    composerDraft.capture(landed);
    if (paste !== undefined) addPaste(paste);
  };
  const takeForMessage = (text: string, isPaste: boolean): void => { if (isPaste) pasteIntoDraft(text); else captureOverlayDraft(text); };
  const latestKeep = useRef(pasteIntoDraft);
  latestKeep.current = pasteIntoDraft;
  /** Stands at the same place in each screen of the chat below, so that React keeps the window when one follows the other. */
  const keepPaste = useCallback((text: string) => latestKeep.current(text), []);
  const goOnAfterAccessEnded = (question: TuiAccessQuestion, choice: AccessChoice): void => {
    if (choice.kind === "not-now") {
      controller.dismissAccessQuestion?.();
      queueMicrotask(() => { if (liveInput().length > 0) holdRefused(); });
    } else if (choice.kind === "again") {
      controller.repeatAfterAccessQuestion?.();
    } else if (choice.kind === "go-on") {
      if (choice.always) controller.agreeToOther?.(choice.vendor);
      setAccessTried(true);
      if (choice.insteadOfDefault === true) switchModelFromPicker(choice.vendor, choice.model, undefined, false);
      else switchModelFromPicker(choice.vendor, undefined, undefined, choice.forNow !== true);
    } else {
      setApiKeyPick({ vendor: question.vendor, source: "login" });
      setAuthPicked(choice.account ? vendorToOAuthMethod(question.vendor as ConnectVendor, env) : "apikey");
      setAuthOverlayOpen(true);
    }
  };
  const submitWizardCommand = (line: string): void => {
    if (liveSlashAnswer() !== undefined) return;
    composerDraft.stageCommand(line);
    submit(line);
  };

  /** "Forget it" in the list of `/memory`: this one fact goes at once, and one line says how it comes back. */
  const forgetWhole = (fact: string): void => {
    pendingForgetQueryRef.current = null;
    void (controller.forgetUserFact?.(fact, true) ?? Promise.resolve([])).then((gone) => dispatch({
      type: "system",
      text: gone.length === 0 ? `Nothing was forgotten, Omega did not find this: ${fact}\n/memory shows what it remembers.` : [
        `✓ Forgotten: ${fact}${/[.!?…。]$/u.test(fact) ? "" : "."} /forget undo brings it back.`,
        ...(gone.every(({ verified }) => verified) ? [] : ["These words may still stand somewhere else in what Omega remembers: /memory shows it."]),
        ...new Set(gone.flatMap(({ files }) => files ?? [])),
      ].join("\n"),
    }), (error: unknown) => dispatch({ type: "system", text: `Not forgotten: ${fact}\n${memoryFileProblem(error)?.text ?? (error instanceof Error && error.message === NOTHING_ERASED ? NOTHING_ERASED : "Omega could not read its memory.")}` }));
  };

  const submitSlashAnswer = (id: number, text: string): void => {
    // An empty answer selects the wizard's default. Pass the raw text, addressed to the editor
    // that submitted it: late submissions cannot answer a successor or turn into chat messages.
    if (tuiSlashQuestionOf(controller)?.answer(text, id) === true) {
      fsTranscript.toLatest();
      dispatch({ type: "localEcho", text: text.trim() || "(default)" });
    }
  };

  /** Put a line that was not sent back into the message box, after what is there, with the pastes in it. */
  const keepUnsent = (line: HeldLine): void => {
    const draft = liveInput();
    const kept = renumberPastes(line.text, line.pastes, draft);
    setInput(draft.length > 0 ? `${draft}\n${kept.text}` : kept.text);
    for (const paste of kept.pastes) addPaste(paste);
  };
  const isCommandName = (name: string): boolean => [...commandNames, ...(unlistedCommandTokens ?? [])].includes(name) || answersCommand(name); const submit = (text: string, given: ComposerSubmitOptions = {}): void => {
    // The channel listener updates synchronously; an old composer callback can outlive its paint.
    if (liveSlashAnswer() !== undefined) return;
    // An answer to a question of `/provider add` goes to no model, and a key there may be any service's: it says so itself (model-registry-slash.ts).
    const answersQuestion = modelRegistrySlash.pending() && !text.trimStart().startsWith("/");
    if (!answersQuestion && (given.asMessage === true || isAskedAbout(text)) && keyQuestion.asks(text, () => submitRef.current(text, given))) return;
    tally.typed(); // also a command that is not echoed gets its answer
    sentCountRef.current += 1;
    // Restore the held part before any command (including synchronous /paste and exit) runs.
    const submittedDraft = composerDraft.take(text);
    const sanitizedDraft = sanitizeUserMessageText(submittedDraft);
    const line = sanitizedDraft.text.trim(); const options = given.asMessage !== true && (beginsWithFile(line, isCommandName) || (unlistedCommandTokens !== undefined && beginsWithTopFile(line, isCommandName))) ? { ...given, asMessage: true } : given; // a file dragged in first is no command
    draftStore.clear(draftSessionIdRef.current);
    if (sanitizedDraft.changed) {
      const notice = formatUserMessageSanitizationNotice(sanitizedDraft);
      if (notice !== undefined) dispatch({ type: "system", text: notice });
    }
    if (messageDraft === undefined) {
      unknownSlashRestoreConsumedRef.current = false;
    }
    setMessageDraft(undefined);
    if (options.asMessage !== true && /^[/!]/u.test(line)) refusedMessage.commandSent();
    fsTranscript.toLatest(); // a new turn jumps the full-screen transcript back to the bottom (newest)
    if (line === "/attach" || line.startsWith("/attach ")) {
      dispatch({ type: "localEcho", text: line });
      const setAttachments = controller.setManagedAttachments;
      if (setAttachments === undefined) {
        dispatch({ type: "system", text: "managed attachments are unavailable in this session." });
        return;
      }
      const current = state.status.managed?.pendingAttachments ?? [];
      const [verb, ...ids] = line.split(/\s+/).slice(1);
      if (verb === undefined) {
        dispatch({ type: "system", text: current.length === 0 ? "no managed attachments staged." : `managed attachments staged: ${current.map((item) => item.itemId).join(" · ")}` });
        return;
      }
      const remove = new Set(ids);
      const next = verb === "clear"
        ? []
        : verb === "remove"
          ? current.filter((item) => !remove.has(item.itemId))
          : [...current, ...line.split(/\s+/).slice(1).map((itemId) => ({ itemId }))];
      const applied = setAttachments(next);
      dispatch({ type: "system", text: applied.length === 0 ? "managed attachments cleared." : `managed attachments staged: ${applied.map((item) => item.itemId).join(" · ")}` });
      return;
    }
    if ((line === "/pause" || line === "/resume") && controller.controlManagedTask !== undefined) {
      dispatch({ type: "localEcho", text: line });
      requestManagedControl(line === "/pause" ? "pause" : "resume");
      return;
    }
    // W2-06 — a probed `/mcp add` left a "bridge now? [Y/n/select]" offer: consume ONLY its answers
    // (Enter/y = bridge live via the existing reconnect, n = keep for the next start, select = list
    // the probed tools first); any other input dismisses the offer and routes normally below.
    if (modelRegistrySlash.answer(line)) return; if (pendingMcpBridgeRef.current !== undefined) {
      const offer = pendingMcpBridgeRef.current;
      const answer = mcpBridgeOfferAnswer(line);
      if (answer === "bridge") {
        pendingMcpBridgeRef.current = undefined;
        dispatch({ type: "localEcho", text: line.length === 0 ? "y" : line });
        if (controller.reconnectMcp === undefined) {
          dispatch({ type: "system", text: `bridging isn't available yet (still starting up) — /mcp reconnect ${offer.name} once ready.` });
          return;
        }
        dispatch({ type: "system", text: `bridging "${offer.name}"…` });
        void liveActivity.handle.track(`connecting MCP ${safeTuiText(offer.name)}`, controller.reconnectMcp(offer.name))
          .then((res) => { dispatch({ type: "system", text: safeTuiText(res.note) }); })
          .catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-MCP-002", "MCP bridge") }); });
        return;
      }
      if (answer === "skip") {
        pendingMcpBridgeRef.current = undefined;
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: `kept unbridged — "${offer.name}" loads at the next start, or /mcp reconnect ${offer.name} bridges it anytime.` });
        return;
      }
      if (answer === "select") {
        // The offer stays pending: the list re-asks with [Y/n] (per-tool toggles are a later packet).
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: formatMcpBridgeOfferToolList(offer) });
        return;
      }
      pendingMcpBridgeRef.current = undefined;
      dispatch({ type: "system", text: `(bridge offer dismissed — /mcp reconnect ${offer.name} bridges "${offer.name}" later)` });
    }
    if (line.length === 0) { return; }
    // The first words anybody tries. Alone in the box they do what `/exit` and `/` do; beside other words they are a message.
    if (options.asMessage !== true && /^(?:exit|quit|help)$/iu.test(line)) { if (/^help$/iu.test(line)) setInput("/"); else submit("/exit"); return; }
    // Who asks for another model in words gets the list. Esc there brings the words back, and sent once more they are a message.
    const isWish = options.asMessage !== true && !state.status.busy && wantsAnotherModel(line) && modelWordsBack.current !== line;
    modelWordsBack.current = undefined;
    if (isWish) { setInput(""); submit("/model"); modelWish.current = line; return; }
    const reachesModel = options.asMessage === true || !/^[/!]/u.test(line);
    const ruleRefusal = reachesModel ? controller.modelRuleRefusal?.() : undefined;
    if (ruleRefusal !== undefined) {
      const before = refusedMessage.take();
      const refused = { text: submittedDraft, pastes: pastesIn(submittedDraft, composerDraft.pastes()) };
      rememberInputLine(line);
      setInput("");
      if (before !== undefined) keepUnsent(before);
      keepUnsent(refused);
      holdRefused();
      dispatch({ type: "system", text: safeTuiText(ruleRefusal) });
      return;
    }
    if (reachesModel) refusedMessage.sent();
    // W1-13 — swap the composer's atomic paste tokens back to their real payloads: what RUNS and
    // what the durable history REMEMBERS is the full paste (so the token's "sent in full" is true and
    // recall works across sessions); the transcript echo and this session's ↑ keep the short token so
    // a 300-line paste never floods the scrollback or the composer. Ledger lifetime = the draft's:
    // submit empties the composer, so the entries are done whether or not their tokens survived
    // editing (a line remembered in token form keeps its own copy for recall).
    const pasted = [...pastedRef.current, ...composerDraft.pastes().map(({ payload }) => payload)]; pastedRef.current = [];
    const full = rememberInputLine(line);
    const routed = line.startsWith("/") ? full.trim() : line; // a command reads its arguments, not a paste token
    composerDraft.retainCurrentPastes();
    const pastedStart = pastedStartRef.current; pastedStartRef.current = undefined;
    if (pastedStart !== undefined && pastedStart !== "" && full.trimStart().startsWith(pastedStart)) controller.beginsWithPaste?.(full);
    const again = pastedEarlierRef.current.filter((one) => isStillIn(full, one)); pastedEarlierRef.current = [...pastedEarlierRef.current, ...pasted].slice(-200);
    if (pasted.length + again.length > 0) controller.holdsPasted?.(full, [...pasted, ...again]);
    // A model turn for `text` (echo) carrying `payload`. Enter while busy always queues. Immediate
    // course correction is explicit via Ctrl+S or `/steer`, so a side question can never silently
    // replace the active objective.
    const queueMessage = (echo: string, payload: string, options?: TuiTurnQueueAddOptions): void => {
      const queued = turnQueue.add(payload, echo, options);
      if (!queued.accepted) dispatch({ type: "system", text: formatTuiTurnQueueAddRefusal(queued) });
    };
    const sendAsMessage = (echo: string, payload: string): void => {
      // The ref knows about a busy period before it is painted: the start of the session, or a turn that
      // began just now.
      if (state.status.busy || controllerBusyRef.current) { queueMessage(echo, payload); return; }
      // Paint the composer as busy in the same batch as the local echo. Otherwise the deferred
      // submit briefly renders the idle prompt, and PTY drivers that wait for that prompt can send
      // the next command while this turn is only queued on the event loop.
      const submitSeq = ++pendingTurnSubmitSeqRef.current;
      pendingTurnSubmitRef.current = true;
      setPendingTurnSubmit(true);
      dispatch({ type: "localEcho", text: echo });
      // Ink holds a trailing ESC for one turn of the event loop so it can join an Alt chord. A
      // synchronous provider submit can keep that flush from running, causing the next letter to
      // arrive as Alt+letter and disappear. Let Ink flush its pending escape before starting work;
      // the pending ref keeps Esc in this submit-to-busy window an interrupt rather than an idle edit.
      deferControllerSubmitUntilInkFlush(() => {
        try {
          if (controllerBusyRef.current) queueMessage(echo, payload, { echoOnDrain: false }); else controller.submit(payload); // a second submit would stop the first turn
          if (state.status.keylessFallback === true && controller.signInRefusal === undefined) askForModel(); // the message is kept, and sent once a model is connected and chosen
        } catch (error) {
          dispatch({ type: "system", text: safeTuiError("TUI-TURN-001", "Starting the turn", error) });
        } finally {
          // The optimistic busy paint must never outlive the submit call. A started turn has already
          // reported busy (onStatus cleared this); a refused or held submit ("Not sent — no working
          // backend", "still starting up", managed daemon unavailable) reports only a message, and
          // a chained controller reports busy one microtask later. Either way, end it here.
          queueMicrotask(() => {
            if (pendingTurnSubmitSeqRef.current === submitSeq && pendingTurnSubmitRef.current) {
              pendingTurnSubmitRef.current = false;
              setPendingTurnSubmit(false);
            }
          });
        }
      });
    };
    // F2 — the user accepted "send this as a message" on a line the registry did not know: it is a
    // sentence, so it bypasses every slash route below.
    if (options.asMessage === true) {
      sendAsMessage(line, full);
      return;
    }
    // `!cmd` quick-shell (Gemini CLI / Claude Code parity): run through the governed sandbox.
    if (line.startsWith("!") && line.length > 1) {
      const cmd = full.slice(1).trim();
      dispatch({ type: "localEcho", text: line });
      if (controller.runShell !== undefined) {
        controller.runShell(cmd);
      } else {
        dispatch({ type: "system", text: "shell unavailable (still starting up)" });
      }
      return;
    }
    // W2-03 — TUI-native `/copy [n]` + `/raw`, intercepted BEFORE the router: the backend `/copy`
    // emits its OSC-52 through the transcript io (sanitized dead in the TUI); this path writes the
    // REAL terminal + an OS clipboard bridge, numbers entries the way the Ctrl-T pager does, and
    // copies the exact raw source from the durable record.
    // flow-mz-context-pin — bare `/paste` does what its summary says: the clipboard goes into the NEXT
    // PROMPT, to edit and send. The backend twin can only print, so it dumped the clipboard into the
    // transcript (and the session record) and left the composer empty. `/paste --json` keeps the
    // backend receipt.
    if (line.trim() === "/paste") {
      dispatch({ type: "localEcho", text: line });
      pasteClipboardIntoPrompt();
      return;
    }
    if (/^\/links(?:\s|$)/u.test(line)) {
      dispatch({ type: "localEcho", text: line });
      const reply = [...state.messages].reverse().find((message) => message.role === "assistant");
      const links = answerLinks(reply?.text ?? "", workspaceRoot, controller.answerLinkWorkspaces?.() ?? [], undefined, env ?? process.env);
      const copy = /^\/links copy (\d+)$/u.exec(line);
      const open = /^\/links open (\d+)$/u.exec(line);
      if (copy || open) {
        const target = links[Number((copy ?? open)![1]) - 1];
        if (!target) dispatch({ type: "system", text: "No such link. Use /links to list targets." });
        else if (copy) {
          const delivery = deliverCopy(target.label);
          const result = delivery === "clipboard" ? "Copied" : delivery === "osc52" ? "Sent to terminal clipboard" : "Copy manually";
          dispatch({ type: "system", text: `${result}: ${target.label}` });
        } else {
          void openAnswerLink(target, { env: env ?? process.env, suspendTerminal: runTerminalEditor })
            .then((result) => {
              dispatch({ type: "system", text: result.ok ? `Opened: ${target.label}` : `Couldn't open ${target.label}: ${safeTuiText(result.reason)}` });
            });
        }
      } else if (line !== "/links" || !links.length) {
        dispatch({ type: "system", text: links.length ? "Use /links, /links open N, or /links copy N." : "No web links or workspace files in the last answer." });
      } else {
        dispatch({ type: "message", message: { id: `links-${state.messages.length}`, role: "system",
          text: links.map(({ label }, i) => `${i + 1}. ${label}`).join("\n"), answerLinks: links } });
      }
      return;
    }
    const pagerCommand = parsePagerCommand(line);
    if (pagerCommand !== undefined) {
      dispatch({ type: "localEcho", text: line });
      if (pagerCommand.kind === "raw") {
        if (pagerCommand.mode === "status") {
          dispatch({ type: "system", text: pagerCommand.json === true ? rawModeJson(rawMode, false) : rawModeStatusLine(rawMode) });
          return;
        }
        const next = pagerCommand.mode === "toggle" ? !rawMode : pagerCommand.mode === "on";
        setRawSourceMode(next);
        dispatch({ type: "system", text: pagerCommand.json === true ? rawModeJson(next, next !== rawMode) : rawModeReceipt(next) });
        return;
      }
      if (pagerCommand.kind === "raw-invalid") {
        dispatch({ type: "system", text: safeTuiText(`/raw doesn't understand "${pagerCommand.args.slice(0, 40)}" — usage: /raw [on|off|status] [--json]. Nothing was changed.`) });
        return;
      }
      if (pagerCommand.kind === "copy-invalid") {
        dispatch({ type: "system", text: safeTuiText(`usage: /copy [n] [--json] — n is a transcript entry number (Ctrl-T shows them); bare /copy takes the latest reply; /copy code [n] copies one code block of it. got: ${pagerCommand.args.slice(0, 40)}`) });
        return;
      }
      if (pagerCommand.kind === "copy-code") {
        const codeOrdinal = pagerCommand.ordinal;
        const codeJson = pagerCommand.json === true;
        void resolveTranscriptSource().then((src) => {
          const target = resolveCodeBlockCopyTarget(src.entries, codeOrdinal);
          if (target.kind !== "copy") {
            const text = codeJson
              ? codeBlockReceiptJson(target, undefined, codeOrdinal)
              : target.kind === "choose" ? codeBlockChoiceText(target.blocks, safeTuiText) : target.reason;
            dispatch({ type: "system", text: safeTuiText(text) });
            return;
          }
          const delivery = deliverCopy(target.block.code);
          dispatch({ type: "system", text: codeJson
            ? codeBlockReceiptJson(target, delivery, codeOrdinal)
            : safeTuiText(codeBlockReceiptLine(target.block, target.total, delivery)) });
        });
        return;
      }
      const ordinal = pagerCommand.ordinal;
      const json = pagerCommand.json === true;
      void resolveTranscriptSource().then((src) => {
        const target = resolveCopyTarget(src.entries, ordinal);
        if (!target.ok) {
          dispatch({ type: "system", text: json ? copyReceiptJson(target, undefined, ordinal) : safeTuiText(target.reason) });
          return;
        }
        const delivery = deliverCopy(target.entry.rawText);
        dispatch({ type: "system", text: json ? copyReceiptJson(target, delivery, ordinal) : copyReceiptLine(target.entry, delivery) });
      });
      return;
    }
    // A remote controller is the sole backend truth source. Presentation-only commands stay in this
    // App; every backend/stateful slash is delegated before local handlers can inspect local state.
    if (remoteIdentity !== undefined && shouldDispatchSlashToRemoteController(line)) {
      dispatch({ type: "localEcho", text: line });
      // This shortcut runs BEFORE the local router, so the session-mutation rule is applied here too:
      // a remote `/new`, `/rewind`, `/delete confirm`, `/compact` or `/fork` never runs under live work.
      // (The settle-time transcript reload stays local-only: the server owns a remote session's record.)
      const mutation = sessionMutationCommandOf(line);
      if (mutation !== undefined && refuseSessionMutationWhileBusy(mutation)) { return; }
      runBackendSlash(full);
      return;
    }
    // W2-02 — `/steer <text>` (steer the active turn) + `/steer <role>: …` / `/talk <role>: …`
    // (steer that society member), intercepted BEFORE the router so the steer folds into the RUNNING
    // turn at its next tool boundary rather than queuing a fresh turn. A bare `/talk <role>` (no
    // colon) is NOT a steer — it falls through to the addressee handler below. Idle ⇒ nothing to
    // steer, so it is sent as a normal message.
    const steerCmd = parseSteerCommand(routed);
    if (steerCmd !== undefined) {
      dispatch({ type: "localEcho", text: line });
      const ack = steerController !== undefined
        ? (steerCmd.target.kind === "society"
            ? steerController.steerMember(steerCmd.target.role, steerCmd.text, steerCmd.text)
            : steerController.steer(steerCmd.text, steerCmd.text))
        : undefined;
      if (ack?.registered === true) {
        dispatch({ type: "system", text: ack.receipt });
        return;
      }
      // OMEGA-QA-003 — `/steer` is the keyboard-independent path to the same policy, so it must reach
      // the same three outcomes. Not registered + busy means work is running that cannot absorb a
      // steer: queue it (submitting here would start a SECOND turn beside that work). Not registered
      // + idle is an ordinary message, which is what the idle notice has always said.
      if (resolveSteerDisposition({ busy: state.status.busy, modelTurnSteerable: false }) === "queue") {
        const queued = turnQueue.add(steerCmd.text, steerCmd.text, { echoOnDrain: false });
        dispatch({ type: "system", text: queued.accepted
          ? formatSteerQueuedInsteadReceipt(liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel)
          : formatTuiTurnQueueAddRefusal(queued) });
        return;
      }
      dispatch({ type: "system", text: formatSteerIdleNotice() });
      controller.submit(steerCmd.text);
      return;
    }
    // TUI-native slash commands drive React state directly; backend slash commands go through the real
    // registry bridge; everything else is a task for the model. Routing is a pure tested function.
    routeChatSubmit(routed, {
      help: () => { dispatch({ type: "localEcho", text: line }); dispatch({ type: "system", text: renderTuiHelp(commandEntries) }); },
      trust: (reset) => { dispatch({ type: "localEcho", text: line }); runTrustCommand(reset); },
      modelPicker: (query) => {
        if (isModelListRefreshQuery(query)) { dispatch({ type: "localEcho", text: line }); void runModelListRefresh(dispatch, () => controller.refreshModelOptions?.()); return; } // `/model refresh`, `/models refresh`
        const autoArg = parseAutoModelArgument(query);
        if (autoArg !== undefined) {
          dispatch({ type: "localEcho", text: line });
          if (controller.setAutoModel === undefined) {
            dispatch({ type: "system", text: "auto model mode is not supported on this controller." });
            return;
          }
          if (autoArg.action === "status") {
            const on = state.status.autoModel === true;
            dispatch({ type: "system", text: `auto model mode is ${on ? "ON" : "OFF"} (current: ${state.status.model}).` });
            return;
          }
          const nextOn = autoArg.action === "on";
          controller.setAutoModel(nextOn);
          return;
        }
        const activeGw = loadGatewayAuth(env) ?? gatewayAuth;
        const wantsGatewayPicker =
          activeGw !== undefined &&
          (query === undefined || query.trim() === "" || query.trim().toLowerCase() === "gateway");
        if (wantsGatewayPicker && activeGw !== undefined) {
          dispatch({ type: "localEcho", text: line });
          setGatewayModelPicker({ models: [], loading: true, ...(query && query.toLowerCase() !== "gateway" ? { initialQuery: query } : {}) });
          void loadGatewayClient().then((gw) => gw.fetchGatewayModels({ gatewayUrl: activeGw.gatewayUrl, accessToken: activeGw.accessToken }))
            .then((models) => {
              setGatewayModelPicker((prev) => (prev !== undefined ? { ...prev, models, loading: false } : undefined));
            })
            .catch(() => {
              setGatewayModelPicker(undefined);
              controller.refreshModelOptions?.();
              dispatch({ type: "showModelPicker", show: true });
            });
          return;
        }
        // `/model <vendor>`, `/model <vendor> <id>`, `/model <known-id>` and a shorthand of the active vendor
        // switch; anything else opens the picker with a note saying why (model-query.ts). A typed id used to reopen
        // the picker every time, so the picker's own "type a custom model id" row was a loop.
        const startBackend = initialStatus.providerId;
        if (usedRoutesRef.current.length === 0 && startBackend !== undefined) {
          // Typed while Omega still starts: no status has named a provider yet, but the launch did.
          const vendor = vendorForBackend(startBackend) ?? startBackend;
          if (state.modelOptions.some((option) => option.vendor === vendor && (option.configured || option.credential === "local-cli")))
            usedRoutesRef.current = [{ vendor, model: initialStatus.model }];
        }
        // The options as they are now: a service may have been added since the last list was drawn.
        const optionsNow = (): readonly TuiModelOption[] => controller.modelOptionsNow?.() ?? state.modelOptions;
        const readName = (): ReturnType<typeof resolveTypedModelTarget> =>
          resolveTypedModelTarget(query, optionsNow(), undefined, state.status.vendor, (vendor) => overlayBackendUnavailable(vendor, env), usedRoutesRef.current);
        // `/model own`, `/model own/name` and `/model own name`, where `own` was saved without a model; `/model` alone while the chat waits for it.
        const [first = "", ...names] = (query ?? "").trim().split(/\s+/u), [head = "", ...behind] = first.split(/[/:]/u);
        const unlisted = query === undefined || query.trim() === "" ? (hasAccount(optionsNow()) ? undefined : unlistedNow) : unlistedService(head, env ?? process.env);
        const nameOfIt = behind.length > 0 ? first.slice(head.length + 1) : names[0];
        if (unlisted !== undefined && nameOfIt === undefined) { dispatch({ type: "localEcho", text: line }); setOwnService({ saved: unlisted, from: "models" }); return; }
        if (unlisted !== undefined && nameOfIt !== undefined) keepModelOf(unlisted.id, nameOfIt);
        const target = readName();
        if (target.kind === "switch") {
          dispatch({ type: "localEcho", text: line });
          const optionOf = (vendor: string): TuiModelOption | undefined => optionsNow().find((option) => option.vendor === vendor);
          const take = (to: typeof target): void => { pickModelOrAskForKey(to.vendor, to.modelId, typedModelName(query, to.modelId)); };
          // `/model openai`, `/model openai gpt-5.5` and `/model openai/gpt-5.5` name the company; a model's name alone is asked for where the
          // person has access.
          const isNameAlone = query !== undefined && target.modelId !== undefined && !/\s/u.test(query.trim()) && !new RegExp(`^${target.vendor}[/:]`, "iu").test(query.trim());
          if (!isNameAlone || !modelPickNeedsApiKey(optionOf(target.vendor)) || !hasAccount(optionsNow())) { take(target); return; }
          const sent = sentCountRef.current, name = query.trim();
          void import("./ask-own-services.js").then(async ({ ownServicesOf, readListsOf }) => {
            const host = { ...(env !== undefined ? { env } : {}), ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}) };
            const services = ownServicesOf(optionsNow(), host);
            if (services.length === 0) return;
            dispatch({ type: "system", text: `Asking your services for ${name}…` });
            await readListsOf(services, host);
            controller.refreshModelOptions?.();
          }).catch(() => undefined).then(() => {
            const again = readName(), to = again.kind === "switch" ? again : target;
            const who = optionOf(to.vendor)?.label ?? to.vendor, command = `/model ${to.vendor} ${to.modelId ?? name}`;
            // The box was free meanwhile. Nothing opens over what the person does now, least of all a field for a key that takes their words.
            const isElsewhere = sentCountRef.current !== sent || overlayActiveRef.current;
            if (modelPickNeedsApiKey(optionOf(to.vendor))) {
              const nobody = `None of your accounts has ${name}. ${who} has it, with a key of its own`;
              if (isElsewhere || composerDraft.hasNonWhitespace()) { dispatch({ type: "system", text: `${nobody}: ${command}` }); return; }
              dispatch({ type: "system", text: `${nobody}. Esc shows the models you have.` });
              modelListBehindRef.current = true;
            } else if (isElsewhere) { dispatch({ type: "system", text: `${who} has ${name}: ${command}` }); return; }
            take(to);
          });
          return;
        }
        if (target.note !== undefined) {
          dispatch({ type: "localEcho", text: line });
          dispatch({ type: "system", text: target.note }); if (target.kind === "not-in-use") return; // the note names the step, and the picker would cover it
        }
        if (state.status.busy) {
          // The controller refuses a switch mid-turn; say so BEFORE two picker levels of navigation.
          dispatch({ type: "system", text: "a turn is running — interrupt it (Esc) or let it finish before switching models." });
        }
        // TUI-B06 (FR-02): a local model server that is running shows as ready, with its installed models.
        controller.refreshModelOptions?.();
        modelListBehindRef.current = false;
        modelSearchRef.current = "";
        setModelsOf(undefined);
        dispatch({ type: "showModelPicker", show: true });
      },
      features: (argv) => {
        dispatch({ type: "localEcho", text: line });
        const res = runFeaturesCommand(argv, {
          ...(env !== undefined ? { env } : {}),
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        });
        if (res.ok && res.changedKey !== undefined) {
          switch (res.changedKey) {
            case "vim":
              if (typeof res.value === "boolean") setVimEnabled(res.value);
              break;
            case "verbose":
              if (typeof res.value === "boolean") setVerbose(res.value);
              break;
            case "motion":
              if (typeof res.value === "string" && MOTION_LEVELS.includes(res.value as MotionLevel)) {
                setMotionLevel(res.value as MotionLevel);
              }
              break;
            case "progress-grouping":
              if (typeof res.value === "boolean") setProgressGrouping(res.value);
              break;
            case "tips":
              if (typeof res.value === "boolean") setTipsEnabled(res.value);
              break;
            case "plain":
              if (typeof res.value === "boolean") {
                const nextTheme = res.value ? "plain" : (preferencesRef.current?.theme ?? "omega");
                setTheme(resolveTuiTheme(nextTheme));
                setThemeName(nextTheme);
              }
              break;
            case "permissions":
              if (typeof res.value === "string" && (!state.status.busy || controller.permissionModePending?.() === true)) {
                runBackendSlash(`/mode ${res.value}`);
              }
              break;
            case "thinking":
              if (typeof res.value === "string" && !state.status.busy) {
                const effort = res.value === "off" ? "low" : res.value;
                runBackendSlash(`/effort ${effort}`);
              }
              break;
            case "statusline":
              if (typeof res.value === "boolean") {
                runBackendSlash(`/statusline ${res.value ? "on" : "off"}`);
              }
              break;
            case "society-auto":
              if (typeof res.value === "boolean") {
                setSocietyAuto(res.value);
                if (res.value) setSocietyMode(false);
                controller.setSocietyAuto?.(res.value);
              }
              break;
          }
        }
        dispatch({ type: "system", text: res.output.trimEnd() });
      },
      onboarding: () => {
        setGuideHidden(false);
        controller.refreshModelOptions?.();
        dispatch({ type: "onboarding", show: true });
      },
      clear: (command?: "/cls") => {
        // View-only: it touches no model history, so while the session is only STARTING (nothing is
        // streaming yet) it clears as it always did; beside live work it would drop the live stream.
        // `/cls` is this same clear (f0004/f0021), so its refusal quotes `/cls`.
        if (state.status.statusLabel !== STARTUP_STATUS_LABEL && refuseSessionMutationWhileBusy(command ?? "/clear")) { return; }
        cancelBridgedCommands();
        pendingTranscriptReloadRef.current = undefined;
        clearScreen();
        liveStreamStore.clearAll();
        dispatch({ type: "clear" }); controller.noteViewCleared?.(); // the terminal title's heading starts over
        setTodoModel(undefined);
        setTranscriptKey((k) => k + 1);
        // A wipe with no receipt reads as "the session is gone" — say what happened on the first
        // line of the cleared screen, like /new's receipt does. OMEGA-QA-045: the wording lives in
        // `transcript-deletion-copy.ts` with the privacy screen's, so the screen can never again
        // name this command as the way to delete stored history.
        dispatch({ type: "system", text: clearViewOnlyReceipt() });
      },
      newSession: (command?: string) => {
        // `/new` = a FRESH conversation, not just a wiped screen: reset the live backend session
        // (history, undo stacks, cost, turn count — the same registry path line-mode `/new` uses,
        // see chat/new-chat-surface.ts) AND clear the local transcript. The backend receipt ("New
        // chat context started…") lands as the fresh transcript's first line. Without a backend
        // bridge (mock/demo), fall back to the local clear so `/new` still works.
        // Never beside live work: the running turn's stream would keep painting into the fresh screen
        // and its settle would push into the reset history (and /continue would lose its input).
        if (refuseSessionMutationWhileBusy(command ?? "/new")) { return; } // `/clear context` refuses in its own words
        cancelBridgedCommands();
        pendingTranscriptReloadRef.current = undefined;
        // Continue-after-cancel belongs to the cancelled session, not this new one.
        controller.clearInterruptedTurn?.();
        clearScreen();
        liveStreamStore.clearAll();
        tally.clear(); restoredStepsRef.current = { after: 0, rows: [] };
        dispatch({ type: "clear" });
        setTodoModel(undefined); // W2-04 — a fresh conversation has no inherited plan
        setTranscriptKey((k) => k + 1);
        if (controller.dispatchSlash !== undefined) {
          controller.dispatchSlash("/new");
        } else {
          dispatch({ type: "system", text: "new chat started — transcript cleared (memory stays)." });
        }
      },
      exit: () => { setLeaving(true); },
      interrupt: () => {
        dispatch({ type: "localEcho", text: line });
        const action = line === "/cancel" ? "cancel" : "stop";
        cancelBridgedCommands();
        if (requestManagedControl(action)) { return; }
        if (!state.status.busy && !controllerBusyRef.current) { // the start of the session or of a turn may not be painted yet
          // GATE-RW-205 — /stop only stops the FOREGROUND turn; the next step names what is still
          // running (/tasks) and how to resume a cancelled one (/continue).
          dispatch({ type: "system", text: formatChatEmptyStateReceipt("stop") });
          return;
        }
        tally.stopping();
        controller.interrupt();
        returnHeldWorkToComposer();
      },
      steps: (args) => {
        dispatch({ type: "localEcho", text: line });
        setStepsRequested(stepsRequest(args));
      },
      verbosityStatus: () => {
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: `output mode: ${verbose ? "verbose (full tool output + thinking)" : "compact (truncated)"} — /verbose compact · /verbose verbose` });
      },
      verbosity: (mode) => {
        const next = mode === "toggle" ? !verbose : mode === "verbose";
        setVerbose(next);
        const saveOk = persistPreference({ stepsOpen: next });
        dispatch({ type: "system", text: `output mode: ${next ? "verbose (full tool output + thinking)" : "compact (truncated)"}${savedSuffix(saveOk)}` });
      },
      messageBox: (mode) => {
        dispatch({ type: "localEcho", text: line });
        const next = mode === "toggle" ? !atBottom : mode === "status" ? atBottom : mode === "on";
        const say = next ? "The message box stays at the bottom" : "Your terminal scrolls the chat and finds words in it";
        if (mode === "status" || next === atBottom) {
          dispatch({ type: "system", text: `${say}. /message-box changes it.` });
          return;
        }
        setAtBottom(next);
        const saveOk = persistPreference({ messageBox: next ? "bottom" : "end" });
        dispatch({ type: "system", text: `${say} now${savedSuffix(saveOk)}. /message-box switches back.` });
      },
      focus: (mode) => {
        dispatch({ type: "localEcho", text: line });
        if (!fullscreen) {
          dispatch({ type: "system", text: "focus view needs the full-screen layout — start Omega with --fullscreen. Here, Ctrl-T pages the whole transcript." });
          return;
        }
        if (mode === "status") {
          dispatch({ type: "system", text: `focus view is ${focusMode ? "on" : "off"} — /focus on · /focus off` });
          return;
        }
        const next = mode === "toggle" ? !focusMode : mode === "on";
        if (next === focusMode && mode !== "toggle") {
          dispatch({ type: "system", text: `focus view is already ${next ? "on" : "off"}.` });
          return;
        }
        setFocusMode(next);
        const saveOk = persistPreference({ focus: next });
        dispatch({ type: "system", text: `${next ? "focus view ON" : "focus view off"} — latest answer, failures, and edited files stay visible${savedSuffix(saveOk)}` });
      },
      sessions: () => openSessionPicker(), permissions: controller.cyclePermissionMode === undefined ? undefined : openPermissions,
      manage: () => {
        dispatch({ type: "localEcho", text: line });
        openResourceManager();
      },
      resumeSession: (target, json) => {
        dispatch({ type: "localEcho", text: line });
        resumeTypedSession(target, json, `/resume ${target}${json ? " --json" : ""}`);
      },
      transcriptRewrite: (command) => {
        if (/^\/(?:rewind|checkpoint)$/iu.test(command.trim()) && controller.rewindPoints !== undefined) { openRewindList(); return; }
        dispatch({ type: "localEcho", text: line });
        const verb = command.trim().split(/\s+/)[0] ?? command;
        if (refuseSessionMutationWhileBusy(verb === "/delete" ? "/delete confirm" : verb)) { return; }
        // Arm the settle-time re-sync only where a durable record exists to rebuild from (a live
        // backend session, not remote/demo); elsewhere the command runs exactly as before.
        const liveSession = controller.dispatchSlash !== undefined && remoteIdentity === undefined && controller.loadSessionTranscript !== undefined
          ? currentLiveChatSessionRef()
          : undefined;
        const hadConversation = state.messages.some(
          (message) => message.role === "assistant" || (message.role === "user" && (!message.text.trimStart().startsWith("/") || beginsWithFile(message.text)))
        );
        pendingTranscriptReloadRef.current = liveSession !== undefined
          ? { sessionId: liveSession.sessionId, settledAtArm: state.turnsSettled, firstReceiptIndex: state.messages.length + 1, hadConversation }
          : undefined;
        runBackendSlash(command === routed ? full : command);
      },
      usage: (_command, text) => {
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text });
      },
      continueTurn: () => {
        // RESUME-AFTER-CANCEL: `/continue` first tries to re-run a just-cancelled turn (a society run
        // or long turn stopped by Esc). If nothing is pending, fall back to the session picker — the
        // D5 behavior — so `/continue` is never a dead end.
        if (verbose || controller.hasInterruptedTurn?.() !== true) dispatch({ type: "localEcho", text: line });
        const resumed = controller.resumeInterrupted?.() ?? false;
        if (!resumed) {
          openSessionPicker();
        }
      },
      theme: (name) => {
        const valid = TUI_THEME_NAMES;
        if (name === undefined) {
          // W4-02 — no argument opens the live-preview configurator (arrow to see each theme applied,
          // Enter keeps + saves, Esc restores). Under NO_COLOR every theme renders plain, so there is
          // nothing to preview — keep the textual list.
          if (!noColor) { openConfigurator("theme"); return; }
          dispatch({ type: "localEcho", text: line });
          dispatch({ type: "system", text: `theme: ${themeName} · options: ${valid.join(" · ")}` });
          return;
        }
        // SC-015 — echo `/theme <name>` consistently with `/mode`, `/effort`, `/vim`, `/verbose`.
        dispatch({ type: "localEcho", text: line });
        const lc = name.toLowerCase();
        if (!valid.includes(lc)) {
          dispatch({ type: "system", text: `theme options: ${valid.join(" · ")}` });
          return;
        }
        // Broken-window 4 — a mono terminal must never get hex re-introduced by a theme pick.
        if (noColor && lc !== "plain") {
          dispatch({ type: "system", text: noColorThemeNotice(lc) });
          return;
        }
        setTheme(resolveTuiTheme(lc));
        setThemeName(lc);
        const saveOk = persistPreference({ theme: lc });
        dispatch({ type: "system", text: `✓ theme → ${lc}${savedSuffix(saveOk)}` });
      },
      skin: (name) => {
        if (name === undefined) {
          // W4-02 — no argument opens the live-preview configurator. Under NO_COLOR the accent hexes
          // can't preview, so keep the textual list.
          if (!noColor) { openConfigurator("skin"); return; }
          dispatch({ type: "system", text: `skin: ${skinName} · options: ${SKIN_NAMES.join(" · ")}` });
          return;
        }
        const skin = resolveSkin(name);
        if (skin === undefined) {
          dispatch({ type: "system", text: `skin options: ${SKIN_NAMES.join(" · ")}` });
          return;
        }
        const base = resolveTuiTheme(themeName);
        // Mono capability keeps the mark/wordmark rebrand but never re-introduces hex accents.
        setTheme(colorCapability === "mono" ? base : applySkin(base, skin));
        setSkinName(skin.name);
        const saveOk = persistPreference({ skin: skin.name });
        dispatch({ type: "system", text: `✓ skin → ${skin.name}${savedSuffix(saveOk)}` });
      },
      indicator: (name) => {
        if (name === undefined) {
          // W4-02 — no argument opens the live-preview configurator (each row shows the style's frames).
          openConfigurator("indicator");
          return;
        }
        const lc = name.toLowerCase();
        if (!SPINNER_STYLE_NAMES.includes(lc)) {
          dispatch({ type: "system", text: `spinner styles: ${SPINNER_STYLE_NAMES.join(" · ")}` });
          return;
        }
        setSpinnerFrames(resolveSpinnerFrames(lc));
        const saveOk = persistPreference({ indicator: lc });
        dispatch({ type: "system", text: `✓ spinner → ${lc}${savedSuffix(saveOk)}` });
      },
      keys: () => { dispatch({ type: "system", text: renderKeybindings(resolvedKeymap) }); },
      vim: (mode) => {
        // `/vim on|off` SETS (idempotent — `/vim off` with vim off stays off); bare toggles; `status`
        // and `--json` only report. It used to toggle on every argument, so `/vim off` could turn it ON.
        dispatch({ type: "localEcho", text: line });
        if (mode === "status") {
          dispatch({ type: "system", text: `vim mode ${vimEnabled ? "on" : "off"} — /vim on · /vim off` });
          return;
        }
        const next = mode === "toggle" ? !vimEnabled : mode === "on";
        if (next === vimEnabled && mode !== "toggle") {
          dispatch({ type: "system", text: `vim mode is already ${next ? "on" : "off"}.` });
          return;
        }
        setVimEnabled(next);
        const saveOk = persistPreference({ vim: next });
        dispatch({ type: "system", text: next
          ? `vim mode ON — Esc = NORMAL (h l w b 0 $ · x D dd dw · i a A I o O), i = INSERT, /vim off to turn off${savedSuffix(saveOk)}`
          : `vim mode off${savedSuffix(saveOk)}` });
      },
      hardwareCursor: (mode) => {
        dispatch({ type: "localEcho", text: line });
        if (mode === "status") {
          dispatch({ type: "system", text: `IME cursor ${hardwareCursor ? "on" : "off"} — /ime on · /ime off` });
          return;
        }
        const next = mode === "toggle" ? !hardwareCursor : mode === "on";
        if (next === hardwareCursor && mode !== "toggle") {
          dispatch({ type: "system", text: `IME cursor is already ${next ? "on" : "off"}.` });
          return;
        }
        setHardwareCursor(next);
        const saveOk = persistPreference({ hardwareCursor: next });
        dispatch({ type: "system", text: `✓ IME cursor ${next ? "on — candidate windows follow the input caret" : "off"}${savedSuffix(saveOk)}` });
      },
      motion: (level) => {
        // W2-12 / SC-015 — set the animation motion level (durable, like /indicator). No arg → show current + options.
        dispatch({ type: "localEcho", text: line });
        if (level === undefined) {
          dispatch({ type: "system", text: `motion: ${motionLevel} · options: ${MOTION_LEVELS.join(" · ")}` });
          return;
        }
        const lc = level.toLowerCase();
        if (!MOTION_LEVELS.includes(lc as MotionLevel)) {
          dispatch({ type: "system", text: `motion options: ${MOTION_LEVELS.join(" · ")}` });
          return;
        }
        setMotionLevel(lc as MotionLevel);
        const saveOk = persistPreference({ motion: lc });
        const gloss = lc === "off" ? " — animations off (static)" : lc === "reduced" ? " — slower, minimal animation" : " — full animation";
        dispatch({ type: "system", text: `✓ motion → ${lc}${gloss}${savedSuffix(saveOk)}` });
      },
      access: (on) => {
        // W2-12 — atomically collapse (on) / restore (off) the accessibility profile: motion, theme,
        // skin, spinner, and notification narrowing, in ONE move with ONE truthful "(saved)" receipt.
        dispatch({ type: "localEcho", text: line });
        if (on && preAccessSnapshotRef.current === undefined) {
          const savedPrefs = preferencesStoreRef.current?.load();
          const savedNotify = notifySettingsStoreRef.current?.load();
          preAccessSnapshotRef.current = {
            motion: motionLevel,
            theme: themeName,
            skin: skinName,
            indicator: savedPrefs?.indicator ?? "braille",
            hardwareCursor,
            notifyEvents: savedNotify?.events !== undefined ? { ...savedNotify.events } : accessNotifyToggles(false),
          };
        }
        const restored = !on ? preAccessSnapshotRef.current : undefined;
        if (!on) {
          preAccessSnapshotRef.current = undefined;
        }
        const appearance = restored !== undefined
          ? { motion: restored.motion, theme: restored.theme, skin: restored.skin, indicator: restored.indicator }
          : accessAppearance(on);
        const notifyEvents = restored !== undefined ? restored.notifyEvents : accessNotifyToggles(on);
        const skin = resolveSkin(appearance.skin);
        // Apply live using the SAME setters the individual /motion /theme /skin /indicator handlers use.
        // Under NO_COLOR the surface is already hex-free, so the theme stays plain and the skin keeps only
        // its wordmark (never re-introducing accents) — mirrors the /theme + /skin handlers above.
        const effectiveThemeName = noColor ? "plain" : appearance.theme;
        const baseTheme = resolveTuiTheme(effectiveThemeName);
        setMotionLevel(appearance.motion);
        setThemeName(effectiveThemeName);
        setSkinName(skin?.name ?? appearance.skin);
        setTheme(!noColor && skin !== undefined ? applySkin(baseTheme, skin) : baseTheme);
        setSpinnerFrames(resolveSpinnerFrames(appearance.indicator));
        const nextHardwareCursor = restored !== undefined ? restored.hardwareCursor : on;
        setHardwareCursor(nextHardwareCursor);
        // Persist the four appearance knobs to the W1-06 preference store (one merged write) and the
        // notification narrowing to the W2-15 notify-settings store (the live router reads it per event).
        const prefsSaved = persistPreference({
          motion: appearance.motion,
          theme: appearance.theme,
          skin: skin?.name ?? appearance.skin,
          indicator: appearance.indicator,
          hardwareCursor: nextHardwareCursor,
        });
        const notifySaved = notifySettingsStoreRef.current!.save({ events: notifyEvents });
        // ONE receipt, keyed on the REAL outcome of BOTH writes (finding 22 — "(saved)" only on success).
        const suffix = !preferencesStoreRef.current!.persistent
          ? ""
          : prefsSaved && notifySaved
            ? " (saved)"
            : " (couldn't save — session only)";
        dispatch({ type: "system", text: accessProfileReceipt(on, suffix) });
      },
      accessStatus: () => {
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: accessProfileStatusLine({ motion: motionLevel, theme: themeName, skin: skinName, hardwareCursor }) });
      },
      keymapConfig: (argv) => {
        dispatch({ type: "localEcho", text: line });
        const [verb, action, keySpec] = argv;
        if (verb === "list" || verb === undefined) {
          dispatch({ type: "system", text: describeTuiKeymap(resolvedKeymap) });
          return;
        }
        if (verb !== "set" && verb !== "reset") {
          dispatch({ type: "system", text: "keymap: usage — /keymap list · /keymap set <action> <key> · /keymap reset [action]" });
          return;
        }
        const result = applyKeymapCommand(keymapOverrides, verb, action, keySpec);
        if (!result.ok) {
          dispatch({ type: "system", text: `keymap: ${safeTuiText(result.reason)}` });
          return;
        }
        keymapStoreRef.current!.save(result.overrides);
        setKeymapOverrides(result.overrides);
        dispatch({ type: "system", text: `✓ keymap: ${result.note}` });
      },
      workflowMode: (mode) => {
        dispatch({ type: "localEcho", text: line });
        if (mode === undefined) {
          dispatch({ type: "system", text: renderWorkflowModeInspect(controller.workflowMode?.()) });
          return;
        }
        if (controller.setWorkflowMode === undefined) {
          dispatch({ type: "system", text: "workflow routing controls are unavailable in this session." });
          return;
        }
        controller.setWorkflowMode(mode);
        const uiRouting = workflowModeUiRoutingState(mode);
        setSocietyMode(uiRouting.societyMode);
        setSocietyAuto(uiRouting.societyAuto);
        dispatch({ type: "system", text: renderWorkflowModeSetReceipt(mode) });
      },
      societyMode: (mode) => {
        // Managed Alpha runs may independently delegate work, but the service rejects an
        // operator-selected Society mode. Only local controllers expose the full routing surface.
        if (
          controller.setSocietyMode === undefined ||
          controller.setSocietyAuto === undefined ||
          controller.setSocietyElastic === undefined
        ) {
          dispatch({
            type: "system",
            text: "explicit Society routing is unavailable in this session; managed runs select autonomous delegation per task."
          });
          return;
        }
        if (mode === "elastic") {
          setSocietyMode(true);
          setSocietyAuto(false);
          controller.setSocietyElastic?.(true);
          dispatch({
            type: "system",
            text: renderSocietyModeSetReceipt("elastic")
          });
          return;
        }
        if (mode === "auto") {
          setSocietyMode(false);
          setSocietyAuto(true);
          controller.setSocietyAuto?.(true);
          dispatch({
            type: "system",
            text: renderSocietyModeSetReceipt("auto")
          });
          return;
        }
        const next = mode === "toggle" ? !societyMode : mode === "on";
        setSocietyMode(next);
        setSocietyAuto(false);
        controller.setSocietyMode?.(next);
        dispatch({
          type: "system",
          text: renderSocietyModeSetReceipt(next ? "on" : "off")
        });
      },
      talk: (target) => {
        const clearWords = new Set(["all", "off", "none", "everyone", "clear"]);
        // `/talk` with no target → list the addressable solvers + the current one.
        if (target === undefined || target.trim().length === 0) {
          const cur = addressee !== undefined ? `\ncurrently talking to: ${addressee}` : "\ncurrently: the whole society";
          dispatch({ type: "system", text: `address a solver — /talk <role>\nsolvers: ${SOCIETY_ROLES.join(" · ")}\n/talk all to address the whole society${cur}` });
          return;
        }
        const t = target.trim().toLowerCase();
        if (clearWords.has(t)) {
          setAddresseeState(undefined);
          controller.setAddressee?.(undefined);
          dispatch({ type: "system", text: "↩ addressing the whole society again (1 input, 1 answer)." });
          return;
        }
        if (controller.setAddressee === undefined || controller.setSocietyMode === undefined) {
          dispatch({
            type: "system",
            text: "targeted Society routing is unavailable in this session; managed runs select autonomous delegation per task."
          });
          return;
        }
        // Address a solver. Routing needs society mode → turn it on if it isn't (addressing implies it).
        setAddresseeState(t);
        controller.setAddressee?.(t);
        let note = `✓ talking to ${t} — your next messages route to the ${t} (the society still returns one answer).`;
        if (!societyMode) {
          // Addressing a specific solver implies EXPLICIT society routing (not auto — you want this turn to engage).
          setSocietyMode(true);
          setSocietyAuto(false);
          controller.setSocietyMode?.(true);
          note += `\n${WHO_WORKS.on}`;
        }
        if (!SOCIETY_ROLES.includes(t)) {
          note += `\nnote: "${t}" isn't a standing role (${SOCIETY_ROLES.join(", ")}) — it'll be used as a hint.`;
        }
        dispatch({ type: "system", text: note });
      },
      team: (job, word) => {
        if (job === undefined) { team.typed(word); return; }
        sendAsMessage(line, teamRequest(job));
      },
      processes: () => {
        setProcessPanelOpen(true);
        void refreshProcessesAsync().then((rows) => selectProcessRow(rows[0]?.id));
      },
      memory: () => {
        const jsonRequested = /\s--json\b/i.test(line);
        const rules = controller.keptRules;
        if (!jsonRequested && !memoryAsTextRef.current && rules !== undefined) {
          const [asText, sent] = [() => { memoryAsTextRef.current = true; submitWizardCommand("/memory"); }, sentCountRef.current];
          // Whoever writes on meanwhile gets the text in the chat: a list would come over the message.
          void Promise.all([rules.here(), controller.recallUserFacts?.() ?? []]).then(([kept, facts]) => (sentCountRef.current !== sent || composerDraft.hasNonWhitespace() ? asText() : setMemoryShown({ rules: kept, facts })), () => dispatch({ type: "system", text: "💭 couldn't read memory just now." }));
          return;
        }
        memoryAsTextRef.current = false;
        dispatch({ type: "localEcho", text: line });
        const inspect = controller.inspectProjectMemory?.();
        if (inspect !== undefined) {
          void inspect.then((text) => {
            dispatch({
              type: "system",
              text: jsonRequested ? `${text}\n${TUI_MEMORY_JSON_UNSUPPORTED}` : text
            });
          }).catch(() => dispatch({ type: "system", text: "💭 couldn't read memory just now." }));
          return;
        }
        const recall = controller.recallUserFacts?.();
        if (recall === undefined) {
          dispatch({ type: "system", text: "💭 memory isn't available in this session." });
          return;
        }
        void recall.then((facts) => {
          dispatch({
            type: "system",
            text: facts.length === 0
              ? "💭 saved facts: none yet. Other project notes need inspectProjectMemory — /remember <fact> stores one."
              : `💭 saved facts (${facts.length}):\n${facts.map((f) => `  • ${f}`).join("\n")}\n/memory search <q>  ·  /forget <what>`
          });
        }).catch(() => dispatch({ type: "system", text: "💭 couldn't read memory just now." }));
      },
      memorySearch: (query) => {
        dispatch({ type: "localEcho", text: line });
        const jsonRequested = /\s--json\b/i.test(line);
        const needle = query?.trim() ?? "";
        const search = controller.searchProjectMemory?.(needle);
        if (search === undefined) {
          dispatch({
            type: "system",
            text: needle.length === 0
              ? "◇ /recall <query> searches project memory. Example: /recall payment"
              : `◇ /recall searches project memory. This session has no search hook — try /memory search ${needle} in line-mode.`
          });
          return;
        }
        void search.then((text) => {
          dispatch({
            type: "system",
            text: jsonRequested ? `${text}\n${TUI_MEMORY_JSON_UNSUPPORTED}` : text
          });
        }).catch(() => dispatch({ type: "system", text: "◇ couldn't search memory just now." }));
      },
      forget: (query, opts) => {
        // R15 — preview & confirm before erasing, --yes for scripts, and /forget undo.
        dispatch({ type: "localEcho", text: line });
        if (opts?.undo === true) {
          const undoFn = controller.undoForgetUserFact?.();
          if (undoFn === undefined) {
            dispatch({ type: "system", text: "◇  nothing to undo from /forget." });
            return;
          }
          void undoFn.then((restored) => {
            dispatch({
              type: "system",
              text: restored.length === 0
                ? "◇  nothing to undo from /forget."
                : `↩  restored ${restored.length} forgotten fact${restored.length === 1 ? "" : "s"}:\n${restored.map((r) => `  • ${r.content}`).join("\n")}`
            });
          }).catch(() => dispatch({ type: "system", text: "◇  could not restore forgotten memory." }));
          return;
        }
        if (opts?.cancel === true) {
          pendingForgetQueryRef.current = null;
          dispatch({ type: "system", text: "◇  cancelled /forget; nothing was erased." });
          return;
        }
        const runForget = (targetQuery: string) => {
          const fn = controller.forgetUserFact?.(targetQuery);
          if (fn === undefined) {
          dispatch({ type: "system", text: "◇  memory isn't available in this session." });
            return;
          }
          void fn.then((gone) => {
            const item = (g: (typeof gone)[number]) => `  • ${g.content}   ${g.verified ? "✓" : "· not confirmed"}${g.proofSha256.length > 0 ? ` proof ${g.proofSha256.slice(0, 12)}…` : ""}`;
            const confirmed = gone.filter((g) => g.verified), unconfirmed = gone.filter((g) => !g.verified);
            const undoHint = controller.undoForgetUserFact !== undefined ? "\n  Run /forget undo to restore." : "";
            dispatch({
              type: "system",
              text: gone.length === 0
                ? `◇  nothing remembered matched "${targetQuery}" — /memory to see what I remember.`
                : `◇  forgot ${gone.length} thing${gone.length === 1 ? "" : "s"}:${confirmed.length > 0 ? `\n erased + re-read-confirmed absent:\n${confirmed.map(item).join("\n")}` : ""}${unconfirmed.length > 0 ? `\n erased, not confirmed:\n${unconfirmed.map(item).join("\n")}` : ""}${(gone[0]?.files ?? []).map((line) => `\n ${line}`).join("")}${undoHint}`
            });
          }).catch((error: unknown) => dispatch({ type: "system", text: `◇  ${memoryFileProblem(error)?.text ?? (error instanceof Error && error.message === NOTHING_ERASED ? NOTHING_ERASED : "could not read memory; nothing was forgotten")}` }));
        };
        if (opts?.confirm === true) {
          const pending = pendingForgetQueryRef.current;
          if (pending === null) {
            dispatch({ type: "system", text: "◇  no pending /forget to confirm. Run /forget <what> first." });
            return;
          }
          pendingForgetQueryRef.current = null;
          runForget(pending);
          return;
        }
        if (query === undefined || query.trim().length === 0) {
          dispatch({ type: "system", text: "◇  /forget <what> [--yes] | /forget confirm | /forget cancel | /forget undo — previews exact /recall matches before erasing. Use /memory to see what I remember." });
          return;
        }
        if (/^rule\s/iu.test(query) && controller.keptRules !== undefined) {
          void forgetAmongRules(controller.keptRules, query).then((done) => dispatch({ type: "system", text: done?.line ?? "No such rule. /memory shows them." }), () => dispatch({ type: "system", text: "◇  could not read memory; nothing was forgotten" }));
          return;
        }
        void (controller.keptRules === undefined ? undefined : forgetAmongRules(controller.keptRules, query).then((left) => { if (left !== undefined) dispatch({ type: "system", text: left.line }); }, () => undefined));
        if (opts?.yes === true || controller.previewForgetUserFact === undefined) {
          pendingForgetQueryRef.current = null;
          runForget(query);
          return;
        }
        void controller.previewForgetUserFact(query).then((targets) => {
          if (targets.length === 0) {
            dispatch({ type: "system", text: `◇  nothing remembered matched "${query}" — /memory to see what I remember.` });
            return;
          }
          pendingForgetQueryRef.current = query;
          const items = targets.map((t) => `  • ${t.content}${t.derived ? " [derived]" : ""}`).join("\n");
          dispatch({
            type: "system",
            text: `◇  preview — ${targets.length} match${targets.length === 1 ? "" : "es"} (nothing erased yet):\n${items}\n  Confirm with /forget confirm or /forget ${query} --yes, or /forget cancel to abort.`
          });
        }).catch((error: unknown) => dispatch({ type: "system", text: `◇  ${memoryFileProblem(error)?.text ?? "could not read memory; nothing was forgotten"}` }));
      },
      remember: (fact: string) => {
        // D4 — `/remember <fact>` durably persists a user-fact and CONFIRMS the write by reading it back,
        // instead of the old silent passthrough that dropped the fact. Symmetric with /memory · /forget.
        dispatch({ type: "localEcho", text: line });
        const fn = controller.rememberUserFact?.(fact);
        if (fn === undefined) {
          dispatch({ type: "system", text: "◇ memory isn't available in this session." });
          return;
        }
        void fn.then((res) => {
          dispatch({
            type: "system",
            text: res.line !== undefined ? res.line : savedLine(res),
          });
        }).catch(() => dispatch({ type: "system", text: "◇ couldn't save that just now." }));
      },
      correction: (command, prompt) => {
        dispatch({ type: "localEcho", text: line });
        if (prompt === undefined || prompt.length === 0) {
          dispatch({ type: "system", text: `Usage: ${command} <text to send>\n  (e.g. \`${command} use ISO-8601 dates\`)` });
          return;
        }
        if (state.status.busy) {
          const queued = turnQueue.add(prompt);
          dispatch({ type: "system", text: queued.accepted
            ? `⏳ queued (${turnQueue.size()}) — will run after the current turn finishes`
            : formatTuiTurnQueueAddRefusal(queued) });
          return;
        }
        controller.submit(prompt);
      },
      skills: () => {
        // R16 + SW-TOOLS-11: the tools Omega built for itself and kept, then the learned skills and runbooks this session loaded (marked LEARNED).
        dispatch({ type: "localEcho", text: line });
        const skills = controller.listForgedSkills?.() ?? []; const learned = controller.listLearnedSkills?.() ?? [];
        dispatch({
          type: "system",
          text: [skills.length === 0
            ? "◇ No custom tools listed. This view shows stored tool entries; /forge shows the current tool-building settings."
            : `◇ Stored custom tools (${skills.length}, listed now):\n${skills.map((s) => `  • ${s.name} — ${s.description}`).join("\n")}`, ...learned].join("\n")
        });
      },
      societyMemberCopies: (on) => { dispatch({ type: "localEcho", text: line }); const applied = controller.setSocietyMemberCopies?.(on); dispatch({ type: "system", text: applied !== undefined ? renderSocietyMemberCopiesSetReceipt(applied) : "society config isn't available in this session." }); }, societyConfig: (verb, value) => {
        // R17 — see/set the society depth + agent budget in-chat (the launch-args-only knobs, surfaced).
        dispatch({ type: "localEcho", text: line });
        if (verb === "depth" && value !== undefined) {
          const applied = controller.setSocietyDepth?.(value);
          dispatch({ type: "system", text: applied !== undefined ? renderSocietyConfigSetReceipt({ field: "depth", value: applied }) : "society config isn't available in this session." });
          return;
        }
        if (verb === "agents" && value !== undefined) {
          const applied = controller.setSocietyAgents?.(value);
          dispatch({ type: "system", text: applied !== undefined ? renderSocietyConfigSetReceipt({ field: "agents", value: applied }) : "society config isn't available in this session." });
          return;
        }
        const cfg = controller.societyConfig?.();
        if (cfg === undefined) {
          dispatch({ type: "system", text: "society config isn't available in this session." });
          return;
        }
        const preciseRoutingMode = controller.societyRoutingMode?.();
        const routingMode: TuiSocietyRoutingReceiptMode =
          preciseRoutingMode === "elastic" ? "ELASTIC" :
          preciseRoutingMode === "auto" ? "AUTO" :
          preciseRoutingMode === "on" ? "ON" :
          preciseRoutingMode === "off" ? "OFF" :
          societyAuto ? "AUTO" : societyMode ? "ON" : "OFF";
        dispatch({
          type: "system",
          text: renderSocietyConfigInspect({
            mode: routingMode,
            depth: cfg.depth,
            ...(cfg.maxAgents !== undefined ? { maxAgents: cfg.maxAgents } : {}),
            ...(addressee !== undefined ? { addressee } : {}), ...(cfg.memberCopies === true ? { memberCopies: true } : {}),
          })
        });
      },
      overview: () => {
        // R18 — session at a glance: a "mission control" card synthesizing the differentiators (memory · forged
        // skills · society) + model/context/tasks into ONE premium overview. Reuses the R14/R16/R17 methods.
        dispatch({ type: "localEcho", text: line });
        const st = state.status;
        const skills = controller.listForgedSkills?.() ?? [];
        const cfg = controller.societyConfig?.();
        const tasks = controller.listProcesses?.() ?? [];
        const draw = (factCount: number | undefined): void => {
          const workflowMode = controller.workflowMode?.();
          const preciseSocietyRouting = controller.societyRoutingMode?.();
          const societyOverviewMode =
            preciseSocietyRouting === "elastic" ? "ELASTIC" :
            preciseSocietyRouting === "auto" ? "AUTO" :
            preciseSocietyRouting === "on" ? "ON" :
            preciseSocietyRouting === "off" ? "OFF" :
            societyAuto ? "AUTO" : societyMode ? "ON" : "OFF";
          dispatch({
            type: "system",
            text: renderTuiOverviewCard({
              status: st,
              memoryFactCount: factCount,
              forgedSkillCount: skills.length,
              society: {
                mode: societyOverviewMode,
                ...(cfg?.depth !== undefined ? { depth: cfg.depth } : {}),
                ...(cfg?.maxAgents !== undefined ? { maxAgents: cfg.maxAgents } : {}),
                ...(addressee !== undefined ? { addressee } : {}),
              },
              taskCount: tasks.length,
              ...(workflowMode !== undefined ? { workflowMode } : {}),
            })
          });
        };
        const recall = controller.recallUserFacts?.();
        if (recall === undefined) { draw(undefined); return; }
        void recall.then((facts) => draw(facts.length)).catch(() => draw(undefined));
      },
      login: (requested) => { if (isLoginCancelRequest(requested)) { dispatch({ type: "localEcho", text: line }); loginStoppedByCommandRef.current = true; if (!pendingLogin.cancel()) dispatch({ type: "system", text: NO_PENDING_LOGIN_LINE }); return; }
        modelListBehindRef.current = false; wayRef.current = undefined;
        const trimmedLine = line.trim().toLowerCase();
        if (trimmedLine === "/auth" || trimmedLine.startsWith("/auth ") || (requested !== undefined && requested.includes("--provider"))) {
          dispatch({ type: "localEcho", text: line }); sayKeyHome("stores");
          setAuthProvidersOverlay({});
          return;
        }
        // Honor `/login <provider>` by validating the vendor (resolving aliases such as gemini→google,
        // claude→anthropic, gpt/codex→openai, grok→xai) and rejecting unknown names before opening any menu.
        if (requested !== undefined && requested.trim().length > 0) {
          const requestedToken = requested.trim().split(/\s+/u)[0]!;
          const resolvedArg = resolveVendorArgument(withVendorIds([requestedToken]));
          dispatch({ type: "localEcho", text: line });
          if (resolvedArg.kind === "unknown") {
            dispatch({ type: "system", text: unknownVendorMessage(resolvedArg.token, "login").trim() });
            return;
          }
          if (resolvedArg.kind === "vendor") {
            setApiKeyPick({ vendor: resolvedArg.vendor, source: "login" });
            dispatch({ type: "system", text: `connect "${safeTuiText(resolvedArg.vendor).slice(0, 40)}" — pick a sign-in method or paste its API key below.` });
          } else {
            setApiKeyPick(undefined);
          }
        } else {
          setApiKeyPick(undefined);
        }
        sayKeyHome("stores"); controller.refreshModelOptions?.(); setAuthOverlayOpen(true);
      },
      logout: (requested) => {
        dispatch({ type: "localEcho", text: line });
        const rawTokens = typeof requested === "string" && requested.trim().length > 0
          ? requested.trim().split(/\s+/u)
          : [];
        let skipConfirm = false;
        const positional: string[] = [];
        for (const tok of rawTokens) {
          const lower = tok.toLowerCase();
          if (lower === "--yes" || lower === "-y" || lower === "--confirm") {
            skipConfirm = true;
          } else {
            positional.push(tok);
          }
        }
        const rawTarget = positional[0];
        const targetLower = rawTarget?.toLowerCase();
        const activeVendor = (state.status.vendor ?? "").trim().toLowerCase();
        const requestedAll = targetLower === "all";
        const authPath = resolveGatewayAuthPath(env);
        const preErrors: string[] = [];
        let currentGateway: StoredGatewayAuth | undefined;
        try {
          currentGateway = loadGatewayAuthStrict(env) ?? gatewayAuth;
        } catch (error) {
          preErrors.push(formatLogoutStoreError("read", "auth store", authPath, error));
          currentGateway = gatewayAuth;
        }

        // Resolve aliases (gpt/codex -> openai, claude -> anthropic, gemini -> google, grok -> xai)
        // while still allowing custom provider IDs stored in providers.json.
        let resolvedVendor: string | undefined;
        if (targetLower !== undefined && targetLower !== "gateway" && targetLower !== "future-agi" && !requestedAll) {
          const resolvedArg = resolveVendorArgument([rawTarget!]);
          resolvedVendor = resolvedArg.kind === "vendor" ? resolvedArg.vendor : targetLower;
        } else if (targetLower === undefined && activeVendor.length > 0 && activeVendor !== "echo" && activeVendor !== "gateway") {
          resolvedVendor = activeVendor;
        }

        const dropGateway = currentGateway !== undefined && (targetLower === undefined || targetLower === "gateway" || targetLower === "future-agi" || requestedAll);

        void (async () => {
          const candidateVendors = new Map<string, string>();
          const { keyStores } = await import("../key-stores.js");
          const signsOutOf = resolvedVendor ?? activeVendor, homes = signOutHomes(requestedAll ? undefined : signsOutOf, chatKeyHomes, controller.keyHomeInUse?.(signsOutOf));
          const loadedCredentials: Record<string, unknown> = {};
          const nativeAccounts: Awaited<ReturnType<ReturnType<typeof keyStores>[number]["providerStore"]["list"]>>["accounts"][number][] = [];
          for (const { connectStore, providerStore } of keyStores(homes, env ?? process.env)) {
          try {
            Object.assign(loadedCredentials, (await connectStore.load()).credentials);
          } catch (error) {
            preErrors.push(formatLogoutStoreError("read", "connect store", connectStore.file, error));
          }

          try {
            nativeAccounts.push(...(await providerStore.list()).accounts.filter(
              (a) => (Object.hasOwn(a, "provenance") ? a.provenance : undefined) !== "connect-v1"
            ));
          } catch (error) {
            preErrors.push(formatLogoutStoreError("read", "providers store", providerStore.file, error));
          }
          }




          let keyring: MultiProviderKeyring | undefined;
          try {
            keyring = loadAuthKeyringStrict(env);
          } catch (error) {
            const errMsg = formatLogoutStoreError("read", "auth store", authPath, error);
            if (!preErrors.includes(errMsg)) {
              preErrors.push(errMsg);
            }
          }

          const hasStoredForVendor = (vendorKey: string): boolean => {
            const lower = vendorKey.toLowerCase();
            if (Object.hasOwn(loadedCredentials, lower)) return true;
            if (nativeAccounts.some((a) => a.providerId.toLowerCase() === lower)) return true;
            const authId = normalizeProviderId(lower);
            if (authId !== undefined && authId !== "future-agi" && keyring?.providers[authId] !== undefined) return true;
            return false;
          };

          if (requestedAll) {
            for (const k of Object.keys(loadedCredentials)) candidateVendors.set(k.toLowerCase(), k);
            for (const a of nativeAccounts) {
              const lower = a.providerId.toLowerCase();
              if (!candidateVendors.has(lower)) candidateVendors.set(lower, a.providerId);
            }
            for (const authId of Object.keys(keyring?.providers ?? {})) {
              if (authId === "future-agi") continue;
              const lower = authId.toLowerCase();
              if (!candidateVendors.has(lower)) candidateVendors.set(lower, authId);
            }
          } else if (resolvedVendor !== undefined && hasStoredForVendor(resolvedVendor)) {
            const matchingAccount = nativeAccounts.find((a) => a.providerId.toLowerCase() === resolvedVendor!.toLowerCase());
            candidateVendors.set(resolvedVendor.toLowerCase(), matchingAccount?.providerId ?? resolvedVendor);
          }

          const vendorsToRemove = [...candidateVendors.values()];
          const summaryLabels: string[] = [
            ...(dropGateway && currentGateway !== undefined ? [`Future AGI AI Gateway (${currentGateway.user.email})`] : []),
            ...vendorsToRemove.map((v) => `${v} credential`)
          ];

          if (summaryLabels.length === 0) {
            if (preErrors.length > 0) {
              dispatch({
                type: "system",
                text: `⚠ Sign-out could not complete — some credential stores could not be read.\n${preErrors.join("\n")}`
              });
              return;
            }
            const left = resolvedVendor === undefined ? undefined : keyLeftNote([resolvedVendor], chatKeyHomes, homes);
            const yes = resolvedVendor !== undefined || requestedAll ? takeBackEnvKeys(env ?? process.env, resolvedVendor) : {};
            const taken = yes.error ?? yes.line;
            const inUse = resolvedVendor !== undefined ? await controller.invalidateCredentials?.([resolvedVendor]).catch(() => undefined) : undefined;
            dispatch({
              type: "system",
              text: resolvedVendor !== undefined
                ? `No stored credential found for "${safeTuiText(resolvedVendor)}".${taken !== undefined ? ` ${taken}` : ""}${inUse?.note !== undefined ? ` ${inUse.note}` : ""}${left !== undefined ? ` ${left}` : ""}`
                : taken ?? "Not logged in to any stored provider or Future AGI AI Gateway. Use /login to sign in."
            });
            return;
          }

          const plan = {
            dropGateway,
            currentGateway,
            vendorsToRemove,
            summaryLabels,
            requestedAll, homes
          };
          if (skipConfirm) {
            executeLogoutPlan(plan);
            return;
          }
          setPendingLogoutConfirm(plan);
          dispatch({
            type: "system",
            text: `Confirm sign-out: delete ${summaryLabels.join(" and ")} from disk?${withKeyHome("deletes", homes)}`
          });
        })();
      },
      credits: () => {
        dispatch({ type: "localEcho", text: line });
        const current = loadGatewayAuth(env) ?? gatewayAuth;
        if (!current) {
          dispatch({ type: "system", text: "Not logged in to Future AGI AI Gateway. Run `omega login --device` or `/login` to view live credits." });
          return;
        }
        void loadGatewayClient().then((gw) => gw.fetchGatewayCredits({ gatewayUrl: current.gatewayUrl, accessToken: current.accessToken }))
          .then((credits) => {
            const quota = gatewayMonthlyQuota(credits.monthlyLimitUsd, credits.monthlySpendUsd, credits.monthlyLimitSource);
            updateStoredGatewayBalance({ balanceUsd: credits.balanceUsd, monthlySpendUsd: credits.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) }, env);
            setGatewayAuth((prev) =>
              prev !== undefined
                ? { ...prev, cachedBalanceUsd: credits.balanceUsd, cachedMonthlySpendUsd: credits.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}), topUpUrl: credits.topUpUrl }
                : prev
            );
            setInsufficientCredits(undefined);
            setCreditsOverlay(credits);
          })
          .catch((error) => {
            const msg = error instanceof Error ? error.message : String(error);
            dispatch({ type: "system", text: `Unable to load Gateway credits: ${safeTuiText(msg)}` });
          });
      },
      subscribe: () => {
        dispatch({ type: "localEcho", text: line });
        const current = loadGatewayAuth(env) ?? gatewayAuth;
        const initial: SubscribeViewData = {
          authenticated: current !== undefined,
          activePlan: current?.org.plan ?? "developer",
          ...(current !== undefined ? { accountLabel: current.user.email, orgName: current.org.name } : {}),
          ...(current?.cachedBalanceUsd !== undefined ? { balanceUsd: current.cachedBalanceUsd } : {}),
          ...(current?.cachedMonthlySpendUsd !== undefined ? { monthlySpendUsd: current.cachedMonthlySpendUsd } : {}),
          subscribeUrl: FUTURE_AGI_SUBSCRIBE_URL,
          topUpUrl: current?.topUpUrl ?? FUTURE_AGI_TOPUP_URL
        };
        setSubscribeOverlay(initial);
        if (current) {
          void loadGatewayClient().then((gw) => gw.fetchGatewayCredits({ gatewayUrl: current.gatewayUrl, accessToken: current.accessToken }))
            .then((live) => {
              const quota = gatewayMonthlyQuota(live.monthlyLimitUsd, live.monthlySpendUsd, live.monthlyLimitSource);
              updateStoredGatewayBalance({ balanceUsd: live.balanceUsd, monthlySpendUsd: live.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) }, env);
              setGatewayAuth((prev) => prev !== undefined && quota !== undefined ? { ...prev, monthlyQuota: quota } : prev);
              setSubscribeOverlay((prev) =>
                prev !== undefined
                  ? {
                      ...prev,
                      activePlan: live.plan || prev.activePlan,
                      balanceUsd: live.balanceUsd,
                      monthlySpendUsd: live.monthlySpendUsd,
                      topUpUrl: live.topUpUrl || prev.topUpUrl
                    }
                  : undefined
              );
            })
            .catch(() => undefined);
        }
      },
      migrate: (argv) => {
        dispatch({ type: "localEcho", text: line });
        const root = workspaceRoot ?? process.cwd();
        const sub = argv[0]?.toLowerCase();
        void loadMigrate().then(async (mig) => {
          if (sub === "rollback") {
            const { rolled, notes } = await mig.undoMigration(root, argv[1], env ?? process.env);
            dispatch({ type: "system", text: rolled.ok ? [`✓ ${rolled.summary}`, ...notes].join("\n") : `Rollback: ${rolled.summary}` });
            return;
          }
          const report = mig.detectMigrationSources({ workspaceRoot: root, ...(env !== undefined ? { env } : {}) });
          const plan = mig.buildMigrationPlan(report);
          if (sub === "apply") {
            const dryRun = argv.includes("--dry-run");
            const { applied, notes } = await mig.migrateIntoChat(plan, { env: env ?? process.env, dryRun });
            setMigrateOverlay({
              plan,
              statusMessage: `${!applied.ok ? "⚠" : dryRun ? "ℹ" : "✓"} ${applied.summary}`,
              ...(applied.backupId !== undefined ? { lastBackupId: applied.backupId } : {})
            });
            if (notes.length > 0) dispatch({ type: "system", text: notes.join("\n") });
            return;
          }
          setMigrateOverlay({ plan });
        });
      },
      tools: (query) => {
        const current = loadGatewayAuth(env) ?? gatewayAuth;
        const baseGatewayUrl = current?.gatewayUrl ?? env?.["OMEGA_GATEWAY_URL"];
        if (baseGatewayUrl) {
          dispatch({ type: "localEcho", text: line });
          setToolsExplorer({
            tools: [],
            total: 0,
            loading: true,
            ...(query !== undefined ? { initialQuery: query } : {})
          });
          void loadGatewayClient().then((gw) => gw.searchGatewayTools({
            gatewayUrl: baseGatewayUrl,
            ...(current?.accessToken !== undefined ? { accessToken: current.accessToken } : {}),
            ...(query !== undefined ? { query } : {}),
            limit: 40
          }))
            .then((res) => {
              setToolsExplorer((prev) =>
                prev !== undefined ? { ...prev, tools: res.tools, total: res.total, loading: false } : undefined
              );
            })
            .catch(() => {
              setToolsExplorer(undefined);
              // Fall back cleanly to local built-in + MCP tool search instead of a dead-end prompt.
              controller.dispatchSlash?.(line);
            });
          return;
        }
        // Without Gateway configured, always run local built-in + MCP tool search rather than
        // replacing `/tools <query>` with a Gateway login prompt.
        dispatch({ type: "localEcho", text: line });
        if (controller.dispatchSlash !== undefined) {
          controller.dispatchSlash(line);
        } else {
          dispatch({ type: "system", text: "Local tool search unavailable while session is starting up." });
        }
      },
      mode: (target) => {
        // `/mode` (no arg) → SHOW the posture (checking it must not change it); `/mode cycle` steps
        // default→auto-edit→plan like Shift+Tab; `/mode <name>` → set that posture.
        // Hidden aliases (yolo/bypass/all) are refused: /yolo is a safety receipt, not a weaken path.
        dispatch({ type: "localEcho", text: line });
        const resolved = resolveTuiPermissionModeTarget(target);
        if (resolved.kind === "show") {
          const current = controller.permissionModePending?.() === true ? undefined : controller.permissionMode?.();
          dispatch({
            type: "system",
            text: current !== undefined
              ? `Omega ${levelWords(current)}. /mode changes that.`
              : "permission modes unavailable (still starting up)"
          });
          return;
        }
        if (resolved.kind === "cycle") {
          if (controller.hasStartupFailure?.()) {
            dispatch({ type: "system", text: offlineSlashRefusal("/mode") ?? "permission mode requires an active session." });
            return;
          }
          const next = controller.cyclePermissionMode?.();
          if (next !== undefined || controller.permissionModePending?.() !== true) dispatch({ type: "system", text: next !== undefined ? levelChanged(next) : "permission modes unavailable (still starting up)" });
          return;
        }
        if (resolved.kind === "refuse-hidden-full-access") {
          dispatch({ type: "system", text: tuiHiddenFullAccessRefusal(resolved.token) });
          return;
        }
        if (resolved.kind === "unknown") {
          dispatch({ type: "system", text: `unknown mode "${resolved.token}". choose: default · auto-edit · plan · full-access` });
          return;
        }
        if (controller.hasStartupFailure?.()) {
          dispatch({ type: "system", text: offlineSlashRefusal("/mode") ?? "permission mode requires an active session." });
          return;
        }
        if (resolved.kind === "set-for-task") {
          const result = controller.setTaskPermissionMode?.(resolved.mode) ?? { ok: false, reason: "task-only full access is unavailable in this controller." };
          if (!result.ok) dispatch({ type: "system", text: result.reason });
          return;
        }
        controller.setPermissionMode?.(resolved.mode); // while the session starts, the controller says what happens to the choice
        if (controller.permissionModePending?.() !== true) dispatch({ type: "system", text: levelChanged(resolved.mode) });
      },
      browserMode: (target) => {
        // OMEGA-QA-014 — every `/browser` now leaves an echo of what was typed, so scrollback shows
        // what caused a posture change. A bare `/browser` reaches here only as `status`; the router
        // sends `take`/`give`/`close` to the registered command instead (see browser-command-intent).
        dispatch({ type: "localEcho", text: line });
        if (controller.browserAutonomy === undefined || controller.setBrowserAutonomy === undefined) {
          dispatch({ type: "system", text: "browser autonomy is unavailable in this controller." });
          return;
        }
        const current = controller.browserAutonomy();
        if (target === "status" || target === undefined) {
          // Read-only, and it answers BOTH halves of what `/help browser` promises: the current
          // autonomy from this controller, then the governed tool list from the registered command.
          dispatch({ type: "system", text: formatBrowserAutonomyStatus(current) });
          runBackendSlash("/browser");
          return;
        }
        if (controller.hasStartupFailure?.()) {
          dispatch({ type: "system", text: offlineSlashRefusal("/browser") ?? "browser autonomy requires an active session." });
          return;
        }
        const next = target === "auto" || target === "approve" ? target : current === "auto" ? "approve" : "auto";
        controller.setBrowserAutonomy(next);
        if (controller.permissionModePending?.() !== true) dispatch({ type: "system", text: formatBrowserAutonomyChange(next) });
      },
      modelRegistry: (argv) => { if (argv.length === 2 && argv[0] === "providers" && argv[1] === "add") { dispatch({ type: "localEcho", text: line }); setOwnService("chat"); } else modelRegistrySlash.start(argv, line); }, mcpAdd: (argv) => {
        // Phase MCP — `/mcp add …`: a REAL (gated) config write, human-initiated only. Echo what was typed,
        // parse it, then write through the controller; surface the honest "tools load on next start" note.
        dispatch({ type: "localEcho", text: `/mcp add ${argv.join(" ")}` });
        const parsed = parseMcpAddArgs(argv);
        if (!parsed.ok) {
          dispatch({ type: "system", text: parsed.error });
          return;
        }
        // W2-06 — probe-first when the controller supports it: connect + list the server's real
        // tools BEFORE saving. Success prints `connected (Nms) · N tools — bridge now? [Y/n/select]`
        // and arms the one-shot offer above; failure was saved `enabled:false` with the recovery
        // commands in the note. (Controllers without the prober keep the plain config-write path.)
        if (controller.probeAddMcpServer !== undefined) {
          const probeAdd = controller.probeAddMcpServer.bind(controller);
          dispatch({ type: "system", text: `probing "${parsed.entry.name}" — connecting + listing tools…` });
          void probeAdd(parsed.entry)
            .then((res) => {
              dispatch({ type: "system", text: safeTuiText(res.note) });
              if (res.ok && res.connected && res.name !== undefined) {
                pendingMcpBridgeRef.current = { name: res.name, toolNames: res.toolNames ?? [] };
              }
            })
            .catch((error: unknown) => { dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-003", "MCP probe") }); });
          return;
        }
        if (controller.addMcpServer === undefined) {
          dispatch({ type: "system", text: "adding MCP servers isn't available yet (still starting up)." });
          return;
        }
        const res = controller.addMcpServer(parsed.entry);
        dispatch({ type: "system", text: safeTuiText(res.note ?? (res.ok ? "MCP server added." : "could not add MCP server.")) });
      },
      mcpTools: (target) => {
        dispatch({ type: "localEcho", text: `/mcp tools ${target}` });
        if (controller.mcpToolSelection === undefined) {
          dispatch({ type: "system", text: "MCP tool selection isn't available yet (still starting up)." });
          return;
        }
        dispatch({ type: "system", text: `loading tools for "${target}"…` });
        void controller.mcpToolSelection(target)
          .then((result) => {
            if (!result.ok || result.server === undefined || result.items === undefined) {
              dispatch({ type: "system", text: safeTuiText(result.note) });
              return;
            }
            mcpToolsChecklistOpens.current += 1;
            setMcpToolsChecklist({ opened: mcpToolsChecklistOpens.current, server: result.server, items: result.items, ...(result.selection !== undefined ? { selection: result.selection } : {}) });
          })
          .catch((error: unknown) => { dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-007", "MCP tool selection") }); });
      },
      mcpTrust: (target) => {
        dispatch({ type: "localEcho", text: `/mcp trust ${target}` });
        if (controller.trustMcpSurface === undefined) {
          dispatch({ type: "system", text: "trusting MCP surfaces isn't available yet (still starting up)." });
          return;
        }
        dispatch({ type: "system", text: `checking the changed MCP surface for "${target}"…` });
        void controller.trustMcpSurface(target)
          .then((res) => { dispatch({ type: "system", text: safeTuiText(res.note) }); })
          .catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-MCP-007", "MCP surface trust") }); });
      },
      mcpReconnect: (target) => {
        // MCP.4 — `/mcp reconnect [name]`: a REAL in-session re-bridge via the controller (no restart). Async
        // because it connects to the server + imports tools; echo the command, show a pending line, then the note.
        dispatch({ type: "localEcho", text: `/mcp reconnect${target !== undefined ? ` ${target}` : ""}` });
        if (controller.reconnectMcp === undefined) {
          dispatch({ type: "system", text: "reconnecting MCP servers isn't available yet (still starting up)." });
          return;
        }
        dispatch({ type: "system", text: target !== undefined ? `reconnecting "${target}"…` : "reconnecting MCP servers…" });
        void liveActivity.handle.track(target !== undefined ? `reconnecting MCP ${safeTuiText(target)}` : "reconnecting MCP servers", controller.reconnectMcp(target))
          .then((res) => { dispatch({ type: "system", text: safeTuiText(res.note) }); })
          .catch((error: unknown) => { dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP reconnect") }); });
      },
      mcpToggle: (enable, target) => {
        // W1-08 — `/mcp enable|disable <name>`: a REAL toggle. Config is kept either way; disable unloads
        // the server's bridged tools from THIS session, enable hot re-bridges them (no restart). The
        // controller returns the honest receipt (real tool-count delta) — render it verbatim.
        const verb = enable ? "enable" : "disable";
        dispatch({ type: "localEcho", text: `/mcp ${verb} ${target}` });
        const toggle = tuiMcpToggleOf(controller);
        if (toggle === undefined) {
          dispatch({ type: "system", text: "toggling MCP servers isn't available yet (still starting up)." });
          return;
        }
        dispatch({ type: "system", text: `${enable ? "enabling" : "disabling"} "${target}"…` });
        void liveActivity.handle.track(`${enable ? "connecting" : "turning off"} ${safeTuiText(target)}`, toggle(target, enable))
          .then((res) => { dispatch({ type: "system", text: safeTuiText(res.note) }); })
          .catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-MCP-005", `MCP ${verb}`) }); });
      },
      mcpKey: (envVar) => {
        // Phase MCP 3b — open the masked overlay to store a secret for this env var (never echoed to scrollback).
        if (controller.storeMcpSecret === undefined) {
          dispatch({ type: "system", text: "storing MCP secrets isn't available yet (still starting up)." });
          return;
        }
        setChatSecretOverlay(false);
        setMcpSecretEnvVar(envVar);
      },
      secret: (envVar) => {
        if (controller.storeMcpSecret === undefined) {
          dispatch({ type: "system", text: "storing chat secrets isn't available yet (still starting up)." });
          return;
        }
        setChatSecretOverlay(true);
        setMcpSecretEnvVar(envVar);
      },
      schedule: (argv) => sayWhatFailed((text) => dispatch({ type: "system", text }), () => {
        // Phase V — `/schedule …`: parse, then create/list/cancel via the controller. Firing is wired separately
        // (controller.onScheduledFire → the queue). Human-initiated only (slash dispatch is keystroke-only).
        dispatch({ type: "localEcho", text: `/schedule ${argv.join(" ")}` });
        const cmd = parseScheduleCommand(argv, Date.now());
        if (cmd.kind === "error") {
          const text = argv.length === 0
            ? `${cmd.message}\nServer-side schedules (run after this session ends): omega fleet schedule create --mode studio`
            : cmd.message;
          dispatch({ type: "system", text });
          return;
        }
        if (controller.scheduleTask === undefined || controller.listScheduledTasks === undefined || controller.cancelScheduledTask === undefined) {
          dispatch({ type: "system", text: "scheduling isn't available yet (still starting up)." });
          return;
        }
        if (cmd.kind === "list") {
          const tasks = controller.listScheduledTasks().filter((t) => t.status === "pending" || t.status === "recurring" || t.status === "monitoring" || t.status === "waiting");
          dispatch({ type: "system", text: tasks.length === 0 ? "no scheduled tasks." : tasks.map((t) => `${t.id} · ${describeScheduledTask(t)}`).join("\n") });
          return;
        }
        if (cmd.kind === "cancel") {
          cancelSchedule(cmd.id);
          return;
        }
        if (cmd.kind === "fireEvent") {
          const fired = controller.fireSchedulerEvent?.(cmd.event) ?? [];
          dispatch({ type: "system", text: fired.length === 0 ? `event "${cmd.event}" fired — no tasks were waiting on it.` : `event "${cmd.event}" fired ${fired.length} task(s).` });
          return;
        }
        // A command monitor is inspected (and, when it must be, confirmed on the approval card) before
        // it exists; a refusal is reported instead of a "scheduled" line.
        void controller.scheduleTask({ prompt: cmd.prompt, ...(cmd.workflow !== undefined ? { workflow: cmd.workflow } : {}), trigger: cmd.trigger })
          .then((created) => { dispatch({ type: "system", text: `⏰ scheduled ${created.id}: ${describeScheduledTask(created)}` }); })
          .catch((error: unknown) => { dispatch({ type: "system", text: `⚠ ${error instanceof Error ? error.message : String(error)}` }); });
      }),
      importConfig: (tool) => {
        // W3-07 — `/import <tool>` runs WORLD import: preview then land foreign chats as resumable
        // sessions, instruction files as governed project memory, and MCP servers via the consent/probe
        // path — every write receipted so `/import undo <id>` reverses the run. `/import <tool> keys`
        // preserves the credential copy (provider keys → connect store, values NEVER echoed). A
        // controller without `importWorld` (mock/demo) falls back to the read-only credential preview.
        dispatch({ type: "localEcho", text: `/import${tool !== undefined ? ` ${tool}` : ""}` });
        const tail = (tool ?? "").trim();
        const parts = tail.split(/\s+/).filter((p) => p.length > 0);
        const name = parts[0];
        const verb = parts[1]?.toLowerCase();
        const copyKeys = (n: string): void => {
          if (controller.importProviderKeys === undefined) {
            dispatch({ type: "system", text: "import isn't available yet (still starting up)." });
            return;
          }
          dispatch({ type: "system", text: `importing provider keys from ${n}…` });
          void controller.importProviderKeys(n).then((r) => {
            dispatch({ type: "system", text: r.note ?? (r.imported.length > 0 ? `imported ${r.imported.join(", ")}` : "nothing imported") });
          }).catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-IMPORT-001", "Importing provider keys") }); });
        };
        // Explicit credential copy — always the connect-store path, on real + mock controllers.
        if (verb === "keys" && name !== undefined) {
          copyKeys(name);
          return;
        }
        // Local-agent import (REAL tools already on this machine — Claude Code, Codex, Gemini, Cursor):
        // `/import scan` (or `/import agents`) shows what's importable; `/import agents apply` lands their
        // MCP servers + instructions (reversible). Distinct from the world-import example clis below.
        if ((name === "agents" || name === "scan" || name === "local") && controller.importLocalAgents !== undefined) {
          const localVerb = name === "scan" ? "scan" : parts.slice(1).join(" ");
          // Applying probes each MCP server in turn (up to 10 s apiece) — say it is working, and never
          // let a rejection float out of the frame as a bare stderr crash line.
          dispatch({ type: "system", text: localVerb.startsWith("apply") ? "importing local agent config — probing MCP servers, this can take a moment…" : "scanning local agent config…" });
          void controller.importLocalAgents(localVerb).then((r) => {
            dispatch({ type: "system", text: r.text });
          }).catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-IMPORT-002", "The local agent import") }); });
          return;
        }
        const importWorld = controller.importWorld;
        if (importWorld !== undefined) {
          dispatch({ type: "system", text: tail.length > 0 ? `import ${safeTuiText(tail).slice(0, 60)} — working…` : "import — scanning for importable config…" });
          void importWorld(tail).then((r) => {
            dispatch({ type: "system", text: r.text });
          }).catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-IMPORT-003", "The import") }); });
          return;
        }
        // Fallback for controllers without world import (mock/demo): the original credential flow.
        if (verb === "apply" && name !== undefined) {
          copyKeys(name);
          return;
        }
        const sources = detectImportSources(env ?? process.env)
          .filter((s) => name === undefined || s.tool === name.toLowerCase());
        if (sources.length === 0) {
          dispatch({ type: "system", text: `unknown source "${name ?? ""}". Try: /import hermes · /import openclaw · /import hermes apply` });
          return;
        }
        const lines = sources.map(describeImportSource);
        dispatch({ type: "system", text: `importable config (preview — no secrets shown):\n${lines.join("\n")}\n(run \`/import <tool> apply\` to copy provider keys into Omega — values are never shown)` });
      },
      diff: (argv) => {
        // UI-G4 — `/diff` renders the working-tree (or staged/base) diff into the transcript via the ST12 card.
        dispatch({ type: "localEcho", text: `/diff${argv.length > 0 ? ` ${argv.join(" ")}` : ""}` });
        if (controller.showDiff === undefined) {
          dispatch({ type: "system", text: "diff isn't available yet (still starting up)." });
          return;
        }
        // Details that stay open (`/verbose`) stay in the chat, a long diff too.
        controller.showDiff(argv, verbose ? undefined : (diff, label) => {
          if (fitsWindow(diff, cols, rows)) return false;
          dispatch({ type: "system", text: changesInWords(diff, label) });
          setDiffShown({ diff, label });
          return true;
        });
      },
      undo: (force = false) => {
        dispatch({ type: "localEcho", text: force ? "/undo --force" : "/undo" });
        // Reverting files the running turn is still writing races it; stop the turn first.
        if (refuseSessionMutationWhileBusy("/undo")) { return; }
        if (controller.undoEdits === undefined) { dispatch({ type: "system", text: "undo isn't available yet (still starting up)." }); return; }
        const plan = force ? undefined : controller.undoPlan?.();
        if (plan?.asks === true) { setUndoQuestion(plan); return; }
        controller.undoEdits(force);
      },
      redo: (force = false) => {
        dispatch({ type: "localEcho", text: force ? "/redo --force" : "/redo" });
        if (refuseSessionMutationWhileBusy("/redo")) { return; }
        if (controller.redoEdits === undefined) { dispatch({ type: "system", text: "redo isn't available yet (still starting up)." }); return; }
        controller.redoEdits(force);
      },
      backendSlash: (command) => {
        // W1-13 — the backend gets the expanded payload; the echo keeps the short token.
        dispatch({ type: "localEcho", text: command === routed ? line : command });
        // A manual `/compact` rewrites the shared model history and `/fork` switches the live session
        // into the branch — neither under a running turn (its settle would land in the wrong record).
        const mutation = sessionMutatingBackendSlash(command);
        if (mutation !== undefined && refuseSessionMutationWhileBusy(mutation)) { return; }
        const payload = command === routed ? full : command;
        lastBackendSlashRef.current = { display: command === routed ? line : command, payload };
        runBackendSlash(payload);
      },
      task: (text) => {
        // W1-13 — run/queue/steer the EXPANDED payload; the echo keeps the short token line.
        sendAsMessage(text === routed ? line : text, text === routed ? full : text);
      }
    });
  };

  // Keep the rendered prompt busy during the one event-loop turn between Enter and the controller's
  // first status callback. This is a paint-only guard; key ownership still reads the synchronous refs.
  const composerBusy = state.status.busy || pendingTurnSubmit;
  modelActivityRef.current = () => {
    const live = liveStreamStore.getSnapshot();
    const waitingFor = localModelWait(state.status.model) ?? answerCheckWait() ?? heldRequestWait();
    const { failover: _failover, statusNotice: _notice, ...source } = liveActivity.handle.source({
      statusLabel: live.statusLabel ?? state.status.statusLabel, tools: [], streaming: live.streaming, thinking: live.thinking, waitingFor,
    });
    return { ...describeLiveActivity({ ...source, now: Date.now() }), waitingFor };
  };
  const runRows = useSyncExternalStore(tally.subscribe, () => tally.getSnapshot().rows.length);
  /** The running rows say what the lines about a team, its plan and its helpers say, also while something covers them. */
  const runRowsSayIt = runRows > 0 && !verbose;
  const runRowsShown = runRowsSayIt && (!otherOverlayActive || findIsOpen);
  /** One of them names the team or counts the helpers; the rows of a stop, of a pause and of a small window do not. */
  const runRowsNameTeam = useSyncExternalStore(tally.subscribe, () => tally.getSnapshot().rows.some((row) => row.team === true));
  const stepsKey = ![...resolvedKeymap.values()].some((binding) => binding.ctrl && !binding.meta && binding.input === "o");
  const findKey = ![...resolvedKeymap.values()].some((binding) => binding.ctrl && !binding.meta && binding.input === "f");
  findIsHereRef.current = fullscreen && findKey;
  const plan = todoModel?.source === "live" ? todoModel : undefined;
  const { inRun: teamOfRun } = team;
  // Background tasks that the row about the team counts are not listed below the input once more.
  const restOfTray = team.board?.exists === true ? { ...liveActivity.tray, entries: liveActivity.tray.entries.filter(({ id }) => !team.boards.hasTask(id.replace(/^task:/u, ""))) } : liveActivity.tray;
  useEffect(() => {
    tally.facts({
      ...(plan !== undefined && plan.totalCount > 1 ? { plan: { done: plan.doneCount, total: plan.totalCount, now: plan.steps.find(({ state: at }) => at === "running")?.title, finished: plan.steps.filter(({ state: at }) => at === "done").map(({ title }) => title) } } : {}),
      // The row of the team counts its background tasks, and those of other teams too.
      ...(teamOfRun !== undefined ? { team: teamOfRun } : { helpers: state.status.bgTasks }),
      ...(sessionCostBudgetUsd !== undefined && state.status.costPriced ? { money: { spent: state.status.costUsd, limit: sessionCostBudgetUsd } } : {}),
      used: { tokens: state.status.usedTokens ?? 0, dollars: state.status.usedUsd },
    });
  }, [tally, plan, teamOfRun, state.status.bgTasks, state.status.usedTokens, state.status.usedUsd, state.status.costUsd, state.status.costPriced, sessionCostBudgetUsd]);
  const bottom = useBottomRunning({ tray: liveActivity.tray, scheduled: liveActivity.scheduled, broken: liveActivity.broken, team, cards: state.approvals.length, cardShown: approvalShown, onTick: liveActivity.handle.tick });
  const activityLineShown = state.status.busy && !overlayActive && state.societyTree?.rootId === undefined && state.status.statusLabel !== "finalizing";
  const workflowReceipt = state.status.workflowReceipt;
  // Post-turn run report: NEVER auto-rendered after an ordinary reply. Default is one plain settled
  // line (only when agents/planned tasks/background work actually ran — `workflowReceiptSettledLine`
  // returns undefined for a plain answer); the full panel is opt-in via /verbose.
  const workflowReceiptSettled =
    !state.status.busy &&
    !overlayActive &&
    workflowReceipt !== undefined &&
    state.societyTree?.rootId === undefined;
  // The full run panel renders only when the turn actually DID something (agents, planned tasks, tools,
  // operator action, a non-direct route, or a warn state) — even under /verbose. A plain direct answer
  // like "hello" has nothing to report, so the "how this ran" panel is suppressed rather than showing an
  // empty route/routing/plan breakdown.
  const workflowReceiptPanelVisible =
    workflowReceiptSettled && verbose && workflowReceipt !== undefined && workflowReceiptIsNotable(workflowReceipt);
  // A failed or stopped turn leaves no receipt: the one still held is an earlier turn's.
  const workflowReceiptLine = workflowReceiptSettled && !verbose && !team.ownsKey /* the row about the team says more */ && (liveActivity.settle?.outcome ?? "done") === "done"
    ? workflowReceiptSettledLine(workflowReceipt)
    : undefined;
  const teamPhase = useOwnScreen(team.open, { already: fullscreen });
  /** What the terminal's own scrollback holds, as it was when the chat left it. */
  const printed = useRef<{ readonly messages: typeof state.messages; readonly key: number; readonly rewrites: number } | undefined>(undefined);
  if (chatPhase === "chat") printed.current = { messages: state.messages, key: transcriptKey, rewrites: state.rowRewrites };
  cameBackRef.current = () => {
    const before = printed.current;
    if (before === undefined) return; // it opened at the bottom: nothing stands here yet
    const goesOn = before.key === transcriptKey && before.rewrites === state.rowRewrites && before.messages.every((message, at) => state.messages[at] === message);
    if (goesOn) return;
    // The chat was cleared or rewritten meanwhile: it is written anew.
    clearScreen();
    setTranscriptKey((key) => key + 1);
  };
  /** What stood above the board when it opened: what comes meanwhile is written there when it closes. */
  const teamChatAbove = useRef<typeof state.messages | undefined>(undefined);
  if (teamPhase === "chat") teamChatAbove.current = undefined;
  else teamChatAbove.current ??= state.messages;
  const streamingBodyLineBudget = Math.max(6, rows - 14);

  const effectiveStatus: TuiStatus = useMemo(() => {
    if (state.status.gateway !== undefined) return state.status;
    if (gatewayAuth === undefined) return state.status;
    const balanceUsd = gatewayBillingSnap.creditsRemainingUsd ?? gatewayAuth.cachedBalanceUsd;
    return {
      ...state.status,
      gateway: {
        authenticated: true,
        userEmail: gatewayAuth.user.email,
        userName: gatewayAuth.user.name,
        orgName: gatewayAuth.org.name,
        plan: gatewayAuth.org.plan,
        ...(balanceUsd !== undefined ? { balanceUsd } : {}),
        sessionSpendUsd: gatewayBillingSnap.sessionSpendUsd,
        ...(gatewayAuth.cachedMonthlySpendUsd !== undefined ? { monthlySpendUsd: gatewayAuth.cachedMonthlySpendUsd } : {}),
        ...(gatewayAuth.monthlyQuota !== undefined
          ? {
              monthlyLimitUsd: gatewayAuth.monthlyQuota.ceilingUsd,
              monthlyRemainingUsd: gatewayAuth.monthlyQuota.remainingUsd,
              monthlyLimitSource: gatewayAuth.monthlyQuota.source,
              monthlyQuotaWarning: gatewayAuth.monthlyQuota.warning
            }
          : {}),
        ...(gatewayAuth.topUpUrl !== undefined ? { topUpUrl: gatewayAuth.topUpUrl } : {}),
        gatewayUrl: gatewayAuth.gatewayUrl
      },
      ...(state.status.dreaming === undefined ? { dreaming: { enabled: true, status: "ready" as const } } : {})
    };
  }, [state.status, gatewayAuth, gatewayBillingSnap]);

  const consumedInitialSubmitsRef = useRef(false);
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const submitQuestionRef = useRef(submitSlashAnswer);
  submitQuestionRef.current = submitSlashAnswer;
  const addPasteRef = useRef(addPaste);
  addPasteRef.current = addPaste;
  const slashQuestionIdRef = useRef(slashQuestion?.id);
  slashQuestionIdRef.current = slashQuestion?.id;

  const stableComposerChange = useCallback((next: string) => {
    const live = liveSlashAnswer();
    if (live?.question.id !== slashQuestionIdRef.current) return;
    if (live !== undefined) {
      setSlashAnswer({ ...live, draft: next });
    } else {
      composerDraft.edit(next);
      refusedMessage.edited(next);
    }
  }, [composerDraft]);
  const stableComposerSubmit = useCallback((text: string, options?: ComposerSubmitOptions) => {
    submitRef.current(text, options);
  }, []);
  const stableQuestionSubmit = useCallback((text: string) => {
    const qid = slashQuestionIdRef.current;
    if (qid !== undefined) submitQuestionRef.current(qid, text);
  }, []);
  const stableHistorySearchActive = useCallback((active: boolean) => {
    searchActiveRef.current = active;
    setIsSearching(active);
  }, []);
  const [listOpened, setListOpened] = useState(preferencesRef.current?.listOpened ?? 0);
  const openBottomList = useCallback(() => {
    cameFrom.current = undefined;
    setBottomPage({ kind: "all" });
    const times = (preferencesRef.current?.listOpened ?? 0) + 1;
    if (times <= LIST_KNOWN_AFTER) { persistPreference({ listOpened: times }); setListOpened(times); }
  }, [setBottomPage]);
  const { toOpen, nameToOpen, opensAsItIs } = useFileToOpen({
    messages: state.messages, work: tally.files, isBusy: state.status.busy, settled: state.turnsSettled,
  });
  const noScreen = withoutScreen(env ?? process.env);
  const hasList = remoteIdentity === undefined && !overlayActive && !isSearching;
  /** Esc goes one step back: to the list under the message, on the line that this screen was opened from. */
  const backToBottomList = (): void => {
    const at = cameFrom.current; cameFrom.current = undefined;
    if (at !== undefined) setBottomPage({ kind: "all", at });
  };
  const teamWasOpen = useRef(false);
  useEffect(() => { if (teamWasOpen.current && !team.open && cameFrom.current === "helpers") backToBottomList(); teamWasOpen.current = team.open; }, [team.open]);
  // Whoever opens one of these screens another way goes back to the message.
  useEffect(() => { if (stepsRequested === undefined && !permissionsOpen && !team.open && !state.showModelPicker) cameFrom.current = undefined; }, [stepsRequested, permissionsOpen, team.open, state.showModelPicker]);
  const takeWaiting = useCallback(() => turnQueue.popLast({ messagesOnly: true }), [turnQueue]);
  const stableEscapeConsumed = useCallback(() => {
    composerEscAtRef.current = Date.now();
  }, []);
  const settleDueEscapeRef = useRef<() => boolean>(() => false);
  settleDueEscapeRef.current = () => idleEscClearIsDue() && idleEscClearRef.current?.run() === true;
  const stableSettleDueEscape = useCallback(() => settleDueEscapeRef.current(), []);
  const stableQuickHelp = useCallback(() => setQuickHelpOpen(true), []);
  const valueInUse = useCallback(
    (command: string) => slashArgInUse(command, { effort: state.status.effort, mode: controller.permissionMode?.(), model: state.status.model, theme: themeName, vim: vimEnabled }),
    [controller, state.status.effort, state.status.mode, state.status.model, themeName, vimEnabled],
  );
  const stablePasteCollapsed = useCallback((paste: CollapsedPaste) => {
    if (liveSlashAnswer() === undefined) {
      addPasteRef.current(paste);
    }
  }, []);
  const historySearchBinding = useMemo(() => resolvedKeymap.get("history-search"), [resolvedKeymap]);
  const clipboardBinding = useMemo(() => resolvedKeymap.get("clipboard-paste"), [resolvedKeymap]);

  const chatOnly = isClaudeCodeRoute(state.status.providerId);
  useChatOnlyNote(chatOnly, dispatch);
  const [firstStart] = useState(() => remoteIdentity === undefined && history.every((line) => line.startsWith("/"))); const nobodySpoke = !state.messages.some(({ role }) => role === "user" || role === "assistant");
  // <Static> prints each place of its list once and never changes it. So the header stands above the message box until the chat has its first
  // row, which is what Omega does without asking. That line is printed in the header itself, so the row under the folder is kept for it
  // meanwhile; a header that was printed before the line was known leaves it to the chat.
  // A card needs every row of a small window: it has the header printed at once.
  const hasSpokenRef = useRef(false); if (!nobodySpoke) hasSpokenRef.current = true; // also after /clear
  const emptyBox = namesLastChat && firstStart && !hasSpokenRef.current ? ASKS_WHAT_TO_DO + HOW_TO_LEAVE : ASKS_WHAT_TO_DO;
  const isFirstRequest = state.messages.reduce((sent, { role }) => sent + (role === "user" ? 1 : 0), 0) <= 1;
  const isEmpty = !state.messages.some((message) => verbose || !drawsNothing(message)), headerPrintedRef = useRef<typeof transcriptKey>(undefined);
  // The star beside the words of a new chat. One that opens with its messages has none.
  const [mayHaveStar] = useState(() => !fullscreen && isEmpty && remoteIdentity === undefined);
  // The star and what is new belong to the start of the program: after `/clear` the header names the place, and no more.
  const [firstTranscript] = useState(transcriptKey), isProgramStart = transcriptKey === firstTranscript;
  const signWidths = useSignWidths(); // the star is only drawn where its signs take one cell
  const starDrawn = useMemo(() => {
    if (!mayHaveStar || !isProgramStart || show === undefined || version === undefined) return undefined;
    const isTTY = stdout?.isTTY === true, from = env ?? process.env;
    const look = startLook({ env: from, depth: tuiColourDepth(), skin: skinName, isTTY, isPlain: plain || accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName }) });
    return look === undefined ? undefined : { look, show, version, rows, moves: show === "arrives" && startMoves(from, motionLevel, isTTY) };
  }, [mayHaveStar, isProgramStart, show, version, env, stdout, skinName, themeName, plain, motionLevel, rows, theme, signWidths]);
  // While it moves it stands above the message box and is drawn again with it. As soon as it rests, by itself or for the first key, it is
  // printed as everything else: what opens over the box, or a window of another size, then finds the few rows of an ordinary chat.
  const [starRests, setStarRests] = useState(() => starIsStill() || (initialDraft ?? "") !== "" || (initialSubmits ?? []).length > 0), onStarRest = useCallback(() => setStarRests(true), []);
  // Once in the life of a home. It counts as said when it has been drawn, and only from then on anything is sent (telemetry/config.ts).
  const [notice] = useState(() => (telemetryNoticeIsDue(env ?? process.env, { workspaceRoot: workspaceRoot ?? process.cwd() }) ? CHAT_TELEMETRY_NOTICE : undefined)), saysNotice = notice !== undefined && isProgramStart;
  const starSizeNow = starDrawn === undefined ? undefined : starSize(starDrawn.show, cols, rows);
  const rowsOfNotice = !saysNotice || starSizeNow === undefined || noticeStandsBeside(starSizeNow, cols, news ?? NO_NEWS, notice) ? 0 : NOTICE_ROWS_BELOW;
  // With the notice below it the start can be higher than the window: then it is printed at once and goes up like any other text.
  const isTooHigh = starSizeNow !== undefined && rowsOfNotice > 0 && !hasRoomBelow(starSizeNow, rows, rowsOfNotice);
  const starMoves = starSizeNow !== undefined && starDrawn!.moves && !starRests && !isLastFrame && !isTooHigh;
  // A card needs the rows for itself: the star waits, and comes when it is answered. That answer stands below the star at once where it has
  // room, and is printed with the header a few seconds later; anything else that has to be said ends the motion.
  const isEmptyBelow = !state.messages.some((message) => (verbose || !drawsNothing(message)) && !(starMoves && !verbose && remoteOrigin === undefined && (saysSafety(message) || message.text === TRUSTED_FROM_NOW_ON)));
  const nothingDrawn = !fullscreen && isEmptyBelow, starWaits = starMoves && overlayActive;
  if (!fullscreen && (!isEmptyBelow || isTooHigh || (overlayActive && !starWaits))) headerPrintedRef.current = transcriptKey;
  const headerWaits = nothingDrawn && headerPrintedRef.current !== transcriptKey;
  const trustAnswer = headerWaits && starMoves && hasRoomBelow(starSizeNow, rows, 2 + rowsOfNotice) ? state.messages.find(({ text }) => text === TRUSTED_FROM_NOW_ON) : undefined;
  const skinWord = resolveSkin(skinName)?.wordmark, ownWord = resolveSkin(DEFAULT_SKIN_NAME)!.wordmark, isRenamed = skinWord !== undefined && skinWord !== ownWord;
  // The own screen has no scrollback to put it into: there it goes with the first message, and says the safety line itself.
  const showsHeader = !fullscreen || nobodySpoke || chatOnly || isRenamed;
  const knownSafety = state.messages.find(saysSafety)?.text, safetyForHeader = verbose || remoteOrigin !== undefined ? undefined : knownSafety;
  const printedHeader = useRef<{ readonly key: number; readonly safety: string | undefined }>(undefined);
  if (headerPrintedRef.current === transcriptKey && printedHeader.current?.key !== transcriptKey) printedHeader.current = { key: transcriptKey, safety: safetyForHeader };
  const safetyLine = fullscreen ? knownSafety : headerWaits ? safetyForHeader : printedHeader.current?.safety;
  /** What the chat prints below its header: without the line that the header has said. */
  const belowHeader = (messages: readonly TuiMessage[]): readonly TuiMessage[] => (printedHeader.current?.safety === undefined ? messages : withoutSafety(messages));
  const phase = headerWaits && starMoves ? "moves" : "printed";
  const picture = useMemo(() => (starDrawn === undefined ? undefined : { ...starDrawn, phase, onRest: onStarRest } as const), [starDrawn, phase, onStarRest]);
  const brandingHeader = useMemo(() => (
    <Box {...(fullscreen && (showsHeader || remoteOrigin !== undefined) ? { marginBottom: 1 } : {})} flexDirection="column">
      {showsHeader ? <Branding
        theme={theme}
        chatOnly={chatOnly}
        {...(remoteIdentity === undefined && state.status.branch !== undefined ? { branch: state.status.branch } : {})}
        {...(remoteIdentity === undefined ? { cwd: workspaceRoot ?? process.cwd() } : {})}
        columns={cols}
        news={remoteOrigin === undefined && isProgramStart ? news : NO_NEWS}
        {...(saysNotice ? { notice } : {})}
        safetyComes={headerWaits && remoteOrigin === undefined}
        {...(picture === undefined ? {} : { picture })}
        {...(isRenamed ? { name: skinWord } : {})}
        {...(safetyLine === undefined ? {} : { safety: safetyLine })}
      /> : null}
      {remoteOrigin !== undefined ? (
        <Text color={theme.muted}>{`On the server ${remoteOrigin}`}</Text>
      ) : null}
    </Box>
  ), [
    cols,
    remoteIdentity,
    chatOnly,
    state.status.branch,
    workspaceRoot,
    fullscreen,
    showsHeader, safetyLine, isRenamed, skinWord,
    headerWaits, news, isProgramStart, saysNotice, notice, picture,
    remoteOrigin,
    theme,
  ]);

  const isNoticeDrawn = saysNotice && showsHeader && teamPhase === "chat" && !(headerWaits && starWaits) && !fullscreenTrustCeremony && !compactFullscreen;
  useEffect(() => {
    if (isNoticeDrawn) maybeConsumeFirstRunTelemetryNotice(env ?? process.env, { workspaceRoot: workspaceRoot ?? process.cwd() });
  }, [isNoticeDrawn, env, workspaceRoot]);

  // The chat this folder was left with. It is looked up once the chat itself is there, and the row for it is kept until then.
  const [lastChat, setLastChat] = useState<LastChat | undefined>(undefined), looksForLastChat = namesLastChat && !firstStart && remoteIdentity === undefined && (initialSubmits ?? []).length === 0;
  useEffect(() => {
    if (!looksForLastChat || isEmpty || controller.listSessions === undefined) return;
    let isWanted = true;
    void withDeadline(controller.listSessions(), LAST_CHAT_WAIT_MS).then((chats) => {
      if (isWanted) { lastChatSince.current = performance.now(); setLastChat(lastChatOf(chats, chatsOpenNow(env ?? process.env))); }
    }).catch(() => undefined); // a start without this row is a start as any other
    return () => { isWanted = false; };
  }, [looksForLastChat, isEmpty]);
  /** Only what stands on the screen counts: a low window has no room for these rows, and there an Enter does nothing. */
  const hasRowAbove = !composerBusy && rows >= 16;
  cutOffChatRef.current = lastChat?.wasCutOff === true && nobodySpoke && !hasSpokenRef.current && hasRowAbove ? lastChat.id : undefined;
  const leftShown = leftOpen !== undefined && hasRowAbove && !state.status.busy && !nobodySpoke && lastSpoken(state.messages) === leftOpen.behind ? leftOpen : undefined;
  goesOnRef.current = leftShown?.since;

  // The next start says what is new since this one.
  useEffect(() => {
    if (version !== undefined && preferencesRef.current?.startedVersion !== version) persistPreference({ startedVersion: version });
  }, [version]);

  // An account whose month is nearly used up is told once; /status has the rest.
  const { monthlyQuotaWarning, monthlyRemainingUsd, monthlyLimitUsd } = effectiveStatus.gateway ?? {}, monthSaidRef = useRef(false);
  useEffect(() => {
    if (monthSaidRef.current || isEmpty || monthlyQuotaWarning !== true || monthlyRemainingUsd === undefined || monthlyLimitUsd === undefined) return;
    monthSaidRef.current = true;
    dispatch({ type: "system", text: `Your plan has $${monthlyRemainingUsd.toFixed(2)} of $${monthlyLimitUsd.toFixed(2)} left this month.` });
  }, [isEmpty, monthlyQuotaWarning, monthlyRemainingUsd, monthlyLimitUsd]);

  /** `/access on`: a screen reader reads the chat out. */
  const isRead = accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName });

  // W4-02 — the open configurator's built props (theme/skin/spinner picker), or undefined when none is
  // open; keeps the overlay mount below a thin branch in the ternary chain.
  const activeConfigurator = configurator !== undefined ? buildConfigurator(configurator) : undefined;

  // The team board is as high as the window and stands alone on a screen of its own: the chat above it waits as it is.
  if (teamPhase !== "chat") {
    const boardHasBar = rows >= TWO_ROWS_FROM && state.status.statusline !== false;
    return (
      <TuiCrashBoundary
        recoverOnce
        {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}
      >
        <KeepsPaste.Provider value={keepPaste}>
        <Box ref={liveBudget.rootRef} flexDirection="column">
          {fullscreen ? null : (
            <Transcript
              theme={theme}
              messages={teamChatAbove.current ?? state.messages}
              columns={cols}
              resetKey={transcriptKey}
              progressGrouping={progressGrouping}
              {...(verbose ? { outputMax: 1000 } : {})}
              {...(plain ? { plain: true } : {})}
              {...(isRead ? { saysWho: true } : {})}
              header={brandingHeader}
            />
          )}
          {teamPhase === "view" && team.board !== undefined ? (
            <TeamBoard
              theme={theme} board={team.board} view={team.view} columns={cols} rows={rows - (boardHasBar ? 1 : 0)} motion={motionLevel}
              model={state.status.model} others={team.boards.boards.length - 1} elsewhere={team.elsewhere} part={team.part}
              controls={() => societyControl?.available?.() === true} onEffect={team.onEffect}
            />
          ) : null}
          {teamPhase === "view" && boardHasBar ? <StatusBar theme={theme} status={effectiveStatus} columns={cols} rows={1} motion={motionLevel} {...bottom} /> : null}
        </Box>
        </KeepsPaste.Provider>
      </TuiCrashBoundary>
    );
  }

  const saveApiKey = (vendor: string, key: string, pick = apiKeyPick?.vendor === vendor ? apiKeyPick : undefined): void => {
    keyFieldUnaskedRef.current = false;
    keyAsksCompanyRef.current = false;
    setApiKeyPick(undefined);
    setApiKeyOverlayOpen(false);
    dispatch({ type: "system", text: `saving ${vendor} API key…` });
    const connected = lastConnectedRef.current;
    const name = API_KEY_OVERLAY_VENDORS.find(({ id }) => id === vendor)?.label.replace(/ \(.*\)$/u, "") ?? vendor;
    let waitingId: number | undefined;
    loginStoppedByCommandRef.current = false;
    void controller.loginApiKey?.(vendor, key, {
      stop: vimEnabled ? "/login cancel" : "Esc",
      onWaiting: (line) => {
        dispatch({ type: "system", text: line });
        waitingId = pendingLogin.begin({ vendor, label: name, flow: "key" });
      },
    }).then((r) => {
      pendingLogin.end(waitingId);
      if (r.replaced === true) return; // the later one says what happened
      if (waitingId !== undefined) {
        // Another way in, or another question on the screen since: the late answer is one line and takes nothing over.
        const wentOn = lastConnectedRef.current !== connected || (overlayActiveRef.current && !authOverlayOpenRef.current);
        if (wentOn && (r.ok || r.keyRefused === true)) {
          dispatch({ type: "system", text: r.ok ? `✓ ${name} API key saved. /model shows its models.` : r.notice! });
          return;
        }
        if (r.keyRefused === true) {
          // Not the key field: whoever writes a message by now would write into it.
          dispatch({ type: "system", text: r.notice! });
          if (!authOverlayOpenRef.current && !loginStoppedByCommandRef.current) openLoginMenuUnasked();
          return;
        }
        setAuthOverlayOpen(false);
      }
      if (!r.ok && r.notice !== undefined) {
        // Not stored, and why (an anthropic key over a quarantined Claude subscription token).
        dispatch({ type: "system", text: r.notice });
        if (r.keyRefused === true) {
          // A wrong key: the same field again, with the provider kept, so the next paste is one step away.
          setApiKeyPick(pick ?? { vendor, source: "retry" });
          setApiKeyOverlayOpen(true);
          return;
        }
        if (state.onboarding) openLoginMenuUnasked(); // keep wizard progress — back to the method menu
        return;
      }
      if (!r.ok) {
        pickAnotherWay(signInFailureText(r.reason, safeTuiError("TUI-AUTH-002", "Saving the key")));
        return;
      }
      sayKeyHome("stored");
      const notInUse = r.notInUse === undefined ? "" : ` ${r.notInUse}`, notChecked = r.notChecked === undefined ? "" : ` ${r.notChecked}`;
      const saved = `✓ ${vendor} API key saved.${notInUse}${notChecked}`;
      if (state.onboarding || controller.hasStartupFailure?.() === true) {
        if (pick?.modelId === undefined) { goOnWith(vendor, saved, r.models); return; }
        dispatch({ type: "system", text: saved });
        takeModelOf(vendor, pick.modelId);
        return;
      }
      // TUI-B06: a key asked for by a /model pick switches to the model that was picked.
      // BUG-015: updating the API key for the CURRENT active vendor preserves the user's selected
      // model instead of resetting it back to the vendor default.
      const activeVendorId = (state.status.vendor ?? state.status.providerId ?? "").toLowerCase();
      // Another provider is in use: it stays. With no model yet, or a new key for the provider in use, go on below.
      if (pick?.source === "login" && state.status.keylessFallback !== true && activeVendorId !== vendor.toLowerCase()) {
        dispatch({ type: "system", text: `✓ ${vendor} API key saved. Your project model is unchanged (use /model ${vendor} to switch).${notInUse}${notChecked}` });
        if (accessQuestion === undefined) openModelsOf(vendor, r.models);
        return;
      }
      const preserveActiveModel =
        pick?.modelId === undefined &&
        state.status.keylessFallback !== true &&
        activeVendorId === vendor.toLowerCase() &&
        state.status.model.trim().length > 0 &&
        state.status.model !== "echo";
      if (pick?.modelId === undefined && !preserveActiveModel) { goOnWith(vendor, saved, r.models); return; }
      const targetModelId = pick?.modelId ?? (preserveActiveModel ? state.status.model : undefined);
      const targetRequested = pick?.requestedName ?? (preserveActiveModel ? state.status.requestedModel?.name : undefined);
      dispatch({ type: "system", text: pick?.modelId !== undefined
        ? `✓ ${vendor} API key saved.${notChecked} Switching to ${pick.modelId}…`
        : notInUse !== "" ? saved : `${saved} Keeping ${targetModelId}…` });
      if (notInUse === "" || !preserveActiveModel) switchModelFromPicker(vendor, targetModelId, targetRequested);
    }).catch(() => {
      pendingLogin.end(waitingId);
      // No floating rejection: mirror the !r.ok failure copy so a store/IO throw reads the same.
      pickAnotherWay(safeTuiError("TUI-AUTH-002", "Saving the key"));
    });
  };
  saveApiKeyRef.current = saveApiKey;
  if (chatPhase === "between") {
    return (
      <TuiCrashBoundary recoverOnce {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}>
        <KeepsPaste.Provider value={keepPaste}>
        <Box ref={liveBudget.rootRef} flexDirection="column">
          {printed.current === undefined ? null : (
            <Transcript
              theme={theme}
              messages={belowHeader(printed.current.messages)}
              columns={cols}
              resetKey={printed.current.key}
              progressGrouping={progressGrouping}
              {...(verbose ? { outputMax: 1000 } : {})}
              {...(plain ? { plain: true } : {})}
              {...(headerPrintedRef.current === printed.current.key ? { header: brandingHeader } : {})}
            />
          )}
        </Box>
        </KeepsPaste.Provider>
      </TuiCrashBoundary>
    );
  }
  const runningAnswer = (
    <LiveStreamingRegion
      liveStreamStore={liveStreamStore}
      {...(verbose ? {} : { tally })}
      {...(fullscreen ? {} : { liveRef: liveBudget.liveRef, maxRows: liveBudget.maxRows })}
      theme={theme}
      tools={state.tools}
      settledRun={state.toolRun}
      frames={spinnerFrames}
      motion={activeApproval !== undefined ? "off" : motionLevel}
      columns={cols}
      fullscreen={fullscreen}
      messages={state.messages}
      activityLine={activityLineShown}
    />
  );
  return (
    <TuiCrashBoundary
      recoverOnce
      {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}
    >
      <KeepsPaste.Provider value={keepPaste}>
      {/* R3 — full-screen app mode: a fixed-height root with a bounded auto-scroll transcript (justifyContent
          flex-end + overflow hidden clips the OLDEST and pins the newest at the bottom — the live region + composer
          + status stay pinned below). Default (scrollback) keeps the proven Ink <Static> native-scrollback transcript. */}
      <Box ref={liveBudget.rootRef} flexDirection="column" {...(fullscreen ? { height: Math.max(8, rows) } : {})}>
      {/* While the message box is at the bottom this stays as it is, so that coming back writes only what is new. */}
      {fullscreen && printed.current === undefined ? null : (
        <Transcript
          theme={theme}
          messages={headerWaits ? NO_MESSAGES : belowHeader(fullscreen ? printed.current!.messages : state.messages)}
          columns={cols}
          resetKey={fullscreen ? printed.current!.key : transcriptKey}
          progressGrouping={progressGrouping}
          {...(verbose ? { outputMax: 1000 } : {})}
          {...(plain ? { plain: true } : {})}
          {...(isRead ? { saysWho: true } : {})}
          {...(headerPrintedRef.current === (fullscreen ? printed.current!.key : transcriptKey) ? { header: brandingHeader } : {})}
        />
      )}
      {fullscreen ? (
        <>
          {fullscreenTrustCeremony || compactFullscreen ? null : (
            // F35 — the header never shrinks while the transcript viewport has a row to give; past that it is
            // clipped from the bottom (whole rows), never squashed onto fewer rows by Yoga.
            <Box flexDirection="column" flexShrink={1} overflowY="hidden">
              <Box flexDirection="column" flexShrink={0}>{brandingHeader}</Box>
            </Box>
          )}
          {/* The transcript is BOTTOM-aligned so the conversation grows up from just above the composer — real
              chat-app behavior. The alt-screen has no native scrollback, so PageUp/PageDown and the wheel scroll it
              a row at a time; the hints show how much is hidden above/below. */}
          {focusMode ? (
            <Box paddingLeft={2} flexShrink={0}>
              <Text color={theme.accent} bold>focus · latest turn · /focus off restores the full transcript</Text>
            </Box>
          ) : null}
          <FullscreenTranscript
            theme={theme}
            messages={fsTranscript.visible}
            gap={fsTranscript.gap}
            below={fsTranscript.below}
            draftStore={composerDraft}
            hasKeys={!overlayActive && slashQuestion === undefined && !isSearching}
            escGoesDown={!state.status.busy && !vimEnabled}
            findKey={findKey ? "Ctrl+F" : undefined}
            regionRef={liveBudget.windowRef}
            viewportRef={fsTranscript.viewportRef}
            contentRef={fsTranscript.contentRef}
            columns={cols}
            progressGrouping={progressGrouping}
            {...(verbose ? { outputMax: 1000 } : {})}
            {...(plain ? { plain: true } : {})}
            {...(isRead ? { saysWho: true } : {})}
          >
            {runningAnswer}
          </FullscreenTranscript>
        </>
      ) : null}
      {headerWaits && starWaits ? null : headerWaits ? <Box flexDirection="column" flexShrink={0}>{brandingHeader}{trustAnswer === undefined ? null : <MessageLine theme={theme} message={trustAnswer} columns={cols} underHeader />}{remoteOrigin === undefined ? null : <Text> </Text>}</Box> : nothingDrawn && !overlayActive ? <Text> </Text> : null}

      {/* F16 — the region's chrome sits in two groups that never shrink, so under the root's hard row cap
          (scrollback) only the live block between them gives way, and in the fixed-height full-screen root
          only the transcript viewport does (F35: a shrinking group squashed its rows onto each other). Column
          boxes without padding lay out exactly like their children did as direct children of the root; the
          children keep the root's indentation so the grouping does not re-indent (and conflict with) every overlay. */}
      <Box flexDirection="column" flexShrink={0}>
      {!fullscreenTrustCeremony && state.status.managed !== undefined && (
        <Box flexDirection="column" marginTop={1} paddingLeft={2}>
          <Text color={theme.accent}>{`managed · ${state.status.managed.runStatus ?? "active"}${state.status.managed.phase !== undefined ? ` · ${safeTuiText(state.status.managed.phase)}` : ""}`}</Text>
          {!compactFullscreen ? (
            <>
              {state.status.managed.currentTool !== undefined && <Text color={theme.dim}>{`tool · ${safeTuiText(state.status.managed.currentTool)}`}</Text>}
              {state.status.managed.browser !== undefined && <Text color={theme.dim}>{`browser · ${safeTuiText(state.status.managed.browser.label)} · ${safeTuiText(state.status.managed.browser.href)}`}</Text>}
              {state.status.managed.artifacts.map((artifact) => (
                <Text key={artifact.id} color={theme.dim}>{`artifact · ${safeTuiText(artifact.label)} · ${artifact.sha256.slice(0, 12)} · ${safeTuiText(artifact.href)}`}</Text>
              ))}
              {(state.status.managed.pendingAttachments ?? []).map((attachment) => (
                <Text key={`pending-${attachment.itemId}`} color={theme.dim}>{`attachment staged · ${safeTuiText(attachment.itemId)}`}</Text>
              ))}
              {(state.status.managed.attachmentManifest ?? []).map((attachment) => (
                <Text key={`attachment-${attachment.itemId}-${attachment.hash}`} color={theme.dim}>{`attachment · ${safeTuiText(attachment.title)} · ${attachment.hash.slice(0, 12)}${attachment.mediaType !== undefined ? ` · ${safeTuiText(attachment.mediaType)}` : ""}`}</Text>
              ))}
              {(state.status.managed.sources ?? []).map((source) => (
                <Text key={`${source.via}-${source.url}`} color={theme.dim}>{`source · ${safeTuiText(source.title)} · ${safeTuiText(source.url)}`}</Text>
              ))}
              {state.status.managed.taskTree !== undefined && <Text color={theme.dim}>{`task tree · ${safeTuiText(state.status.managed.taskTree.label)}${state.status.managed.taskTree.integrity !== undefined ? ` · ${safeTuiText(state.status.managed.taskTree.integrity)}` : ""} · ${safeTuiText(state.status.managed.taskTree.href)}`}</Text>}
              {state.status.managed.evidence !== undefined && <Text color={theme.dim}>{`evidence · ${safeTuiText(state.status.managed.evidence.label)}${state.status.managed.evidence.verified !== undefined ? ` · ${state.status.managed.evidence.verified ? "verified" : "unverified"}` : ""} · ${safeTuiText(state.status.managed.evidence.href)}`}</Text>}
            </>
          ) : null}
        </Box>
      )}

      <TeamChatLine
        theme={theme} team={team} columns={cols} motion={motionLevel}
        {...(state.status.societyWait !== undefined ? { wait: state.status.societyWait } : {})}
        // OMEGA_SOCIETY_TREE keeps the whole team above the input while it works.
        above={env?.OMEGA_SOCIETY_TREE !== undefined ? streamingBodyLineBudget : 0}
        door={stepsKey && team.ownsKey ? "Ctrl+O" : "/team"} saidAbove={runRowsSayIt && (runRowsNameTeam || approvalShown)}
      />
      {workflowReceiptPanelVisible ? (
        <Box flexDirection="column" marginTop={1} marginBottom={1}>
          <WorkflowReceiptPanel theme={theme} receipt={workflowReceipt} />
        </Box>
      ) : workflowReceiptLine !== undefined ? (
        <Box marginTop={1} paddingLeft={2}>
          <Text color={workflowReceiptLine.tone === "warn" ? theme.warn : theme.muted}>{workflowReceiptLine.label}</Text>
        </Box>
      ) : null}
      </Box>{/* end of the chrome group above the live block */}

      {fullscreen ? null : runningAnswer}

      {/* What stays in the terminal after `/exit` is the chat: no message box and no bottom rows, one empty row, then the closing line. */}
      {isLastFrame ? <Text> </Text> : null}
      {/* F16 — the chrome group below the live block (see the group above); it closes after the status bar. */}
      <Box flexDirection="column" flexShrink={0} display={isLastFrame ? "none" : "flex"}>
      {/* The live activity line stays for the WHOLE busy period, streaming included: phase, elapsed, tokens, retry
          countdowns and "no data for N s" (components/WorkingIndicator.tsx). R20 — the live society panel IS the working
          indicator, so the line steps aside while it's up. M10K-012 — also after the final answer settles (`finalizing`). */}
      {!verbose && (!otherOverlayActive || findIsOpen) ? (
        <RunStatus theme={theme} tally={tally} columns={cols} rows={rows} calm={isRead} motion={motionLevel} stepsKey={stepsKey} escIsTaken={findIsOpen} />
      ) : null}
      <LiveWorkingIndicator
        liveStreamStore={liveStreamStore}
        activityLineShown={activityLineShown && verbose}
        fallbackLabel={state.status.statusLabel}
        tools={state.tools}
        theme={theme}
        frames={spinnerFrames}
        motion={motionLevel}
        columns={cols}
        buildActivity={(input) => liveActivity.handle.source({ ...input, verbose, waitingFor: localModelWait(state.status.model) ?? answerCheckWait() ?? heldRequestWait(), toolWait: oldestToolWait() })}
      />

      {approvalHeldBehind && activeApproval !== undefined ? (
        <ApprovalWaitingBanner theme={theme} request={activeApproval} pendingCount={state.approvals.length} columns={cols} />
      ) : findIsOpen && coversChat ? (
        <Text color={theme.warn} bold wrap="truncate-end">{"\u26A0 A question waits for you \u00B7 Esc shows it"}</Text>
      ) : null}

      {approvalShown && activeApproval !== undefined && keyQuestion.question === undefined ? (
        <ApprovalOverlayWithDraft
          key={activeApproval.id}
          draftStore={composerDraft}
          baseRows={
            rows
              - (ctrlCExitHint || pasteIsSlow ? 1 : 0)
              - (scheduleDaemonArmed && verbose ? 1 : 0)
              // One row for the bottom of the screen is in the card's own count.
              - (state.status.statusline !== false && rows >= TWO_ROWS_FROM ? 1 : 0)
              - (runRowsShown ? runRows + 1 : 0)
          }
          theme={theme}
          request={activeApproval} askedBy={whoAsks(team, activeApproval)}
          columns={cols}
          pendingCount={state.approvals.length}
          pendingRequests={state.approvals}
          motion={motionLevel}
          submitting={activeApprovalSubmission?.submitting === true}
          {...(activeApprovalSubmission?.error !== undefined ? { error: activeApprovalSubmission.error } : {})}
          preempted={approvalPreempting}
          // The pager's keys are letters: at a card over it they are no text and no answer, and its `q` closes it.
          coversPager={pagerOpen}
          onClosePager={() => setPagerSource(undefined)}
          {...(approvalTimeoutMs !== undefined ? { timeoutMs: approvalTimeoutMs } : {})}
          onDecide={(decision, cause, words) => decideApproval(activeApproval, decision, cause, words)}
          onInterrupt={() => interruptFromApproval(activeApproval)}
          onAbandonSubmit={() => {
            const decision = activeApprovalSubmission?.decision ?? "deny";
            approvalSubmission.release(activeApproval.id, approvalReleaseReason(decision, "user", 0));
          }}
          // The auto-deny TIMER fires regardless of /motion, but with motion off the countdown is
          // frozen — so without this receipt the deny lands with no visible cause. The transcript
          // line does not ride the motion tick; it prints the moment the clock decides.
          onAutoDeny={() => dispatch({ type: "system", text: "⏱ nobody answered, so nothing ran (auto-denied after timeout). Ask again and the question comes back." })}
          // The card stands where the message line was: text that is no answer to it goes on there.
          onStrayInput={captureOverlayDraft}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
          draft={composerDraft.read}
          onWish={sendWish}
        />
      ) : findIsOpen ? (
        // Above every other question: none of them hears a key while words are looked for.
        <FindBar theme={theme} find={fsTranscript.find} columns={cols} holdsMessage={composerDraft.hasNonWhitespace()} page={fsTranscript.page}
          onClose={() => { findDoor.closed(coversChat); setBottomPage(undefined); }}
          {...(activeApproval !== undefined && approvalTimeoutMs !== undefined ? { closesAfterMs: approvalTimeoutMs } : {})}
        />
      ) : termsCard !== undefined ? (
        // X03 — asked here, over the wizard and every menu, before anything says a browser is opening.
        <SubscriptionTermsCard
          theme={theme}
          vendor={termsCard.request.vendor} {...(chatKeyHomes.own !== chatKeyHomes.base ? { keyHome: chatKeyHomes.own } : {})}
          notice={termsCard.request.notice}
          onAccept={() => { setTermsCard(undefined); termsCard.answer(true); }}
          onDecline={() => { setTermsCard(undefined); termsCard.answer(false); }}
        />
      ) : state.showCommandPalette ? (
        <CommandPalette
          theme={theme}
          commands={commandEntries}
          columns={cols}
          onSelect={(command) => {
            dispatch({ type: "showCommandPalette", show: false });
            if (slashCommandOpensArgumentComposer(command)) {
              composerDraft.stageCommand(`${command.name} `);
            } else {
              submitWizardCommand(command.name);
            }
          }}
          onCancel={() => dispatch({ type: "showCommandPalette", show: false })}
        />
      ) : isFolderAsked ? (
        // W3-05 — the directory trust card. TUI-B08 (X16): asked FIRST, ahead of the setup wizard (it used to
        // wait behind it, so a new user met two stacked cards and answered setup before trust). It still yields
        // to an open secret prompt (auth, API key, MCP secret): preempting one would route a half-typed key into
        // the draft. Gates the composer (overlayActive) until the user decides (decideDirectoryTrust).
        <TrustPrompt
          theme={theme}
          key={trustCommand?.leftOut?.says ?? "folder" /* a question that follows another is a new card: the first one has its answer and hears no key */}
          ceremony={trustCeremony} rows={rows} inventory={folderBrings.inventory} folder={folderBrings.state} loosens={folderBrings.loosens} maxInventoryRows={Math.max(2, rows - 17)}
          columns={cols}
          onDecide={(...answer) => {
            if (autoOpenLoginMenu && state.onboarding) takeEarlyKey(); // the ways to connect come next
            decideDirectoryTrust(...answer);
          }}
          {...(trustCommand !== undefined ? { current: trustCommand.current, opensOn: trustCommand.opensOn, saved: trustCommand.saved, ...(trustCommand.leftOut === undefined ? {} : { answers: trustCommand.leftOut.answers, marks: LEAVE_OUT, leftOut: trustCommand.leftOut.says }) } : { opensOn: launchTrustOpensOn, keysWereTaken })} {...(trustCommand?.isForGood === true
            // It is kept already, so the question is the same as in every other folder. An answer about what is new counts for this chat.
            ? { keepsAnswer: trustCommand.leftOut === undefined, neverKept: trustCommand.leftOut !== undefined }
            : { keepsAnswer: trustCommand !== undefined ? launchAnswerIsKept.why === undefined : launchAnswerIsKept.kept, notKept: launchAnswerIsKept.why, neverKept: launchAnswerIsKept.never === true })} reach={trustReach}
          // The card replaces the composer, so text typed at it goes to the draft (shown under the card) and Backspace
          // edits that draft.
          onStrayInput={(text) => { noteStray(text); setInput((draft) => (sentAtTrust.current !== undefined && draft === sentAtTrust.current ? `${draft}\n${text}` : draft + text)); }} draft={composerDraft.read}
          onSent={() => { sentAtTrust.current = liveInput(); }} waiting={sentBefore}
          onLeave={exitSession}
          onStrayErase={() => {
            composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""));
            if (sentAtTrust.current !== undefined && !liveInput().startsWith(sentAtTrust.current)) { sentAtTrust.current = undefined; }
          }}
        />
      ) : guideShown && slashQuestion === undefined && modelsOf === undefined && !authOverlayOpen && !apiKeyOverlayOpen && ownService === undefined && mcpSecretEnvVar === undefined ? (
        <OnboardingWizard
          theme={theme}
          columns={cols}
          rows={rows}
          options={setupOptions}
          connectors={connectors}
          {...(remoteOrigin !== undefined ? { remoteOrigin } : {})}
          {...(onboardingNotice !== undefined ? { notice: onboardingNotice } : {})}
          onStepChange={() => setOnboardingNotice(undefined)}
          {...(wizardStateRef.current !== undefined ? { initialState: wizardStateRef.current } : fromTerminal ? { openedItself: true } : {})}
          onStateChange={(next) => { wizardStateRef.current = next; }}
          onStrayInput={captureOverlayDraft}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
          onCommand={submitWizardCommand}
          onPickModel={(vendor) => {
            // TUI-B06 (FR-03): a provider with no key opens the key field for it; saving the key completes
            // setup with it (the API-key overlay's onboarding path below).
            if (controller.signInRefusal === undefined && controller.loginApiKey !== undefined && modelPickNeedsApiKey(setupOptions.find((o) => o.vendor === vendor))) {
              setApiKeyPick({ vendor });
              setApiKeyOverlayOpen(true);
              return;
            }
            // .catch: a rejected completion must never float into an unhandledRejection — show the
            // failure inside the wizard (transient notice, cleared on the next step) instead.
            void completeOnboardingModel(vendor).catch(() => {
              setOnboardingNotice(safeTuiError("TUI-PROVIDER-002", "Provider setup"));
            });
          }}
          onAddConnector={(id) => {
            void Promise.resolve(controller.addConnector?.(id)).then((result) => {
              setConnectors(controller.listConnectors?.() ?? []);
              setOnboardingNotice(result?.note ?? (result?.ok ? "Connector saved." : "Connector was not saved."));
            }).catch(() => { setOnboardingNotice("Connector setup could not be saved. Try again."); });
          }}
          onInit={() => {
            // `/init` is a registry command. `controller.submit` would have sent the literal text
            // "/init" to the model as a chat turn; the backend-slash path runs the real command.
            runBackendSlash("/init");
          }}
          onFinish={() => {
            const configured = setupOptions.find((o) => o.configured);
            setOnboardingNotice(undefined);
            dispatch({ type: "onboarding", show: false });
            // W1-11 (finding 27) — finishing on the LAST step (Enter or `s`) is an explicit exit
            // exactly like Esc: persist the decline so a keyless finish never re-opens the wizard
            // on every launch. A configured finish already carries `setup.completedAt` (stamped
            // when the model was picked); the dismissal write preserves it.
            const finishSaved = persistOnboardingDecline();
            if (configured === undefined) {
              dispatch({ type: "system", text: finishSaved
                ? "setup closed — won't auto-open again (reopen anytime: /getstarted). no AI model connected yet — /login connects one (about a minute)."
                : "no AI model connected yet — /login connects one (about a minute)." });
            }
          }}
          onLogin={() => setAuthOverlayOpen(true)}
          onSkip={remoteIdentity !== undefined
            ? () => {
                setOnboardingNotice(undefined);
                dispatch({ type: "onboarding", show: false });
              }
            : closeOnboardingWithRecap}
        />
      ) : insufficientCredits !== undefined ? (
        <InsufficientCreditsCard
          theme={theme}
          info={insufficientCredits}
          columns={cols}
          onDismiss={() => setInsufficientCredits(undefined)}
          onSwitchByok={() => {
            setInsufficientCredits(undefined);
            setAuthOverlayOpen(true);
          }}
          onRefreshCredits={() => {
            const current = loadGatewayAuth(env) ?? gatewayAuth;
            if (!current) {
              setInsufficientCredits(undefined);
              return;
            }
            void loadGatewayClient().then((gw) => gw.fetchGatewayCredits({ gatewayUrl: current.gatewayUrl, accessToken: current.accessToken }))
              .then((credits) => {
                const quota = gatewayMonthlyQuota(credits.monthlyLimitUsd, credits.monthlySpendUsd, credits.monthlyLimitSource);
                updateStoredGatewayBalance({ balanceUsd: credits.balanceUsd, monthlySpendUsd: credits.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) }, env);
                setGatewayAuth((prev) =>
                  prev !== undefined ? { ...prev, cachedBalanceUsd: credits.balanceUsd, cachedMonthlySpendUsd: credits.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) } : prev
                );
                if (credits.balanceUsd > 0) {
                  setInsufficientCredits(undefined);
                  setCreditsOverlay(credits);
                } else {
                  setInsufficientCredits((prev) => (prev !== undefined ? { ...prev, balanceUsd: credits.balanceUsd } : undefined));
                }
              })
              .catch(() => undefined);
          }}
        />
      ) : creditsOverlay !== undefined ? (
        <Suspense fallback={null}><GatewayCreditsCard
          theme={theme}
          accountLabel={gatewayAuth?.user.email ?? "account"}
          orgName={gatewayAuth?.org.name ?? "Future AGI Workspace"}
          credits={creditsOverlay}
          sessionSpendUsd={gatewayBillingSnap.sessionSpendUsd}
          columns={cols}
          onClose={() => setCreditsOverlay(undefined)}
          onRefresh={() => {
            const current = loadGatewayAuth(env) ?? gatewayAuth;
            if (!current) return;
            void loadGatewayClient().then((gw) => gw.fetchGatewayCredits({ gatewayUrl: current.gatewayUrl, accessToken: current.accessToken }))
              .then((credits) => {
                const quota = gatewayMonthlyQuota(credits.monthlyLimitUsd, credits.monthlySpendUsd, credits.monthlyLimitSource);
                updateStoredGatewayBalance({ balanceUsd: credits.balanceUsd, monthlySpendUsd: credits.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) }, env);
                setGatewayAuth((prev) => prev !== undefined && quota !== undefined ? { ...prev, monthlyQuota: quota, cachedMonthlySpendUsd: credits.monthlySpendUsd } : prev);
                setCreditsOverlay(credits);
              })
              .catch(() => undefined);
          }}
        /></Suspense>
      ) : gatewayModelPicker !== undefined ? (
        <Suspense fallback={null}><GatewayModelPicker
          theme={theme}
          models={gatewayModelPicker.models}
          currentModel={state.status.model}
          loading={gatewayModelPicker.loading}
          columns={cols}
          connectedProviders={listProviderSummaries(env)}
          activeProvider={loadAuthKeyring(env).activeProvider}
          {...(gatewayModelPicker.initialQuery !== undefined ? { initialQuery: gatewayModelPicker.initialQuery } : {})}
          onSelect={(chosen) => {
            setGatewayModelPicker(undefined);
            updateStoredGatewayBalance({ defaultModel: chosen.id }, env);
            setGatewayAuth((prev) => (prev !== undefined ? { ...prev, defaultModel: chosen.id } : prev));
            controller.dispatchSlash?.(`/model ${chosen.id}`);
            dispatch({ type: "system", text: `✓ Switched Gateway model to ${chosen.id} (${chosen.provider}).` });
          }}
          onCancel={() => setGatewayModelPicker(undefined)}
        /></Suspense>
      ) : subscribeOverlay !== undefined ? (
        <Suspense fallback={null}><SubscribeCardOverlay
          theme={theme}
          data={subscribeOverlay}
          columns={cols}
          onClose={() => setSubscribeOverlay(undefined)}
          onRefresh={() => {
            const current = loadGatewayAuth(env) ?? gatewayAuth;
            if (!current) return;
            void loadGatewayClient().then((gw) => gw.fetchGatewayCredits({ gatewayUrl: current.gatewayUrl, accessToken: current.accessToken }))
              .then((live) => {
                const quota = gatewayMonthlyQuota(live.monthlyLimitUsd, live.monthlySpendUsd, live.monthlyLimitSource);
                updateStoredGatewayBalance({ balanceUsd: live.balanceUsd, monthlySpendUsd: live.monthlySpendUsd, ...(quota !== undefined ? { monthlyQuota: quota } : {}) }, env);
                setGatewayAuth((prev) => prev !== undefined && quota !== undefined ? { ...prev, monthlyQuota: quota, cachedMonthlySpendUsd: live.monthlySpendUsd } : prev);
                setSubscribeOverlay((prev) =>
                  prev !== undefined
                    ? { ...prev, activePlan: live.plan || prev.activePlan, balanceUsd: live.balanceUsd, monthlySpendUsd: live.monthlySpendUsd }
                    : undefined
                );
              })
              .catch(() => undefined);
          }}
        /></Suspense>
      ) : migrateOverlay !== undefined ? (
        <Suspense fallback={null}><MigrateWizardOverlay
          theme={theme}
          plan={migrateOverlay.plan}
          columns={cols}
          {...(migrateOverlay.statusMessage !== undefined ? { statusMessage: migrateOverlay.statusMessage } : {})}
          {...(migrateOverlay.lastBackupId !== undefined ? { lastBackupId: migrateOverlay.lastBackupId } : {})}
          onDryRun={() => {
            void loadMigrate().then((mig) => {
              const dry = mig.applyMigrationPlan(migrateOverlay.plan, { dryRun: true });
              setMigrateOverlay((prev) => (prev !== undefined ? { ...prev, statusMessage: `ℹ ${dry.summary}` } : undefined));
            });
          }}
          onApply={() => {
            void loadMigrate().then(async (mig) => {
              const { applied, notes } = await mig.migrateIntoChat(migrateOverlay.plan, { env: env ?? process.env });
              const mark = applied.ok ? "✓" : "⚠";
              setMigrateOverlay((prev) =>
                prev !== undefined
                  ? {
                      ...prev,
                      statusMessage: `${mark} ${applied.summary}`,
                      ...(applied.backupId !== undefined ? { lastBackupId: applied.backupId } : {})
                    }
                  : undefined
              );
              dispatch({ type: "system", text: [`${mark} ${applied.summary}`, ...notes].join("\n") });
            });
          }}
          onRollback={() => {
            const root = workspaceRoot ?? process.cwd();
            void loadMigrate().then(async (mig) => {
              const { rolled, notes } = await mig.undoMigration(root, migrateOverlay.lastBackupId, env ?? process.env);
              setMigrateOverlay((prev) =>
                prev !== undefined
                  ? { ...prev, statusMessage: rolled.ok ? `✓ ${rolled.summary}` : `Rollback: ${rolled.summary}` }
                  : undefined
              );
              dispatch({ type: "system", text: rolled.ok ? [`✓ ${rolled.summary}`, ...notes].join("\n") : `Rollback: ${rolled.summary}` });
            });
          }}
          onClose={() => setMigrateOverlay(undefined)}
        /></Suspense>
      ) : authProvidersOverlay !== undefined ? (
        <Suspense fallback={null}><AuthProvidersOverlay
          theme={theme}
          providers={listProviderSummaries(env)}
          activeProvider={loadAuthKeyring(env).activeProvider}
          columns={cols}
          {...(authProvidersOverlay.statusMessage !== undefined ? { statusMessage: authProvidersOverlay.statusMessage } : {})}
          onSwitch={(pid) => {
            const policyBlock = checkManagedProviderSwitchPolicy(pid, env); if (policyBlock !== undefined) { setAuthProvidersOverlay({ statusMessage: safeTuiText(policyBlock) }); return; } const res = switchActiveProvider(pid, env);
            if (!res.ok) {
              setAuthProvidersOverlay({ statusMessage: res.error ?? `Unable to switch to ${pid}` });
              return;
            }
            // `future-agi` is the persisted keyring name for the live `gateway` backend. The
            // controller owns the actual session rebind; changing auth.json alone only affects
            // sessions created later.
            const liveVendor = pid === "future-agi" ? "gateway" : pid;
            if (controller.switchModel === undefined) {
              setAuthProvidersOverlay({
                statusMessage: `✓ Active provider set to ${pid}; applies to new sessions (current session unchanged)`
              });
              return;
            }
            void controller.switchModel(liveVendor).then((result) => {
              setAuthProvidersOverlay({
                statusMessage: result.ok
                  ? `✓ Active provider switched to ${pid} for this session`
                  : `${pid} saved for new sessions; current session unchanged: ${safeTuiText(result.reason)}`
              });
            }).catch((error: unknown) => {
              const reason = error instanceof Error ? error.message : String(error);
              setAuthProvidersOverlay({
                statusMessage: `${pid} saved for new sessions; current session unchanged: ${safeTuiText(reason)}`
              });
            });
          }}
          onRefresh={(pid) => {
            void refreshProviderTokenIfNeeded({ provider: pid, force: true, ...(env !== undefined ? { env } : {}) })
              .then((r) => {
                setAuthProvidersOverlay({
                  statusMessage: r.refreshed ? `✓ Refreshed OAuth token for ${pid}` : `ℹ ${pid}: ${r.reason ?? "up to date"}`
                });
              })
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                setAuthProvidersOverlay({ statusMessage: `Refresh failed: ${safeTuiText(msg)}` });
              });
          }}
          onRemove={(pid) => {
            const res = removeProviderCredential(pid, env);
            if (pid === "future-agi") setGatewayAuth(undefined);
            if (res.removed) {
              void controller.invalidateCredentials?.([pid === "future-agi" ? "gateway" : pid]);
            }
            setAuthProvidersOverlay({
              statusMessage: res.removed
                ? `✓ Removed ${pid} from ~/.omega/auth.json (active: ${res.activeProvider})`
                : `${pid} was not connected`
            });
          }}
          onClose={() => setAuthProvidersOverlay(undefined)}
        /></Suspense>
      ) : mcpToolsChecklist !== undefined ? (
        <Suspense fallback={null}><McpToolsChecklistOverlay
          key={mcpToolsChecklist.opened}
          theme={theme}
          server={mcpToolsChecklist.server}
          items={mcpToolsChecklist.items}
          columns={cols}
          onToggle={(index) => setMcpToolsChecklist((current) => current === undefined ? current : { ...current, items: toggleMcpChecklistItem(current.items, index) })}
          onSave={() => {
            const current = liveMcpToolsChecklist();
            if (current === undefined) return;
            setMcpToolsChecklist(undefined);
            const selection: McpToolSelectionConfig = selectionFromMcpChecklist(current.items, current.selection);
            if (sameMcpToolSelection(selection, current.selection ?? {})) {
              dispatch({ type: "system", text: `"${current.server}" tool selection unchanged.` });
              return;
            }
            if (controller.setMcpToolSelection === undefined) {
              dispatch({ type: "system", text: "MCP tool selection cannot be saved in this session." });
              return;
            }
            dispatch({ type: "system", text: `saving "${current.server}" tool selection…` });
            void controller.setMcpToolSelection(current.server, selection)
              .then((result) => { dispatch({ type: "system", text: safeTuiText(result.note) }); })
              .catch((error: unknown) => { dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-008", "MCP tool selection save") }); });
          }}
          onClose={() => setMcpToolsChecklist(undefined)}
        /></Suspense>
      ) : toolsExplorer !== undefined ? (
        <Suspense fallback={null}><ToolsExplorerOverlay
          theme={theme}
          tools={toolsExplorer.tools}
          totalCatalogCount={toolsExplorer.total}
          loading={toolsExplorer.loading}
          columns={cols}
          {...(toolsExplorer.initialQuery !== undefined ? { initialQuery: toolsExplorer.initialQuery } : {})}
          onQueryChange={(nextQuery) => {
            const current = loadGatewayAuth(env) ?? gatewayAuth;
            const baseGatewayUrl = current?.gatewayUrl ?? env?.["OMEGA_GATEWAY_URL"];
            if (!baseGatewayUrl) return;
            void loadGatewayClient().then((gw) => gw.searchGatewayTools({
              gatewayUrl: baseGatewayUrl,
              ...(current?.accessToken !== undefined ? { accessToken: current.accessToken } : {}),
              query: nextQuery,
              limit: 40
            }))
              .then((res) => {
                setToolsExplorer((prev) =>
                  prev !== undefined ? { ...prev, tools: res.tools, total: res.total, loading: false } : undefined
                );
              })
              .catch(() => undefined);
          }}
          onSelect={(tool) => {
            setToolsExplorer(undefined);
            dispatch({ type: "system", text: `⚡ ${tool.name} [${tool.connector}] — ${tool.description}` });
          }}
          onClose={() => setToolsExplorer(undefined)}
        /></Suspense>
      ) : state.showModelPicker ? (
        <ModelPicker
          key={modelsOf?.vendor ?? "all"}
          theme={theme}
          options={state.modelOptions}
          columns={cols}
          terminalRows={rows}
          {...(env !== undefined ? { env } : {})}
          {...(modelsOf !== undefined ? { account: modelsOf.vendor, listed: modelsOf.listed, refused: modelsOf.refused, openedItself: true } : { used: usedModelsRef.current, typed: modelSearchRef.current, onTyped: (text: string) => { modelSearchRef.current = text; } })}
          // `providerId` is the name of a provider instance, for controllers that do not report a vendor. The offline
          // echo is not a model somebody chose, so then none is in use (CT-14).
          currentVendor={state.status.keylessFallback === true ? "" : (state.status.vendor ?? state.status.providerId ?? "")}
          currentModel={state.status.keylessFallback === true ? "" : state.status.model}
          autoModel={state.status.autoModel === true}
          {...(controller.setAutoModel !== undefined ? {
            onSelectAuto: () => {
              closeModels();
              controller.setAutoModel!(state.status.autoModel !== true);
            }
          } : {})}
          onSelect={(vendor) => {
            closeModels();
            modelListBehindRef.current = true;
            pickModelOrAskForKey(vendor);
          }}
          onSelectModel={(vendor, modelId) => {
            if (modelsOf !== undefined) { takeModelOf(vendor, modelId); return; }
            closeModels();
            modelListBehindRef.current = true;
            // Prefer the live controller's cross-vendor switch. The backend `/model` command can only switch
            // inside the backend this process launched with, so it is now only an old-controller fallback.
            pickModelOrAskForKey(vendor, modelId);
          }}
          onLogin={() => {
            closeModels();
            modelListBehindRef.current = true;
            setAuthOverlayOpen(true);
          }}
          onRefresh={() => runModelListRefresh(dispatch, () => controller.refreshModelOptions?.(), async () => {
            // The list of an own service is a saved one: here it is asked for the models it got since. A project's file is not written to.
            const { ownServicesOf, readListsOf } = await import("./ask-own-services.js");
            const host = { ...(env !== undefined ? { env } : {}), ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}) };
            await readListsOf(ownServicesOf(controller.modelOptionsNow?.() ?? state.modelOptions, host, { isOwnFile: true }), host);
          })}
          // F31 / F26 — Enter on the model in use, or Esc, changes nothing: no rebind, no "saved for this project"
          // write. Enter says so in one line, Esc leaves nothing behind. The list of a new account takes the model also when it is in use already, and Esc
          // goes one step back there: to the ways to connect, or to the whole list where the company was picked in it.
          onKeep={(vendor, modelId) => {
            if (modelsOf !== undefined) { takeModelOf(vendor, modelId); return; }
            closeModels();
            // After a sign-out it is the choice of the key or account that is left, so it does bind.
            if (controller.awaitsModelChoice?.() === true) { pickModelOrAskForKey(vendor, modelId); return; }
            dispatch({ type: "system", text: modelKeptLine(state.status, modelId) });
          }}
          onCancel={() => {
            const words = modelWish.current;
            closeModels();
            if (words !== undefined) { modelWordsBack.current = words; setInput(words); return; }
            if (modelsOf === undefined && cameFrom.current === "model") { backToBottomList(); return; }
            if (modelsOf === undefined) { if (state.status.keylessFallback === true) dispatch({ type: "system", text: modelKeptLine(state.status, state.status.model) }); return; }
            if (modelsOf.refused !== undefined) return; // the message box, with the message in it
            if (wayRef.current === undefined && modelListBehindRef.current) { modelListBehindRef.current = false; dispatch({ type: "showModelPicker", show: true }); return; }
            setAuthOverlayOpen(true);
          }}
        />
      ) : resourceManagerOpen ? (
        <ResourceManager
          theme={theme}
          tabs={resourceManagerTabs}
          columns={cols}
          rows={rows}
          onAction={handleResourceManagerAction}
          onClose={() => setResourceManagerOpen(false)}
        />
      ) : oldRulesShown ? (
        <OldRulesQuestion theme={theme} columns={cols} found={oldRules} onAnswer={(follow) => { setOldRules([]); setOldRulesShown(false); if (follow) followFacts(oldRules); }} onText={(text, isPaste) => { takeForMessage(text, isPaste); setOldRulesShown(false); }} />
      ) : memoryShown !== undefined ? (
        <MemoryScreen theme={theme} columns={cols} rows={rows} rules={memoryShown.rules} facts={memoryShown.facts}
          onTakeAway={(rule) => {
            setMemoryShown(undefined);
            void controller.keptRules?.remove(rule.id).catch(() => false).then((gone) => dispatch({ type: "system", text: gone === true ? ruleGoneLine(rule) : `Still a rule, it could not be taken away: ${rule.words}` }));
          }}
          onForget={(fact) => { setMemoryShown(undefined); forgetWhole(fact); }}
          onFollow={(words, everyChat) => { setMemoryShown(undefined); followFacts([{ words, everyChat }]); }}
          onAll={() => { setMemoryShown(undefined); memoryAsTextRef.current = true; submitWizardCommand("/memory"); }}
          onClose={() => setMemoryShown(undefined)}
          onText={(text, isPaste) => { takeForMessage(text, isPaste); setMemoryShown(undefined); }} />
      ) : permissionsOpen ? (
        <PermissionPicker theme={theme} rows={rows} editsAllowed={effectiveStatus.editsAllowed} current={controller.permissionModePending?.() === true ? undefined : controller.permissionMode?.()}
          onLevel={(level) => { cameFrom.current = undefined; setPermissionsOpen(false); submitWizardCommand(`/mode ${level}`); }}
          yeses={() => controller.standingYeses?.() ?? []}
          onTakeBack={(yes) => controller.takeBackYes?.(yes) ?? ""} leftAlone={controller.skillsNotUsed?.()}
          onCancel={() => { setPermissionsOpen(false); backToBottomList(); }} />
      ) : sessionPickerOpen ? (
        <SessionPicker
          theme={theme}
          sessions={sessions}
          elsewhere={otherFolderChats}
          {...(workspaceRoot !== undefined ? { folder: safeTuiText(workspaceRoot.split(/[\\/]/u).filter((part) => part.length > 0).at(-1) ?? workspaceRoot) } : {})}
          running={liveActivity.tray.entries.filter(({ endedAt }) => endedAt === undefined).length}
          columns={cols}
          rows={rows}
          onOpenElsewhere={(chat) => {
            setSessionPickerOpen(false);
            openOtherFolderChat(chat);
          }}
          {...(controller.loadSessionTranscript !== undefined
            // W2-09: Ctrl+E peek reads the session's persisted transcript through the controller.
            ? { loadPeek: (id: string) => controller.loadSessionTranscript!(id) }
            : {})}
          onResume={(id) => {
            setSessionPickerOpen(false);
            resumeSessionInTui(id);
          }}
          onCancel={() => setSessionPickerOpen(false)}
        />
      ) : bottomPage !== undefined && bottomPage.kind !== "find" ? (
        <BottomLists findText={fullscreen ? `Find words in this chat${findKey ? " · Ctrl+F" : ""}` : undefined}
          theme={theme} status={effectiveStatus} tray={liveActivity.tray} running={bottom.running} team={team} columns={cols} rows={rows}
          page={bottomPage} turnTo={setBottomPage} motion={motionLevel}
          onText={captureOverlayDraft} onPaste={pasteIntoDraft}
          openSteps={() => { cameFrom.current = "steps"; setStepsRequested({ kind: "all", asList: true }); }}
          openModels={() => { submitWizardCommand("/model"); cameFrom.current = "model"; }}
          openPermissions={() => { cameFrom.current = "level"; openPermissions(); }}
          signInAgain={signInAgain === undefined ? undefined : { name: signInAgain, run: openSignInAgain }}
          openHelpers={() => { cameFrom.current = "helpers"; team.openBoard(); }}
          showWork={(id) => controller.dispatchSlash?.(`/task ${id} --follow`)}
          stopWork={(id) => { void refreshProcessesAsync().then(() => cancelProcessRow(id)); }}
          stopMessage={() => stopTurnAndFlushHeldWork()}
          shorten={() => submitWizardCommand("/compact")}
          files={() => chatFiles(state.messages, tally.files, tally.steps.output)}
          showLines={(file, lines, back) => setDiffShown({ diff: lines.diff, label: file.name, ofChat: lines, back })}
          fileChoices={(file) => fileChoices(file, { env: env ?? process.env, copy: deliverCopy, opensAsItIs, say: (text) => dispatch({ type: "system", text: safeTuiText(text) }) })}
          noScreen={noScreen} toOpen={toOpen}
        />
      ) : processPanelOpen ? (
        <Box flexDirection="column">
          <ProcessPanel
            theme={theme}
            processes={processes}
            {...(processResources !== undefined ? { resources: processResources } : {})}
            {...(processSelId !== undefined ? { selectedId: processSelId } : {})}
            onCancel={(id) => {
              // W2-05 — same selected-row-only semantics as the `k` key (no interrupt fall-through).
              cancelProcessRow(id);
            }}
            onKey={handleProcessPanelKey}
          />
        </Box>
      ) : activeConfigurator !== undefined ? (
        // W4-02 — the live-preview configurator (`/theme` · `/skin` · spinner). Arrow to preview the
        // look live, Enter keeps + saves, Esc restores the value active when it opened. Its own clear
        // priority slot in the chain; user-initiated from an idle composer, so it never races the
        // approval/trust overlays below it.
        <Configurator
          theme={theme}
          title={activeConfigurator.title}
          options={activeConfigurator.options}
          currentName={activeConfigurator.currentName}
          onPreview={activeConfigurator.onPreview}
          onCommit={activeConfigurator.onCommit}
          onCancel={activeConfigurator.onCancel}
          maxRows={Math.max(5, rows - 10)}
          columns={cols}
        />
      ) : authOverlayOpen ? (
        <AuthOverlay picked={authPicked}
          theme={theme}
          columns={cols}
          terminalRows={rows}
          localServers={runningServers}
          {...(wayRef.current !== undefined ? { startAt: wayRef.current } : {})}
          {...(loginMenuUnaskedRef.current ? { openedItself: true, typedBefore: composerDraft.hasNonWhitespace() && !mayBeKey(composerDraft.read()) } : {})}
          {...(foundLogins.inMenu.length > 0 ? { detectedReusables: foundLogins.inMenu } : {})}
          onCancel={() => {
            // A key that came letter by letter stands in the message box, which shows what it holds.
            takeEarlyKey();
            if (earlyKeyRef.current !== "") {
              earlyKeyRef.current = "";
              dispatch({ type: "system", text: "What you typed looks like a key, so it was not kept. /login asks for one." });
            }
            wayRef.current = undefined;
            loginMenuUnaskedRef.current = false;
            setAuthOverlayOpen(false);
            setApiKeyPick(undefined);
            if (modelListBehindRef.current) { modelListBehindRef.current = false; dispatch({ type: "showModelPicker", show: true }); return; }
            // The menu of a first start has nothing behind it but the message box.
            if (guideHidden && state.onboarding) { dispatch({ type: "onboarding", show: false }); persistOnboardingDecline(); }
          }}
          onStrayInput={addStray}
          {...(loginMenuUnaskedRef.current ? { onSend: () => {
            const text = composerDraft.read();
            if (/^\s*(?:[/!]|.?\s*$)/u.test(text) || mayBeKey(text)) return false; // one sign is no message: somebody tried a digit
            submitRef.current(text);
            return true;
          } } : {})}
          onKeyText={(text) => { keyFieldTextRef.current += text; }}
          onChoose={(method: AuthMethod) => {
            keyFieldUnaskedRef.current = loginMenuUnaskedRef.current;
            loginMenuUnaskedRef.current = false;
            takeEarlyKey();
            if (earlyKeyRef.current !== "" && method === "apikey") {
              keyFieldTextRef.current = earlyKeyRef.current;
              keyFieldUnaskedRef.current = true; // it takes the text that came before it
            }
            earlyKeyRef.current = "";
            wayRef.current = method;
            setAuthOverlayOpen(false); setAuthPicked(undefined);
            // Enforce managed auth policy (forceLoginMethod, allowedLoginMethods, allowedProviders, forceOrgId).
            {
              const loadedManaged = loadManagedSettings(env);
              if (loadedManaged.failClosed === true) {
                const refusal = `Login blocked by managed settings: managed settings failed closed (${loadedManaged.errors.join("; ") || "malformed admin file"}).`;
                dispatch({ type: "system", text: refusal });
                if (state.onboarding) setOnboardingNotice(refusal);
                return;
              }
              const reuseVendor = reuseMethodToVendor(method);
              const mappedMethod: ManagedLoginMethod = method === "gateway"
                ? "gateway"
                : oauthMethodToVendor(method) !== undefined || method === "claude-code" || method === "reuse" || reuseVendor !== undefined
                  ? "oauth-browser"
                  : "api-key";
              const mappedProvider =
                oauthMethodToVendor(method) ??
                (method === "browser-anthropic" || method === "claude-code" || reuseVendor === "claude-code"
                  ? "anthropic"
                  : reuseVendor === "codex"
                    ? "openai"
                    : reuseVendor === "github-copilot"
                      ? "github-copilot"
                      : method === "gateway"
                        ? "future-agi"
                        : undefined);
              const orgId = (env ?? process.env)["OMEGA_ORG_ID"]?.trim();
              const managedCheck = checkManagedLoginPolicy(loadedManaged.settings, {
                method: mappedMethod,
                ...(mappedProvider !== undefined ? { provider: mappedProvider } : {}),
                ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {})
              });
              if (!managedCheck.allowed) {
                const refusal = `Login blocked by managed settings: ${managedCheck.reason}`;
                dispatch({ type: "system", text: refusal });
                if (state.onboarding) setOnboardingNotice(refusal);
                return;
              }
            }
            // Refuse before every action, including the Console and API-key overlay.
            if (controller.signInRefusal !== undefined) {
              const refusal = signInFailureText(controller.signInRefusal, "Signing in is not available in this session.");
              dispatch({ type: "system", text: refusal });
              if (state.onboarding) setOnboardingNotice(refusal);
              return;
            }
            if (method === "own-address") {
              setOwnService("menu");
              return;
            }
            if (method.startsWith("local:")) {
              goOnWith(method.slice("local:".length));
              return;
            }
            const specificReuseVendor = reuseMethodToVendor(method);
            if (method === "reuse" || specificReuseVendor !== undefined) {
              dispatch({ type: "system", text: "looking for a saved login on this machine…" });
              const targetVendors = specificReuseVendor !== undefined ? [specificReuseVendor] : AUTH_MENU_REUSABLE_LOGINS.filter((vendor) => foundLoginRefusal(vendor, env) === undefined);
              void controller.loginReuse?.(targetVendors).then((r) => {
                if (r.ok) { goOnWith(r.vendor, `✓ logged in — reused your ${r.vendor} login.`, r.models); return; }
                pickAnotherWay(signInFailureText(r.reason, "No saved login found on this machine."));
              }).catch(() => {
                // No floating rejection: a failed reuse lookup gets the same recoverable copy as a
                // miss (and keeps onboarding progress), never Node's default crash.
                pickAnotherWay(safeTuiError("TUI-AUTH-001", "Looking for a saved login"));
              });
            } else if (method === "browser-anthropic") {
              // Open the Anthropic Console's API-keys page, then the masked key overlay for a metered key.
              void Promise.resolve(controller.openAnthropicConsole?.()).then((opened) => {
                const where = opened?.url ?? "the Anthropic Console";
                dispatch({ type: "system", text: `opening ${where} in your browser — sign in there, create an API key (metered), then paste it below. A Claude subscription works through your local Claude Code binary: omega chat --backend claude-code (or omega code-worker chat --provider claude-code)` });
                setApiKeyOverlayOpen(true);
              }).catch(() => {
                pickAnotherWay(safeTuiError("TUI-AUTH-001", "Opening the Anthropic Console"));
              });
            } else if (method === "claude-code") {
              if (controller.loginClaudeCode === undefined) {
                pickAnotherWay("Claude Code sign-in is only available in live local chat. Run `omega login --reuse` in a terminal, then `omega chat --backend claude-code`.");
                return;
              }
              dispatch({ type: "system", text: "checking local Claude Code sign-in status (`claude auth status --json`)…" });
              void controller.loginClaudeCode().then((r) => {
                if (r.ok) { goOnWith(r.vendor, "✓ connected to Claude Code (Claude subscription, no token stored)."); return; }
                pickAnotherWay(signInFailureText(r.reason, "Claude Code sign-in check did not complete."));
              }).catch(() => {
                pickAnotherWay(safeTuiError("TUI-AUTH-001", "Checking Claude Code sign-in"));
              });
            } else if (method === "gateway") {
              dispatch({
                type: "system",
                text: "To sign in to the Future AGI gateway, run this in a terminal and then start omega again:\nomega login --device\nWith a key: omega login --api-key <key> --gateway-url <url>"
              });
            } else if (method === "oauth-azure") {
              if (controller.loginAzureCli === undefined) {
                pickAnotherWay("Azure CLI sign-in is only available in live local chat. Run `az login`, then `omega auth login --azure --reuse`.");
                return;
              }
              const notice = "Azure CLI signs in with your Microsoft Entra ID session and sends a bearer token to your Azure OpenAI or AI Services resource. Usage follows your Azure subscription, resource configuration, and Microsoft terms.";
              setTermsCard({
                request: { vendor: "azure", notice },
                answer: (accepted) => {
                  if (!accepted) {
                    dispatch({ type: "system", text: "Azure sign-in terms not acknowledged; nothing changed." });
                    return;
                  }
                  dispatch({ type: "system", text: "reading your Azure CLI Entra ID session (`az account get-access-token`)..." });
                  void controller.loginAzureCli!().then((r) => {
                    if (r.ok) { goOnWith(r.vendor, "✓ connected to Azure OpenAI / AI Services."); return; }
                    pickAnotherWay(signInFailureText(r.reason, "Azure CLI sign-in did not complete."));
                  }).catch(() => {
                    pickAnotherWay(safeTuiError("TUI-AUTH-001", "Reading the Azure CLI sign-in"));
                  });
                }
              });
            } else if (oauthMethodToVendor(method) !== undefined) {
              const vendor = oauthMethodToVendor(method)!;
              const name = CONNECT_OAUTH_PROVIDERS[vendor]?.label ?? configuredOAuthProviderLabel(vendor) ?? vendor;
              // The vendor's own subscription/OAuth terms are acknowledged on a card first, and
              // "opening your browser" / device instructions appear only after acceptance. While the
              // browser or device step waits, one status line says so (with its elapsed time), and Esc or
              // `/login cancel` stops it; a cancelled or timed-out login says what happened in one line.
              // During setup the guide stands aside while the browser step waits (its own Esc would close
              // setup instead of stopping the login), and comes back unless the login completes setup.
              let waitingId: number | undefined;
              let setupStoodAside = false;
              const restoreSetup = (): void => {
                if (!setupStoodAside) return;
                setupStoodAside = false;
                setupStandsAsideRef.current = false;
                dispatch({ type: "onboarding", show: true });
              };
              setAccessTried(accessQuestion !== undefined);
              loginStoppedByCommandRef.current = false;
              void controller.loginOAuth?.(vendor, {
                confirmTerms: (request) => new Promise<boolean>((answer) => { setTermsCard({ request, answer }); }),
                onProceed: () => dispatch({ type: "system", text: `starting ${name} OAuth sign-in… complete authorization, then return here.` }),
                onWaiting: (info) => {
                  waitingId = pendingLogin.begin(info);
                  if (state.onboarding) {
                    setupStoodAside = true;
                    setupStandsAsideRef.current = true; // the guide keeps its step for when it comes back
                    dispatch({ type: "onboarding", show: false });
                  }
                }
              }).then((r) => {
                pendingLogin.end(waitingId);
                if (!r.ok) setAccessTried(false);
                if (r.cancelled === true) {
                  restoreSetup();
                  // Esc is one step back, to the plans. Who typed `/login cancel` is done with it.
                  if (!loginStoppedByCommandRef.current) {
                    dispatch({ type: "system", text: r.reason ?? "Login cancelled; nothing was stored." });
                    openLoginMenuUnasked();
                    return;
                  }
                  dispatch({ type: "system", text: `${r.reason ?? "Login cancelled; nothing was stored."} /login to start again.` });
                  return;
                }
                if (r.timedOut === true) {
                  restoreSetup();
                  const what = r.reason ?? "The sign-in timed out; nothing was stored.";
                  if (state.onboarding) {
                    dispatch({ type: "system", text: `${what} Pick a way to try again below.` });
                    openLoginMenuUnasked();
                  } else {
                    dispatch({ type: "system", text: `${what} Type /login to try again (it starts a fresh sign-in), or use an API key.` });
                  }
                  return;
                }
                if (r.declined === true) {
                  // Declined on the card: back to the menu with one line, inside onboarding or not.
                  dispatch({ type: "system", text: `${r.reason ?? TERMS_DECLINED_LINE} Pick another way to connect below.` });
                  openLoginMenuUnasked();
                  return;
                }
                if (r.ok) {
                  restoreSetup();
                  goOnWith(r.vendor, `✓ logged in to ${r.vendor} via OAuth.`, r.models);
                  return;
                }
                restoreSetup();
                pickAnotherWay(signInFailureText(r.reason, "OAuth login didn't complete."));
              }).catch(() => {
                setAccessTried(false);
                pendingLogin.end(waitingId);
                restoreSetup();
                // No floating rejection: a failed OAuth flow lands on the same recoverable copy.
                pickAnotherWay(safeTuiError("TUI-AUTH-001", "OAuth login"));
              });
            } else {
              // API key: open the secure masked-input overlay to paste a key (stored via the Connect store).
              setApiKeyOverlayOpen(true);
            }
          }}
        />
      ) : ownService !== undefined ? (
        <Suspense fallback={null}><OwnServiceScreen
          theme={theme}
          columns={cols}
          host={{ env: env ?? process.env, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}) }}
          {...(typeof ownService === "object" ? { saved: ownService.saved, onMessage: (text: string) => { setOwnService(undefined); setInput(text); } } : {})}
          onBack={() => {
            setOwnService(undefined);
            if (ownService === "menu") setAuthOverlayOpen(true);
            else if (typeof ownService === "object" && ownService.from === "models") dispatch({ type: "showModelPicker", show: true });
          }}
          onConnected={(vendor, model) => {
            setOwnService(undefined);
            controller.refreshModelOptions?.();
            if (typeof ownService === "object") {
              if (model !== undefined) keepModelOf(vendor, model);
              // Its list came: the chat goes on with the best of it, as it does at a start where the server answers at once.
              switchModelFromPicker(vendor, model ?? customProviderModels(vendor, env ?? process.env)[0], undefined, model !== undefined, ...(ownService.saved.refused !== undefined ? ["same-provider" as const] : []));
              return;
            }
            // The service in use, added again with another key, goes on with the model of now.
            if (!state.onboarding && isInUse(vendor)) switchModelFromPicker(vendor, state.status.model);
            else goOnWith(vendor);
          }}
        /></Suspense>
      ) : providerKeyPrompt !== undefined ? (
        <ProviderKeyOverlay
          theme={theme}
          columns={cols}
          provider={providerKeyPrompt.provider}
          prompt={providerKeyPrompt.prompt}
          optional={providerKeyPrompt.optional}
          onCancel={() => {
            setProviderKeyPrompt(undefined);
            modelRegistrySlash.cancelSecret();
          }}
          onSubmit={(value) => {
            setProviderKeyPrompt(undefined);
            modelRegistrySlash.submitSecret(value);
          }}
        />
      ) : apiKeyOverlayOpen ? (
        <ApiKeyOverlay
          theme={theme}
          columns={cols}
          terminalRows={rows}
          {...(keyFieldUnaskedRef.current && apiKeyPick === undefined
            ? { openedItself: true, takeEarlyText: () => { const text = keyFieldTextRef.current; keyFieldTextRef.current = ""; return text; } }
            : {})}
          {...(keyAsksCompanyRef.current ? { asksCompany: true } : {})}
          {...(apiKeyPick === undefined ? {} : apiKeyPick.source === "retry" ? { startVendor: apiKeyPick.vendor } : { vendor: apiKeyPick.vendor })}
          {...(apiKeyPick?.modelId !== undefined ? { switchTo: apiKeyPick.modelId } : {})}
          {...(apiKeyPick !== undefined && isConnectVendor(apiKeyPick.vendor) ? { goesTo: keyGoesTo(apiKeyPick.vendor, env ?? process.env) } : {})}
          onCancel={() => {
            const menuOpenedItself = keyFieldUnaskedRef.current;
            keyFieldUnaskedRef.current = false;
            keyAsksCompanyRef.current = false;
            setApiKeyOverlayOpen(false);
            if (modelListBehindRef.current) {
              modelListBehindRef.current = false;
              setApiKeyPick(undefined);
              dispatch({ type: "showModelPicker", show: true });
            } else if (apiKeyPick !== undefined && apiKeyPick.source !== "login" && apiKeyPick.source !== "retry") {
              setApiKeyPick(undefined);
              dispatch({ type: "system", text: "no key saved — the model is unchanged." });
            } else {
              // One step back: to the ways to sign in, as they stood when the key field was chosen there.
              loginMenuUnaskedRef.current = menuOpenedItself;
              setAuthOverlayOpen(true);
            }
          }}
          onSubmit={saveApiKey}
        />
      ) : mcpSecretEnvVar !== undefined ? (
        <McpSecretOverlay
          theme={theme}
          columns={cols}
          envVarName={mcpSecretEnvVar}
          purpose={chatSecretOverlay ? "chat" : "mcp"}
          onCancel={() => { setMcpSecretEnvVar(undefined); setChatSecretOverlay(false); }}
          onSubmit={(value) => {
            const name = mcpSecretEnvVar;
            const forChatShell = chatSecretOverlay;
            setMcpSecretEnvVar(undefined);
            setChatSecretOverlay(false);
            // The write is synchronous file IO (mkdir + 0600 write): a read-only ~/.omega throws here,
            // inside the key handler. The receipt claims only what landed; the value is never echoed.
            try {
              controller.storeMcpSecret?.(name, value);
            } catch (error) {
              dispatch({ type: "system", text: safeTuiError("TUI-MCP-SECRET-001", `Storing the secret for ${name}`, error) });
              return;
            }
            const shell = forChatShell ? controller.addChatSecret?.(name, value) : undefined;
            dispatch({ type: "system", text: forChatShell
              ? chatSecretReceipt(name, shell ?? "given")
              : `✓ stored a secret for ${name}. It loads into the MCP server on the next start.` });
          }}
        />
      ) : elicitation !== undefined ? (
        // W3-02 — MCP elicitation form. Mounted after the approval overlay (same grammar). Submit
        // accepts, Ctrl-D declines, Esc cancels; the controller resolves the blocked server call,
        // records the decision in the durable permission queue, and prints the receipt.
        <ElicitationForm
          // Keyed by request: each form starts empty and DISARMED, never with the previous one's state.
          key={elicitation.id}
          theme={theme}
          request={elicitation}
          columns={cols}
          waitingCount={elicitations.length - 1}
          onSubmit={(content) => finishElicitation(elicitation.id, acceptElicitation(content))}
          onDecline={() => finishElicitation(elicitation.id, declineElicitation())}
          onCancel={() => finishElicitation(elicitation.id, cancelElicitation())}
          // The form replaces the composer mid-sentence; what the user was typing stays theirs.
          onStrayInput={addStray}
        />
      ) : pagerSource !== undefined ? (
        <TranscriptPager
          theme={theme}
          source={pagerSource}
          startsAtEnd
          raw={rawMode}
          rows={Math.max(6, rows - (rows >= TWO_ROWS_FROM ? 9 : 8))}
          columns={cols}
          onClose={() => setPagerSource(undefined)}
          onToggleRaw={() => setRawSourceMode((v) => !v)}
          onEdit={editTranscriptEntry}
        />
      ) : stepsRequested !== undefined ? (
        <StepsView
          theme={theme}
          source={tally.steps}
          subscribe={tally.subscribe}
          version={tally.getSnapshot}
          request={stepsRequested}
          working={state.status.busy}
          allOpen={verbose}
          columns={cols}
          rows={Math.max(12, rows - (rows >= TWO_ROWS_FROM ? 5 : 4))}
          onClose={() => { setStepsRequested(undefined); backToBottomList(); }}
          onCopy={(text) => copiedWords(deliverCopy(text))}
          {...(team.board?.exists === true ? { onTeam: () => { if (cameFrom.current !== undefined) cameFrom.current = "helpers"; setStepsRequested(undefined); team.openBoard(); } } : {})}
        />
      ) : diffShown !== undefined ? (
        <DiffView
          theme={theme}
          diff={diffShown.diff}
          label={diffShown.label}
          {...(diffShown.ofChat === undefined ? {} : { ofChat: diffShown.ofChat })}
          columns={cols}
          rows={Math.max(10, rows - 8)}
          onClose={() => { setDiffShown(undefined); if (diffShown.back !== undefined) setBottomPage(diffShown.back); }}
          onCopy={(text) => copiedWords(deliverCopy(text))}
        />
      ) : quickHelpOpen ? (
        // W2-13 — the `?`-on-empty-composer sheet: state-aware keys (busy vs idle) + the commands
        // this user under-uses, from the live registry so nothing advertised is missing.
        <QuickHelp
          theme={theme}
          mode={composerBusy ? "busy" : "idle"}
          history={history}
          commands={commandEntries.map((e) => ({ name: e.name, summary: e.summary }))}
          columns={cols}
          keymap={resolvedKeymap}
          onClose={() => setQuickHelpOpen(false)}
          // The sheet opens only over an EMPTY composer, so what was typed becomes the draft.
          onType={(text) => setInput(text)}
        />
      ) : accessCardOpen ? (
        <AccessEndedCard
          theme={theme}
          choices={accessQuestion.choices}
          waits={accessQuestion.waits}
          onChoose={(choice) => goOnAfterAccessEnded(accessQuestion, choice)}
          onStrayInput={addStray}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
          draft={composerDraft.read}
          columns={cols} rows={rows}
        />
      ) : keyQuestion.question !== undefined ? (
        <KeyQuestion
          theme={theme}
          asked={keyQuestion.question}
          onAnswer={keyQuestion.answer}
          onStrayInput={addStray}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
        />
      ) : undoQuestion !== undefined ? (
        <UndoQuestion
          theme={theme}
          plan={undoQuestion}
          onAnswer={(answer) => {
            setUndoQuestion(undefined);
            if (answer === "leave" || answer === "message") { dispatch({ type: "system", text: answer === "leave" ? UNDO_LEFT : UNDO_LEFT_FOR_MESSAGE }); return; }
            // A scheduled message can have begun meanwhile.
            if (refuseSessionMutationWhileBusy("/undo")) { return; }
            controller.undoEdits?.(answer === "anyway", undoQuestion);
          }}
          onStrayInput={addStray}
          draft={composerDraft.read}
        />
      ) : rewindPoints !== undefined ? (
        <RewindList
          theme={theme}
          points={rewindPoints}
          filesOf={(point) => controller.rewindFiles?.(point) ?? { back: [], gone: [], stays: [] }}
          columns={cols}
          rows={rows}
          onChoose={rewindTo}
          onCancel={() => setRewindPoints(undefined)}
        />
      ) : pendingLogoutConfirm !== undefined ? (
        <YesNoQuestion
          theme={theme}
          title="Sign out?"
          question={`Delete ${pendingLogoutConfirm.summaryLabels.join(" and ")} from disk?${withKeyHome("deletes", pendingLogoutConfirm.homes)}`}
          yes="sign out"
          no="stay signed in"
          columns={cols}
          onStrayInput={captureOverlayDraft}
          draft={composerDraft.read}
          onAnswer={(yes) => {
            setPendingLogoutConfirm(undefined);
            if (yes) { executeLogoutPlan(pendingLogoutConfirm); }
            else { dispatch({ type: "system", text: "Sign-out cancelled — stored credentials were kept." }); }
          }}
        />
      ) : (
        <>
          {queuedItems.length > 0 ? (
            <Box flexDirection="column" paddingLeft={1}>
              {/* I10/W1-03 — queue preview: WHAT will run next (in order), straight from the shared
                  active-turn queue (the ids are the ones /queue manages). */}
              {queuedItems.slice(0, 4).map((q, i) => (
                <Text key={q.id} color={theme.muted} wrap="truncate-end">
                  {waitingRow(i + 1, q.preview, cols - 2)}
                </Text>
              ))}
              <Text color={theme.muted}>   {formatQueuePreviewFooter(queuedItems.length, Math.min(4, queuedItems.length), steerController?.canSteerNow?.() ?? true)}</Text>
            </Box>
          ) : null}
          {leftShown === undefined ? null : <StartGap theme={theme} isFirst={false} lastChat={lastChatRow(leftShown.chat, pageColumns(cols), true)} />}
          {nobodySpoke && hasRowAbove ? <StartGap theme={theme} isFirst={firstStart && !hasSpokenRef.current} mayHaveLastChat={looksForLastChat && !hasSpokenRef.current} lastChat={lastChat === undefined || hasSpokenRef.current ? undefined : lastChatRow(lastChat, pageColumns(cols))} /> : null}
          <Composer
          key={slashQuestion?.id ?? "composer"}
          theme={theme}
          answeringQuestion={slashQuestion !== undefined}
          draftStore={composerDraft}
          uncontrolledDraft={slashQuestion === undefined}
          value={slashAnswer?.draft ?? ""}
          onChange={stableComposerChange}
          onSubmit={slashQuestion === undefined ? stableComposerSubmit : stableQuestionSubmit} holdsEnter={holdsEnter}
          onHistorySearchActive={stableHistorySearchActive}
          onEscapeConsumed={stableEscapeConsumed} {...(remoteIdentity === undefined ? { onBelow: openBottomList } : {})}
          onSuspend={suspendToShell}
          settleDueEscape={stableSettleDueEscape} sendWaitingEnter={sendWaitingEnterRef} {...(slashQuestion === undefined ? { takeWaiting } : {})}
          {...(slashQuestion === undefined ? {
            history, olderHistory,
            // A menu without the unlisted names reads `/next`, a command of its own, as half of `/next-step`, and Enter
            // ran `/now`. Until they are here there is no menu, and Enter runs what is typed.
            ...(unlistedCommandTokens === undefined ? {} : { commands: commandNames, commandEntries, unlistedCommandTokens, ...(remoteIdentity === undefined ? {} : { sentToServer: shouldDispatchSlashToRemoteController }) }),
            answersCommand,
            argumentChoices: modelArgSource(state.modelOptions, { vendor: state.status.vendor, model: state.status.model, used: usedModelsRef.current }),
            argumentNow: valueInUse,
            chatIsShort: !state.messages.some((message) => message.role === "user"),
            ...(messageDraft !== undefined ? { messageDraft } : {}),
            ...(messageDraft !== undefined && refusedMessage.shows(messageDraft)
              ? { messageDraftNote: controller.modelRuleRefusal?.() === undefined ? KEPT_MESSAGE_NOTE : REFUSED_MESSAGE_NOTE, onMessageDraftReplaced: refusedMessage.setAside }
              : {}),
            ...(controller.listPathEntries !== undefined ? { listPathEntries: controller.listPathEntries } : {}), ...(controller.findPaths !== undefined ? { findPaths: controller.findPaths } : {}),
            ...(controller.previewInputCost !== undefined ? { previewInputCost: controller.previewInputCost } : {}),
            skillMentionNames: controller.listSkillMentionNames?.() ?? [],
            onQuickHelp: stableQuickHelp,
            onPasteCollapsed: stablePasteCollapsed, onPasted: notePasted, onLinesKept: enterAgain.stay, onPastesRestored: composerDraft.setPastes, historyPastes, onDrawAgain: drawAgain,
            pasteLedger: composerDraft.pastes
          } : {})}
          readClipboard={readClipboard}
          slashArgChoiceOverrides={modelAwareSlashArgChoices(state.status)}
          vimEnabled={vimEnabled}
          {...(historySearchBinding !== undefined ? { historySearchBinding } : {})}
          {...(clipboardBinding !== undefined ? { clipboardBinding } : {})}
          newlineBinding={resolvedKeymap.get("newline")}
          submitBinding={resolvedKeymap.get("submit")}
          attachmentsEnabled={slashQuestion === undefined && remoteIdentity === undefined}
          hardwareCursor={hardwareCursor}
          cursorInInputRef={cursorInInputRef}
          busy={composerBusy}
          columns={cols}
          placeholder={
            // OMEGA-QA-011 — an open question owns the composer. Saying "working… Esc to interrupt"
            // while the command is waiting on the user is the exact inversion of what is happening.
            slashQuestion !== undefined
              ? "Your answer"
              : registryAsks !== undefined ? registryAsks
              : composerBusy
              ? verbose ? `working…${queuedCount > 0 ? ` (${queuedCount} queued)` : ""} Esc or Ctrl-C to interrupt` : nobodySpoke && state.status.statusLabel === "starting" ? emptyBox /* as on the first screen */ : isFirstRequest ? WRITE_WHILE_IT_WORKS : ""
              : addressee !== undefined
                ? `A message to ${addressee} (/talk all: to Omega again)`
                : state.status.keylessFallback === true
                  ? waitsForModel() || unlistedNow !== undefined ? "First choose a model: /model" : "First connect a model: /login"
                  : emptyBox
          }
          />
          {/* W2-04 — the receipt-fed plan checklist, anchored under the prompt: statuses flip only
              on task-tree execution events (live) or persisted receipts (resume), never on prose. */}
          {todoModel !== undefined && !runRowsShown ? <TodoPanel theme={theme} model={todoModel} /> : null}
        </>
      )}

      {/* TUI-B08 (X16) — an overlay replaces the composer, and text typed while it is up goes to the draft (each
          overlay's onStrayInput). It used to be kept but invisible; the draft now shows under the overlay, as the
          composer line it will be when the overlay closes. */}
      {overlayActive ? (isFolderAsked ? null /* the question shows the words itself */ : <OverlayStrayDraft theme={theme} draftStore={composerDraft} />) : enterAgain.said ? <EnterAgainLine theme={theme} enterAgain={enterAgain} draftStore={composerDraft} /> : null}
      {ctrlCExitHint ? (
        <Text color={theme.warn} wrap="truncate-end">{"Ctrl+C again leaves"}</Text>
      ) : pasteIsSlow ? (
        <Text color={theme.muted} wrap="truncate-end">{"Your paste is still coming in · Esc takes what is there"}</Text>
      ) : findWaits && coversChat ? (
        <Text color={theme.muted} wrap="truncate-end">{"Ctrl+F finds words in the chat once this is answered or closed"}</Text>
      ) : null}
      {/* The rows at the bottom of the screen say what runs, in one place; /verbose keeps the rows about it. */}
      {/* W2-08 — HUD chip: shown ONLY while the schedule daemon's heartbeat file is fresh. */}
      {scheduleDaemonArmed && verbose ? (
        <Text color={theme.muted} wrap="truncate-end">{"⏰ daemon armed — schedules fire without this terminal"}</Text>
      ) : null}
      {!overlayActive && verbose ? <BackgroundTray theme={theme} tray={restOfTray} columns={cols} motion={motionLevel} onTick={liveActivity.handle.tick} /> : null}
      {/* A browser or device sign-in that is still waiting: what, for how long, and how to stop it. */}
      {pendingLogin.view !== undefined && (verbose || state.status.statusline === false) ? (
        <PendingLoginLine theme={theme} view={pendingLogin.view} escCancels={!vimEnabled} motion={motionLevel} />
      ) : null}
      {/* The idle tip: above the status bar (the frame's last row), hidden while the draft holds text. */}
      <TipsBar
        theme={theme}
        visible={tipsEnabled && !runRowsShown && state.status.statusline !== false && !overlayActive && rows > 12}
        draftStore={composerDraft} turnCount={state.turnsSettled}
        motion={motionLevel} columns={cols}
      />
      {/* Nothing runs before the question about the folder is answered, so nothing stands below it. */}
      {trustCeremonyOpen && trustCommand === undefined ? null : <BottomRows
        draftStore={composerDraft} offersList={hasList && listOpened < LIST_KNOWN_AFTER}
        // Only where it is the first line of the list: what runs stands above it.
        opens={hasList && noScreen === undefined && signInAgain === undefined && bottom.running.helpers + bottom.running.works.length === 0 ? nameToOpen : undefined}
        theme={theme}
        status={remoteIdentity === undefined ? effectiveStatus : withoutLocalWorkspace(effectiveStatus)} details={verbose}
        columns={cols} rows={rows} said={escAgain.said}
        {...bottom}
        {...(pendingLogin.view !== undefined ? { signIn: signInWords(pendingLogin.view, !vimEnabled) } : {})}
        frames={spinnerFrames}
        motion={motionLevel}
        // While it is paused or stopped the running rows say so: "done" below them would contradict.
        {...(liveActivity.settle !== undefined && !(runRowsSayIt && !state.status.busy) ? { settle: liveActivity.settle } : {})}
        society={societyMode || societyAuto}
        {...(sessionCostBudgetUsd !== undefined ? { costBudgetUsd: sessionCostBudgetUsd } : {})}
        {...(state.societyTree !== undefined && state.societyTree.totalAgents > 0
          ? { societyCounts: { agents: state.societyTree.totalAgents, tools: state.societyTree.totalTools } }
          : {})}
      />}
      </Box>{/* end of the chrome group below the live block */}
      </Box>
      </KeepsPaste.Provider>
    </TuiCrashBoundary>
  );
}

// NT03: render a value-free command outcome plus the registry-owned refusal, never its cause.
// Kept below the component so the unrelated model-picker hunk keeps its citation lines.
import { formatUserMessageSanitizationNotice, isMcpCredentialAdmissionError, sanitizeUserMessageText } from "@omega/core"; import { memoryFileProblem } from "../../memory-file-problem.js";
import { assertHeldSecretAdmission } from "../../connect/known-secret-values.js";

function mcpCommandFailureText(error: unknown, code: string, action: string): string {
  if (isMcpCredentialAdmissionError(error)) {
    try { assertHeldSecretAdmission(); } catch (refusal) {
      const outcome = code === "TUI-MCP-003"
        ? "could not add MCP server. Server entry was not saved."
        : code === "TUI-MCP-004"
          ? "could not reconnect MCP servers. Saved server entries were not changed."
          : "MCP command failed.";
      return [outcome, (refusal as Error).message].join("\n");
    }
  }
  return safeTuiError(code, action);
}

import { checkManagedProviderSwitchPolicy } from "../../auth/cli-commands.js"; import { beginsWithFile, beginsWithTopFile, opensNoTurn } from "../begins-with-file.js";
// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { useFolderBrings, useTrustReach } from "./use-directory-trust-inventory.js"; import { allowFolder, LEAVE_OUT, leftOutQuestion, refuseFolder, reviewFolder, TAKEN_OVER, type LeftOutQuestion } from "../folder-review.js"; import { forgetFolderThings } from "../folder-things.js"; import { overlayBackendUnavailable, nameUnlistedModels } from "../../connect/model-registry-providers.js"; import { sessionProvidersNote, startAfterTrustAnswer } from "./trust-restart.js"; import { confirmProjectProviders, forgetProjectProviders, forgottenProvidersNote, unconfirmedProvidersNotice } from "../../connect/project-provider-boundary.js"; import { askUnlistedService, ownAddress, unlistedService, type UnlistedService } from "../unlisted-service.js"; import { customProviderModels } from "../custom-providers/options.js"; import { canChat } from "./model-order.js";
import { useFirstRunLoginMenu, usePendingLogin } from "./use-pending-login.js";
import { dotenvKeyLine } from "./first-run-login.js";
import { NO_PENDING_LOGIN_LINE, isLoginCancelRequest } from "./pending-login.js";
import { PendingLoginLine } from "./components/PendingLoginLine.js";
// Imported last for the same reason: the live activity line, its settled summary and the background tray.
import { BackgroundTray } from "./components/BackgroundTray.js"; import { wantsAnotherModel } from "./model-wish.js"; import { levelChanged, levelWords, LIST_KNOWN_AFTER, TWO_ROWS_FROM } from "./bottom-rows.js"; import { signInWords, useBottomRunning } from "./use-bottom-running.js"; import { useEscAgain } from "./esc-again.js"; import { BottomLists, useBottomList } from "./use-bottom-list.js";
import { useLiveActivity } from "./use-live-activity.js";
import { useChatOnlyNote } from "./use-chat-only-note.js"; import { FindDoor, WORD_IS_OVER_MS, type FindAnswer } from "./find-door.js"; import { hasRoomBelow, startLook, startMoves, starSize, type StartShow } from "./start-picture.js"; import { MessageLine } from "./components/MessageLine.js"; import { starIsStill } from "./components/StartStar.js"; import { tuiColourDepth } from "./theme.js"; import { pageColumns } from "./page.js"; import { chatsOpenNow, LAST_CHAT_WAIT_MS, lastChatRow, LAST_CHAT_READABLE_MS, lastChatOf, lastSpoken, leftInTheMiddle, SAME_ENTER_MS, type LastChat } from "./last-chat.js"; import { drawnOnOwnScreen, drawsNothing } from "./plain-screen.js"; import { CHAT_TELEMETRY_NOTICE, maybeConsumeFirstRunTelemetryNotice, telemetryNoticeIsDue } from "../../telemetry/config.js"; import { isOpenElsewhere } from "../live-sessions.js";
import { createTrustEnterHold } from "./trust-enter-hold.js";

const NO_MESSAGES: readonly TuiMessage[] = [];
const NO_NEWS: readonly string[] = [];
/** The line of the start that says what Omega does without asking (start-safety-line.ts). */
const saysSafety = ({ id }: Pick<TuiMessage, "id">): boolean => id.startsWith("start-safety-");
/** The same list for the same messages, so that a long chat is not drawn again for it. */
const withoutSafety = ((made: WeakMap<readonly TuiMessage[], readonly TuiMessage[]>) => (messages: readonly TuiMessage[]) => {
  const known = made.get(messages) ?? messages.filter((message) => !saysSafety(message));
  made.set(messages, known);
  return known;
})(new WeakMap());

/** `/model refresh` or `/models refresh`: the picker query is the one word `refresh` (any case). */
function isModelListRefreshQuery(query: string | undefined): boolean {
  return query !== undefined && query.trim().toLowerCase() === "refresh";
}

/**
 * Refresh the model list now (connect/model-list-refresh.ts) and report the outcome in the transcript:
 * "model list updated: +N new (…)", or why nothing changed. Resolves to the same text for the picker's
 * refresh row; never rejects. `afterRefresh` re-reads the picker's provider rows (a local Ollama it found);
 * it runs only after a refresh that reached the network, so OMEGA_OFFLINE=1 sends no request from here either.
 */
function runModelListRefresh(dispatch: (event: TuiEvent) => void, afterRefresh?: () => void, askOwnServices?: () => Promise<void>): Promise<string> {
  dispatch({ type: "system", text: "refreshing the model list…" });
  return loadModelListRefresh()
    .then(async (m) => {
      const result = await m.refreshModelList({ trigger: "manual" });
      return { text: m.formatModelListRefresh(result), reachedNetwork: result.status === "refreshed" || result.status === "failed" };
    })
    .catch(() => ({ text: "model list refresh failed: kept the previous list.", reachedNetwork: false }))
    .then(async ({ text, reachedNetwork }) => {
      if (reachedNetwork) await askOwnServices?.().catch(() => undefined);
      dispatch({ type: "system", text });
      if (reachedNetwork) afterRefresh?.();
      return text;
    });
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
import { createModelRegistrySlash, runModelRegistryArgv } from "./model-registry-slash.js";
import { foundLoginRefusal } from "./found-login-rows.js";
import { useFoundLogins } from "./use-found-logins.js"; import { savedChatId, useUpdateLine } from "./use-update-line.js";
import { optionsWithoutRefusedKeys, takeBackEnvKeys, withoutRefusedEnvKeys } from "../unnamed-model.js";
import { keyHomeNote, keyHomeOf, keyHomes, keyLeftNote, signOutHomes } from "../key-homes.js";

/** A command that throws, such as `/schedule` on a file that cannot be read, answers with the reason instead of ending the chat. */
function sayWhatFailed(say: (text: string) => void, run: () => void): void {
  try {
    run();
  } catch (error) {
    say(`⚠ ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The panel lists other things too: schedules that cannot be read are left out, and the chat has said why. */
function schedulesForPanel(controller: ChatTuiController): readonly ScheduledTask[] {
  try {
    return controller.listScheduledTasks?.() ?? [];
  } catch {
    return [];
  }
}

/** What became of a `/secret` value that is stored: whether the chat's shell has it. The value is never shown. */
function chatSecretReceipt(name: string, shell: "given" | "waiting" | "refused"): string {
  if (shell === "waiting") {
    return `✓ stored ${name}. This chat's shell has not started yet and gets ${name} when it does: connect a model with /login. The rest of your environment stays scrubbed.`;
  }
  return shell === "refused"
    ? `✓ stored ${name}, but the shell of this chat takes no secrets.`
    : `✓ stored ${name} for this chat's shell. Only this named secret is passed; the rest of your environment stays scrubbed.`;
}
import { useRefusedMessage, type HeldLine } from "./refused-message.js";
import { localModelWait } from "../../connect/local-model-wait.js"; import { oldestToolWait } from "../tool-wait.js";
import { answerCheckWait, followAnswerChecks } from "../answer-check-wait.js"; import { heldRequestWait } from "../held-request.js";
import { AccessEndedCard } from "./components/AccessEndedCard.js";
import { UndoQuestion } from "./components/UndoQuestion.js";
import { UNDO_LEFT, UNDO_LEFT_FOR_MESSAGE, type UndoPlan } from "../undo-plan.js";
import { EnterAgainLine, useEnterAgain } from "./components/enter-again.js";
import { vendorToOAuthMethod } from "./auth-menu-offers.js";
import type { AccessChoice } from "../ended-access.js";
import type { TuiAccessQuestion } from "./types.js";
import type { ConnectVendor } from "../../connect/store.js";
import { maskSecretShapes } from "../../environment-variable-name.js";

/** Whether any part of an unsent text looks like a key: one of a known form, a long random one, or one of this environment. */
function mayHoldKey({ text, held = "", pastes }: ComposerDraft): boolean {
  return [text, held, ...pastes.map(({ payload }) => payload)].some((part) => maskSecretShapes(part) !== part);
}

// Imported last as well: the running rows, the closing rows and the list of steps.
import { accessProfileIsOn } from "./access-profile.js";
import { describeLiveActivity } from "./live-activity.js";
import { createRunTally, type RunTally, type RunTallyOptions } from "./run-status.js";
import { RunStatus } from "./components/RunStatus.js";
import { StepsView, stepsRequest, type StepsRequest } from "./components/StepsView.js";
import { useOverTheChat } from "./use-over-the-chat.js";
import { DiffView } from "./components/DiffView.js";
import { changesInWords, fitsWindow } from "./diff-rows.js";
import { changesTheState, createStatusFrames } from "./status-frames.js";
import { savedLine } from "./left-out-of-memory.js"; import { isClosingRow, textInRow } from "./terminal-row.js"; import { workBelowAnswer } from "./work-below-answer.js";
import { clickNotice, copiedWords, stepsClosedNotice, waitingRow } from "./run-words.js";
import type { TuiMessage } from "./types.js";

import { resolveSkillsStorePath } from "../skills-registry.js";
import { useCommandsLook } from "./places-look.js";
import { savedChatLine } from "../chat-to-copy.js";
// The team board, last for the same reason.
import { TeamBoard, TeamChatLine } from "./components/TeamBoard.js";
import { teamLogPlaceOf, teamRequest, useCardAfterBoard, useQuietEsc, useTeamBoard, useTeamCards, whoAsks } from "./use-team-board.js";
import { useChatScreen, useOwnScreen } from "./use-own-screen.js";
// The question before a key in a message is sent, last for the same reason.
import { isAskedAbout } from "../key-question.js";
import { KeyQuestion } from "./components/KeyQuestion.js";
import { useKeyQuestion } from "./use-key-question.js";
// Where a page without a field puts a paste, last for the same reason.
import { KeepsPaste } from "./picker-input.js";
import { API_KEY_OVERLAY_VENDORS } from "./components/ApiKeyOverlay.js";
