import path from "node:path";
import { deviceOfTerminal, giveKeysAway } from "./give-terminal.js";
import { useComposerDraft, type ComposerDraft } from "./composer-draft.js"; import { MessageLine, hasNoRow } from "./components/MessageLine.js"; import { omegaBegins } from "./who-speaks.js"; import { usePlace } from "./components/surface/place.js";
import { backgroundComposerDraftStore, memoryComposerDraftStore, type ComposerDraftStore } from "./composer-draft-store.js";
import { getProviderCredential } from "../../auth/keyring.js";
import { resolveVendorArgument, unknownVendorMessage, withVendorIds } from "../../connect/vendor-argument.js";
import { parseAutoModelArgument } from "../auto-model-selector.js";
import { offlineSlashRefusal } from "./backend-bridge.js";
import { NO_SESSION_STORE, registerTuiExitEpilogue, registerTuiLastWords, SAVE_DID_NOT_FINISH, waitingCommandsNotRun, type TuiExitSave } from "./exit-epilogue.js"; import { lastWords } from "./last-words.js"; import { guardScreen, setTerminalGuard, TERMINAL_RESTORE, terminalGuard } from "./terminal-guard.js"; import { hasNoRecord } from "../session-saves.js";
import { Box, Text, useApp, useInput, useStdin, useStdout, wrapsRows, type DOMElement, type Key } from "ink";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { detectReusableLoginEntries, reusableLoginPaths, type ReusableLoginEntry, type ReusableLoginVendor } from "../reusable-login.js";
import { ASKS_WHAT_TO_DO, Branding, cardFitsBeside, CardGap, chatsAtStart, FIRST_TRY, NOTICE_ROWS_BELOW, noticeStandsBeside, serversAtStart, StartGap, WRITE_WHILE_IT_WORKS } from "./components/Branding.js"; import { MARKED } from "./components/choice-hint.js";
import { FOCUS_DISABLE, FOCUS_ENABLE, noteTerminalFocus } from "./terminal-focus.js"; import { isClaudeCodeRoute } from "../claude-code-chat-only.js";
import { TuiCrashBoundary } from "./components/TuiCrashBoundary.js";
import { Transcript } from "./components/Transcript.js";
// FindBar loaded via laterScreen below.
import { FullscreenTranscript, JumpToBottom, type JumpPill } from "./components/FullscreenTranscript.js";
import { useFullscreenTranscript } from "./use-fullscreen-transcript.js"; import type { WaysDown } from "./scroll-rows.js"; import { stepsInWords, usualRows } from "./wheel-step.js"; import type { ScrollSpeedChoice } from "./components/ScrollSpeedList.js"; const scrollSpeedListScreen = laterScreen(() => import("./components/ScrollSpeedList.js").then((m) => m.ScrollSpeedList)), ScrollSpeedList = scrollSpeedListScreen.Screen; import { onlyWheelsHere } from "./pointing-devices.js";
import { createWorkFrames } from "./work-frames.js";
import { aroundAQuestion, streamActivity } from "./keys-at-once.js";
import { StreamingAssistant } from "./components/StreamingAssistant.js";
import { createLiveStreamStore, type LiveStreamSnapshot, type LiveStreamStore } from "./live-stream-store.js";
import { TipsBar } from "./components/TipsBar.js";
import { useLiveBlockBudget } from "./use-live-block-budget.js";
import { COMPOSER_ALT_ENTER_MS, disableFocusReporting, disableKeyboardEnhance, enableFocusReporting, enableKeyboardEnhance, isUnambiguousEscape, sanitizePastedText, whenWritten, writeTtyControlSequence } from "./terminal-input.js";
import { restoreTuiAfterStop, suspendTuiToShell } from "./suspend-to-shell.js";
import { Composer, type ComposerSubmitOptions } from "./components/Composer.js"; import { modelArgSource } from "./slash-arg-sources.js"; import { slashArgInUse } from "./slash-args.js";
const helpListScreen = laterScreen(() => import("./components/HelpList.js").then((m) => m.HelpList)), HelpList = helpListScreen.Screen;
import { AccessEndedCard } from "./components/AccessEndedCard.js";
import { modelLabel, modelOnScreen, StatusBar, type StatusBarProps } from "./components/StatusBar.js"; import { modelSaid } from "../model-name.js";
import type { InsufficientCreditsInfo } from "./components/InsufficientCreditsCard.js"; const insufficientCreditsCardScreen = laterScreen(() => import("./components/InsufficientCreditsCard.js").then((m) => m.InsufficientCreditsCard)), InsufficientCreditsCard = insufficientCreditsCardScreen.Screen;
import { laterScreen } from "./later-screen.js";
// Not `lazy`: one frame without a card would let the whole chat drop to the bottom row and jump back.
const accountsScreen = laterScreen(() => import("./components/AccountsScreen.js").then((m) => m.AccountsScreen)), AccountsScreen = accountsScreen.Screen;
const gatewayModels = laterScreen(() => import("./components/GatewayModelPicker.js").then((m) => m.GatewayModelPicker)), GatewayModelPicker = gatewayModels.Screen;
const signInCardScreen = laterScreen(() => import("./components/SignInCard.js").then((m) => m.SignInCard)), SignInCard = signInCardScreen.Screen;
const ownServiceScreen = laterScreen(() => import("./components/OwnServiceScreen.js").then((m) => m.OwnServiceScreen)), OwnServiceScreen = ownServiceScreen.Screen;
const themePickerScreen = laterScreen(() => import("./components/ThemePicker.js").then((m) => m.ThemePicker)), ThemePicker = themePickerScreen.Screen;
const statusLinePickerScreen = laterScreen(() => import("./components/StatusLinePicker.js").then((m) => m.StatusLinePicker)), StatusLinePicker = statusLinePickerScreen.Screen;
const sideThreadPanelScreen = laterScreen(() => import("./components/SideThreadPanel.js").then((m) => m.SideThreadPanel)), SideThreadPanel = sideThreadPanelScreen.Screen;
const societyLiveCardScreen = laterScreen(() => import("./components/SocietyLiveCard.js").then((m) => m.SocietyLiveCard)), SocietyLiveCard = societyLiveCardScreen.Screen;
const sessionPickerScreen = laterScreen(() => import("./components/SessionPicker.js").then((m) => m.SessionPicker)), SessionPicker = sessionPickerScreen.Screen;
import { TranscriptPager } from "./components/TranscriptPager.js";
const undoQuestionScreen = laterScreen(() => import("./components/UndoQuestion.js").then((m) => m.UndoQuestion)), UndoQuestion = undoQuestionScreen.Screen;
const resourceManagerScreen = laterScreen(() => import("./components/ResourceManager.js").then((m) => m.ResourceManager)), ResourceManager = resourceManagerScreen.Screen;
const diffViewScreen = laterScreen(() => import("./components/DiffView.js").then((m) => m.DiffView)), DiffView = diffViewScreen.Screen;
const processPanelScreen = laterScreen(() => import("./components/ProcessPanel.js").then((m) => m.ProcessPanel)), ProcessPanel = processPanelScreen.Screen;
const memoryScreenLoader = laterScreen(() => import("./components/MemoryScreen.js").then((m) => m.MemoryScreen)), MemoryScreen = memoryScreenLoader.Screen;
const thingsScreenLoader = laterScreen(() => import("./components/ThingsScreen.js").then((m) => m.ThingsScreen)), ThingsScreen = thingsScreenLoader.Screen;
const rewindListScreen = laterScreen(() => import("./components/RewindList.js").then((m) => m.RewindList)), RewindList = rewindListScreen.Screen;
const permissionPickerScreen = laterScreen(() => import("./components/PermissionPicker.js").then((m) => m.PermissionPicker)), PermissionPicker = permissionPickerScreen.Screen;
const speedPickerScreen = laterScreen(() => import("./components/SpeedPicker.js").then((m) => m.SpeedPicker)), SpeedPicker = speedPickerScreen.Screen;
const effortPickerScreen = laterScreen(() => import("./components/EffortPicker.js").then((m) => m.EffortPicker)), EffortPicker = effortPickerScreen.Screen;
const oldRulesQuestionScreen = laterScreen(() => import("./components/OldRulesQuestion.js").then((m) => m.OldRulesQuestion)), OldRulesQuestion = oldRulesQuestionScreen.Screen;
const editorQuestionScreen = laterScreen(() => import("./components/EditorQuestion.js").then((m) => m.EditorQuestion)), EditorQuestion = editorQuestionScreen.Screen;
const quickHelpScreen = laterScreen(() => import("./components/QuickHelp.js").then((m) => m.QuickHelp)), QuickHelp = quickHelpScreen.Screen;
const activeGoalBannerScreen = laterScreen(() => import("./components/ActiveGoalBanner.js").then((m) => m.ActiveGoalBanner)), ActiveGoalBanner = activeGoalBannerScreen.Screen;
const GatewayCreditsCard = lazy(() => import("./components/GatewayCreditsCard.js").then((m) => ({ default: m.GatewayCreditsCard })));
const ToolsExplorerOverlay = lazy(() => import("./components/ToolsExplorerOverlay.js").then((m) => ({ default: m.ToolsExplorerOverlay })));
const McpToolsChecklistOverlay = lazy(() => import("./components/McpToolsChecklistOverlay.js").then((m) => ({ default: m.McpToolsChecklistOverlay })));
const MigrateWizardOverlay = lazy(() => import("./components/MigrateWizardOverlay.js").then((m) => ({ default: m.MigrateWizardOverlay })));
const SubscribeCardOverlay = lazy(() => import("./components/SubscribeCardOverlay.js").then((m) => ({ default: m.SubscribeCardOverlay })));
import { customThemeList, resolveDesignerTheme } from "./themes.js";
import type { MigrationPlan } from "../../migrate/index.js";
import {
  FUTURE_AGI_SUBSCRIBE_URL,
  FUTURE_AGI_TOPUP_URL,
  listProviderSummaries,
  loadAuthKeyring,
  loadAuthKeyringStrict,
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
  resolveGatewayAuthUrl,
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
const approvalWaitingBannerScreen = laterScreen(() => import("./components/ApprovalWaitingBanner.js").then((m) => m.ApprovalWaitingBanner)), ApprovalWaitingBanner = approvalWaitingBannerScreen.Screen; const findBarScreen = laterScreen(() => import("./components/FindBar.js").then((m) => m.FindBar)), FindBar = findBarScreen.Screen;
import { approvalReleaseReason, useApprovalSubmission } from "./useApprovalSubmission.js";
import { ModelPicker, hasAccount, markedModelOf } from "./components/ModelPicker.js"; import { KEY_NOT_SHOWN, mayBeKey, wordsToShow } from "./open-field.js"; import { keepPastedKeys } from "../typed-keys.js"; import { keyGoesTo } from "../../connect/own-address.js"; import { isConnectVendor } from "../../connect/store.js";
import { OnboardingWizard, type WizardState } from "./components/OnboardingWizard.js";
import { chosenNote, mouseComesHere, useClickOnFile } from "./click-on-file.js"; import { cellWidth } from "../cell-width.js"; import type { Note } from "./open-file.js"; import { answerLinks, openAnswerLink } from "./answer-links.js"; import { fileNow, type FilesOfChat, lookForFilesIn } from "./answer-files.js"; import { turnIsAtWork } from "./turns-over.js"; import { chatFiles } from "./file-changes.js"; import { fileChoices, withoutScreen } from "./open-file.js"; import { useFileToOpen } from "./use-file-to-open.js";
import { TrustPrompt, trustCardOpensOn, trustCommandCard, type TrustCommandCard, type TrustPromptChoice } from "./components/TrustPrompt.js";
const commandPaletteScreen = laterScreen(() => import("./components/CommandPalette.js").then((m) => m.CommandPalette)), CommandPalette = commandPaletteScreen.Screen;
import { WorkingIndicator } from "./components/WorkingIndicator.js";
import type { InstructionFile } from "./components/MemoryScreen.js"; import type { Things, ThingsHost } from "./things.js"; import { ForgetList, foundIn, forgetPreview, forgottenText, shownIds, type ForgetAsked, type PendingForget } from "./components/ForgetList.js"; import type { ForgetShown } from "../named-facts.js"; import { ruleGoneLine, savedFactLine } from "../remember-said.js"; import type { Rule } from "../rules.js"; import { editorChosen, editorForClicks, isEditorChoice, READ_HERE, READ_HERE_CHOSEN } from "./editor-links.js"; import { chosenEditorWords, editorWords, whyNoEditor } from "./run-words.js"; import type { OldRule } from "../old-rules.js"; import { followedLine, forgetAmongRules } from "../remember-said.js"; import type { ResourceManagerItem, ResourceManagerTab, ResourceManagerTabId } from "./components/ResourceManager.js"; import type { RewindFiles, RewindPoint } from "../rewind-list.js"; import type { OtherFolderChat } from "../session-controls.js";
import { tuiSocietyControlOf } from "./society-control.js";

import type { ProcessPanelKeyAction } from "./components/ProcessPanel.js";
import { workflowReceiptSettledLine } from "./workflow-receipt-chip.js";
import { useBottomRunning } from "./use-bottom-running.js";
const todoPanelScreen = laterScreen(() => import("./components/TodoPanel.js").then((m) => m.TodoPanel)), TodoPanel = todoPanelScreen.Screen;
import { annotateTodoChanges, cancelRunningTodoSteps, formatTodoArchiveLine, liveJobsProgressKey, loadResumedTodoModel, readLiveTaskTreeTodo, retireLiveTaskTreeTodo, sameTodoModel, syncTodoModelWithJobs, todoModelFromSocietyTree, type TodoModel } from "./todo-feed.js";
import { AUTH_MENU_REUSABLE_LOGINS, AuthOverlay, SubscriptionTermsCard, authMenuOffers, oauthMethodToVendor, reuseMethodToVendor, type AuthMethod } from "./components/AuthOverlay.js";
import { checkManagedLoginPolicy, loadManagedSettings, type ManagedLoginMethod } from "../managed-settings.js";
import { CONNECT_OAUTH_PROVIDERS, configuredOAuthProviderLabel } from "../../connect/providers.js";
import { TERMS_DECLINED_LINE, type SubscriptionTermsRequest } from "./oauth-login-relay.js";
import { createStreamEventBatcher, isLabelOnlyStatusPatch } from "./stream-event-batcher.js";
import { createTuiSpeechOutput, otherWordsLine, speechFailureReason, type TuiSpeechOutput } from "./speech-output.js";
const apiKeyOverlayScreen = laterScreen(() => import("./components/ApiKeyOverlay.js").then((m) => m.ApiKeyOverlay)), ApiKeyOverlay = apiKeyOverlayScreen.Screen;
const providerKeyOverlayScreen = laterScreen(() => import("./components/ProviderKeyOverlay.js").then((m) => m.ProviderKeyOverlay)), ProviderKeyOverlay = providerKeyOverlayScreen.Screen;
const mcpSecretOverlayScreen = laterScreen(() => import("./components/McpSecretOverlay.js").then((m) => m.McpSecretOverlay)), McpSecretOverlay = mcpSecretOverlayScreen.Screen;
import { sameMcpToolSelection, selectionFromMcpChecklist, toggleMcpChecklistItem, type McpToolChecklistItem, type McpToolSelectionConfig } from "../mcp-tool-selection.js";
import type { ConfiguratorOption } from "./components/Configurator.js"; const configuratorScreen = laterScreen(() => import("./components/Configurator.js").then((m) => m.Configurator)), Configurator = configuratorScreen.Screen;
const elicitationFormScreen = laterScreen(() => import("./components/ElicitationForm.js").then((m) => m.ElicitationForm)), ElicitationForm = elicitationFormScreen.Screen;
import { tuiElicitationOf, acceptElicitation, declineElicitation, cancelElicitation, type ElicitationRequest, type ElicitationResult } from "../elicitation.js";
import { formatBrowserAutonomyChange, formatBrowserAutonomyStatus } from "./browser-command-intent.js";
import { clearViewOnlyReceipt } from "../transcript-deletion-copy.js";
import { slashQuestionHint, tuiSlashQuestionOf, type SlashQuestion } from "../slash-question-channel.js"; import { useSignWidths } from "./ink-widths.js";
import {
  chatStaysWhileBusy, formatSessionMutationRefusedReceipt,
  formatSteerEmptyNotice,
  formatSteerQueuedInsteadReceipt,
  resolveSessionMutationDisposition,
  sessionMutatingBackendSlash,
  STARTUP_STATUS_LABEL,
  resolveEnterDisposition, resolveSteerDisposition,
} from "./busy-input-policy.js";
import { resolveResumeTarget } from "./resume-target.js";
import { deleteLine, resumeLine } from "../resume-line.js";
import type { RunningProcess } from "../process-registry.js";
import { createHostResourceSampler, type HostResourceUsage } from "../process-resource-usage.js";
/** Standing Society solver roles (mirrors `society/run-society.ts` without eagerly importing the Society runner). */
const SOCIETY_ROLES: readonly string[] = ["manager", "researcher", "implementer", "critic"];
import { emptyStateForPerson } from "../empty-state-next-steps.js";
import { resolveTuiPermissionModeTarget, tuiHiddenFullAccessRefusal } from "./permission-mode-target.js";
import { NOTHING_ERASED, TUI_MEMORY_JSON_UNSUPPORTED } from "../memory-operator.js";
import { sessionCostBudgetFromEnv, stepChatEffort } from "../operator-effort.js";
import { isChatNativeEffortLevel } from "../model-effort-profile.js";
import { effortSlashArgChoices, modelAwareSlashArgChoices } from "./effort-slash-args.js";
import type { ChatSessionSummary } from "../session-controls.js"; import { openAgainLine, resumedTurnCount } from "../transcript-turns.js";
import { becomesOpenChat, currentLiveChatSessionRef, isResumableSession } from "../session-switch.js"; import { copyOfUnsavedChat, OTHER_DISK } from "../session-saves.js"; import { anotherChatNotice, workElsewhereText, olderWindowExitNote } from "../live-sessions.js";
import { keysInShort, renderKeybindings } from "./keybindings.js";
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
import { applyTuiEvent, boundPendingBusyEchoes, initialTuiState, partitionActiveTurnEchoes, type TuiAppState, type TuiEvent } from "./state.js";
import { filesTouchedInDiffs, writerCardDiffs } from "./turn-summary.js";
import { endLine, stoppedWithChat } from "./work-beside.js";
import { isFileWriterTool } from "./tool-diff-evidence.js";
import { safeReportText, safeTuiError, safeTuiHandlers, safeTuiCommand, safeTuiText } from "./error-safety.js";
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
  routeChatSubmit,
  sessionMutationCommandOf,
  shouldDispatchSlashToRemoteController
} from "./slash.js"; import { projectSlashCommandEntries } from "./project-slash-commands.js";
import { slashCommandOpensArgumentComposer } from "./slash-command-preview.js";
import { parseMcpAddArgs, shownMcpAdd } from "../mcp-add.js";
import { formatMcpBridgeOfferToolList, mcpAddWords, mcpBridgeOfferAnswer } from "../mcp-probe.js";
import { parseScheduleCommand, isListedScheduledTask, nextFireOf, scheduledLineRefusal, scheduledTaskNotRunText, type ScheduledTask, type ScheduledWorkflowTarget } from "../scheduler.js";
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
import { persistSwitchOutcome, saveKeptModel, startTuiModelSwitch, typedModelName, type TuiModelSwitchOutcome } from "./model-switch-action.js";
const loadModelListRefresh = () => import("../../connect/model-list-refresh.js");
import {
  renderWorkflowModeInspect,
  renderWorkflowModeSetReceipt,
  workflowModeUiRoutingState,
} from "./workflow-mode-action.js";
import { renderTuiOverviewCard } from "./overview-card.js";
import {
  renderSocietyConfigInspect,
  LargeTeamYes, renderSocietyConfigSetReceipt, renderSocietyMemberCopiesSetReceipt,
  renderSocietyModeSetReceipt,
  type TuiSocietyRoutingReceiptMode,
  WHO_WORKS,
} from "./society-mode-action.js";
import { defaultTuiTheme, detectColorCapability, goByGroundOf, inColoursOf, plainTuiTheme, resolveTuiTheme, TUI_THEME_NAMES, TUI_SPINNER_FRAMES, SPINNER_STYLE_NAMES, SPINNER_STYLES, resolveSpinnerFrames, type TuiTheme } from "./theme.js";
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
import { MOTION_LEVELS, type MotionLevel, motionIntervalMs } from "./motion.js";
import { runFeaturesCommand } from "../../features/feature-slash.js";
import { accessAppearance, accessNotifyToggles, accessProfileReceipt, accessProfileStatusLine } from "./access-profile.js";
import {
  fileNotifySettingsStore,
  memoryNotifySettingsStore,
  notifySettingsFilePath,
  type NotifySettingsStore,
} from "../notify-sinks.js";
import { createTuiTurnQueue, formatTuiTurnQueueAddRefusal, runNextTuiQueueItem, tuiTurnQueueOf, type TuiTurnQueue, type TuiTurnQueueAddOptions } from "./turn-queue.js";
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
import { MARKING_DISABLE, MARKING_ENABLE, MOUSE_ENABLE, MOUSE_DISABLE, parseMouseButton, parseMouseEvent, parseMouseMove, type MouseButtonEvent } from "./mouse.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";

const yesNoQuestionScreen = laterScreen(() => import("./components/YesNoQuestion.js").then((m) => m.YesNoQuestion)), YesNoQuestion = yesNoQuestionScreen.Screen;
import { askGatewayFor, GATEWAY_LIST_MS, isIdForGatewayInUse, notListedLine, resolveTypedModelTarget } from "./model-query.js";
import { vendorForBackend } from "../../connect/vendor-metadata.js";
import { focusMessages } from "./focus-view.js";
import {
  buildTranscriptEntries,
  codeBlockChoiceText,
  codeBlockReceiptJson,
  codeBlockReceiptLine,
  copyReceiptJson,
  copyReceiptLine,
  quoteAnswerText,
  quoteReceiptLine,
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
/** The same, when the box holds "go on" after steps that are done. */
const GO_ON_NOTE = "Enter goes on · typing takes its place";
/** After how long without a key the message that came back is tried once more (ms). */
const TRIES_BY_ITSELF_MS = 20_000;
/** What Down shows below a message that came back: every way but the one that Enter takes already. */
const waysBelow = ({ choices, said }: TuiAccessQuestion): readonly AccessChoice[] => [
  ...choices.filter(({ kind }) => kind !== "again" && kind !== "not-now"),
  ...(said === undefined ? [] : [{ kind: "said", label: "What the service said" } as const]),
  { kind: "back", label: "Back to the message" },
];
/** The same, after "Not now" on the card of an ended sign-in. */
const KEPT_MESSAGE_NOTE = "not sent · Enter sends it · typing takes its place";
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
   *  pinned composer + status) instead of native scrollback (message-box.ts says when). */
  readonly fullscreen?: boolean; readonly plain?: boolean; /** It was asked for with `--fullscreen`. */ readonly fullscreenByFlag?: boolean;
  /** The host turned bracketed paste and enhanced keyboard on before the first frame (entry.tsx), so the
   *  mount must not write them again mid-frame. The unmount still turns them off. */
  readonly inputModesEnabled?: boolean;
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
  readonly initialDraft?: string; /** That text is from the last start in this folder, and nobody has typed in it here. */ readonly keptDraft?: KeptInBox; /** Where the cursor stood in it. */ readonly initialCursor?: number; /** Started by a person in a terminal, who may have typed ahead: the setup guide ignores Enter in its first moment. */ readonly fromTerminal?: boolean; /** What the model list of this launch may use instead of the environment. */ readonly modelListEnv?: NodeJS.ProcessEnv;
  /** Injectable draft persistence for tests; real launches use the per-session file store. */
  readonly composerDraftStore?: ComposerDraftStore;
  /** The first chat screen took keys before this app replaced it: a key meant for that screen must not answer the launch trust card. */
  /** This version, kept for the next start; and what is new since the last one (whats-new.ts). */ readonly version?: string; readonly news?: readonly string[]; /** The star of the start; without it the words stand alone. */ readonly show?: StartShow | undefined; /** A new chat, that nobody has asked anything yet: the folder's last one is named. */ readonly namesLastChat?: boolean;
  readonly keysWereTaken?: boolean; /** The question about the folder stood on the first screen: it goes on from there, or it has its answer already. */ readonly folderBegun?: FolderBegun; /** The draft holds lines that came without a mark, and the first screen said that they are not sent. */ readonly linesKept?: boolean;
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

/** Appended to a new schedule's receipt in a folder that is not trusted: nothing is saved past this session. */
const SCHEDULE_SESSION_ONLY_NOTE = " · this session only: the folder is not trusted, so it is not saved (/trust saves it)";

/** A one-line human summary of a scheduled task (Phase V) — trigger + next-fire/condition + the prompt. */
function describeScheduledTask(task: ScheduledTask): string {
  const notRun = scheduledTaskNotRunText(task.notRun);
  return notRun === undefined ? describeScheduledFire(task) : `${describeScheduledFire(task)} · not run: ${notRun}`;
}

function describeScheduledFire(task: ScheduledTask): string {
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
  if (task.status === "fired" && task.lastFiredAt !== undefined) return `was due ${new Date(task.lastFiredAt).toLocaleString()} · "${prompt}"`;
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
    label: process.kind === "shell" ? safeTuiCommand(process.label) : safeTuiText(process.label),
    ...(process.detail !== undefined ? { detail: safeTuiText(process.detail) } : {}),
    ...(process.output !== undefined ? { output: safeTuiText(process.output) } : {})
  };
}

/** Where a chosen model was saved, only when it was. */
function savedNote(outcome: TuiModelSwitchOutcome | undefined): string {
  if (outcome?.ok !== true || outcome.savedForProject !== true) return "now";
  return outcome.savedForPerson === true ? "from now on" : "from now on, in this project";
}
/** `✓ Opus 5.6 answers from now on, in this project.` */
const changedTo = (model: string, outcome: TuiModelSwitchOutcome | undefined): string => `✓ ${modelSaid(model)} answers ${savedNote(outcome)}.`;

/** F26 — the one-line receipt when /model closes without a switch. With no model bound (the keyless
 *  fallback) there is nothing to keep, and its internal provider name must never be shown as a model. */
function modelKeptLine(status: TuiStatus, modelId: string): string {
  return status.keylessFallback === true
    ? `No model yet: ${status.unlisted === undefined ? "/login" : "/model"}`
    : `${modelSaid(modelId)} goes on answering.`;
}

/** A remote session's HUD never shows this machine's checkout: its path and branch are local facts. */
function withoutLocalWorkspace(status: TuiStatus): TuiStatus {
  const { branch: _branch, workspacePath: _workspacePath, ...rest } = status;
  return rest;
}

/** A card of the turn that runs, its team included, and not of a task beside it. */
const isOfRunningTurn = ({ origin, askedBy }: TuiApprovalRequest): boolean =>
  (origin === undefined || origin === "foreground") && askedBy?.lane === undefined;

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
  return <Text color={theme.muted} wrap="truncate-start">{`${MARKED}${words}  · back in the box after this`}</Text>;
});

/** The rows at the bottom. `offersList`: Down opens the list behind them; they say so while the message is empty. */
const BottomRows = memo(function BottomRows({
  draftStore,
  offersList,
  opens,
  tray, scheduled, broken, boards, below, cardShown,
  ...rest
}: StatusBarProps & BottomSources & {
  readonly draftStore: { readonly subscribe: (listener: () => void) => () => void; readonly hasNonWhitespace: () => boolean };
  readonly offersList: boolean;
}) {
  const hasDraft = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace), running = useBottomRunning({ tray, scheduled, broken, boards, below, cardShown, hasRightSide: rest.hasRightSide });
  return <StatusBar {...rest} running={running} more={offersList && !hasDraft} opens={hasDraft ? undefined : opens} />;
});

const ApprovalOverlayWithDraft = memo(function ApprovalOverlayWithDraft({
  draftStore,
  baseRows,
  ...rest
}: Omit<Parameters<typeof ApprovalOverlay>[0], "rows"> & {
  readonly draftStore: { readonly subscribe: (listener: () => void) => () => void; readonly hasNonWhitespace: () => boolean; readonly read: () => string };
  readonly baseRows: number;
  /** Ctrl+S at the card while a turn runs: {@link ApprovalOverlay} calls it. */
  readonly onSteer?: () => void;
}) {
  const hasDraft = useSyncExternalStore(draftStore.subscribe, draftStore.hasNonWhitespace);
  // The list of commands under a "/" has keys of its own, like every other window that a card can come up over.
  const overMenu = useRef(draftStore.read().startsWith("/")).current;
  return (
    <>
      {/* A "/" that has opened its list is no message that waits: the chat stands right above the question. */}
      {hasDraft && !overMenu && rest.preempted !== true ? (
        <ApprovalWaitingBanner
          theme={rest.theme}
          request={rest.request}
          pendingCount={rest.pendingCount ?? 1}
          columns={rest.columns ?? 80}
          hasComposerDraft
        />
      ) : null}
      <ApprovalOverlay {...rest} preempted={rest.preempted === true || overMenu} rows={Math.max(6, baseRows - (hasDraft ? (overMenu ? 1 : 2) : 0))} />
    </>
  );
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
  isRead,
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
  /** `/access on`: the name is said in words, above the finished answer. */
  readonly isRead: boolean;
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
  else if (written.current?.messages !== messages || tally?.isInRows(written.current.live.streaming) === true) written.current = undefined; // a sentence before a step goes into the rows below, not into a message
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
function copiedWord(delivery: CopyDelivery, text?: string): readonly string[] {
  if (delivery === "none") return ["Too long to copy"];
  const lines = text === undefined || text.length === 0 ? 0 : text.split("\n").length;
  const suffix = lines > 1 ? ` ${lines} lines` : "";
  const head = `Copied${suffix}`;
  return delivery === "clipboard"
    ? (suffix === "" ? ["Copied"] : [head, "Copied"])
    : [`${head}, if your terminal allows it`, head, "Copied?"];
}

/** How long the text of a finished answer waits for its message. An answer that was taken back has none. */
const FINISHED_ANSWER_WAIT_MS = 100;

/** The turning sign, one free column, and ` · esc to interrupt`. */
const BESIDE_THE_WORDS = 22;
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
  readonly buildActivity: (input: { readonly statusLabel: string; readonly tools: readonly import("./types.js").TuiTool[]; readonly streaming: string; readonly thinking: import("./types.js").TuiThinking | undefined; readonly room: number }) => ReturnType<ReturnType<typeof useLiveActivity>["handle"]["source"]>;
}) {
  // Subscribe ONLY to phase-level changes (label / streaming-started / thinking-active), NOT every streamed token delta.
  // WorkingIndicator reads the latest live snapshot inside its own 80ms shared animation clock.
  const phaseKey = useSyncExternalStore(liveStreamStore.subscribe, () => {
    const snap = liveStreamStore.getSnapshot();
    return `${snap.statusLabel ?? ""}|${snap.streaming.length > 0 ? 1 : 0}|${snap.thinking?.streaming === true ? 1 : 0}`;
  });
  const snapNow = liveStreamStore.getSnapshot();
  const label = snapNow.statusLabel ?? fallbackLabel;
  void phaseKey;
  const { left, pad } = usePlace(columns);
  if (!activityLineShown || label === "finalizing") {
    return null;
  }
  // Its words begin where those of the answer do; the sign stands before them.
  const before = Math.max(0, left + pad - 2);
  return (
    <Box marginLeft={before}>
      <WorkingIndicator
        theme={theme}
        label={label}
        frames={frames}
        motion={motion}
        columns={columns - before}
        activity={() => {
          const cur = liveStreamStore.getSnapshot();
          return buildActivity({ statusLabel: cur.statusLabel ?? fallbackLabel, tools, streaming: cur.streaming, thinking: cur.thinking, room: columns - before - BESIDE_THE_WORDS });
        }}
      />
    </Box>
  );
});

const EMPTY_LIVE_LAYOUT_SNAPSHOT = { streaming: "", thinking: undefined, statusLabel: undefined } as const;

const SIDE_PART_OF_ROWS = 0.6; // in the place of the message box the panel of `/btw` takes at most so much of the window: the end of the chat stays above it
/** The name of every chat until its session has an id. */
const STARTING_SESSION_ID = "tui-session";

export function ChatApp({ controller, initialStatus, theme: themeProp = defaultTuiTheme, onboarding = false, fromTerminal = false, modelListEnv, autoOpenLoginMenu = false, trustCeremony: launchTrustCeremony, columns, rows: rowsProp, stepsOpen = false, fullscreen: startedAtBottom = false, fullscreenByFlag = false, plain = false, inputModesEnabled = false, workspaceRoot, env, speechArgs, speechFetch, dispatchBackend, editInEditor, keymapStore, copyToClipboard, readClipboard = () => readSystemClipboard({ env: env ?? process.env }), detectReusableLogins: detectReusableLoginsProp, approvalSubmitTimeoutMs, initialDraft, keptDraft, initialCursor, composerDraftStore, version, news = NO_NEWS, show, namesLastChat = false, keysWereTaken = false, folderBegun, linesKept = false, initialSubmits, initialPasted, opensChatList = false, firstCtrlCAt, motionOverride, onRenderCrash }: ChatAppProps) {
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
        dispatch({ type: "system", text: "Not read aloud: no voice service is set. Set OMEGA_SPEECH_BASE_URL and OMEGA_SPEECH_API_KEY, and start Omega again." });
      }
      return;
    }
    const recordSpeechCost = controller.speechCostScope?.() ?? ((cost) => controller.addSpeechCost?.(cost));
    void speechOutput.speak(text, {
      may: () => controller.maySpeak?.(speechOutput.silentUnderLimit) !== false,
      paid: (cost) => recordSpeechCost(cost),
      otherWords: (asked, said) => dispatch({ type: "system", text: otherWordsLine(asked, said) }),
    }).catch((error: unknown) => {
      if (!speechNoticeShownRef.current) {
        speechNoticeShownRef.current = true;
        dispatch({ type: "system", text: `Not read aloud: ${speechFailureReason(error, speechOutput.settings)}` });
      }
    });
  };
  const remoteOrigin = remoteIdentity?.origin; const hasOwnMouse = useRef(false); hasOwnMouse.current = fullscreen && (env ?? process.env).OMEGA_TUI_FULLSCREEN_MOUSE !== "0";
  // Files that an answer names open with a click: only those of this computer, so in no chat that works on another one.
  useState(() => lookForFilesIn(workspaceRoot === undefined || remoteIdentity !== undefined ? undefined : {
    folders: () => [workspaceRoot, ...(controller.answerLinkWorkspaces?.() ?? [])], env: env ?? process.env, editor: () => preferencesRef.current?.editor,
    hasMouse: ((comes) => () => hasOwnMouse.current && comes())(mouseComesHere(env ?? process.env, () => !wheelMayBeKeys.current)),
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
  const pendingForgetQueryRef = useRef<PendingForget | null>(null); const [forgetAsked, setForgetAsked] = useState<ForgetAsked | undefined>(undefined);
  if (preferencesStoreRef.current === undefined) {
    preferencesStoreRef.current = workspaceRoot !== undefined
      ? fileTuiPreferencesStore(tuiPreferencesFilePath(env ?? process.env), env ?? process.env)
      : memoryTuiPreferencesStore();
  }
  const preferencesRef = useRef<TuiPreferences | undefined>(undefined);
  const usualWheelRef = useRef<number | undefined>(undefined), scrollBeforeSpeedRef = useRef<(() => void) | undefined>(undefined);
  const usualWheel = (): number => (usualWheelRef.current ??= usualRows(env ?? process.env, process.platform, onlyWheelsHere));
  /** The speed that has the mark in the list of `/scroll-speed`, so that the wheel can be tried there. */
  const triedSpeedRef = useRef<ScrollSpeedChoice | undefined>(undefined);
  /** The rows that one report of the wheel moves the chat: what the person tries or has set, else what is usual in this terminal. */
  const rowsOfReport = (): number => { const wanted = triedSpeedRef.current ?? preferencesRef.current?.scrollSpeed ?? "usual"; return wanted === "usual" ? usualWheel() : wanted; }; const speedIsUsual = (): boolean => (triedSpeedRef.current ?? preferencesRef.current?.scrollSpeed ?? "usual") === "usual";
  if (preferencesRef.current === undefined) {
    preferencesRef.current = preferencesStoreRef.current.load();
  }
  /** The question which editor a file opens in is open. */
  const [editorAsked, setEditorAsked] = useState(false);
  const takeEditor = (id: string): void => {
    const saveOk = persistPreference({ editor: id });
    if (clicks.answered()) return; // the row in the box says what opened, and where
    if (id === READ_HERE) return fullscreen ? sayNote(READ_HERE_CHOSEN) : dispatch({ type: "system", text: `/links open 1 shows the first file here now, to be read${savedSuffix(saveOk)}. /editor changes it.` });
    if (fullscreen) sayNote(chosenNote(id)); else dispatch({ type: "system", text: chosenEditorWords(editorChosen(id), savedSuffix(saveOk)) });
  };
  const wantEditor = (name: string): void => {
    const whyNone = whyNoEditor(remoteIdentity !== undefined);
    if (whyNone !== undefined) dispatch({ type: "system", text: whyNone });
    else if (name === "") setEditorAsked(true);
    else if (isEditorChoice(name)) takeEditor(name);
    else dispatch({ type: "system", text: `Omega knows no editor "${safeTuiText(name.slice(0, 40))}". /editor shows those on this computer.` });
  };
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
  const [themeHere, setTheme] = useState<TuiTheme>(seeded.theme);
  const [themeName, setThemeName] = useState<string>(seeded.themeName);
  const theme = useOwnGround(themeHere, themeName, fullscreen);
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
  const [statusLineItems, setStatusLineItems] = useState<readonly StatusLineItemId[] | undefined>(() => preferencesRef.current?.statusLineItems);
  const [statusLineThemeColors, setStatusLineThemeColors] = useState<boolean>(() => preferencesRef.current?.statusLineThemeColors ?? true);
  const [copyOnSelectPref] = useState<boolean>(() => preferencesRef.current?.copyOnSelect ?? true);
  const [mouseCapturePref, setMouseCapturePref] = useState<boolean>(() => preferencesRef.current?.mouseCapture ?? true);
  const [statusLinePickerOpen, setStatusLinePickerOpen] = useState(false);
  const [draftStash] = useState(() => createSessionDraftStash());
  const [mentionFrecency] = useState(() =>
    createMentionFrecencyStore({
      env: env ?? process.env,
      memoryOnly: workspaceRoot === undefined,
    }),
  );
  const themeNameRef = useRef(themeName);
  themeNameRef.current = themeName;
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
  const { stdout, write: writeAroundFrame, holdFrames, whenAnswered, forgetPrinted, paintPending } = useStdout();
  useEffect(() => {
    if (stdout?.isTTY !== true) return undefined;
    enableFocusReporting(stdout);
    return () => {
      disableFocusReporting(stdout);
    };
  }, [stdout]);
  // Resize-aware width: seed from the launch width, then track the terminal's `resize` events so the live chat
  // area (composer, status bar, overlays, streaming region) reflows when the window changes — Ink doesn't re-read
  // `stdout.columns` for us on resize. A fixed `columns` prop (tests) wins and skips the subscription.
  const [termCols, setTermCols] = useState(() => columns ?? stdout?.columns ?? 80);
  const [termRows, setTermRows] = useState(() => rowsProp ?? stdout?.rows ?? 24);
  const prevLiveColsRef = useRef(columns ?? stdout?.columns ?? 80);
  const firstRunCardActiveRef = useRef(false);
  const cursorInInputRef = useRef(false);
  /** The window became narrower since the visible rows were last drawn anew, from this many columns at the most: some rows can have lost their right side. */
  const cutFrom = useRef<number | undefined>(undefined);
  /** The drawing of the chat that follows such a window. It writes only the end of the chat: the rest stands above, in the terminal. */
  const redrawnEnd = useRef<RedrawnEnd | undefined>(undefined), keyNow = useRef(0);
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
      // joins the rows again, and what was only printed in the narrow window has lost nothing: there nothing is written twice.
      if (prevCols > nextCols) cutFrom.current = Math.max(prevCols, cutFrom.current ?? 0);
      if (!wrapsRows && !fullscreen && stdout.isTTY === true && prevCols > 0 && prevCols < 64 && nextCols >= 64 && cutFrom.current !== undefined) {
        stdout.write("\x1b[2J\x1b[H");
        redrawnEnd.current = { key: keyNow.current + 1, columns: Math.max(nextCols, cutFrom.current) };
        cutFrom.current = undefined;
        starAgainRef.current(); setTranscriptKey((k) => k + 1);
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
  const rows = rowsProp ?? termRows;
  // The questions of `/btw` beside the chat. In a wide window their panel takes the right side, and the chat is laid out in what is left.
  const side = useSideThread({
    controller,
    chat: controller.currentSessionId?.() ?? currentLiveChatSessionRef()?.sessionId ?? STARTING_SESSION_ID,
    unnamed: STARTING_SESSION_ID, load: sideThreadPanelScreen.load,
  });
  const sideColumns = fullscreen && side.isOpen && rows >= FROM_ROWS.twoRows ? sideThreadDock(columns ?? termCols) : 0;
  const cols = (columns ?? termCols) - sideColumns;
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
  const modelNameRef = useRef<() => string | undefined>(() => undefined);
  modelNameRef.current = () => (state.status.keylessFallback === true ? undefined : modelOnScreen(state.status));
  const tallyRef = useRef<RunTally | undefined>(undefined), teamsRef = useRef<{ readonly boards: readonly import("./team-rows.js").TeamBoardModel[] } | undefined>(undefined);
  if (tallyRef.current === undefined) {
    tallyRef.current = createRunTally({
      remote: remoteIdentity !== undefined,
      model: () => modelActivityRef.current(),
      modelName: () => modelNameRef.current(), signs: modelSigns,
      print: (rows) => { if (!verboseRef.current) printRows(rows); },
      firstClosing: () => stepsClosedNotice(preferencesRef.current ?? {}, persistPreference),
      // A chat that could not be saved, and one that is not bound yet, keeps no steps either.
      place: () => (currentLiveChatSessionRef()?.recordId.startsWith("chat-ephemeral-") === false ? teamLogPlaceOf(controller) : undefined),
      leftAs: (files) => controller.filesLeftAs?.(files),
      agentsIn: (since, until) => teamsRef.current === undefined ? 0 : (teamBetween(teamsRef.current.boards, since, until)?.helpers.length ?? 0),
    });
  }
  const tally = tallyRef.current;
  useEffect(() => () => tally.dispose(), [tally]);
  useEffect(() => followAnswerChecks(tally.checking), [tally]);
  // The full screen makes room for the text when it may be seen, not only when it grows.
  useSyncExternalStore(tally.subscribe, () => fullscreen && tally.getSnapshot().showsText);
  const printRows = useCallback((rows: readonly TuiMessage[]): void => {
    for (const message of workBeforeAnswer(rows)) draw({ type: "message", message: { ...message, liveStream: "keep" } });
  }, []);
  /** A command that the app itself runs is work too: the running rows name it. */
  const showStatus = (status: Partial<TuiStatus>): void => {
    printRows(tally.status(status));
    draw({ type: "status", status });
  };
  /** Long outputs of an earlier run of this chat: for the reader of the whole chat, not for the screen. */
  const restoredStepsRef = useRef<{ readonly after: number; readonly rows: readonly TuiMessage[] }>({ after: 0, rows: [] });
  const dispatch = useCallback((event: TuiEvent): void => {
    if (event.type === "localEcho" && event.delivery !== "waiting" && event.delivery !== "steering" && event.delivery !== "refused") printRows(tally.asked(event.text));
    if (event.type === "system" && !tally.own(event.text)) return;
    if (event.type === "approvalResolved") tally.approvalDone(event.id);
    if (event.type === "loadTranscript") {
      tally.clear(event.goesOn);
      const saved = verboseRef.current ? [] : event.messages.filter((message) => message.id.startsWith("tool-output-"));
      const messages = tally.reopened(event.messages.filter((message) => !saved.includes(message))).map(shortOnScreen);
      // The steps that are kept have these outputs, too.
      restoredStepsRef.current = { after: messages.length, rows: tally.steps.total() > 0 ? [] : saved };
      draw({ ...event, messages });
      return;
    }
    draw(event);
  }, [printRows, tally]);
  // The live activity line, the settled summary and the background tray, fed where events arrive (use-live-activity.ts).
  const [toolHearing] = useState(createToolHearing); const liveActivity = useLiveActivity({
    // The live controller exposes an async process snapshot: prefer it, so the tray never runs a
    // synchronous `ps` on the Ink event loop.
    listProcesses: controller.listProcessesAsync !== undefined
      ? async () => (await controller.listProcessesAsync!()).map(safeProcessRow)
      : controller.listProcesses !== undefined
        ? () => controller.listProcesses!().map(safeProcessRow)
        : undefined,
    processesNow: controller.processesNow !== undefined ? () => controller.processesNow!().map(safeProcessRow) : undefined,
    busy: state.status.busy,
    bgTasks: state.status.bgTasks, rowsChanged: state.status.rowsChanged,
    env: env ?? process.env
  });
  // A command beside the chat that ended by itself gets its line: at once, or behind the answer that is being written.
  const answersSince = useRef(0), endsSeen = useRef(new Set<string>()), endsToSay = useRef<{ readonly job: string; readonly line: string }[]>([]);
  /** Those of another chat of this window: it says them when it is open again. */
  const endsElsewhere = useRef<{ readonly job: string; readonly line: string }[]>([]);
  const sayEnds = (ends: readonly { readonly job: string; readonly line: string }[]): void => {
    for (const end of ends) {
      if (controller.noteCommandEnd?.(end.job, end.line) === false) { endsElsewhere.current.push(end); continue; }
      dispatch({ type: "system", text: end.line });
      tally.stays(end.line);
    }
  };
  useEffect(() => { if (state.status.busy) answersSince.current = Date.now(); }, [state.status.busy]);
  useEffect(() => {
    for (const entry of liveActivity.tray.entries) {
      const end = endLine(entry);
      if (end === undefined || endsSeen.current.has(end.job)) continue;
      endsSeen.current.add(end.job);
      // One that began and ended within the same answer is a step of it.
      if (!state.status.busy || entry.since < answersSince.current) endsToSay.current.push(end);
    }
    if (state.status.busy) return;
    sayEnds(endsToSay.current.splice(0));
  }, [liveActivity.tray, state.status.busy]);
  /** The question that was opened on the page of an agent. It comes before the others that wait; once it is answered, the first of them is next. */
  const [openedQuestion, setOpenedQuestion] = useState<string | undefined>(undefined);
  const activeApproval = state.approvals.find(({ id }) => id === openedQuestion) ?? state.approvals[0];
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
  const hasLeftRef = useRef(false); // what stood in the box is kept for the folder now, not for a chat that never was one
  const keepDraft = (draft: ComposerDraft): void => {
    const id = draftSessionIdRef.current;
    if (hasLeftRef.current) return;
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
    if (sessionId === previous || hasLeftRef.current) return;
    if (previous !== STARTING_SESSION_ID) keyQuestion.newChat();
    const current = composerDraft.snapshot();
    const hasDraft = current.text.length > 0 || current.held !== undefined || current.boundary !== undefined || current.pastes.length > 0;
    if (hasDraft) {
      const older = draftStore.load(sessionId);
      if (older !== undefined && older.text !== current.text) keepOlderLine(older);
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
  /** A key was refused, and no message was sent since: the next paste is often another key. */
  const isKeyAwaited = useRef(false);
  const keyQuestion = useKeyQuestion({
    box: composerDraft, isKeyAwaited: () => isKeyAwaited.current,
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
      if (refused || typingReplaces.current) holdRefused();
    },
  });
  /** The message in the box came back because a key was refused: what is typed takes its place. */
  const typingReplaces = useRef(false);
  /** The message in the box was not sent. */
  const holdRefused = (): void => {
    const text = liveInput();
    refusedMessage.hold({ text, pastes: pastesIn(text, composerDraft.pastes()) });
    setMessageDraft(text);
  };
  /** What the box holds after a trouble: the message again, or "go on". Words that are being written there stay. */
  const boxAfterTrouble = useRef<(question: TuiAccessQuestion | undefined) => void>(() => undefined);
  const inBoxRef = useRef<string | undefined>(undefined);
  boxAfterTrouble.current = (question) => queueMicrotask(() => {
    const earlier = inBoxRef.current;
    inBoxRef.current = question?.inBox;
    if (earlier !== undefined && refusedMessage.shows(liveInput())) { setInput(""); refusedMessage.sent(); setMessageDraft(undefined); }
    if (question?.inBox === undefined || liveInput().trim() !== "") return;
    returnText(() => setInput(question.inBox!));
    holdRefused();
  });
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
  // Each of up to 1,000 lines is looked through for keys when it is read. In a terminal that has a turn of its own behind the first picture.
  const [history, setHistory] = useState<readonly string[]>(() => (fromTerminal ? [] : inputHistoryStoreRef.current!.load()));
  // Keyboard handlers can run again before React commits the history state update (notably a fast
  // double-Esc immediately after submit). Keep the current value in a ref too so recall does not
  // depend on render timing under a busy event loop.
  const historyRef = useRef<readonly string[]>(history);
  const [olderHistory, setOlderHistory] = useState(history.length); // the lines of earlier chats
  const [historyIsRead, setHistoryIsRead] = useState(!fromTerminal), historyIsReadRef = useRef(historyIsRead);
  const readHistory = (): void => {
    if (historyIsReadRef.current) return;
    historyIsReadRef.current = true;
    const lines = historyRef.current = inputHistoryStoreRef.current!.load();
    setHistory(lines); setOlderHistory(lines.length); setHistoryIsRead(true);
  };
  useEffect(() => {
    let isOpen = true;
    if (!historyIsReadRef.current) void inputTurn().then(inputTurn).then(() => { if (isOpen) readHistory(); });
    return () => { isOpen = false; };
  }, []);
  // The payloads behind the paste tokens of `history[index]`, for lines THIS session remembered in token form (see
  // `rememberInputLine`). ↑/⌃R/double-Esc give back the short token, so the payload must come back with it or "sent in
  // full" would be a lie on the second send. By position, not by text: two lines can read the same and hold other pastes.
  const historyPastesRef = useRef(new Map<number, readonly CollapsedPaste[]>());
  const historyPastes = useCallback((index: number) => historyPastesRef.current.get(index) ?? [], []);
  const recordInputHistory = (entry: string, pastes: readonly CollapsedPaste[] = []): void => {
    readHistory(); // a line that is sent at once goes behind those of earlier chats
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
  // W1-13 — payloads behind the composer's atomic `[N pasted lines]` tokens, in
  // paste order (capped — a draft can't reasonably hold more). Swapped back in at submit; cleared
  // with the draft (submit always empties the composer, so leftover entries are dead either way).
  /**
   * Remember one line in the ↑ history and the durable store, and return what it stands for with every
   * paste token expanded. In THIS session the line is remembered as it was on screen: a big paste
   * stays its one-line token, so ↑ gives back `why does this fail: [301 pasted lines]`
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
  /** What stands in the box now is newer than the unsent line of the chat that opens. */
  const keepOlderLine = (draft: ComposerDraft): void => {
    rememberInputLine([draft.held, draft.text].filter(Boolean).join("\n"), draft.pastes);
    dispatch({ type: "message", message: { id: `unsent-line-kept-${historyRef.current.length}`, role: "system", text: "Your unsent line from before is kept: ↑ brings it back." } });
  };
  useEffect(() => {
    const draft = typedFirst ? persistedDraftRef.current?.draft : undefined;
    if (draft === undefined) return;
    keepOlderLine(draft);
    if (draftSessionId === STARTING_SESSION_ID) draftStore.clear(draftSessionId);
  }, []);
  // The failure is known after the text was typed: its card is a message, and no letter need follow it.
  useEffect(() => {
    if (draftSessionIdRef.current === STARTING_SESSION_ID && liveInput().length > 0) keepDraft(composerDraft.snapshot());
  }, [state.messages.length]);
  const keptInBoxRef = useRef(keptDraft);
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
  const notePasted = useCallback((text: string, atStart: boolean): void => { keepPastedKeys(text, isKeyAwaited.current); pastedRef.current = [...pastedRef.current, text]; if (atStart) pastedStartRef.current = text.trim().slice(0, 200); }, []);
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
  const sessionVendorRef = useRef<string | undefined>(undefined); const [providerKeyPrompt, setProviderKeyPrompt] = useState<{ readonly provider: string; readonly prompt: string; readonly optional: boolean } | undefined>(undefined); const [registryAsks, setRegistryAsks] = useState<string | undefined>(undefined); const modelRegistrySlashRef = useRef<ReturnType<typeof import("./model-registry-slash.js").createModelRegistrySlash> | undefined>(undefined); const modelRegistrySlash = useRef({ pending: () => modelRegistrySlashRef.current?.pending() ?? false, answer: (input: string) => modelRegistrySlashRef.current?.answer(input) ?? false, cancelSecret: () => modelRegistrySlashRef.current?.cancelSecret(), submitSecret: (value: string) => modelRegistrySlashRef.current?.submitSecret(value), start: (argv: readonly string[], rawLine: string) => { const existing = modelRegistrySlashRef.current; if (existing !== undefined) { existing.start(argv, rawLine); return; } void import("./model-registry-slash.js").then(({ createModelRegistrySlash, runModelRegistryArgv }) => { const slash = (modelRegistrySlashRef.current ??= createModelRegistrySlash(() => ({ asks: setRegistryAsks, echo: (text) => dispatch({ type: "localEcho", text }), say: (text) => dispatch({ type: "system", text: safeTuiText(text) }), requestSecret: (prompt, provider, optional = false) => setProviderKeyPrompt({ provider: provider ?? sessionVendorRef.current ?? "provider", prompt, optional }), run: (argv, stdin) => runModelRegistryArgv(argv, { env: env ?? process.env, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}), ...(sessionVendorRef.current !== undefined ? { sessionProvider: sessionVendorRef.current } : {}), ...(stdin !== undefined ? { stdin } : {}) }).then((receipt) => { controller.refreshModelOptions?.(); return receipt; }) }))); slash.start(argv, rawLine); }); } }).current; // `/model add`, `/models import`, `/provider add`: inline prompts; the next line answers (loaded lazily on first registry slash command)
  const [commandNames, setCommandNames] = useState<readonly string[]>([]);
  const [commandEntries, setCommandEntries] = useState<readonly TuiSlashCommandInfo[]>([]);
  // OT-FIX-TUI-1-d: the maintainer commands and their aliases, in both settings (the lists offer them only with OMEGA_MAINTAINER=1); Enter runs them as typed.
  /** The command names no list offers; undefined while they load. The slash menu waits for them, see the Composer. */
  const [unlistedCommandTokens, setUnlistedCommandTokens] = useState<readonly string[] | undefined>(undefined);
  const [connectors, setConnectors] = useState(() => remoteIdentity === undefined ? controller.listConnectors?.() ?? [] : []);
  // W2-08 — "◇ daemon armed" HUD chip: true only while the `omega personal` schedule daemon's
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
  // unbounded live region (every repaint a full clear once it passes the terminal's height). A `focus: true`
  // that was saved while that layout had to be asked for applies only where it was asked for: who never did
  // would find a chat without its earlier messages.
  const [focusMode, setFocusMode] = useState(fullscreen && seeded.focus === true && (fullscreenByFlag || seeded.messageBox === "bottom"));
  // Read at message arrival by the controller handlers (bound once), so a `verboseOnly` receipt is
  // admitted exactly when /verbose is on at that moment; settled <Static> rows never re-render.
  const verboseRef = useRef(verbose);
  verboseRef.current = verbose;
  // Open steps are for the person: what Omega notes for whoever repairs it stays out, but for OMEGA_DEBUG. The chat that the terminal scrolls keeps all of it.
  const isRaw = verbose && (!fullscreen || omegaDebugEnabled(env ?? process.env)), rawRef = useRef(isRaw);
  rawRef.current = isRaw;
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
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
  const largeTeamYes = useRef<LargeTeamYes | undefined>(undefined); const [societyMode, setSocietyMode] = useState(initialSocietyRouting === "on" || initialSocietyRouting === "elastic");
  // L4 dual-process AUTO routing (mutually exclusive with explicit on/off): the engagement gate decides per turn.
  const [societyAuto, setSocietyAuto] = useState(initialSocietyRouting === "auto");
  // Address (Phase G): the role/solver the user is addressing (undefined = the whole society). Routes society
  // turns; shown as a composer pill. Still 1 input / 1 output.
  const [addressee, setAddresseeState] = useState<string | undefined>(undefined);
  // Running-process / task manager (Phase U).
  const [processPanelOpen, setProcessPanelOpen] = useState(false); const [bottomPage, setBottomPage] = useBottomList(); const cameFrom = useRef<string | undefined>(undefined);
  const isBottomListOpen = bottomPage !== undefined;
  // An answer that came in one piece is drawn at once, as the first words of one that is still being written (StreamingAssistant).
  const lastAnswer = state.messages.slice(-8).reverse().find(({ id }) => id.startsWith("a-final-"))?.id;
  useLayoutEffect(() => {
    if (lastAnswer !== undefined) queueMicrotask(() => paintPending());
  }, [lastAnswer, paintPending]);
  // Read when the list opens, and not with each row that moves in it: a voice of unknown cost is offered there while it is on.
  const silentVoice = useMemo(() => isBottomListOpen && speechOutput.enabled && speechOutput.configured ? speechOutput.silentUnderLimit?.() : undefined, [isBottomListOpen, speechOutput]);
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
  const [asksToDelete, setAsksToDelete] = useState(false); // `/delete` alone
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
  const signInCard = useSignInCard();
  const [gatewayAuth, setGatewayAuth] = useState<StoredGatewayAuth | undefined>(() => loadGatewayAuth(env));
  const [gatewayBillingSnap, setGatewayBillingSnap] = useState(() => getLatestGatewayBillingSnapshot());
  const [creditsOverlay, setCreditsOverlay] = useState<GatewayCreditsResponse | undefined>(undefined);
  const [gatewayModelPicker, setGatewayModelPicker] = useState<{
    readonly models: readonly GatewayCatalogModel[];
    readonly loading: boolean;
    readonly initialQuery?: string;
    /** As in `modelsOf`. */
    readonly isAsked?: boolean;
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
  /** The code of these screens comes once the chat stands, one after the other. */
  useEffect(() => { let active = true; const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25)); void (async () => { for (const loader of [signInCardScreen, accountsScreen, gatewayModels, ownServiceScreen]) { await pause(); if (!active) return; await loader.load(); } })(); return () => { active = false; }; }, []);
  /** From the Enter that saves a key, or the yes of a sign-in, until its model answers. */
  const [isConnecting, setIsConnecting] = useState(false), connectingRun = useRef(0);
  /** A message waits without a question while `work` runs, and not longer, however that ends. What it begins at its end goes on with it. */
  const connectsWhile = (work: Promise<unknown> | undefined): void => {
    if (work === undefined) return;
    const run = ++connectingRun.current, ends = (): void => { if (run === connectingRun.current) setIsConnecting(false); };
    setIsConnecting(true);
    void work.then(ends, ends);
  };
  useEffect(() => { if (state.status.keylessFallback !== true) setIsConnecting(false); }, [state.status.keylessFallback]);
  const [accountsOpen, setAccountsOpen] = useState(false); const signedOutRef = useRef(false); const accountsUnaskedRef = useRef(false); const accountsBehindRef = useRef(false); const providerAccountsRef = useRef<readonly TuiModelOption[]>([]); // Esc in the card leads back to the accounts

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
  const [ownService, setOwnService] = useState<"menu" | "chat" | { readonly saved: UnlistedService; readonly from: "chat" | "models" } | GivenAddress | undefined>(undefined);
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
  const [modelsOf, setModelsOf] = useState<{ readonly vendor: string; readonly listed?: readonly string[]; readonly refused?: readonly string[]; /** Somebody asked for the list of an account in use: nothing was connected just now. */ readonly isAsked?: boolean } | undefined>(undefined);
  /** How many lines were sent, and whether a screen stands over the message box: what somebody does while an answer is awaited. */
  const sentCountRef = useRef(0);
  /** Set by the message box while it stands there: puts its cursor to a cell of the window (counted from 1), and says whether that cell is in its text. */
  const boxClickRef = useRef<((row: number, col: number) => boolean) | undefined>(undefined);
  const boxMouseRef = useRef<((event: MouseButtonEvent) => boolean) | undefined>(undefined);
  const boxCopySelectedRef = useRef<(() => boolean) | undefined>(undefined);
  const lastHoverPosRef = useRef<{ row: number; col: number }>({ row: -1, col: -1 });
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
  /** Omega took the model of now at a first start. The one that the person then chooses is their first, so their other folders use it too. */
  const isModelTakenRef = useRef(false);
  /** Counts what was asked for with `/model` and in its list: an answer that comes late never takes the place of a newer wish. */
  const modelAskedRef = useRef(0);
  // A key that was pasted while the chat started, before anything asked for one: it leaves the message box before that is drawn, and the
  // field for a key has it already when it opens.
  const earlyKeyRef = useRef("");
  /** Text that goes to a model. One sign is no message: somebody tried a digit. */
  const isMessage = (text: string): boolean => !/^\s*(?:[/!]|.?\s*$)/u.test(text) && !mayBeKey(text);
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
  /** Until when the chat waits for a used-up plan or limit. */
  const [goesOnAt, setGoesOnAt] = useState<number | undefined>(undefined);
  const [accessTried, setAccessTried] = useState(false);
  /** Down was pressed below a message that came back: the other ways stand there. */
  const [waysShown, setWaysShown] = useState(false);
  if (accessQuestion?.choices.some(({ kind }) => kind === "sign-in") === true) isKeyAwaited.current = true;
  const accessCardOpen = accessQuestion !== undefined && !accessTried && (accessQuestion.inBox === undefined || waysShown);
  // Nobody is there: once it is tried again without a key, as the card did.
  useEffect(() => {
    const [first] = accessQuestion?.choices ?? [];
    if (accessQuestion?.inBox === undefined || accessTried || waysShown || first?.kind !== "again" || first.byItself !== true) return;
    const timer = setTimeout(() => {
      if (!refusedMessage.shows(liveInput())) return;
      setInput("");
      refusedMessage.sent();
      controller.repeatAfterAccessQuestion?.();
    }, TRIES_BY_ITSELF_MS);
    return () => clearTimeout(timer);
  }, [accessQuestion, accessTried, waysShown]);
  const [authPicked, setAuthPicked] = useState<AuthMethod | undefined>(undefined); const givenAddressRef = useRef<GivenAddress | undefined>(undefined);
  // TUI-B06 (FR-03): a /model pick of a provider with no key opens the key field for THAT provider; once
  // the key is saved, the switch goes on to the model already chosen.
  const [apiKeyPick, setApiKeyPick] = useState<{ readonly vendor: string; readonly modelId?: string; readonly requestedName?: string; readonly source?: "login" | "model" | "retry" | "question"; readonly makeAt?: { readonly name: string; readonly page: string; readonly says: string } } | undefined>(undefined);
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
  const [folderGoesOn] = useState(() => (folderBegun === undefined ? undefined : withEarlyEnter(folderBegun))); const [trustCeremonyOpen, setTrustCeremonyOpen] = useState<boolean>(launchTrustCeremony !== undefined && folderBegun?.choice === undefined);
  // A record that fails its check is not replaced by one reflex key: there the person switches "remember" on.
  const [launchAnswerIsKept] = useState(() => startAnswerIsKept(workspaceRoot, env, launchTrustCeremony?.escalation.gitRoot));
  // The launch card blocks the controller's start (below): it starts once the card is answered. Undefined with no launch card.
  const [launchTrustGate] = useState(() => (launchTrustCeremony !== undefined ? launchTrustAnswerSignal() : undefined));
  const [trustCommand, setTrustCommand] = useState<(TrustCommandCard & { readonly ceremony: TrustCeremonyModel; readonly leftOut?: LeftOutQuestion | undefined; /** A yes holds that would not last today (`yesForGood`). */ readonly isForGood: boolean }) | undefined>(undefined);
  const trustCeremony = trustCommand?.ceremony ?? launchTrustCeremony; const folderBrings = useFolderBrings(trustCeremonyOpen ? trustCeremony : undefined, env, folderBegun?.read); const launchTrustOpensOn = trustCardOpensOn({ card: "launch", isKept: launchAnswerIsKept.kept, mayMarkYes: folderBrings.mayMarkYes }); const trustReach = useTrustReach(trustCeremonyOpen ? trustCeremony : undefined); const startWaitsForService = state.status.start === "ended" && controller.waitsForService?.() === true; useFirstRunLoginMenu((startWaitsForService || (autoOpenLoginMenu && state.onboarding)) && !(trustCeremonyOpen && trustCeremony !== undefined) && controller.signInRefusal === undefined && state.modelOptions.length > 0, () => { const keyLine = dotenvKeyLine(workspaceRoot, env ?? process.env); if (keyLine !== undefined) dispatch({ type: "system", text: keyLine }); if (state.onboarding) setGuideHidden(true); openLoginMenuUnasked(); }); // what the open card's folder brings; first run with nothing to talk to: the login menu opens by itself, after trust
  const foundLogins = useFoundLogins({ atLaunch: reusableLogins, read: readFoundLogins, places: detectReusableLoginsProp === undefined ? reusableLoginPaths().map(({ file }) => file) : undefined, watching: state.onboarding && !trustCeremonyOpen && controller.signInRefusal === undefined, menuOpen: authOverlayOpen, options: state.modelOptions, env, onStoreChanged: () => controller.refreshModelOptions?.(), say: (text) => dispatch({ type: "system", text }) });
  // Phase MCP 3b — when set, the masked secret overlay is open for this env var.
  const [mcpSecretEnvVar, setMcpSecretEnvVar] = useState<string | undefined>(undefined); const keyWanted = useRef<Parameters<NonNullable<import("./types.js").TuiEventHandlers["onKeyWanted"]>>[0]>(undefined);
  const [chatSecretOverlay, setChatSecretOverlay] = useState(false); const [chatKeyHomes] = useState(() => keyHomes(env ?? process.env)); /* the profile of the start, as in the controller */ const withKeyHome = (what: "deletes" | "deleted", from: readonly string[], removed: readonly string[] = []): string => { const notes = [keyHomeNote(what, chatKeyHomes, from), keyLeftNote(removed, chatKeyHomes, from)].filter((note) => note !== undefined); return notes.map((note) => ` ${note}`).join(""); }; const sayKeyHome = (what: "start" | "stores" | "stored"): void => { const text = keyHomeNote(what, chatKeyHomes); if (text !== undefined) dispatch({ type: "system", text }); }; useEffect(() => { if (fullscreen) sayKeyHome("start"); }, []); // an ignored OMEGA_PROFILE name (key-homes.ts)
  // W4-02 — the open live-preview configurator (`/theme`, `/skin`, or the busy-spinner picker), or
  // undefined when none is open. Set by `openConfigurator` (snapshots the current appearance for the
  // Esc-restore), cleared on commit/cancel.
  const [configurator, setConfigurator] = useState<ConfiguratorSession | undefined>(undefined);
  const openConfigurator = (kind: ConfiguratorSession["kind"]): void => {
    const open = (): void => setConfigurator({ kind, theme, themeName, skinName, spinnerFrames }); // The themes open once their code is there: a list that comes in later than the chat was measured covers the question above it.
    if (kind === "theme") void themePickerScreen.load().then(open); else open();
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
  const steerController = steerControllerRef.current; const swarmLive = tuiSwarmLiveOf(controller);
  const societyControl = tuiSocietyControlOf(controller);
  // I10 — queue PREVIEW: a state mirror of the queue's items so the panel above the composer re-renders
  // on change (the queue stays the source of truth for the run-next logic; count drives the indicator).
  const echoSeqRef = useRef(0);
  const nextEchoId = useCallback((): string => `echo-${++echoSeqRef.current}`, []);
  const queueEchoIdsRef = useRef(new Map<number, { readonly echoId: string; readonly input: string }>());
  const pendingSteerEchoIdsRef = useRef<{ readonly echoId: string; readonly text: string }[]>([]);
  const [queuedItems, setQueuedItems] = useState<readonly ChatActiveTurnQueueItem[]>(() => [...turnQueue.snapshot().items]);
  useEffect(() => turnQueue.onChanged((snap) => {
    setQueuedItems([...snap.items]);
    const liveById = new Map(snap.items.map((item) => [item.id, item]));
    for (const [id, tracked] of [...queueEchoIdsRef.current.entries()]) {
      const item = liveById.get(id);
      if (item === undefined) {
        queueEchoIdsRef.current.delete(id);
        const delivery =
          turnQueue.isDrained?.(id) === true
            ? "delivered"
            : turnQueue.isRemoved?.(id) === true
              ? "refused"
              : "restored";
        dispatch({ type: "updateLocalEcho", echoId: tracked.echoId, delivery });
      } else if (item.input !== tracked.input) {
        queueEchoIdsRef.current.set(id, { echoId: tracked.echoId, input: item.input });
        dispatch({ type: "updateLocalEcho", echoId: tracked.echoId, delivery: "waiting", text: item.input });
      }
    }
  }), [turnQueue, dispatch]);
  const queuedCount = queuedItems.length;
  const waiting = useMemo((): readonly WaitingMessage[] => {
    const held = new Set(turnQueue.persistedState({ heldOnly: true }).items.map(({ id }) => id));
    return queuedItems.map(({ id, preview }) => ({ preview, isHeld: held.has(id) }));
  }, [queuedItems, turnQueue]);
  const waitingLines = useMemo(() => turnQueue.lines(), [turnQueue, queuedItems]);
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
  busyRef.current = state.status.busy; turnIsAtWork(state.status.busy); sessionVendorRef.current = state.status.keylessFallback === true ? "echo" : (state.status.vendor ?? "echo"); // `/model edit <id>` edits this provider's model (on echo, gateway or vertex, --provider names one)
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
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false); const [permissionsOpen, setPermissionsOpen] = useState(false); const [speedOpen, setSpeedOpen] = useState(false); const [scrollSpeedOpen, setScrollSpeedOpen] = useState(false); const [effortOpen, setEffortOpen] = useState(false); const [memoryShown, setMemoryShown] = useState<{ readonly rules: readonly Rule[]; readonly facts: readonly string[]; readonly files: readonly InstructionFile[]; readonly unused: ReadonlyMap<string, string> } | undefined>(undefined); const [things, setThings] = useState<Things | undefined>(undefined); const thingsAsTextRef = useRef(false); const memoryAsTextRef = useRef(false); const [oldRules, setOldRules] = useState<readonly OldRule[]>([]); const [oldRulesShown, setOldRulesShown] = useState(false); const openPermissions = (): void => setPermissionsOpen(true);
  const [sessions, setSessions] = useState<readonly ChatSessionSummary[]>([]);
  const [otherFolderChats, setOtherFolderChats] = useState<readonly OtherFolderChat[]>([]); const [notLookedInto, setNotLookedInto] = useState<string>();
  // One browse surface for the resources that used to each require a different command.
  const [resourceManagerOpen, setResourceManagerOpen] = useState(false);
  const [resourceManagerTabs, setResourceManagerTabs] = useState<readonly ResourceManagerTab[]>([]);
  // Bumped to remount the transcript's <Static> (clear / resume reload, SE1b).
  const [transcriptKey, setTranscriptKey] = useState(0); keyNow.current = transcriptKey; const starAgainRef = useRef<() => void>(() => undefined);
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
  const todoBoardStartedAtRef = useRef<number | undefined>(undefined);
  const setTodoModel = (next: TodoModel | undefined | ((previous: TodoModel | undefined) => TodoModel | undefined)): void => {
    const previous = liveTodoModel();
    const value = typeof next === "function" ? next(previous) : next;
    if (value === undefined) {
      todoBoardStartedAtRef.current = undefined;
      if (previous !== undefined) retireLiveTaskTreeTodo(controller, previous);
    }
    paintTodoModel(value);
  };

  // W2-03 — transcript pager (Ctrl-T): an overlay (same mount grammar as the session picker)
  // rendered from the DURABLE session record — exact saved source, survives screen clears — with
  // the live-only cards (tool output, system lines) woven in; truncated tool cards show their FULL
  // output there. `/copy [n]` copies an entry's raw source (OSC-52 + OS clipboard bridge); `/raw`
  // flips the pager to exact unstyled source. All entry/line/search math is pure (transcript-source.ts).
  const [pagerSource, setPagerSource] = useState<TranscriptSource | undefined>(undefined);
  const pagerOpen = pagerSource !== undefined; /** It was opened to find words. */ const [pagerFinds, setPagerFinds] = useState(false);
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
  const [helpAsList, setHelpAsList] = useState(false); // `/help` rather than the keys behind `?`
  // The team of a message: who works for whom, what each one does and what they say (/team, use-team-board.ts).
  const societyTreeActiveRef = useRef(state.societyTree?.rootId !== undefined);
  societyTreeActiveRef.current = state.societyTree?.rootId !== undefined;
  const teamMessagesRef = useRef(state.messages);
  teamMessagesRef.current = state.messages;
  const rowsNow = useRef<TeamBoardSeams["jobs"]>(undefined);
  /** An answer that is on its way stays on the screen until it has arrived: nothing takes its place. */
  const questionSeam = { openQuestion: (card: string | undefined): void => { if (activeApproval === undefined || !approvalSubmission.inFlight(activeApproval.id)) setOpenedQuestion(card); } };
  const team = useTeamBoard({
    get jobs() { return rowsNow.current; }, openTask: (id) => { openJob({ task: id }); },
    chat: () => draftSessionId, limitUsd: () => controller.limitUsd?.(), folder: workspaceRoot,
    place: teamLogPlaceOf(controller),
    messages: () => teamMessagesRef.current,
    control: societyControl, swarmIdOf: (runId) => swarmLive?.idOfRun(runId),
    say: (text) => dispatch({ type: "system", text }),
    copy: (text) => { deliverCopy(text); }, wait: state.status.societyWait,
    stopAll: () => stopTurnAndFlushHeldWork(), stopLane: (id) => controller.cancelBackgroundTask?.(id, true),
    ...questionSeam,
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
        // Looking on: the chat as it is saved, for what stands on this screen is as old as its opening.
        return buildTranscriptEntries(looksOnRef.current === undefined ? wholeChat() : record, record);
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
  /** The chat that the reader looks on at: another window writes in it. Each look reads what is saved by then. */
  const looksOnRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!pagerOpen) { looksOnRef.current = undefined; return undefined; }
    if (looksOnRef.current === undefined) return undefined;
    let isLoading = false;
    const timer = setInterval(() => {
      if (isLoading || looksOnRef.current === undefined) return;
      isLoading = true;
      void resolveTranscriptSource().then((next) => setPagerSource((shown) => shown === undefined || looksOnRef.current === undefined ? shown : next)).catch(() => undefined).finally(() => { isLoading = false; });
      if (chatAtWorkElsewhere(looksOnRef.current, env ?? process.env) === undefined) looksOnRef.current = undefined; // this look is the last one
    }, 2_000);
    timer.unref();
    return () => clearInterval(timer);
  }, [pagerOpen]);
  const [pagerWord, setPagerWord] = useState<string | undefined>(undefined);
  const openTranscriptPager = (word?: string, finds = false): void => {
    if (pagerLoadingRef.current) { return; }
    pagerLoadingRef.current = true;
    setPagerWord(word); setPagerFinds(finds);
    const note = setTimeout(() => dispatch({ type: "system", text: "loading the transcript…" }), OVERLAY_LOADING_NOTE_MS);
    void resolveTranscriptSource()
      .then((src) => setPagerSource(src))
      .catch(() => { findDoor.closed(false); dispatch({ type: "system", text: safeTuiError("TUI-PAGER-001", "Opening the transcript") }); })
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
    deliverClipboardText(text, {
      env: env ?? process.env,
      writeEscape: (sequence: string) => {
        if (process.stdout.isTTY === true) writeTtyControlSequence(process.stdout, sequence);
        else if (stdout?.isTTY === true) writeTtyControlSequence(stdout, sequence);
        else stdout?.write(sequence);
      },
    }));

  /** A click on `[Copy]` over code. */
  const copyCode = (code: string): void => {
    const word = copiedWord(deliverCopy(code))[0]!, lines = code.split("\n").length;
    sayInBox(word === "Copied" ? `Copied ${lines} line${lines === 1 ? "" : "s"} of code` : word);
  };

  // I3 — Ctrl-G: hand the draft to $VISUAL/$EDITOR, then reload the edited text into the composer.
  // Ink's raw mode is suspended while the editor owns the TTY; afterwards the screen is cleared and
  // the transcript <Static> remounted (the editor scribbled over the frame). Re-entry guarded;
  // `editLineInEditor` is fail-soft (missing editor / IO error returns the draft unchanged).
  const { stdin, setRawMode, isRawModeSupported, internal_eventEmitter: emitter } = useStdin(); const keysHeld = useRef(false);
  const editorOpenRef = useRef(false); /* One view closes before the next one opens: the chat asks for keys itself, or a Ctrl+D between the two ends a line that nobody reads. */ const holdKeys = (held: boolean): void => { if (isRawModeSupported && keysHeld.current !== held) { keysHeld.current = held; setRawMode(held); } }; useEffect(() => { holdKeys(true); return () => holdKeys(false); }, []);
  const mouseOverlayActiveRef = useRef(false);
  const chatHasMouseRef = useRef(false);
  const preAccessSnapshotRef = useRef<{
    readonly motion: MotionLevel;
    readonly theme: string;
    readonly skin: string;
    readonly indicator: string;
    readonly hardwareCursor: boolean;
    readonly atBottom: boolean;
    readonly notifyEvents: ReturnType<typeof accessNotifyToggles>;
  } | undefined>(undefined);
  // Suspend terminal modes before handing the TTY to $VISUAL/$EDITOR so vi/nano does not
  // receive CSI-u/modifyOtherKeys or drop alt-screen, mouse tracking, or bracketed paste on return.
  const suspendTerminalForEditor = (): void => {
    holdFrames(true); holdKeys(false); if (isRawModeSupported) setRawMode(false);
    if (stdout?.isTTY) {
      disableKeyboardEnhance(stdout, true);
      writeTtyControlSequence(stdout, `${FOCUS_DISABLE}${BRACKETED_PASTE_DISABLE}${chatHasMouseRef.current ? MARKING_DISABLE : MOUSE_DISABLE}`); noteTerminalFocus(undefined);
      if (fullscreen) {
        writeTtyControlSequence(stdout, leaveScreen());
      }
    }
  };
  // Give the terminal back to Ink and repaint over whatever the editor drew.
  const resumeTerminalAfterEditor = (): void => {
    if (stdout?.isTTY) {
      if (fullscreen) {
        writeTtyControlSequence(stdout, enterScreen());
      }
      writeTtyControlSequence(stdout, `${BRACKETED_PASTE_ENABLE}${FOCUS_ENABLE}`); enableKeyboardEnhance(stdout);
      if (mouseOverlayActiveRef.current) {
        writeTtyControlSequence(stdout, chatHasMouseRef.current ? MARKING_ENABLE : MOUSE_ENABLE);
      }
    }
    holdKeys(true); if (isRawModeSupported) setRawMode(true);
    holdFrames(false); clearScreen();
    setTranscriptKey((k) => k + 1);
  };
  const editDraftInEditor = async (): Promise<void> => {
    if (editorOpenRef.current) return;
    editorOpenRef.current = true;
    const edit = editInEditor ?? editLineInEditor;
    try {
      await new Promise<void>(whenAnswered); holdFrames(true); await new Promise<void>((go) => (stdout === undefined ? go() : whenWritten(stdout, go))); suspendTerminalForEditor();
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

  // `!vim a.txt`: the same hand-over, but the chat runs on, so it must not read the keys meanwhile.
  const terminal = {
    device: () => (editorOpenRef.current ? undefined : deviceOfTerminal()),
    give: async <T,>(run: () => Promise<T>): Promise<T> => {
      editorOpenRef.current = true;
      let takeBack = (): void => {};
      try {
        await new Promise<void>(whenAnswered); holdFrames(true); await new Promise<void>((go) => (stdout === undefined ? go() : whenWritten(stdout, go))); suspendTerminalForEditor();
        takeBack = await giveKeysAway(stdin, stdout);
        return await run();
      } finally {
        takeBack();
        resumeTerminalAfterEditor();
        editorOpenRef.current = false;
      }
    },
  };

  /** What was just done, for the message box: the longest form that has room. Where the terminal scrolls the chat it is said in the chat. */
  const sayNote = (note: Note): void => { if (fullscreen) boxSaying.say(note.find((words) => cellWidth(words) <= insideMargins(cols) - 6) ?? note.at(-1) ?? ""); else dispatch({ type: "system", text: `${note[0]!}.` }); };
  /** Whoever chose to read files here gets the page of the list under Down. Esc on it leads back to the chat, not to a list that nobody opened. */
  const lookInside = (filePath: string, line: number | undefined): boolean => {
    if (preferencesRef.current?.editor !== READ_HERE) return false;
    const file = fileNow({ name: path.basename(filePath), path: filePath, showsItself: false, ...(line === undefined ? {} : { line }) });
    if (file === undefined) return false;
    setBottomPage(pageFor(file, NO_LIST));
    return true;
  };
  const clicks = useClickOnFile({
    env: env ?? process.env, copy: deliverCopy, say: sayNote, lookInside, get editor() { return editorForClicks(preferencesRef.current?.editor); }, askEditor: () => { if (findIsOpen) setBottomPage(undefined); setEditorAsked(true); },
    inThisWindow: (run) => { fsTranscript.selection.clear(); return runTerminalEditor(run); },
  }, editorAsked);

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
      if (fullscreen) { setFirstTranscript((key) => (key === transcriptKey ? key + 1 : key)); setStarTranscript((key) => (key === transcriptKey ? key + 1 : key)); } // the same chat, with the star at its beginning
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
  const resumeSessionInTui = (id: string, options: { readonly json?: boolean; readonly then?: () => void } = {}): void => {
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
      if (remoteIdentity === undefined) otherWindow.look(id);
      sayEnds(endsElsewhere.current.splice(0));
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
      void controller.resumeManagedSession(id).then(reload).then(options.then)
        .catch(() => dispatch({ type: "system", text: safeTuiError("TUI-SESSION-002", "Session resume") }));
    } else if (controller.loadSessionTranscript !== undefined) {
      void controller.loadSessionTranscript(id).then(async (msgs) => { if (await opens) { reload(msgs); nameWhatIsLeft(id, msgs, opening); options.then?.(); } })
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
  const otherWindow = useOtherWindow(env ?? process.env), otherWindowRef = useRef<OtherWindow | undefined>(undefined);
  useEffect(() => { if (remoteIdentity === undefined && draftSessionId !== STARTING_SESSION_ID) otherWindow.look(draftSessionId); }, [draftSessionId]);
  const lastEnterRef = useRef(-Infinity), sameEnterRef = useRef(false), lastSubmitAtRef = useRef(-Infinity), draftBeforeKeyRef = useRef("");
  /** Whether this Enter is the one before it, still held, or pressed twice. `sameEnterRef` speaks of this one when the handler below ran first, else of the one before. */
  const isEnterHeld = (): boolean => {
    const since = performance.now() - lastEnterRef.current;
    return since < SAME_ENTER_MS && (since >= 100 || sameEnterRef.current);
  };
  /** A held key would send the message that came back again after each failure, and each try can cost. */
  const holdsReturned = useRef((_draft: string): boolean => false);
  holdsReturned.current = (draft) => accessQuestion?.inBox !== undefined && !accessTried && draft.trim() === accessQuestion.inBox.trim() && isEnterHeld();
  const sessionListLoadingRef = useRef(false);
  const sessionListRequestRef = useRef<Promise<readonly ChatSessionSummary[]> | undefined>(undefined);
  // `/rewind` alone: the person's own messages to go back to. With options it is the command that it always was.
  const openRewindList = (): void => {
    if (refuseSessionMutationWhileBusy("/rewind")) { return; }
    const points = controller.rewindPoints?.();
    if (points !== undefined && points.length > 0) { setRewindPoints([...points].reverse()); return; }
    dispatch({ type: "system", text: points === undefined ? "Omega still starts. Send /rewind again in a moment." : "There is no message to go back to yet." });
  };
  /** A message of the person stands in the box again, as it was typed: a pasted text as one short word. */
  const putBack = (text: string): void => {
    const at = historyRef.current.reduce((last, entry, index) => entry === text || expandPastePlaceholders(entry, historyPastes(index)).text === text ? index : last, -1);
    composerDraft.setPastes(historyPastes(at));
    setMessageDraft(undefined);
    setInput(historyRef.current[at] ?? text);
  };
  const rewindTo = (point: RewindPoint, files: RewindFiles | undefined): void => {
    setRewindPoints(undefined);
    // A scheduled message can have begun meanwhile.
    if (refuseSessionMutationWhileBusy("/rewind")) { return; }
    void controller.rewindTo!(point, files).then((result) => {
      dispatch({ type: "system", text: result.note ?? result.reason ?? "The chat could not go back, and nothing was changed." });
      if (!result.ok || result.text === undefined || liveInput().length > 0) { return; }
      putBack(result.text);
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
      const elsewhere = await others; const missing = controller.foldersNotLookedInto?.(); setNotLookedInto(missing);
      if (elsewhere.length === 0 && !(list ?? []).some(isResumableSession)) { dispatch({ type: "system", text: `There are no saved chats yet.${missing === undefined ? "" : ` ${missing}`}` }); return; }
      setOtherFolderChats(elsewhere);
      await sessionPickerScreen.load();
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

  /** Deletes a chat of the list that is not the open one, and reads the list again: it shows what the store has. */
  const deleteSavedChat = async (id: string): Promise<string | undefined> => {
    if (resolveSessionMutationDisposition({ busy: busyRef.current }) !== "run") { return chatStaysWhileBusy(liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel); }
    await Promise.resolve(controller.dispatchSlash?.(deleteLine(id))).catch(() => undefined);
    const list = await withDeadline(Promise.resolve(controller.listSessions?.()), SESSION_LIST_TIMEOUT_MS).catch(() => undefined);
    if (list !== undefined) { setSessions(list); }
    return list?.some((chat) => chat.id === id && isResumableSession(chat)) === false ? undefined : "The chat says what became of it.";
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
      .filter(isListedScheduledTask)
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
    // After the app's first frame. In a terminal the session and the lines of earlier chats come first, and each of the two lists has its turn.
    const listed = (fromTerminal ? inputTurn().then(inputTurn).then(inputTurn) : inputTurn()).then(allSlashCommandEntries);
    void listed.then((baseEntries) => {
      if (!live) return;
      commandsLook.start(() => refresh(tuiSwarmLiveOf(controller) === undefined || baseEntries.some(({ name }) => name === SWARM_COMMAND.name) ? baseEntries : [...baseEntries, SWARM_COMMAND]));
    }).catch(() => {
      if (live) { dispatch({ type: "system", text: safeTuiError("TUI-PALETTE-001", "Loading the command palette") }); }
    });
    // A remote session sends every name it drops from the lists above to the server; `/connect` is no half of `/connectors`.
    void (fromTerminal ? listed.then(inputTurn, inputTurn) : Promise.resolve()).then(remoteIdentity === undefined ? unlistedSlashTokens : registeredSlashTokens).then((tokens) => {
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
    // Fast boot leaves these to the mount while its frame may still be queued on the stream: they go through
    // that stream (no fd, so no direct TTY write), after the frame. The output mask releases a held tail on the next write.
    if (!inputModesEnabled) { out.write(`${BRACKETED_PASTE_ENABLE}${FOCUS_ENABLE}`); enableKeyboardEnhance({ isTTY: true, write: (value) => out.write(value) }); } else { out.write(FOCUS_ENABLE); }
    return () => { disableKeyboardEnhance(out); writeTtyControlSequence(out, `${FOCUS_DISABLE}${BRACKETED_PASTE_DISABLE}`); noteTerminalFocus(undefined); };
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

  /** Begins the session at once, while its start waits behind the first picture; undefined before and after that. */
  const beginNowRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    // Stream deltas, reasoning frames and per-token status labels render once per frame, not once per
    // chunk; every other event flushes them first so ordering (a-seg / a-final / streamEnd / settle)
    // is exactly what the controller emitted.
    const streamBatcher = createStreamEventBatcher({
      delta: (text) => liveStreamStore.appendDelta(text),
      thinking: (thinking) => liveStreamStore.setThinking(thinking),
      statusLabel: (statusLabel) => liveStreamStore.setStatusLabel(statusLabel),
    });
    const workFrames = createWorkFrames();
    const flushStream = (): void => {
      workFrames.flush();
      streamBatcher.flush();
    };
    const statusFrames = createStatusFrames((status) => dispatch({ type: "status", status }));
    let unmounted = false;
    /** The rows of a chat that is opened again come one by one, all in one go: the rows about its work belong between them. */
    let again: TuiMessage[] = [];
    const drawAgain = (): void => {
      const rows = again;
      again = [];
      if (rows.length > 0) for (const row of tally.reopened(rows)) dispatch({ type: "message", message: shortOnScreen(row) });
    };
    const startController = (): void => { void controller.start(safeTuiHandlers({
      ...(isRawModeSupported && stdout?.isTTY === true && process.platform !== "win32" ? { terminal } : {}),
      onServersChanged: () => liveActivity.handle.serversChanged(),
      onKeyWanted: (wanted) => { aroundAQuestion(); keyWanted.current?.answer(undefined); keyWanted.current = wanted; setChatSecretOverlay(false); setMcpSecretEnvVar(wanted.name); },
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
        liveActivity.handle.message(message.role, message.text, message.trouble?.keys.length === 0 ? undefined : message.failed); // without keys it speaks of an earlier try
        if (message.ownStop !== undefined || message.id.startsWith("no-progress-")) liveActivity.handle.message("system", "", "stopped by itself"); // the status line does not say "done"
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
          printRows(rows);
          return;
        }
        if (message.verboseOnly !== true) tally.message(message);
        if (!rawRef.current && message.role === "system" && (message.verboseOnly === true || whereRowGoes(message) === "note")) return;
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
        dispatch({ type: "message", message });
      },
      onStreamDelta: (text) => { streamActivity(); liveActivity.handle.delta(text); tally.delta(text); streamBatcher.delta(text); },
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
        streamActivity();
        liveActivity.handle.tool(tool); toolHearing.tool(tool, Date.now());
        const drawn = drawnStepsRef.current;
        // The steps of an agent stand on its page: of sixteen agents they would push the chat away in seconds.
        const isOnItsPage = fullscreenRef.current && /^(?:society|elastic):/u.test(tool.name);
        const isRow = tally.step(tool) || (verboseRef.current && !isOnItsPage) || drawn.has(tool.id);
        if (!isPendingToolState(tool.state) && tool.state !== "running") drawn.delete(tool.id);
        else if (isRow) drawn.add(tool.id);
        if (!isRow) return;
        // Of an agent: these come from many at the same time, and none of them belongs to a place in Omega's own answer.
        if (/^(?:society|elastic):/u.test(tool.name)) {
          workFrames.add(`step ${tool.id}`, () => dispatch({ type: "tool", tool }));
          return;
        }
        flushStream();
        dispatch({ type: "tool", tool });
      },
      onThinking: (thinking) => { streamActivity(); liveActivity.handle.thinking(thinking); streamBatcher.thinking(thinking); },
      onStreamHeld: () => liveActivity.handle.touch(),
      onToolWriting: (writing) => tally.writing(writing),
      onToolOutput: (id, lines) => { toolHearing.printed(id, lines, Date.now()); tally.printing(id, lines); },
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
        const stateChange = changesTheState(status);
        if (stateChange || typeof status.statusLabel === "string") flushStream();
        if (status.interrupted === true) {
          // A foreground plan step the interrupt stopped must not keep its running glyph.
          const live = liveTodoModel();
          if (live !== undefined && live.source === "live" && live.background !== true) setTodoModel(cancelRunningTodoSteps(live));
        }
        if (typeof status.statusLabel === "string") {
          liveStreamStore.setStatusLabel(status.statusLabel);
        }
        const backgroundTodo = readLiveTaskTreeTodo(controller);
        const current = liveTodoModel();
        if (backgroundTodo !== undefined && (current === undefined || current.source !== "live" || current.background === true)) {
          const nextTodo = annotateTodoChanges(backgroundTodo, current);
          if (!sameTodoModel(current, nextTodo)) setTodoModel(nextTodo);
        }
        // One model call reports its tokens several times: numeric-only frames are coalesced so concurrent agents do not redraw ChatApp on every tick.
        if (stateChange) {
          statusFrames.flush();
          dispatch({ type: "status", status });
        } else statusFrames.add(status, verboseRef.current ? VERBOSE_STATUS_FRAME_MS : STATUS_FRAME_MS);
      },
      onApproval: (request) => {
        aroundAQuestion();
        liveActivity.handle.touch(); toolHearing.excuse(Date.now());
        flushStream();
        speakIfEnabled(`Approval requested. ${request.command}`);
        printRows(tally.approval(request.id, request.askedBy !== undefined || (request.origin !== undefined && request.origin !== "foreground")));
        dispatch({ type: "approval", request });
      },
      onApprovalResolved: (id) => {
        liveActivity.handle.touch();
        flushStream(); toolHearing.excuse(Date.now());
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
      onSocietyTree: (tree) => { team.onTree(tree); workFrames.add("tree", () => {
        const isActive = tree?.rootId !== undefined;
        const activeChanged = isActive !== societyTreeActiveRef.current;
        // W2-04 — fold the execution-event tree into the anchored todo checklist. Only a real
        // decomposition produces a model, so trivial turns never flash a plan line.
        const todo = todoModelFromSocietyTree(tree);
        const previous = todo !== undefined ? liveTodoModel() : undefined;
        const archiveBackground = todo !== undefined && previous?.background === true && !previous.steps.some(step => step.state === "running" || step.state === "pending");
        const nextTodo = todo !== undefined ? annotateTodoChanges(todo, previous?.background === true ? undefined : previous) : undefined;
        const todoChanged = nextTodo !== undefined && !sameTodoModel(previous, nextTodo);
        societyTreeActiveRef.current = isActive;
        streamBatcher.flush();
        dispatch({ type: "societyTree", tree });
        if (archiveBackground && previous !== undefined) {
          dispatch({ type: "system", text: formatTodoArchiveLine(previous) });
          retireLiveTaskTreeTodo(controller, previous);
        }
        if (todoChanged && nextTodo !== undefined) {
          setTodoModel(nextTodo);
        }
      }); },
      isWriting: () => liveInput().trim() !== "" && !refusedMessage.shows(liveInput()),
      onAccessQuestion: (question) => { aroundAQuestion(); setWaysShown(false); setAccessQuestion(question); boxAfterTrouble.current(question); },
      onLimitWait: setGoesOnAt,
      onUnknownSlash: (line) => unknownSlashRef.current(line), onTextReturned: (text, hasFailed, isKeyRefused) => queueMicrotask(() => {
        const before = liveInput();
        if (isKeyRefused === true) isKeyAwaited.current = true;
        typingReplaces.current = isKeyRefused === true && (before.trim() === "" || (typingReplaces.current && refusedMessage.shows(before)));
        returnText(() => composerDraft.giveBack(text));
        if (typingReplaces.current || (hasFailed === true && (before.trim() === "" || refusedMessage.shows(before)))) holdRefused();
      }), onModelRefused: (refused) => modelRefusedRef.current(refused),
      onLocalEchoUpdate: (echoId, delivery, text) => {
        if (delivery === "waiting" || delivery === "delivered" || delivery === "restored" || delivery === "refused") {
          pendingSteerEchoIdsRef.current = pendingSteerEchoIdsRef.current.filter((one) => one.echoId !== echoId);
        }
        if (delivery === "waiting") {
          const queuedMatch = turnQueue.snapshot().items.find((item) => turnQueue.echoIdOf?.(item.id) === echoId);
          if (queuedMatch !== undefined) {
            queueEchoIdsRef.current.set(queuedMatch.id, { echoId, input: queuedMatch.input });
          }
        }
        dispatch({ type: "updateLocalEcho", echoId, delivery, ...(text !== undefined ? { text } : {}) });
      },
      onSessionId: syncDraftSession,
      onExit: () => { preserveDraftOnExit(); flushStream(); dispatch({ type: "exit" }); }
    })); };
    const returnKeptWords = (): void => {
      if (!keepsWords || liveInput().length > 0 || (initialSubmits ?? []).length > 0) return; // typed now: the next start has them
      const kept = takeUnsentWords(workspaceRoot ?? process.cwd(), env ?? process.env);
      if (kept === undefined) return;
      keptInBoxRef.current = keptInBox(kept);
      returnText(() => { setInput(kept); enterAgain.stay(); });
    };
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
      const sendFirst = (): void => { if (unmounted || beginNowRef.current !== sendFirst) return; beginNowRef.current = undefined; returnKeptWords(); dispatchInitialSubmits(); };
      const begin = (atOnce = true): void => {
        if (unmounted || beginNowRef.current !== begin) return;
        startController();
        beginNowRef.current = sendFirst; // what waits goes before anything that is sent in between
        if (atOnce) sendFirst(); else void loopTurn().then(sendFirst);
      };
      beginNowRef.current = begin;
      // The first picture, the start of the session and what waits for it are up to 50 ms of work each. In a terminal, letters are read between them.
      if (fromTerminal) void inputTurn().then(() => begin(false)); else begin();
    } else {
      void launchTrustGate.answered.then(() => {
        if (!unmounted) {
          loadOwnSlashCommands(); startController(); // a folder that is trusted now has its workflows
          returnKeptWords();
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
      unmounted = true; beginNowRef.current = undefined; drainsNextRef.current = false;
      elic?.onElicitation(undefined);
      questions?.onChange(undefined);
      streamBatcher.dispose();
      workFrames.dispose();
      statusFrames.dispose();
      cancelBridgedCommands(false);
      preserveDraftOnExit();
      speechOutput.stop();
      if (stoppedRef.current !== controller) controller.stop();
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

  /** What still runs beside the chat. Three closing texts are read, one for each end of the last save, and one look is enough for them. */
  const noticeAtExitRef = useRef<string | undefined>(undefined);
  const noticeAtExit = (): string =>
    // Read once, before the controller stops: what still runs ends with this window.
    (noticeAtExitRef.current ??= stoppedWithChat((controller.processesNow?.() ?? controller.listProcesses?.() ?? []).map(safeProcessRow)));

  const savedChat = () => ({
    session: controller.dispatchSlash !== undefined ? currentLiveChatSessionRef() : undefined,
    hasTurn: state.messages.some((message) => message.role === "user" && !opensNoTurn(message.text)),
  });
  // Read the epilogue before unmount; entry prints it after restoring the main screen.
  const exitEpilogue = (save: TuiExitSave = "saved"): readonly string[] => {
    const parts: string[] = [...closedAtExit(), ...waitingCommandsNotRun(turnQueue)];
    const backgroundExitNotice = noticeAtExit();
    if (backgroundExitNotice.length > 0) {
      parts.push(backgroundExitNotice);
    }
      // W1-12 — exit epilogue: a paste-ready resume hint for the saved LIVE session (post-/resume·
      // /fork switch truth). Printed only when a real backend session was bound this process
      // (never for --demo/mock runs) AND a durable record with at least one saved turn exists —
      // the same guard line mode applies (turn > 0 && not chat-ephemeral-*, chat-command.ts).
      // Finding 32: an ephemeral record (session store unwritable) or a zero-turn session saved
      // nothing --continue could find, so claiming "session saved" there would lie.
      const { session: liveSession, hasTurn: hasSavedTurn } = savedChat();
      if (liveSession !== undefined) {
        const durable = !hasNoRecord(liveSession.recordId);
        // A persisted turn shows up as a plain user message (typed tasks + restored transcripts);
        // slash/! lines never become turns, so they don't count.
        if (durable && save === "failed") {
          parts.push(SAVE_DID_NOT_FINISH);
        } else if (durable && hasSavedTurn && save === "saved") {
          parts.push(`${savedChatLine(liveSession.sessionId, anotherChatNotice(workspaceRoot ?? process.cwd(), { env: env ?? process.env, ownSession: liveSession.sessionId }) !== undefined)}${olderWindowExitNote(liveSession.sessionId)}`);
        } else if (!durable && hasSavedTurn) {
          parts.push(NO_SESSION_STORE);
        }
        // Zero turns: stay silent (line-mode parity) — nothing durable worth resuming, no claim to make.
      }
    return parts;
  };
  const exitEpilogueRef = useRef(exitEpilogue);
  exitEpilogueRef.current = exitEpilogue;
  useEffect(() => registerTuiExitEpilogue(controller, (save) => exitEpilogueRef.current(save).join("")), [controller]);
  // What was typed and not sent, for an end of the program (unsent-words.ts). A chat with a saved turn keeps it itself.
  const wordsNotSentRef = useRef<() => UnsentWords | undefined>(() => undefined);
  wordsNotSentRef.current = () => {
    const session = savedChat().session;
    const typed = expandPastePlaceholders(liveInput(), composerDraft.pastes()).text;
    const isMessage = (text: string): boolean => !/^[/!]/u.test(text.trim());
    const held = controller.messagesHeld?.() ?? [];
    const waiting = [
      ...(consumedInitialSubmitsRef.current ? [] : initialSubmits ?? []).filter(({ text, options }) => options?.asMessage === true || isMessage(text)).map(({ text }) => text),
      ...held,
      ...turnQueue.waiting().filter(({ id }) => turnQueue.commandOf(id) === undefined).map(({ input }) => input),
    ];
    // A message that waits stands in the chat already, and is no turn yet.
    const turns = state.messages.filter(({ role, text }) => role === "user" && !opensNoTurn(text) && !waiting.includes(text));
    const cleared = [clearedJustNow()].filter((text) => !waiting.includes(text) && !turns.some((turn) => turn.text === text)); // brought back and sent since
    const inBox = [...keyQuestion.waiting(), ...[...cleared, typed].filter(isMessage)];
    const keep = (text: string): void => {
      if (text === "" || text === typed) return; // it is saved as it was typed
      hasLeftRef.current = true;
      draftStore.save(draftSessionIdRef.current, { text, pastes: [] }); draftStore.flush?.();
    };
    return {
      folder: workspaceRoot ?? process.cwd(),
      ...(turns.length > 0 && session?.recordId.startsWith("chat-ephemeral-") === false ? { toChat: { texts: [...held, ...inBox], keep } } : {}),
      texts: [...waiting, ...inBox],
      unanswered: state.status.busy ? turns.at(-1)?.text : undefined,
      onKept: () => { hasLeftRef.current = true; draftStore.clear(draftSessionIdRef.current); draftStore.flush?.(); },
    };
  };
  const keepsWords = fromTerminal && remoteIdentity === undefined && controller.dispatchSlash !== undefined;
  useEffect(() => { if (keepsWords) wordsAreIn(() => wordsNotSentRef.current()); }, [controller]);
  // The full screen goes away with everything on it; the last question and answer stay in the shell.
  const lastWordsRef = useRef<() => string>(() => "");
  lastWordsRef.current = () => {
    const last = state.messages.filter((message) => message.role === "assistant").at(-1);
    // Said before the chat went to the bottom: it stands in the shell already.
    return last !== undefined && printed.current?.messages.includes(last) === true && liveStreamStore.getStreamText() === "" ? "\n" : inColoursOf(lastWords(state.messages, liveStreamStore.getStreamText(), fsTranscript.drawn), theme, themeHere);
  };
  useEffect(() => (fullscreen ? registerTuiLastWords(controller, () => lastWordsRef.current()) : undefined), [controller, fullscreen]);
  // A crash that ends the program at once leaves them there too (terminal-guard.ts). The way back is another one when the window gets the ground later.
  const groundBack = groundBackAfterCrash();
  useEffect(() => (fullscreen ? () => { setTerminalGuard(); } : undefined), [fullscreen]);
  useEffect(() => {
    if (!fullscreen || process.stdout.isTTY !== true) return;
    guardScreen(groundBackAfterCrash() + TERMINAL_RESTORE); terminalGuard().keep(lastWordsRef.current());
  }, [fullscreen, groundBack, themeName]);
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
  const drainedSettleRef = useRef(0); const drainsNextRef = useRef(false); const startupWorkRef = useRef(true); const trustAfterStartRef = useRef(false); const startupWorkRunning = (): boolean => startupWorkRef.current && (turnQueue.waiting().length > 0 || controller.permissionModePending?.() === true || state.status.busy || controllerBusyRef.current);
  useEffect(() => {
    if (state.turnsSettled === drainedSettleRef.current) { return; } // mount / no new completion
    drainedSettleRef.current = state.turnsSettled;
    // Any steering echo still marked `steering` from a controller without `onLocalEchoUpdate` settles with its turn.
    for (const one of pendingSteerEchoIdsRef.current.splice(0)) {
      dispatch({ type: "updateLocalEcho", echoId: one.echoId, delivery: "delivered" });
    }
    if (state.status.busy || controllerBusyRef.current) { return; } // a newer turn already claimed this settle (e.g. slash→turn chain), painted or not
    const drain = (): void => runNextTuiQueueItem(turnQueue, {
      isBusy: () => controllerBusyRef.current,
      onDrain: (next) => {
        const echoId = next.echoId;
        if (echoId !== undefined) {
          for (const [id, tracked] of queueEchoIdsRef.current.entries()) {
            if (tracked.echoId === echoId) queueEchoIdsRef.current.delete(id);
          }
          dispatch({ type: "updateLocalEcho", echoId, delivery: "delivered" });
        }
        if (next.echoOnDrain === false && next.run === undefined) printRows(tally.asked(next.display));
      },
      echo: (text) => { dispatch({ type: "localEcho", text }); },
      submit: (text) => { controller.submit(text); },
      slash: (line) => { controller.dispatchSlash?.(line); },
      shell: (command) => { controller.runShell?.(command); }
    }); if (!fromTerminal || state.turnsSettled > 1 || turnQueue.waiting().length === 0) { drain(); return; } drainsNextRef.current = true; void loopTurn().then(() => { if (!drainsNextRef.current) return; drainsNextRef.current = false; if (stoppedRef.current !== controller && !controllerBusyRef.current) drain(); }); // the first picture of the session and its first message are a piece of work each
  }, [state.turnsSettled, state.status.busy, controller, turnQueue, dispatch, printRows, tally]); useEffect(() => { if (!startupWorkRunning() && startupWorkRef.current) { startupWorkRef.current = false; if (trustAfterStartRef.current) runTrustCommand(false); } }, [state.turnsSettled, state.status.busy]); // the first idle moment of the session: a `/trust` sent before it opens now

  // W2-04 — todo archive: when a turn GENUINELY settles (same settledTurn frames the drain keys on;
  // never a bare busy edge — Esc/interrupt keeps the panel, "your next message steers from here")
  // with a live plan on screen, its final checked state folds into the transcript as a durable-
  // looking trace line and the anchored panel clears. Resumed checklists never re-archive — their
  // truth already lives in the persisted receipts they were rebuilt from.
  const todoArchiveSettleRef = useRef(0);
  useEffect(() => {
    if (state.turnsSettled === todoArchiveSettleRef.current) { return; } // mount / no new completion
    todoArchiveSettleRef.current = state.turnsSettled;
    const rawCurrent = liveTodoModel();
    if (rawCurrent === undefined || rawCurrent.source !== "live") { return; }
    // Never let an external/unrelated right-rail job prematurely archive a still-running background plan.
    if (rawCurrent.background === true && rawCurrent.steps.some(step => step.state === "running" || step.state === "pending")) return;
    const activeBoardStartedAt = todoBoardStartedAtRef.current ?? team.boards.message?.startedAt ?? team.boards.ofNewest?.startedAt;
    const current = syncTodoModelWithJobs(rawCurrent, agentRows.below.current().jobs, { activeBoardStartedAt }) ?? rawCurrent;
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
    if (store === undefined || baseline === undefined || !rawRef.current) { return; } // nobody asked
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
    if (welcomeTipShownRef.current || !historyIsRead) { return; }
    welcomeTipShownRef.current = true;
    if (onboarding || remoteIdentity !== undefined || !seeded.tips) { return; }
    const lines = historyRef.current.slice(0, olderHistory); // read already: looking through them again took as long as the first time
    if (lines.length === 0) { return; }
    const tip = rotatingWelcomeTip({ historyLines: lines, seed: lines.length });
    if (tip !== undefined) { dispatch({ type: "system", text: tip }); }
  }, [onboarding, remoteIdentity, historyIsRead]);

  // Phase V — when a scheduled task fires, run its prompt as a real turn (or queue it if a turn is in flight),
  // reusing the same queue a typed task uses. Registered once; busyRef keeps the decision current.
  useEffect(() => {
    controller.onScheduledFire?.((prompt, _origin, taskId, workflow?: ScheduledWorkflowTarget) => {
      if (workflow !== undefined) {
        const command = `${workflow.command}${workflow.args.length > 0 ? ` ${workflow.args}` : ""}`;
        dispatch({ type: "system", text: `◇ scheduled workflow starting: ${command}` });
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
        // coalesced into it — silently, since the first fire already announced it. The copy records
        // this task too, so cancelling another task that shares the prompt leaves it queued.
        if (turnQueue.mergeScheduled(prompt, taskId)) { return; }
        // Tagged with its task, so `/schedule cancel` (or `k` in /processes) takes this copy back out.
        const queued = turnQueue.add(prompt, undefined, { scheduledTaskId: taskId });
        dispatch({ type: "system", text: queued.accepted
          ? `◇ scheduled task queued — runs after the current turn: ${prompt}`
          : formatTuiTurnQueueAddRefusal(queued) });
        return;
      }
      if (controller.holdScheduled?.(prompt) === true) return;
      dispatch({ type: "system", text: `◇ scheduled task firing: ${prompt}` });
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
    const echoId = nextEchoId();
    const intoTurn = steerController?.steer(text, text, echoId).registered === true;
    if (intoTurn) {
      pendingSteerEchoIdsRef.current.push({ echoId, text: text.trim() });
      dispatch({ type: "localEcho", text, echoId, delivery: "steering", steered: true }); if (swarmLive?.whom(text) !== undefined) swarmLive.hears(text, echoId);
      return;
    }
    if (!state.status.busy) {
      dispatch({ type: "localEcho", text });
      controller.submit(text);
      return;
    }
    const queued = turnQueue.add(text, text, { echoOnDrain: false, echoId });
    if (queued.accepted) {
      queueEchoIdsRef.current.set(queued.item.id, { echoId, input: queued.item.input });
      dispatch({ type: "localEcho", text, echoId, delivery: "waiting" });
    } else {
      dispatch({ type: "localEcho", text, echoId, delivery: "refused" });
      dispatch({ type: "system", text: formatTuiTurnQueueAddRefusal(queued) });
    }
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
      dispatch({ type: "system", text: "◇ approval denied (ctrl-c) — nothing ran. Stopping the turn." });
      cancelBridgedCommands();
      tally.stopping();
      if (!requestManagedControl("cancel")) {
        controller.interrupt();
        returnHeldWorkToComposer();
      }
    } else {
      dispatch({ type: "system", text: "◇ approval denied (ctrl-c) — nothing ran." });
    }
  };

  /**
   * Ctrl+S: the words in the box go into the running turn, which reads them at its next step. At a card (`isAtCard`) that step is the one
   * that waits, so once the turn has the words, its cards are answered with no. A yes never comes from here, and the card of a background
   * task stays: the words are not for that task.
   */
  const steerNow = (steering: TuiSteerController, isAtCard = false): void => {
    // OMEGA-QA-003 — EVERY path out of this handler now writes something to the transcript. It used
    // to dispatch only `if (ack.registered)`, so a Ctrl-S pressed while a shell or slash command
    // held the HUD (busy, but no model turn to steer) silently dropped the user's text while the
    // footer was promising `⌃S steer now`. The disposition is the shared policy the footer reads.
    const draft = liveInput();
    const poppedRecord = draft.trim().length === 0
      ? (turnQueue.popLastRecord !== undefined
          ? turnQueue.popLastRecord({ messagesOnly: true })
          : (() => {
              const text = turnQueue.popLast({ messagesOnly: true });
              return text === undefined ? undefined : { id: -1, input: text, display: text, echoId: undefined as string | undefined };
            })())
      : undefined;
    const promotedEchoId = poppedRecord === undefined
      ? undefined
      : poppedRecord.echoId ?? queueEchoIdsRef.current.get(poppedRecord.id)?.echoId;
    if (poppedRecord !== undefined && poppedRecord.id >= 0) queueEchoIdsRef.current.delete(poppedRecord.id);
    const display = draft.trim().length > 0 ? draft : poppedRecord?.display;
    if (display === undefined || display.trim().length === 0) {
      dispatch({ type: "system", text: formatSteerEmptyNotice() });
      return;
    }
    const payload = draft.trim().length > 0
      ? expandPastePlaceholders(draft, composerDraft.pastes()).text
      : poppedRecord!.input;
    if (draft.trim().length > 0 && keyQuestion.asks(draft, () => { if (isAtCard) steerNowRef.current(steering, true); else submitRef.current(`/steer ${draft}`); })) return;
    fsTranscript.toLatest();
    const echoId = promotedEchoId ?? nextEchoId();
    const disposition = resolveSteerDisposition({
      busy: state.status.busy,
      modelTurnSteerable: steering.canSteerNow?.() ?? true,
    });
    if (disposition === "steer") {
      const ack = steering.steer(payload, display, echoId);
      if (ack.registered) {
        pendingSteerEchoIdsRef.current.push({ echoId, text: payload.trim() });
        if (promotedEchoId !== undefined) {
          dispatch({ type: "updateLocalEcho", echoId, delivery: "steering", steered: true });
        } else {
          dispatch({ type: "localEcho", text: display, echoId, delivery: "steering", steered: true });
        }
        dispatch({ type: "system", text: ack.receipt, steerEchoId: echoId }); if (swarmLive?.whom(payload) !== undefined) swarmLive.hears(payload, echoId);
        const denied = !isAtCard ? [] : state.approvals.filter((card) =>
          isOfRunningTurn(card) && !approvalSubmission.inFlight(card.id) && (card.allowedDecisions === undefined || card.allowedDecisions.includes("deny")));
        for (const card of denied) decideApproval(card, "deny");
        if (denied.length > 0) dispatch({ type: "system", text: `◇ approval denied (ctrl-s)${denied.length > 1 ? `, ${denied.length} questions` : ""} — Omega reads your message next.` });
        composerDraft.setPastes([]);
        queueMicrotask(composerDraft.clear);
        return;
      }
      // The controller declined after all (the turn settled between the read and the call). Fall
      // through to the queue path rather than exiting silently, which is the defect itself.
    }
    // Not steerable: keep the text as the next turn instead of dropping it, and say so.
    const added = turnQueue.add(payload, display, { echoOnDrain: false, echoId });
    if (added.accepted) {
      queueEchoIdsRef.current.set(added.item.id, { echoId, input: added.item.input });
    }
    if (promotedEchoId !== undefined) {
      dispatch({ type: "updateLocalEcho", echoId, delivery: added.accepted ? "waiting" : "refused" });
    } else {
      dispatch({ type: "localEcho", text: display, echoId, delivery: added.accepted ? "waiting" : "refused" });
    }
    dispatch({ type: "system", text: added.accepted
      ? formatSteerQueuedInsteadReceipt(liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel)
      : formatTuiTurnQueueAddRefusal(added), ...(added.accepted ? { steerEchoId: echoId } : {}) });
    composerDraft.setPastes([]);
    queueMicrotask(composerDraft.clear);
  };
  const steerNowRef = useRef(steerNow);
  steerNowRef.current = steerNow;

  // Every overlay that owns the keyboard, other than an approval card. A card that takes over from any
  // of them opens behind the arrival barrier below, so this one list keeps the two in step.
  const othersCover = editorAsked || keyQuestion.question !== undefined || asksToDelete || memoryShown !== undefined || things !== undefined || forgetAsked !== undefined || oldRulesShown || rewindPoints !== undefined || diffShown !== undefined || (guideShown && slashQuestion === undefined) || state.showModelPicker || state.showCommandPalette || sessionPickerOpen || permissionsOpen || speedOpen || scrollSpeedOpen || effortOpen || resourceManagerOpen || processPanelOpen || authOverlayOpen || signInCard.view !== undefined || ownService !== undefined || pendingLogoutConfirm !== undefined || undoQuestion !== undefined || termsCard !== undefined || accessCardOpen || apiKeyOverlayOpen || providerKeyPrompt !== undefined || mcpSecretEnvVar !== undefined || mcpToolsChecklist !== undefined || elicitation !== undefined || pagerOpen || stepsRequested !== undefined || quickHelpOpen || team.open || (trustCeremonyOpen && trustCeremony !== undefined) || configurator !== undefined || creditsOverlay !== undefined || gatewayModelPicker !== undefined || toolsExplorer !== undefined || insufficientCredits !== undefined || migrateOverlay !== undefined || subscribeOverlay !== undefined || accountsOpen || statusLinePickerOpen;
  /* The panel of `/btw` has the keys alone while it is open, unless something of the chat needs them first. Beside the chat it covers nothing. */ const sideIsAsked = side.isOpen && slashQuestion === undefined, sideIsBeside = sideIsAsked && sideColumns > 0, coversChat = othersCover || (sideIsAsked && !sideIsBeside), otherOverlayActive = coversChat || bottomPage !== undefined || sideIsBeside;
  const overlayActive = otherOverlayActive || activeApproval !== undefined, /** Something stands over the chat or in the place of its message box. The panel beside it does not. */ isCovered = coversChat || bottomPage !== undefined || activeApproval !== undefined, sideHasKeys = sideIsAsked && !othersCover && bottomPage === undefined && activeApproval === undefined;
  overlayActiveRef.current = overlayActive;
  const listOpen = editorAsked || memoryShown !== undefined || things !== undefined || forgetAsked !== undefined || oldRulesShown || rewindPoints !== undefined || diffShown !== undefined || pagerOpen || stepsRequested !== undefined || quickHelpOpen || state.showModelPicker || state.showCommandPalette || sessionPickerOpen || permissionsOpen || speedOpen || scrollSpeedOpen || effortOpen || resourceManagerOpen || processPanelOpen || bottomPage !== undefined || gatewayModelPicker !== undefined || toolsExplorer !== undefined || configurator !== undefined || accountsOpen || statusLinePickerOpen || (sideIsAsked && !sideIsBeside);
  useOverTheChat(listOpen && activeApproval === undefined);
  const lastQuestion = useMemo(() => questionAbove(state.messages, pageColumns(insideMargins(cols))), [state.messages, cols]);
  const underList = useQuestionUnderList({
    isOpen: listOpen && activeApproval === undefined && !fullscreen && state.status.busy && lastQuestion !== undefined,
    root: liveBudget.rootRef, live: liveBudget.liveRef, rows: lastQuestion?.rows ?? 0, hasMenu: () => composerDraft.read().startsWith("/"),
  });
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
  const sayCtrlCLeaves = (): void => {
    setCtrlCExitHint(true);
    clearTimeout(ctrlCExitHintTimerRef.current);
    ctrlCExitHintTimerRef.current = setTimeout(() => setCtrlCExitHint(false), IDLE_CTRL_C_EXIT_WINDOW_MS);
  };
  const reportedInputErrorsRef = useRef(new Set<string>());
  // R3/F35 — full-screen has NO native scrollback, so the transcript scrolls itself, a ROW at a time (a
  // single answer taller than the screen reads top to bottom): PageUp/PageDown page it (handler below),
  // the wheel scrolls it, a new turn jumps back to the newest line. See use-fullscreen-transcript.ts.
  const turnActiveForEchoes = state.status.busy || state.streaming.length > 0 || state.tools.length > 0 || state.toolRun.length > 0;
  const { history: committedMessages, pending: pendingBusyEchoes } = useMemo(
    () => partitionActiveTurnEchoes(state.messages, turnActiveForEchoes),
    [state.messages, turnActiveForEchoes],
  );
  const boundedPendingEchoes = useMemo(
    () => boundPendingBusyEchoes(pendingBusyEchoes, rows, cols),
    [pendingBusyEchoes, rows, cols],
  );
  // The work of each message stands above its answer as one row that opens (work-flow.ts). While it goes on that row is there already, in the
  // place and under the id that it keeps. Read aloud, printed or with every step open the rows are plain sentences.
  const hasWorkCards = fullscreen && !verbose && !plain && !accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName });
  const [workFlow] = useState(() => new WorkFlowState());
  teamsRef.current = team.boards;
  const workSource = useMemo((): WorkFlowSource => ({
    state: workFlow, everyMs: motionLevel === "full" ? 500 : (motionIntervalMs(motionLevel, 1_000, true) ?? 1_000), factsNow: tally.factsNow, isResting: tally.isResting, steps: tally.stepsOf, output: tally.steps.output, printed: tally.steps.live,
    team: (since, until) => teamBetween(teamsRef.current?.boards ?? [], since, until), agents: ({ board }) => agentsInPicture(rowsNow.current?.current().jobs ?? [], board), onAgents: (listener) => rowsNow.current?.subscribe(listener) ?? (() => {}),
  }), [workFlow, tally, motionLevel]);
  const runAtWork = useSyncExternalStore(tally.subscribe, () => hasWorkCards ? tally.workNow() : undefined);
  const workAtWork = useMemo((): TuiMessage | undefined => runAtWork === undefined ? undefined : { id: `run-closed-${runAtWork}`, role: "system", text: "", isAtWork: true }, [runAtWork]);
  const workIsOpen = useSyncExternalStore(workFlow.subscribe, () => runAtWork !== undefined && workFlow.isOpen(workAddress(runAtWork)));
  const workIsMarked = useSyncExternalStore(workFlow.subscribe, () => workFlow.markedNow !== undefined);
  const drawnMessages = useMemo(() => {
    const here = fullscreen ? fromTheStart(isRaw ? committedMessages : drawnOnOwnScreen(committedMessages, remoteOrigin === undefined)) : committedMessages;
    return workAtWork === undefined || here.some(({ id }) => id === workAtWork.id) ? here : [...here, workAtWork];
  }, [committedMessages, fullscreen, isRaw, remoteOrigin, workAtWork]); const focusedMessages = useMemo(() => focusMessages(drawnMessages), [drawnMessages]);
  // Where every step is drawn, a long run of them is drawn in pieces.
  const isOpenRun = fullscreen && !focusMode && (verbose || !progressGrouping), rowsInChat = useMemo(() => (isOpenRun ? inPieces(drawnMessages) : fullscreen && focusMode ? focusedMessages : drawnMessages), [isOpenRun, drawnMessages, focusedMessages, fullscreen, focusMode]);
  // The steps of a message open below its closing row, in the chat itself (open-steps.ts).
  const [openSteps, setOpenSteps, liveOpenSteps] = useLiveState<OpenSteps | undefined>(undefined), [stepsInChat] = useState(createStepsInChat);
  const hasStepsInChat = !hasWorkCards && fullscreen && !isOpenRun && !focusMode && !plain && !isRaw;
  const ownScreenMessages = useMemo(() => (hasStepsInChat ? stepsInChat(rowsInChat, { source: tally.steps, open: openSteps, width: insideMargins(cols), rows }) : rowsInChat), [hasStepsInChat, stepsInChat, rowsInChat, tally, openSteps, cols, rows]);
  const omegaRows = useMemo(() => (fullscreen ? omegaBegins(ownScreenMessages, (message) => isRaw || !hasNoRow(message)) : undefined), [ownScreenMessages, fullscreen, isRaw]);
  const waysDown = useRef<WaysDown>({ hasKeys: false, escStops: false, hasMouse: false }); // written below, where the keys are known
  const liveBlockRef = useRef<DOMElement | null>(null);
  /** How high the message box is, as long as it has the keys: on a page it stays as high. */
  const boxInChat = useRef<DOMElement | null>(null), boxHeight = useRef(4);
  useEffect(() => { const high = boxInChat.current?.yogaNode?.getComputedHeight(); if (high !== undefined && high > 0 && !/^[/@]/u.test(composerDraft.read())) boxHeight.current = high; });
  const sideAgentRef = useRef<{ readonly below: { readonly subscribe: (listener: () => void) => () => void }; readonly setSideDrawn: (drawn: boolean) => void } | undefined>(undefined);
  const sideSubscribe = useCallback((listener: () => void) => sideAgentRef.current?.below.subscribe(listener) ?? (() => {}), []);
  const sideOnDrawn = useCallback((drawn: boolean) => { sideAgentRef.current?.setSideDrawn(drawn); }, []);
  const fsTranscript = useFullscreenTranscript({
    enabled: fullscreen,
    messages: ownScreenMessages, // a note that is not drawn is no "older message"
    columns: cols,
    layoutKey: `${verbose ? "verbose" : "compact"}${isLowWindow(rows) ? " low" : ""}`,
    fallbackViewportRows: rows - (isCovered ? 16 : 10),
    boxRef: boxInChat, windowHeight: rows, liveRef: liveBlockRef,
    theme, waysDown, motion: motionLevel, isRead: accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName }),
    copy: (text) => {
      const delivery = deliverCopy(text);
      const own = delivery === "none" || preferencesRef.current?.ownMarkingSaid === true ? undefined : ownMarkingWord(env ?? process.env);
      const words = copiedWord(delivery, text);
      return own === undefined ? words : [...words.map((word) => `${word} · ${own}`), ...words]; // also where only the shorter word has room beside it
    },
    copyOnSelect: copyOnSelectPref,
    onPressLink: (address) => { workFlow.press(address !== undefined && isWorkAddress(address) ? address : undefined); },
    copySaid: (word) => { if (word.includes(" · ") && preferencesRef.current?.ownMarkingSaid !== true) persistPreference({ ownMarkingSaid: true }); },
    open: (address) => address.startsWith(COPY_CODE) ? (copyCode(address.slice(COPY_CODE.length)), true) : hasStepsInChat && runAt(address) !== undefined ? (setOpenSteps(toggled(runAt(address)!, tally.steps, liveOpenSteps())), true) : address === "omega://steps" || address.startsWith("omega://steps/") ? (setStepsRequested({ kind: "all" }), true) : isWorkAddress(address) ? (openWork(address), true) : clicks.open(address), opensNow: () => !approvalShown, // while Omega asks, the mouse opens nothing
    rightSide: {
      current: () => { if (!agentRows.below.isThere()) return undefined; const page = team.openPage(); return { jobs: agentRows.below.current(), onTop: agentRows.below.onTop(), open: page === "everything" ? undefined : page, at: agentRows.below.at(), marked: agentRows.markedOpens }; },
      onOpen: (page) => openJob(page),
      subscribe: sideSubscribe,
      onDrawn: sideOnDrawn,
    },
  });
  /** A row of the work opens or closes where it stands, or leads to the page of an agent. */
  const openWork = (address: string): void => {
    const page = pageIn(address);
    if (page === undefined) { fsTranscript.keepPlace(); workFlow.turn(address); return; }
    const opens = pageOfAgent(team.boards.boards, page.helper, page.isTeam);
    if (opens !== undefined) { workFlow.mark(undefined); openJob(opens); }
  };
  /** F4 marks the newest work on the screen, and then the keys are for its rows: Up and Down go on, Enter opens and closes, Esc leads back to writing. */
  const takesWorkKey = (raw: string): boolean => {
    const marked = workFlow.markedNow;
    const key = workKey(raw);
    if (marked === undefined && key !== "begin") return false;
    if (!hasWorkCards || overlayActive || approvalShown || slashQuestion !== undefined || searchActiveRef.current || pageInPlace) { workFlow.mark(undefined); return false; }
    const rowsThere = fsTranscript.openers().filter(({ address }) => isWorkAddress(address)), all = rowsThere.map(({ address }) => address);
    const goTo = (address: string | undefined): void => { workFlow.mark(address); if (address !== undefined) fsTranscript.showOpener(address); };
    if (marked === undefined) {
      const cards = rowsThere.filter(({ address }) => isCardAddress(address));
      goTo((cards.filter(({ isSeen }) => isSeen).at(-1) ?? cards.at(-1))?.address);
      return true;
    }
    // Whatever else is typed goes into the message.
    if (key === undefined) { workFlow.mark(undefined); return false; }
    if (key === "begin" || key === "leave") workFlow.mark(undefined);
    else if (key === "up" || key === "down") goTo(nextMarked(all, marked, key));
    else if (key === "turn") openWork(marked);
    else if (key === "open") { if (pageIn(marked) === undefined && workFlow.isOpen(marked)) goTo(nextMarked(all, marked, "down")); else openWork(marked); }
    else if (pageIn(marked) === undefined && workFlow.isOpen(marked)) openWork(marked);
    else goTo(rowAround(marked) ?? marked);
    return true;
  };
  const jumpPill = useRef<JumpPill | null>(null), toLatestRef = useRef(fsTranscript.scrollToBottom);
  toLatestRef.current = fsTranscript.scrollToBottom;
  const jumpToBottom = useCallback(() => toLatestRef.current(), []);
  const stableMentionScore = useCallback((candidate: string) => mentionFrecency.score(candidate), [mentionFrecency]);
  const copySelectionRef = useRef<(text: string) => void>(() => {});
  copySelectionRef.current = (text: string) => {
    const delivery = deliverCopy(text);
    const words = copiedWord(delivery, text);
    if (words[0] !== undefined) sayInBox(words[0]);
  };
  const stableComposerCopy = useCallback((text: string) => copySelectionRef.current(text), []);
  // Whatever comes meanwhile waits behind the search: a letter that was meant for it must never answer a question.
  const findIsOpen = fullscreen && bottomPage?.kind === "find", [findWaits, setFindWaits] = useState(false), openFindRef = useRef<() => FindAnswer>(() => "not here");
  openFindRef.current = () => {
    // The reader, the steps, the changes and the team have a screen and keys of their own.
    if (findIsOpen || searchActiveRef.current || pagerOpen || stepsRequested !== undefined || diffShown !== undefined || team.open || quickHelpOpen || bottomPage?.kind === "look") return "not here";
    if (coversChat) { setFindWaits(true); return "waits"; }
    if (fullscreen) setBottomPage({ kind: "find" }); else openTranscriptPager(undefined, true); // what the terminal has printed cannot be marked, so the reader of the whole chat opens
    return "opens";
  };
  const findIsHereRef = useRef(false), findFor = useRef(""); // the words of `/find <words>`
  /** Inside tmux and screen, also over ssh out of one, nobody says whether the mouse is reported. The first report does, and from then on an arrow is a key. */
  const wheelMayBeKeys = useRef([env ?? process.env].some((from) => (from.TMUX ?? "") !== "" || (from.STY ?? "") !== "" || /^(?:tmux|screen)/u.test(from.TERM ?? "") || from.OMEGA_TUI_FULLSCREEN_MOUSE === "0"));
  const [findDoor] = useState(() => new FindDoor({ isHere: () => findIsHereRef.current, open: () => openFindRef.current() }));
  useEffect(() => { if (!findWaits) return undefined; const timer = setTimeout(() => setFindWaits(false), WORD_IS_OVER_MS * 2); return () => clearTimeout(timer); }, [findWaits]);
  useEffect(() => {
    if (!findIsOpen) { fsTranscript.find.close(); return; }
    fsTranscript.find.open();
    const ahead = findFor.current + findDoor.opened();
    findFor.current = "";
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
  const stoppedRef = useRef<typeof controller | undefined>(undefined);
  const exitSession = (): void => {
    cancelBridgedCommands();
    preserveDraftOnExit(); controller.endScheduledRuns?.();
    stoppedRef.current = controller;
    controller.stop();
    dispatch({ type: "exit" });
  };
  // While a chat starts it counts as busy, but nobody works in it yet: the keys that leave do so as on the first screen before it.
  const isStarting = state.status.busy && state.status.statusLabel === STARTUP_STATUS_LABEL, isAtWork = state.status.busy && !isStarting;
  // The last frame stays in the terminal. One more is drawn before the end, without the command and its list.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => { if (leaving) exitSession(); }, [leaving]);
  const isLastFrame = (leaving || state.exited) && !fullscreen;
  // Every other way out ends like /exit. While an answer is being written it stops at once, so what is there stays on the screen.
  const leave = (): void => { if (isAtWork) exitSession(); else setLeaving(true); };
  const enterAgain = useEnterAgain(linesKept); const inputGuard = useTerminalInputGuard({
    // With something marked on the screen (or inside the composer), Ctrl+C / Ctrl+Shift+C copies it cleanly.
    onCopy: () => {
      if (fsTranscript.selection.copySeen()) { fsTranscript.selection.clear(); return true; }
      if (boxCopySelectedRef.current?.() === true) return true;
      return false;
    },
    onKey: () => {
      draftBeforeKeyRef.current = liveInput(); fsTranscript.selection.clear();
      workFlow.light(undefined);
      jumpPill.current?.hover?.(-1, -1);
      lastHoverPosRef.current = { row: -1, col: -1 };
      agentRows.keyComes();
    }, takesKey: takesWorkKey,
    onFocusIn: () => {
      reprobeTerminalBackgroundOnFocus({
        theme: themeNameRef.current,
        env: env ?? process.env,
        ...(stdout !== undefined ? { stdout } : {}),
      });
    },
    // One press ends one thing: the voice first, then what is open, then the work.
    onEsc: () => { if (!speechOutput.isHeard()) return false; controller.personIsHere?.(); speechOutput.stop(); return true; }, find: findDoor,
    exitWindowMs: IDLE_CTRL_C_EXIT_WINDOW_MS, onSlowPaste: setPasteIsSlow, onEnterDropped: () => { trustEnterHold.dropped(); if (!overlayActive && composerDraft.hasNonWhitespace()) enterAgain.say(); },
    ...(firstCtrlCAt !== undefined ? { firstCtrlCAt } : {}),
    onExit: leave,
    onArmed: () => {
      // Idle at the prompt the global handler says it, because there the first press can also clear the box.
      if (!overlayActive && !isAtWork && !(isStarting && queuedCount > 0)) { return; }
      sayCtrlCLeaves();
    },
    chatForWheel: {
      // At a question too: a wheel that moved its mark from No to Yes would be half an answer.
      isHere: () => fullscreen && wheelMayBeKeys.current && (approvalShown ? !pagerOpen : !overlayActive) && slashQuestion === undefined && !searchActiveRef.current,
      scroll: (moved) => { fsTranscript.selection.wheel(); fsTranscript.wheelBy(moved); },
    },
    onOwnMessage: (direction) => {
      if (!fullscreen || (approvalShown ? pagerOpen : overlayActive && !findIsOpen) || searchActiveRef.current) return false;
      fsTranscript.toOwnMessage(direction);
      return true;
    },
    onMouse: (event) => {
      const moved = parseMouseMove(event);
      if (moved !== undefined) {
        // Coalesce ?1003h motion strictly to hit-target transitions ONLY: return "quiet" when unchanged
        // so moving the mouse NEVER floods Ink's key-painter or frame-pacing backoff!
        if (moved.row === lastHoverPosRef.current.row && moved.col === lastHoverPosRef.current.col) {
          return "quiet";
        }
        lastHoverPosRef.current = moved;
        let changed = false;
        const nextLit = hasWorkCards && chatHasMouse ? fsTranscript.openerAt(moved.row, moved.col) : undefined;
        const nextWork = nextLit !== undefined && isWorkAddress(nextLit) ? nextLit : undefined;
        if (nextWork !== workFlow.litNow) {
          workFlow.light(nextWork);
          changed = true;
        }
        if (chatHasMouse && jumpPill.current?.hover?.(moved.row, moved.col) === true) {
          changed = true;
        }
        return changed ? true : "quiet";
      }
      workFlow.mark(undefined);
      if (side.mouse.current?.(event) === true) return true; wheelMayBeKeys.current = false; if (agentRows.clicked(event)) return true; // also while a page stands in the place of the chat
      // Reports that were on their way when the last view that wanted them closed, or a question came: they are no text for anybody.
      if (!chatHasMouse) { const pressed = pageInPlace ? parseMouseButton(event) : undefined; if (pressed !== undefined && fsTranscript.clicked(pressed)) return true; return !mouseOverlayActiveRef.current; }
      const mouse = parseMouseEvent(event);
      if (mouse?.kind === "wheel-up" || mouse?.kind === "wheel-down") {
        fsTranscript.selection.wheel();
        workFlow.light(undefined);
        jumpPill.current?.hover?.(-1, -1);
      }
      if (mouse?.kind === "wheel-up") {
        fsTranscript.wheelBy(rowsOfReport(), speedIsUsual());
      } else if (mouse?.kind === "wheel-down") {
        fsTranscript.wheelBy(-rowsOfReport(), speedIsUsual());
      }
      const button = parseMouseButton(event);
      if (button !== undefined && jumpPill.current?.clicked(button) === true) return true;
      if (button !== undefined && fsTranscript.clicked(button)) return true;
      const did = button === undefined ? undefined : fsTranscript.selection.mouse(button);
      // The message box stands beside the chat: supports click-to-place caret, drag-to-select, double/triple-click copy!
      if (did === "beside" && button !== undefined) {
        if (boxMouseRef.current?.(button) === true) return true;
        if (button.kind === "press" && button.button === "left" && boxClickRef.current?.(button.row, button.col) === true) return true;
      }
      const clicked = hasStepsInChat && button !== undefined && did === "click" && button.button === "left" && !scrollSpeedOpen ? clickedSteps(textInRow(liveBudget.rootRef.current, button.row), ownScreenMessages, tally.steps, liveOpenSteps()) : undefined;
      if (clicked === "list") { setStepsRequested({ kind: "all" }); return true; }
      if (clicked !== undefined) { setOpenSteps(clicked.next); return true; }
      if (button !== undefined && did === "click" && button.button === "left" && !scrollSpeedOpen && !verboseRef.current && isClosingRow(textInRow(liveBudget.rootRef.current, button.row), state.messages)) {
        if (team.ownsKey && textInRow(liveBudget.rootRef.current, button.row)?.includes("Ctrl+O team") === true) team.openBoard(); else setStepsRequested({ kind: "all" });
      }
      return true; // nothing reaches the composer as text
    },
    // Esc and the next key read as one Alt+key event stay Alt+key only when that chord acts;
    // otherwise the guard delivers Esc, then the key. The LIVE draft decides (a submit in the same read
    // has already emptied it before React repaints).
    // At a question it is always Esc: that is No, and what stands behind it answers nothing (behind-esc.ts).
    isAsked: () => overlayActive || slashQuestion !== undefined || searchActiveRef.current || menuActiveRef.current, isBoxMenu: () => menuActiveRef.current && !overlayActive && slashQuestion === undefined && !searchActiveRef.current,
    metaChordIsLive: (ch) => metaChordActs(ch, { composerFocused: !overlayActive, draft: liveInput(), keymap: resolvedKeymap }), takesText: () => !overlayActive,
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
  useTeamCards(team, state.approvals, approvalTimeoutMs !== undefined); useEffect(() => { agentRows.below.cardsAre(state.approvals.length); }, [state.approvals]);
  useQuietEsc(team, overlayActive);
  const approvalShown = activeApproval !== undefined && !approvalHeldBehind;
  /** The team board stands in the place of the chat, and the message box, the rows of the agents and the bottom rows stay where they are. */
  const pageInPlace = fullscreen && team.open && team.board !== undefined && rows >= FROM_ROWS.twoRows;
  const agentRows = useAgentRows({
    boards: team.boards, heard: team.heard, gone: team.gone, tray: liveActivity.tray, chat: draftSessionId, messages: state.messages, draft: composerDraft, columns: cols, rows, isOwnScreen: fullscreen, motion: motionLevel,
    isCovered: approvalShown || slashQuestion !== undefined || (overlayActive && !pageInPlace), board: pageInPlace ? team.board : undefined, isRead: accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName }),
  });
  rowsNow.current = agentRows.below;
  sideAgentRef.current = agentRows;
  /** The question of Omega is drawn, where the message box was. */
  const cardIsDrawn = approvalShown && activeApproval !== undefined && keyQuestion.question === undefined;
  /** The messages that wait keep one row then, below it. */
  const waitsBelowCard = cardIsDrawn && queuedItems.length > 0 && rows >= TWO_ROWS_FROM;
  /** The question about the folder is what stands there now, and nothing before it. */
  const isFolderAsked = trustCeremonyOpen && trustCeremony !== undefined && !cardIsDrawn && termsCard === undefined && !state.showCommandPalette
    && !authOverlayOpen && !apiKeyOverlayOpen && ownService === undefined && mcpSecretEnvVar === undefined;
  // While Omega asks, the chat above the card can still be read and marked. The mouse never reaches the card.
  /** The list of `/scroll-speed`. Whoever turned the wheel in it to try one stands where they stood before. */
  const openScrollSpeed = (): void => { scrollBeforeSpeedRef.current = fsTranscript.remember(); triedSpeedRef.current = undefined; setScrollSpeedOpen(true); };
  const closeScrollSpeed = (): void => { triedSpeedRef.current = undefined; setScrollSpeedOpen(false); const back = scrollBeforeSpeedRef.current; scrollBeforeSpeedRef.current = undefined; back?.(); };
  const setScrollSpeed = (choice: ScrollSpeedChoice, where = ""): void => {
    const set = choice === "usual" ? undefined : choice;
    const saveOk = persistPreference({ scrollSpeed: set ?? null });
    dispatch({ type: "system", text: `The chat now moves ${stepsInWords(set, usualWheel())}${savedSuffix(saveOk)}.${where}` });
  };
  const chatHasMouse = fullscreen && mouseCapturePref && (approvalShown || !isCovered || findIsOpen || scrollSpeedOpen) && (env ?? process.env).OMEGA_TUI_FULLSCREEN_MOUSE !== "0";
  pageHasRightSide(fullscreen && !accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName }) && cols >= FROM_COLUMNS.rightSide && rows >= FROM_ROWS.airy && agentRows.below.isThere());
  // Something else owned the keyboard when the card took over, and the keys on their way were aimed at THAT
  // (↓↓⏎ in a picker would otherwise walk the card to a grant), so the card waits longer before it takes keys.
  const cardAfterBoard = useCardAfterBoard(team.open || findIsOpen || (agentRows.hadMark && !approvalShown), activeApproval?.id), approvalOverOtherOverlay = approvalShown && (otherOverlayActive || cardAfterBoard);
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
  /** For a page that draws as many of its lines as the window has room for. */
  const windowSize = { rows };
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
  const trustEnterHold = useRef(createTrustEnterHold()).current; const holdsEnter = useCallback((draft: string): boolean => { const isEarly = isTooEarly(keptInBoxRef.current, draft, emitter === undefined ? undefined : keyRuns(emitter).sinceSame); const isHeld = trustEnterHold.holds(draft) || holdsReturned.current(draft) || isEarly; if (isHeld) enterAgain.say(isEarly ? "wait" : "again"); return isHeld; }, []);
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
      // The rows at the bottom say "folder not trusted" from now on: nothing stands between the message and its answer.
      if (choice.wrote === true) void noteLeftOpen({ workspaceRoot, ...(env !== undefined ? { env } : {}) });
      sayTrust(choice.wrote === true ? FOLDER_NOT_SAID : DIRECTORY_TRUST_LATER_NOTE);
      controller.applyDirectoryTrust?.();
      return;
    }
    const { decision } = choice; const noteUnconfirmedProviders = (made: string): void => { const text = made === "trusted" ? unconfirmedProvidersNotice(workspaceRoot, env) : undefined; if (text !== undefined) dispatch({ type: "system", text }); }; const startAfterAnswer = (): void => { if (fromCommand) void startAfterTrustAnswer(controller, decision, (text) => dispatch({ type: "system", text })); };
    // Where a yes never lasts none is written, whatever the card gives back. A no is: it ends a yes that was saved there before.
    if (!choice.remember || (decision === "trusted" && launchAnswerIsKept.never === true)) {
      holdDirectoryTrustForSession({ workspaceRoot, decision, ...(env !== undefined ? { env } : {}) }); confirmProjectProviders({ workspaceRoot, entries: choice.providers ?? [], save: false, ...(env !== undefined ? { env } : {}) }); if (decision === "trusted" && shown !== undefined) allowFolder({ workspaceRoot, review: shown, save: false, ...(env !== undefined ? { env } : {}) });
      sayTrust(directoryTrustSessionNote(decision, savedDirectoryTrustDecision({ workspaceRoot, ...(env !== undefined ? { env } : {}) }), nextStartHere(workspaceRoot, env)) + (fromCommand && decision === "reduced" ? ownLevelStays(controller.permissionMode?.()) : "") + sessionProvidersNote(choice.providers ?? [], savedDirectoryTrustDecision({ workspaceRoot, ...(env !== undefined ? { env } : {}) }))); noteUnconfirmedProviders(decision);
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
    const refused = fromCommand ? NOT_TRUSTED_ANY_MORE + ownLevelStays(controller.permissionMode?.()) : NOT_TRUSTED_FROM_NOW_ON;
    dispatch({ type: "system", text: decision === "trusted" ? came?.afterYes ?? TRUSTED_FROM_NOW_ON : refused });
    if (adopted.receipt.quarantinedTo !== undefined) {
      dispatch({ type: "system", text: `Omega's list of your answers had been damaged or changed by something else, so it was moved aside to ${adopted.receipt.quarantinedTo}. Answers from before are asked again.` });
    }
    noteUnconfirmedProviders(decision);
    controller.applyDirectoryTrust?.(); startAfterAnswer();
  };
  // The first screen took the answer: it counts before the controller starts and reads the folder.
  useEffect(() => { if (launchTrustCeremony !== undefined && folderBegun?.choice !== undefined) decideDirectoryTrust(folderBegun.choice); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // TUI-B08 (X15) — `/trust` opens the card for this directory, saying what applies now; `/trust reset` forgets a saved
  // trust so the next launch asks again (keeps a saved `reduced`, ruling 307), and this session keeps its posture.
  const runTrustCommand = (reset: boolean): void => {
    if (workspaceRoot === undefined) {
      dispatch({ type: "system", text: "/trust needs a local workspace — this session has none." });
      return;
    }
    const trustEnv = env !== undefined ? { env } : {};
    if (reset) {
      const result = forgetDirectoryTrustDecision({ workspaceRoot, ...trustEnv }); const forgotten = forgetProjectProviders(workspaceRoot, env); forgetFolderThings(workspaceRoot, env); forgetLeftOpen({ workspaceRoot, ...trustEnv }); // asked about again with the folder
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
  /** The list of the models that the gateway names. `otherwise`: it does not answer. */
  /** The gateway that this chat asks: the address in the environment goes before the sign-in, as when the chat starts. */
  const gatewayNow = (): Pick<StoredGatewayAuth, "gatewayUrl" | "accessToken"> | undefined => {
    const named = env ?? process.env, gatewayUrl = named["OMEGA_MODEL_BASE_URL"]?.trim();
    return gatewayUrl ? { gatewayUrl, accessToken: named["OMEGA_MODEL_API_KEY"]?.trim() ?? "" } : loadGatewayAuth(env) ?? gatewayAuth;
  };
  const openGatewayModels = (gateway: StoredGatewayAuth, otherwise: () => void, isAsked = false): void => {
    setGatewayModelPicker({ models: [], loading: true, isAsked });
    void loadGatewayClient()
      .then(async (gw) => {
        const fresh = await gw.ensureFreshGatewayAuth(gateway, { env: env ?? process.env });
        if (fresh.accessToken !== gateway.accessToken) setGatewayAuth(fresh);
        return await gw.fetchGatewayModels({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
      })
      .then((models) => { setGatewayModelPicker((prev) => (prev !== undefined ? { ...prev, models, loading: false } : undefined)); })
      .catch(() => { setGatewayModelPicker(undefined); otherwise(); });
  };
  /** Opens the list of the models of an account that was just connected. */
  const openModelsOf = (vendor: string, listed?: readonly string[], isAsked = false): void => {
    lastConnectedRef.current = { vendor, listed };
    setIsConnecting(false);
    const gateway = vendor === "gateway" ? loadGatewayAuth(env) : undefined;
    if (gateway !== undefined) { openGatewayModels(gateway, () => { setModelsOf({ vendor, isAsked }); dispatch({ type: "showModelPicker", show: true }); }, isAsked); return; }
    setModelsOf({ vendor, isAsked, ...(listed !== undefined ? { listed } : {}) });
    dispatch({ type: "showModelPicker", show: true });
  };
  /** The words that opened the list of models, and the same after Esc. */
  const modelWish = useRef<string | undefined>(undefined), modelWordsBack = useRef<string | undefined>(undefined);
  /** The list of `/model`. TUI-B06 (FR-02): a local model server that is running shows as ready, with its installed models. */
  const openAllModels = (): void => {
    controller.refreshModelOptions?.();
    modelListBehindRef.current = false;
    modelSearchRef.current = "";
    setModelsOf(undefined);
    dispatch({ type: "showModelPicker", show: true });
  };
  const closeModels = (): void => {
    modelWish.current = undefined;
    setModelsOf(undefined);
    dispatch({ type: "showModelPicker", show: false });
  };
  /** What `/model` marks: the model in use. The offline echo is not a model somebody chose, so then none is (CT-14). */
  const modelInUse = state.status.keylessFallback === true
    ? { currentVendor: "", currentModel: "" }
    // `providerId` is the name of a provider instance, for controllers that do not report a vendor.
    : { currentVendor: state.status.vendor ?? state.status.providerId ?? "", currentModel: withoutOwnCompany(state.status.model, state.modelOptions.find(({ vendor }) => vendor === state.status.vendor), env) };
  /**
   * The model that a first start takes by itself: the one that the list of this account would mark. Undefined where another model is in use, also in
   * the guide, which can be opened again at any time.
   */
  const firstModelOf = (vendor: string, listed: readonly string[] | undefined): string | undefined =>
    state.status.keylessFallback === true || controller.hasStartupFailure?.() === true
      ? markedModelOf({ options: controller.modelOptionsNow?.() ?? state.modelOptions, account: vendor, listed, ...modelInUse, env })
      : undefined;
  /**
   * After every way in: `said`, then the model of that account that is marked, where no model is in use yet: a new person can not judge a list
   * of names, and `/model` has it. Else the list of its models, `listed` by its company where that told them. None of these is used before it is
   * chosen there, so Esc is one step back and changes nothing.
   */
  const goOnWith = (vendor: string | undefined, said?: string, listed?: readonly string[], price?: string): void => {
    const waitsToStart = controller.hasStartupFailure?.() === true;
    const say = (): void => { if (said !== undefined) dispatch({ type: "system", text: said }); };
    if (vendor === undefined) { say(); return; }
    if (!state.onboarding && waitsToStart && controller.retryStart === undefined) {
      say();
      dispatch({ type: "system", text: `Restart with \`omega chat --backend ${vendor}\`.` });
      return;
    }
    // The account in use, connected again, goes on with the model of now, and so does a message whose key or sign-in had ended: no list
    // comes between.
    if (!state.onboarding && !waitsToStart && (isInUse(vendor) || accessQuestion !== undefined)) { say(); switchModelFromPicker(vendor); }
    // An account that is in no list begins with the model that Omega takes there by itself.
    else if (controller.modelOptionsNow !== undefined && !hasAccount(controller.modelOptionsNow().filter((option) => option.vendor === vendor))) { say(); takeModelOf(vendor); }
    else {
      const first = firstModelOf(vendor, listed);
      if (first === undefined) { say(); openModelsOf(vendor, listed); return; }
      lastConnectedRef.current = { vendor, listed };
      const answers = firstModelWords(vendor as ConnectVendor, env ?? process.env, listed);
      const words = (model: string): string => {
        const line = answers(vendor === "gateway" ? modelLabel(model) : model); // named as in the row at the bottom
        return price === undefined ? line : line.replace(" answers. ", () => ` answers, ${price}. `);
      };
      takeModelOf(vendor, first, { listed, says: (model) => said === undefined ? words(model) : `${said} ${words(model)}` }); // one row says both
    }
  };
  /** Goes on with the models of a server on this computer, or says that it does not run. */
  const connectLocalServer = (vendor: LocalServerVendor, sayDown: (down: string) => void): void => {
    void probeLocalServer(vendor, { env: env ?? process.env }).then(({ models, origin, listed }) => {
      controller.refreshModelOptions?.();
      if (models.length > 0) goOnWith(vendor);
      else sayDown(listed ? localServerEmpty(vendor, origin) : localServerDown(vendor, origin));
    }).catch(() => undefined);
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
    if (pendingLogin.view !== undefined || isConnecting) return; // it goes out after the sign-in
    const askForWay = (): void => {
      if (unlistedNow !== undefined) { setAuthOverlayOpen(false); setOwnService({ saved: unlistedNow, from: "chat" }); }
      else if (waitsForModel()) { setAuthOverlayOpen(false); openModelsOf(lastConnectedRef.current!.vendor, lastConnectedRef.current!.listed); }
      else if (!authOverlayOpenRef.current) openLoginMenuUnasked();
    };
    if (!signedOutRef.current) { askForWay(); return; }
    if (providerWorks(state.status.vendor ?? "")) { signedOutRef.current = false; return; } // it was saved again in another window
    withProviderAccounts(() => { // another account can answer
      if (!hasAccounts(accountsNow(), isInUse)) { askForWay(); return; }
      accountsUnaskedRef.current = true;
      setAccountsOpen(true);
    });
  };
  /** A way in that failed: one plain line about what happened, and the ways to connect stand open again (a guide underneath keeps its step). */
  const pickAnotherWay = (what: string): void => {
    dispatch({ type: "system", text: `${what} Pick another way to connect below.` });
    openLoginMenuUnasked();
  };
  /** The person takes a key in the place of the sign-in in the browser, which ends then without a word. */
  const keyInstead = useRef(false);
  /** A browser on another computer: the sign-in begins again with a code. */
  const codeInstead = useRef(false);
  /** The sign-in that runs. Who chooses another account while it waits has changed their mind: it is stopped first, without a word. */
  const signInRun = useRef<{ isReplaced: boolean; readonly name: string; readonly ended: Promise<unknown> } | undefined>(undefined);
  const openPage = (page: string): void => { void Promise.resolve(defaultOpenBrowser(page)).catch(() => undefined); };
  const askGatewayKey = (more: { readonly note?: string; readonly given?: string } = {}): void => {
    void controller.gatewaySignIn?.address().then((goesTo) => signInCard.askKey({ name: GATEWAY_NAME, goesTo, ...more }));
  };
  const signInWithGatewayKey = (key: string, goesTo: string): void => {
    signInCard.keyIsChecked();
    void controller.gatewaySignIn?.key(key, goesTo).then((r) => {
      if (r.keyRefused === true) { signInCard.keyRefused(r.reason ?? ""); return; }
      signInCard.close();
      if (r.ok) { setGatewayAuth(loadGatewayAuth(env)); goOnWith(r.vendor, `✓ ${r.says ?? `Signed in to ${GATEWAY_NAME}.`}`, undefined, r.price); }
      else if (r.cancelled === true) openLoginMenuUnasked();
      else pickAnotherWay(r.reason ?? "The sign-in did not complete.");
    }).catch(() => signInCard.keyRefused("The key could not be checked. Nothing was saved."));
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
    const names = own === undefined && asksOwnServer(vendor, places) ? modelsOfOwnServer(vendor, places)?.filter((id) => !refusedModelsRef.current.includes(id)) : undefined;
    // The provider's own list says nothing about a server at another address: what that one named.
    if (names?.length === 0) return; // it named none, and the line above asks for a name
    if (names !== undefined && !overlayActiveRef.current) { setModelsOf({ vendor, listed: names, refused: refusedModelsRef.current }); dispatch({ type: "showModelPicker", show: true }); return; }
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
  /**
   * The model that was chosen in the list of a new account, or the one that a first start takes without the list (`first`, with what is said
   * then): it completes setup, starts a chat that had not started, or is switched to.
   */
  const takeModelOf = (vendor: string, modelId?: string, first?: { readonly listed: readonly string[] | undefined; readonly says: (model: string) => string }): void => {
    const { listed, refused }: Partial<NonNullable<typeof modelsOf>> = first === undefined ? modelsOf ?? {} : { ...(first.listed === undefined ? {} : { listed: first.listed }) };
    modelListBehindRef.current = false;
    wayRef.current = undefined;
    closeModels();
    if (refused !== undefined) { switchModelFromPicker(vendor, modelId, undefined, true, "same-provider"); return; }
    if (!state.onboarding && controller.hasStartupFailure?.() !== true) { pickModelOrAskForKey(vendor, modelId, undefined, first?.says); return; }
    const notYet = (why: string): void => {
      dispatch({ type: "system", text: why });
      if (modelId === undefined) setAuthOverlayOpen(true);
      else openModelsOf(vendor, listed);
    };
    const pendingNote = setTimeout(() => dispatch({ type: "system", text: `Starting with ${modelSaid(modelId ?? vendor)}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
    connectsWhile((state.onboarding ? completeTuiOnboardingSelection(controller, vendor, modelId) : startWith(vendor, modelId)).then((done) => {
      if (!done.ok) { notYet(signInFailureText(done.reason, safeTuiError("TUI-PROVIDER-002", "Provider setup"))); return; }
      dispatch({ type: "onboarding", show: false });
      isModelTakenRef.current = first !== undefined;
      const model = done.model ?? modelId;
      const kept = modelId === undefined || model === undefined || workspaceRoot === undefined
        ? undefined
        : persistSwitchOutcome({ ok: true, vendor, model, providerId: vendor }, { workspaceRoot, savesFor: "person", env: env ?? process.env, works: providerWorks, isTakenByOmega: first !== undefined }, true);
      dispatch({ type: "system", text: first?.says(model ?? vendor) ?? changedTo(model ?? vendor, kept) });
      if (listed !== undefined && first === undefined) void import("../newest-model-of-key.js").then(({ priceOfNewest }) => {
        const price = priceOfNewest(vendor as ConnectVendor, modelId, env ?? process.env, listed);
        if (price !== undefined) dispatch({ type: "system", text: price });
      });
    }).catch(() => { notYet(safeTuiError("TUI-PROVIDER-002", "Provider setup")); }).finally(() => { clearTimeout(pendingNote); }));
  };
  /** Starts the chat that could not start, now with this model. */
  const startWith = async (vendor: string, model: string | undefined): Promise<{ readonly ok: true; readonly model: string | undefined } | { readonly ok: false; readonly reason: string | undefined }> => {
    const started = await controller.retryStart?.(vendor, model);
    return started?.ok === true ? { ok: true, model } : { ok: false, reason: started?.reason };
  };
  const switchModelFromPicker = (vendor: string, modelId?: string, requestedName?: string, saves = true, everywhere = state.status.keylessFallback === true || isModelTakenRef.current ? "person" as const : undefined as "person" | "same-provider" | undefined, says?: (model: string) => string, chosen?: (model: string) => string): void => {
    modelListBehindRef.current = false;
    modelAskedRef.current += 1;
    // W1-06 — a successful live switch persists to the project chat config (next launch starts on it);
    // the receipt only claims "(saved …)" when the write actually landed.
    const action = startTuiModelSwitch(controller, vendor, modelId, saves && workspaceRoot !== undefined ? { workspaceRoot, ...(everywhere !== undefined ? { savesFor: everywhere, env: env ?? process.env, works: providerWorks, isTakenByOmega: says !== undefined } : {}) } : {}, requestedName);
    if (action.kind === "controller-switch") {
      // A rebind can wait on credentials or the network. It used to show nothing while pending, print
      // nothing on an unsaved success, and float a rejection into the process-level handler (a raw
      // stderr line over the frame). Now: a pending note if it is not instant, a slow note if it
      // stalls, and exactly one outcome line.
      const target = modelId ?? vendor;
      if (accessQuestion !== undefined) setAccessTried(true); // a model taken from the list: the card comes back only when it does not work
      const waits = state.status.busy || controllerBusyRef.current;
      if (waits) dispatch({ type: "system", text: `Your next message goes to ${modelSaid(modelId ?? (controller.modelOptionsNow?.() ?? state.modelOptions).find((option) => option.vendor === vendor)?.defaultModel ?? vendor)}.` });
      const pendingNote = waits ? undefined : setTimeout(() => dispatch({ type: "system", text: `Changing to ${modelSaid(target)}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
      const slowNote = waits ? undefined : setTimeout(() => dispatch({
        type: "system",
        text: `Still changing to ${modelSaid(target)}. Until then ${modelSaid(state.status.model)} answers.`,
      }), MODEL_SWITCH_SLOW_NOTE_MS);
      const switched = action.result.then((result) => {
        if (!result.ok && result.isWhole === true && result.reason === "") return;
        if (!result.ok) {
          // Surface the REAL reason ("… is not configured; log in before switching to it.") — the
          // generic "couldn't complete" alone left the operator guessing why the switch refused.
          dispatch({ type: "system", text: result.isWhole === true ? result.reason : /^provider \S+ is not in use: /u.test(result.reason) ? `${result.reason}.` : safeTuiError("TUI-PROVIDER-001", "Model switch", result.reason) });
        } else {
          isModelTakenRef.current = says !== undefined;
          dispatch({ type: "system", text: says?.(result.model) ?? chosen?.(result.model) ?? changedTo(result.model, result) });
        }
      }).catch((error: unknown) => {
        dispatch({ type: "system", text: safeTuiError("TUI-PROVIDER-001", "Model switch", error) });
      }).finally(() => {
        setAccessTried(false);
        clearTimeout(pendingNote);
        clearTimeout(slowNote);
      });
      if (state.status.keylessFallback === true) connectsWhile(switched);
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
  const pickModelOrAskForKey = (vendor: string, modelId?: string, requestedName?: string, says?: (model: string) => string): void => { const waiting = state.modelOptions.find((o) => o.vendor === vendor)?.waiting === true ? overlayBackendUnavailable(vendor, env) : undefined; if (waiting !== undefined) { dispatch({ type: "system", text: `${waiting}.` }); return; }
    if (controller.signInRefusal === undefined && controller.loginApiKey !== undefined && modelPickNeedsApiKey((controller.modelOptionsNow?.() ?? state.modelOptions).find((o) => o.vendor === vendor))) {
      setApiKeyPick({ vendor, ...(modelId !== undefined ? { modelId } : {}), ...(requestedName !== undefined ? { requestedName } : {}) });
      setApiKeyOverlayOpen(true);
      return;
    }
    if (state.status.autoModel === true) {
      controller.setAutoModel?.(false);
    }
    switchModelFromPicker(vendor, modelId, requestedName, true, undefined, says);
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
    const steerRecords = steerController.takePendingSteerRecords?.();
    const steers = steerRecords !== undefined ? steerRecords.map((s) => s.text) : steerController.takePendingSteers();
    if (steerRecords !== undefined) {
      for (const record of steerRecords) {
        if (record.echoId !== undefined) {
          pendingSteerEchoIdsRef.current = pendingSteerEchoIdsRef.current.filter((one) => one.echoId !== record.echoId);
          dispatch({ type: "updateLocalEcho", echoId: record.echoId, delivery: "restored" });
        }
      }
    } else if (steers.length > 0) {
      for (const text of steers) {
        const idx = pendingSteerEchoIdsRef.current.findIndex((one) => one.text === text.trim());
        if (idx >= 0) {
          const [matched] = pendingSteerEchoIdsRef.current.splice(idx, 1);
          if (matched !== undefined) dispatch({ type: "updateLocalEcho", echoId: matched.echoId, delivery: "restored" });
        }
      }
    }
    const queuedItems = turnQueue.snapshot().items.filter((item) => turnQueue.commandOf(item.id) === undefined); // a command joined to a message is no command
    const heldItems = onlyIds === undefined ? queuedItems : queuedItems.filter((item) => onlyIds.has(item.id));
    const queued = heldItems.map((it) => it.input);
    const heldEchoIds = heldItems
      .map((item) => turnQueue.echoIdOf?.(item.id) ?? queueEchoIdsRef.current.get(item.id)?.echoId)
      .filter((id): id is string => id !== undefined);
    for (const item of heldItems) queueEchoIdsRef.current.delete(item.id);
    if (onlyIds === undefined && queued.length === turnQueue.size()) {
      if (queued.length > 0) { turnQueue.clear(); }
    } else {
      for (const item of heldItems) { turnQueue.remove(item.id); }
    }
    for (const echoId of heldEchoIds) {
      dispatch({ type: "updateLocalEcho", echoId, delivery: "restored" });
    }
    // T7 — the draft this composes with is the LIVE one. The key lands straight off the last
    // keystroke, and the flush then WRITES the composer: composing with the painted copy meant the
    // uncommitted tail was not merely left out of the restored text, it was overwritten by it.
    // Losing the draft is the one thing this path exists to prevent.
    const draft = liveInput();
    const restored = composeSteerFlushText({ queued: [draft, ...queued], steers });
    if (restored.length > 0 && restored !== draft) {
      queueMicrotask(() => {
        returnText(() => setInput(restored));
        // One from an earlier time comes back without a key: whoever looks at the box later has to read why it is there.
        if (queued.length > 0) { sayInBox(queued.length === 1 ? "Your waiting message is back here" : `Your ${queued.length} waiting messages are back here`, onlyIds !== undefined); }
      });
    }
  };
  // A message that waited when the chat was left goes back into the box, as after Esc: nothing sends it by itself, and it is not stuck.
  useEffect(() => {
    if (state.status.busy) { return; }
    const held = turnQueue.persistedState({ heldOnly: true }).items;
    if (held.length > 0) { returnHeldWorkToComposer(new Set(held.map(({ id }) => id))); }
  }, [queuedItems, state.status.busy]);
  // Phase R — Escape: tracks the last Esc time so a quick double-Esc (when idle) rewinds the previous
  // message into the composer for editing (Claude-Code-style). The Composer reducer treats Esc as a no-op,
  // so claiming it here causes no double-handling.
  const lastEscRef = useRef(0); const escAgain = useEscAgain(composerDraft), boxSaying = useBoxSaying(composerDraft); const changeLast = useChangeLast(composerDraft, (text) => historyRef.current.includes(text));
  /** Beside a question there is no box: then it is said in the chat. */
  const sayInBox = (words: string, stays = false): void => { if (overlayActive) dispatch({ type: "system", text: words }); else boxSaying.say(words, stays); };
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
  const menuActiveRef = useRef(false);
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

  // Ctrl-C ends a spoken reply too, whatever else it does. Esc comes here only while no voice is heard: then it drops one that is still being made.
  useInput((_input, key) => {
    if (key.ctrl || key.meta || key.escape) beginNowRef.current?.(); // a chord can speak to the session
    if (key.escape || (key.ctrl && _input === "c")) speechOutput.stop();
  }, { isActive: speechOutput.configured });

  // Global keys when no overlay owns input: Ctrl-C / Esc interrupt an active turn (Ctrl-C exits when idle);
  // Ctrl-P opens the fuzzy command palette (moved off Ctrl-K, which the composer owns for kill-to-EOL);
  // Ctrl-X quick-switches sessions. These are the ONLY composer-surface keys this global handler claims —
  // the composer's reducer ignores all Ctrl combos it doesn't own, so there's no double-handling.
  /** Signs in to the connected tool that wants it, once Omega does not work: its tools are loaded anew then. */
  const openSignInAgain = (server = signInAgain): void => {
    if (server === undefined || controller.reauthMcp === undefined) return;
    const name = safeTuiText(server);
    if (state.status.busy) {
      setSignInAgain(server);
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
    controller.personIsHere?.();
    const isSameEnter = key.return && performance.now() - lastEnterRef.current < SAME_ENTER_MS;
    if (key.return) { sameEnterRef.current = isSameEnter; lastEnterRef.current = performance.now(); }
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
    // While a row of the agents is marked, Esc leads back to writing and stops nothing.
    if (agentRows.takes(key)) return;
    // One press ends one thing: the waiting for a used-up plan. The message is back in the box then.
    if (key.escape && goesOnAt !== undefined && !accessCardOpen && controller.stopLimitWait?.() === true) return;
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
    // history, PageDown back toward the newest; clamped. Shift (or Alt) jumps to the first or the newest line.
    // (Scrollback mode uses the terminal's own scroll.) Ctrl+Down, and Enter in an empty box, go to the newest
    // line too: a message that is sent is seen at the end.
    if (fullscreen && (key.end || ((key.ctrl || key.meta) && key.downArrow && !fsTranscript.atEnd()) || (key.return && !fsTranscript.atEnd() && !composerDraft.hasNonWhitespace() && draftBeforeKeyRef.current.trim().length === 0 && performance.now() - lastSubmitAtRef.current > 20))) {
      fsTranscript.toLatest();
      return;
    }
    if (fullscreen && (key.pageUp || key.pageDown)) {
      if (key.shift || key.meta) {
        if (key.pageUp) fsTranscript.toOldest();
        else fsTranscript.toLatest();
      } else {
        fsTranscript.page(key.pageUp ? "up" : "down");
      }
      return;
    }
    if (key.ctrl && _input === "f" && findKey) { if (fullscreen) setBottomPage({ kind: "find" }); else openTranscriptPager(undefined, true); return; }
    // The last chats of the first screen: Down marks the first, and then the keys are there.
    if (lastChatsRef.current?.takes(key, liveInput().length === 0 && draftBeforeKeyRef.current.length === 0) === true) return;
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
    // The steps of the newest message that has some, in the chat itself; where the rows of the chat cannot change, the list of all steps.
    if (key.ctrl && _input === "n" && ![...resolvedKeymap.values()].some((binding) => binding.ctrl && !binding.meta && binding.input === "n")) {
      const newest = hasStepsInChat || hasWorkCards ? newestSteps(ownScreenMessages, tally.steps) : undefined; if (hasWorkCards && newest !== undefined) { openWork(workAddress(newest.run)); return; }
      if (liveOpenSteps() !== undefined) setOpenSteps(undefined);
      else if (newest !== undefined) setOpenSteps(newest);
      else setStepsRequested({ kind: "all" });
      return;
    }
    // Ctrl-A opens the team board only while a team of the running message works and nothing is typed. Otherwise the key
    // falls through to the composer, which owns it for the start of the line.
    if (key.ctrl && _input === "a" && team.boards.message?.exists === true && liveInput().length === 0) {
      team.openBoard();
      return;
    }
    // Ctrl-D (EOF) is decided by the Composer (`onEndOfInput`): it alone sees the draft before the key.
    if (key.ctrl && _input === "c") {
      // A message that waits for the start comes back into the box, as from any wait.
      if (isAtWork || (isStarting && queuedCount > 0)) {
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
          if (!isStarting && controllerBusyRef.current && lastBusyCtrlCRef.current === now) {
            sayInBox("Still stopping. Ctrl+C again leaves.");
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
          clearTimeout(ctrlCExitHintTimerRef.current);
          setCtrlCExitHint(false);
          // Undoable too: the Composer records the replaced draft, so ⌃⇧Z brings it back.
          wasCleared(expandPastePlaceholders(draft, composerDraft.pastes()).text);
          clearComposerDraft();
          setMessageDraft(undefined);
          sayInBox("Cleared. Up brings it back.");
          return;
        }
        const now = Date.now();
        if (now - lastIdleCtrlCRef.current < IDLE_CTRL_C_EXIT_WINDOW_MS) {
          lastIdleCtrlCRef.current = 0;
          leave();
        } else {
          lastIdleCtrlCRef.current = now;
          sayCtrlCLeaves(); // under the message box: in the chat it would stay there for good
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
        // Further up in the chat the first one goes to the newest line, and the next one stops.
        if (fullscreen && !vimEnabled && !fsTranscript.atEnd()) {
          const goDown = (): boolean => {
            cancelIdleEscClear();
            if (!composerClaimedEscSince(escAt)) fsTranscript.toLatest();
            return false;
          };
          idleEscClearRef.current = { at: escAt, escOnly: isUnambiguousEscape(key), run: goDown };
          idleEscClearTimerRef.current = setTimeout(goDown, COMPOSER_ALT_ENTER_MS);
          return;
        }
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
      if (!vimEnabled && pendingLogin.view !== undefined) { lastEscRef.current = 0; const escAt = Date.now(); idleEscClearTimerRef.current = setTimeout(() => { idleEscClearTimerRef.current = undefined; if (!composerClaimedEscSince(escAt)) pendingLogin.cancel(); }, COMPOSER_ALT_ENTER_MS); return; } if (vimEnabled) { // a waiting browser login: Esc stops it (deferred like the draft clear, so ⌥⏎ or a menu's Esc never does)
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
      const isSecond = now - lastEscRef.current < 600;
      // The last message comes back to be said differently. The chat above stays as it is until that is sent.
      const last = !isSecond || controller.takeLastOut === undefined || ranSinceMessage(state.messages, currentHistory.slice(olderHistory).at(-1)) ? undefined : controller.rewindPoints?.()?.at(-1);
      if (last !== undefined) {
        lastEscRef.current = 0;
        putBack(last.text);
        changeLast.begin(last);
      } else if (isSecond && currentHistory.length > 0) {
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
    if (key.return && !isSameEnter && !key.shift && !key.meta && !key.ctrl && !state.status.busy && liveInput().trim().length === 0 && draftBeforeKeyRef.current.trim().length === 0 && performance.now() - lastSubmitAtRef.current > 20) {
      if (cutOffChatRef.current !== undefined && readFor(lastChatSince.current)) {
        const id = cutOffChatRef.current;
        cutOffChatRef.current = undefined;
        setLastChat(undefined);
        resumeSessionInTui(id);
        return;
      }
      const other = otherWindowRef.current;
      if (other !== undefined && readFor(other.at)) {
        // Asked again now: it can have ended since the row was drawn.
        if (chatAtWorkElsewhere(other.chat, env ?? process.env) === undefined) resumeSessionInTui(other.chat);
        else { looksOnRef.current = other.chat; openTranscriptPager(); }
        return;
      }
      if (goesOnRef.current !== undefined && readFor(goesOnRef.current)) {
        goesOnRef.current = undefined;
        setLeftOpen(undefined);
        if (leftOpen !== undefined && isOpenElsewhere(leftOpen.chat.id, env ?? process.env)) return;
        if (controller.resumeInterrupted?.() === true) return;
        if (remoteIdentity === undefined && controller.workElsewhere?.() !== undefined) otherWindow.look(draftSessionId);
        else submit("go on");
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
      steerNow(steerController);
      return;
    }
    // Idle Ctrl+S / Alt+S prompt stash & pop (OpenCode PR #67988) — never hijack active approval/question/busy-submit Ctrl+S
    if (
      !state.status.busy &&
      !pendingTurnSubmitRef.current &&
      !controllerBusyRef.current &&
      activeApproval === undefined &&
      undoQuestion === undefined &&
      keyQuestion === undefined &&
      !overlayActive &&
      ((key.ctrl && !key.meta && _input === "s") || (key.meta && !key.ctrl && _input === "s"))
    ) {
      const sid = draftSessionIdRef.current;
      const currentText = composerDraft.read();
      if (currentText.trim().length > 0) {
        const entry = draftStash.pushPromptStash({
          text: currentText,
          cursor: currentText.length,
          pastes: composerDraft.pastes(),
        }, sid);
        if (entry !== undefined) {
          composerDraft.setPastes([]);
          composerDraft.clear();
          sayInBox(`Stashed "${entry.title}" · Ctrl+S restores`);
        }
      } else {
        const popped = draftStash.popPromptStash(sid);
        if (popped !== undefined) {
          composerDraft.setPastes(popped.snapshot.pastes);
          composerDraft.edit(popped.snapshot.text);
          sayInBox(`Restored "${popped.title}"`);
        }
      }
      return;
    }
    // Keyboard Select Mode in fullscreen (Ctrl+Space enters; j/k/w/b/v/V move & select; y yanks; Esc exits)
    if (fullscreen && fsTranscript.selectMode.isActive()) {
      if (fsTranscript.selectMode.handleKey(_input, key)) {
        return;
      }
    }
    if (fullscreen && key.ctrl && (_input === " " || _input === "\x00")) {
      if (fsTranscript.selectMode.enter("cursor")) {
        return;
      }
    }
    // Base-layout Cmd+C / Super+C copy for active fullscreen transcript selection (non-Latin / Kitty)
    if (fullscreen && isBaseLayoutCmdC(_input, key)) {
      if (fsTranscript.selection.copySeen()) {
        fsTranscript.selection.clear();
        return;
      }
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
      readonly requestedAll: boolean; readonly homes: readonly string[]; readonly summaryLabels?: readonly string[];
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
            .then((gw) =>
              gw.logoutGatewaySession({
                gatewayUrl: plan.currentGateway!.gatewayUrl,
                authUrl: resolveGatewayAuthUrl(plan.currentGateway!),
                accessToken: plan.currentGateway!.accessToken,
                ...(plan.currentGateway!.refreshToken !== undefined ? { refreshToken: plan.currentGateway!.refreshToken } : {}),
                ...(plan.currentGateway!.deviceId !== undefined ? { deviceId: plan.currentGateway!.deviceId } : {}),
                ...(plan.currentGateway!.expiresAt !== undefined ? { expiresAt: plan.currentGateway!.expiresAt } : {})
              })
            )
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
            text: NO_SIGN_IN_SAVED
          });
          return;
        }
        // A server that was added is only an address and a key: without the key nothing of it is left to list.
        await Promise.all(removedVendors.map((vendor) => forgetAdded(vendor, env ?? process.env, workspaceRoot).catch(() => false)));
        const invalidation = removedNotes.length > 0
          ? await controller
              .invalidateCredentials?.(plan.requestedAll ? ["all", ...removedVendors] : removedVendors)
              .catch(() => undefined)
          : undefined;
        signedOutRef.current ||= invalidation?.invalidatedActive === true;
        const sessionSuffix = invalidation?.note !== undefined ? ` ${isOnlyKeys(plan.summaryLabels ?? []) ? invalidation.note.replace("/login signs in again", "/login takes a new one") : invalidation.note}` : "";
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
          text: `✓ ${isOnlyKeys(plan.summaryLabels ?? []) ? "" : "Signed out. "}Deleted from this computer: ${(plan.summaryLabels ?? removedNotes).join(" and ")}.${withKeyHome("deleted", plan.homes, removedVendors)}${yesSuffix}${sessionSuffix}${remoteWarningSuffix}`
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
      // From a vanished (or no) selection, ↓ lands on the first row and ↑ on the last — on screen before anything can be done with it.
      const next = at === -1
        ? (action.delta > 0 ? 0 : rows.length - 1)
        : Math.min(rows.length - 1, Math.max(0, at + action.delta));
      selectProcessRow(rows[next]?.id);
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
    if (question.opened === true && choice.kind !== "other") setAccessQuestion(undefined);
    // Esc too: the message, or "go on", stands in the box as before.
    if (choice.kind === "back" || (choice.kind === "not-now" && question.inBox !== undefined)) return setWaysShown(false);
    if (choice.kind === "said") {
      setWaysShown(false);
      dispatch({ type: "system", text: question.said ?? "" });
      return;
    }
    if (choice.kind === "not-now") {
      if (question.opened === true) return backToBottomList();
      controller.dismissAccessQuestion?.();
      queueMicrotask(() => { if (liveInput().length > 0) holdRefused(); });
    } else if (choice.kind === "open") {
      return; // the card has opened the page and stays
    } else if (choice.kind === "again") {
      controller.repeatAfterAccessQuestion?.();
    } else if (choice.kind === "connect") {
      setApiKeyPick(undefined);
      setAuthPicked(undefined);
      setAuthOverlayOpen(true); // as /login; the message goes out once something is connected
    } else if (choice.kind === "raise") {
      controller.raiseLimit?.(choice.limitUsd);
    } else if (choice.kind === "speak") {
      controller.speakUncounted?.();
    } else if (choice.kind === "other") {
      const { title, choices, other } = question;
      if (other !== undefined) setAccessQuestion({ ...question, ...other, other: { ...(title === undefined ? {} : { title }), choices } });
    } else if (choice.kind === "choose-model") {
      openAllModels(); // over the question: Esc there leads back to it
    } else if (choice.kind === "wait") {
      controller.waitForLimit?.(choice);
    } else if (choice.kind === "take-up") {
      if (controller.claimWork?.(choice.work) === false) return;
      resumeSessionInTui(choice.work.sessionId, { then: () => controller.takeUpWork?.(choice.work, choice.atOnce) });
    } else if (choice.kind === "go-on") {
      if (choice.always) controller.agreeToOther?.(choice.vendor);
      setAccessTried(true);
      if (choice.insteadOfDefault === true) switchModelFromPicker(choice.vendor, choice.model, undefined, false);
      else if (choice.insteadOfEnded !== undefined) switchModelFromPicker(choice.vendor, choice.model); // kept for the project, or the next chat asks again
      else switchModelFromPicker(choice.vendor, undefined, undefined, choice.forNow !== true);
    } else {
      setApiKeyPick({ vendor: question.vendor, source: choice.account ? "login" : "question" });
      if (!choice.account && controller.signInRefusal === undefined) {
        keyFieldUnaskedRef.current = false;
        setApiKeyOverlayOpen(true); // the field at once: through the list of ways the screen was empty for a moment
        return;
      }
      setAuthPicked(choice.account ? vendorToOAuthMethod(question.vendor as ConnectVendor, env) : "apikey");
      setAuthOverlayOpen(true);
    }
  };
  const accountsNow = (): readonly TuiModelOption[] => {
    const options = withSavedSignIns(controller.modelOptionsNow?.() ?? state.modelOptions, listProviderSummaries(env));
    const known = new Set(connectedAccounts(options).map(({ vendor }) => vendor));
    return [...options, ...providerAccountsRef.current.filter(({ vendor }) => !known.has(vendor))];
  };
  /** Reads the accounts of `omega providers add` too, then `then`. */
  const withProviderAccounts = (then: () => void): void => {
    void import("./provider-accounts.js").then(async ({ providerAccounts }) => await providerAccounts([chatKeyHomes.own, chatKeyHomes.base], env ?? process.env)).catch(() => []).then((accounts) => { providerAccountsRef.current = accounts; then(); });
  };
  /** What the person chose for one of the accounts. */
  const isFromListRef = useRef(false);
  /** The key of a server whose address is known. It goes the way of the card's own row, so the rules of a company for signing in hold here too. */
  const askKeyOf = (given: GivenAddress): void => { givenAddressRef.current = given; setAuthPicked("own-address"); setAuthOverlayOpen(true); };
  const takeAccountStep = (vendor: string, step: AccountStep): void => {
    accountsUnaskedRef.current = false; setAccountsOpen(false);
    if (step === "sign-out" && isKeylessServer(vendor, env ?? process.env, workspaceRoot)) {
      const name = new URL(addedAddress(vendor, env ?? process.env, workspaceRoot)!).host, stays = `${name} could not be removed. Try: omega provider remove ${wordToCopy(vendor, "NAME")}`;
      void removeKeyless(vendor, env ?? process.env, workspaceRoot).then(async (isGone) => {
        const now = isGone ? await controller.invalidateCredentials?.([vendor]).catch(() => undefined) : undefined;
        signedOutRef.current ||= now?.invalidatedActive === true; controller.refreshModelOptions?.();
        dispatch({ type: "system", text: isGone ? `✓ Removed ${name}.${now?.note !== undefined ? ` ${now.note}` : " /login adds it again."}` : stays });
      }).catch(() => dispatch({ type: "system", text: stays }));
      return;
    }
    if (step === "sign-out") { isFromListRef.current = true; submitWizardCommand(`/logout ${vendor}`); return; }
    if (step === "models") { openModelsOf(vendor, undefined, true); return; }
    if (step === "use") {
      const saved = listProviderSummaries(env).find(({ connected, provider }) => connected && provider === (vendor === "gateway" ? "future-agi" : vendor));
      const refusal = saved === undefined ? undefined : checkManagedProviderSwitchPolicy(saved.provider, env);
      if (refusal !== undefined) { dispatch({ type: "system", text: safeTuiText(refusal) }); return; }
      if (saved !== undefined) switchActiveProvider(saved.provider, env);
      switchModelFromPicker(vendor);
      return;
    }
    const own = addedAddress(vendor, env ?? process.env, workspaceRoot);
    if (step === "test") { void testAdded(vendor, env ?? process.env, workspaceRoot).catch(() => `${vendor} could not be tested now. Try it again.`).then((text) => dispatch({ type: "system", text: safeTuiText(text) })); return; }
    if (own !== undefined) { askKeyOf({ address: own, from: "accounts", rekeyed: vendor }); return; }
    const isPlan = accountsNow().find((option) => option.configured && option.vendor === vendor)?.authMode === "oauth";
    const method = vendor === "gateway" ? "gateway" : isPlan ? vendorToOAuthMethod(vendor as ConnectVendor, env) : "apikey";
    if (method === "apikey") setApiKeyPick({ vendor, source: "login" });
    setAuthPicked(method); // undefined: the card asks how
    setAuthOverlayOpen(true);
  };
  const submitWizardCommand = (line: string): void => {
    if (liveSlashAnswer() !== undefined) return;
    composerDraft.stageCommand(line);
    submit(line);
  };

  /** "Forget it" in the list of `/memory`: this one fact goes at once, and one line says how it comes back. */
  const forgetWhole = (fact: string): void => forgetThese(fact, [fact]);
  /** The same for the facts that the person marked in the list of `/forget`. */
  const forgetThese = (query: string, facts: readonly string[], ids?: ReadonlySet<string>, kept: ReadonlySet<string> = new Set()): void => {
    pendingForgetQueryRef.current = null;
    void (controller.forgetUserFact?.(query, ids === undefined, ...(ids === undefined ? [] : [ids, kept])) ?? Promise.resolve([])).then((gone) => dispatch({ type: "system", text: forgottenText(facts, gone) }), (error: unknown) => dispatch({ type: "system", text: `Not forgotten: ${facts.join("; ")}\n${memoryFileProblem(error)?.text ?? (error instanceof Error && error.message === NOTHING_ERASED ? NOTHING_ERASED : "Omega could not read its memory.")}` }));
  };

  const submitSlashAnswer = (id: number, text: string): void => {
    // An empty answer selects the wizard's default. Pass the raw text, addressed to the editor
    // that submitted it: late submissions cannot answer a successor or turn into chat messages.
    if (tuiSlashQuestionOf(controller)?.answer(text, id) === true) {
      fsTranscript.toLatest();
      dispatch({ type: "localEcho", text: text.trim() || "(default)" });
    }
  };

  /** The list of `/memory`. False: it has to be the text. */
  const openMemory = (): boolean => {
    const rules = controller.keptRules;
    if (memoryAsTextRef.current || rules === undefined) return false;
    const [asText, sent] = [() => { memoryAsTextRef.current = true; submitWizardCommand("/memory"); }, sentCountRef.current];
    // Whoever writes on meanwhile gets the text in the chat: a list would come over the message.
    void Promise.all([rules.here(), controller.recallUserFacts?.() ?? [], controller.unusedFacts?.() ?? new Map<string, string>()]).then(([kept, facts, unused]) => (sentCountRef.current !== sent || composerDraft.hasNonWhitespace() ? asText() : setMemoryShown({ rules: kept, facts, files: controller.thingsNow?.instructionFiles() ?? [], unused })), () => dispatch({ type: "system", text: "◇ couldn't read memory just now." }));
    return true;
  };

  /** `/mcp`, `/connect`, `/skills`, `/hooks` and `/plugins` open a list when nothing stands behind them. False: the line goes its usual way. */
  const openThings = (command: string): boolean => {
    const name = command.trim().toLowerCase();
    const now = controller.thingsNow;
    if (now !== undefined && name === "/rules") return openMemory();
    if (now === undefined || !/^\/(?:mcp|connect|connections|skills|hooks|plugins?)$/u.test(name)) return false;
    if (thingsAsTextRef.current) { thingsAsTextRef.current = false; return false; }
    const host: ThingsHost = {
      run: submitWizardCommand,
      write: (text) => takeForMessage(text, false),
      asText: () => { thingsAsTextRef.current = true; submitWizardCommand(name); },
      signIn: controller.reauthMcp === undefined ? undefined : openSignInAgain,
    };
    const servers = name === "/mcp" ? now.servers() : undefined;
    if (name === "/mcp" && servers === undefined) return false;
    const isKnown = name === "/skills" || name === "/hooks" || name === "/plugins" || name === "/plugin" || name === "/mcp";
    const catalog = isKnown ? [] : (controller.listConnectors?.() ?? []);
    if (!isKnown && catalog.length === 0) return false;
    void import("./things.js").then(({ skillThings, hookThings, pluginThings, serverThings, connectorThings }) => {
      if (name === "/skills") { setThings(skillThings(now.skills(), host)); return; }
      if (name === "/hooks") { setThings(hookThings(now.hooks(), host)); return; }
      if (name === "/plugins" || name === "/plugin") { setThings(pluginThings(now.plugins(), host)); return; }
      if (name === "/mcp" && servers !== undefined) {
        const initial = serverThings(servers, host);
        setThings(initial);
        void import("../mcp-external-bridge.js")
          .then(({ discoverExternalMcpServers, formatExternalMcpHints }) => {
            const discovery = discoverExternalMcpServers({
              env: env ?? process.env,
              ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
              configuredNames: servers.map((s) => s.name),
            });
            const hints = formatExternalMcpHints(discovery, "chat");
            if (hints.length === 0) return;
            const sources = discovery.bySource
              .filter((g) => g.unconfigured.length > 0)
              .map((g) => ({ source: g.source, label: g.sourceLabel, count: g.unconfigured.length }));
            setThings((cur) => (cur === initial ? serverThings(servers, host, { hints, sources }) : cur));
          })
          .catch(() => {});
        return;
      }
      setThings(connectorThings(catalog, host));
    }).catch(() => {});
    return true;
  };

  /**
   * `/btw <question>` asks beside the chat, and `/btw` alone opens the panel again. False: the line goes its usual way. So does `/side <note>`,
   * which is no question but an instruction for the next turns, and all of it where the controller cannot answer beside the chat.
   */
  const asksBeside = (line: string): boolean => {
    const canAnswer = controller.askBeside !== undefined;
    const aside = canAnswer ? sideQuestionIn(line) : undefined;
    if (aside === undefined) return false;
    const question = expandPastePlaceholders(aside, composerDraft.pastes()).text;
    rememberInputLine(line);
    composerDraft.retainCurrentPastes();
    // The message box keeps the keys until the panel is there. Should it not come, the answer goes into the chat.
    void side.begin(question).then((isThere) => {
      if (!isThere) controller.dispatchSlash?.(line);
    });
    return true;
  };

  /** A follow-up. Like a message, one with a key in it waits until the person has said that it may go to the model. */
  const askOnBeside = (question: string): void => {
    const goOn = (): void => side.ask(question);
    if (!keyQuestion.asks(question, goOn, true)) goOn();
  };
  /** It stands beside the chat, or in the place of the message box. */
  const sidePanel = side.isOpen ? (
    <SideThreadPanel
      // Another chat has a thread and an unsent question of its own.
      key={draftSessionId}
      theme={theme}
      turns={side.turns}
      isDocked={sideColumns > 0}
      columns={sideColumns > 0 ? sideColumns : cols}
      rows={Math.max(8, sideColumns > 0 ? rows : Math.ceil(rows * SIDE_PART_OF_ROWS))}
      // The box in it and the message box stand at one height.
      rowsBelow={sideColumns > 0 ? bottomRowCount(rows, cols, isRaw) : 1}
      isActive={sideHasKeys}
      motion={motionLevel}
      hardwareCursor={hardwareCursor}
      draft={side.draft}
      onDraft={side.keepDraft}
      onAsk={askOnBeside}
      onClose={side.close}
      onCopy={(answer) => {
        const [said = "Copied"] = copiedWord(deliverCopy(answer));
        return said;
      }}
      mouse={sideColumns > 0 ? { ref: side.mouse, from: cols, step: rowsOfReport } : undefined}
    />
  ) : null;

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
    if (text.trim().length > 0) lastSubmitAtRef.current = performance.now();
    beginNowRef.current?.(); // sent before the session began: it begins now, and nothing is lost
    // An answer to a question of `/provider add` goes to no model, and a key there may be any service's: it says so itself (model-registry-slash.ts).
    const answersQuestion = modelRegistrySlash.pending() && !text.trimStart().startsWith("/");
    if (!answersQuestion && (given.asMessage === true || isAskedAbout(text)) && keyQuestion.asks(text, () => submitRef.current(text, given))) return;
    tally.typed(); // also a command that is not echoed gets its answer
    sentCountRef.current += 1;
    const inPlaceOf = changeLast.take();
    // Restore the held part before any command (including synchronous /paste and exit) runs.
    const submittedDraft = composerDraft.take(text);
    const sanitizedDraft = sanitizeUserMessageText(submittedDraft);
    const whole = sanitizedDraft.text.trim(), line = given.asMessage === true ? whole : shownCommand(whole); if (line !== whole) queueMicrotask(() => dispatch({ type: "system", text: ONLY_THE_ADDRESS })); const options = given.asMessage !== true && (beginsWithFile(line, isCommandName) || (unlistedCommandTokens !== undefined && beginsWithTopFile(line, isCommandName))) ? { ...given, asMessage: true } : given; // a file dragged in first is no command
    draftStore.clear(draftSessionIdRef.current);
    if (sanitizedDraft.changed) {
      const notice = formatUserMessageSanitizationNotice(sanitizedDraft);
      if (notice !== undefined) dispatch({ type: "system", text: notice });
    }
    if (messageDraft === undefined) {
      unknownSlashRestoreConsumedRef.current = false;
    }
    setMessageDraft(undefined);
    if (options.asMessage !== true && /^[/!]/u.test(line)) {
      // `/retry` sends that very message again: it does not come back into the box as well.
      const last = [...historyRef.current].reverse().find((sent) => !/^[/!]/u.test(sent));
      if (/^\/retry(?:\s|$)/u.test(line) && !line.includes("--json") && refusedMessage.keeps(last)) refusedMessage.sent();
      else refusedMessage.commandSent();
    }
    if (!(options.asMessage !== true && fullscreen && /^\/scroll-speed$/iu.test(line))) fsTranscript.toLatest(); // a new turn jumps the full-screen transcript back to the bottom (newest)
    // Record directly-typed @mentions for frecency ranking even when submitted faster than the popup opens
    if (options.asMessage === true || !line.startsWith("/")) {
      const direct = extractDirectMentions(line, { skills: controller.listSkillMentionNames?.() ?? [] });
      for (const sk of direct.skills) mentionFrecency.record(sk, "skill");
      for (const ag of direct.agents) mentionFrecency.record(ag, "agent");
      for (const match of line.matchAll(/(?:^|\s)@([A-Za-z0-9._/\-]+)/gu)) {
        const token = match[1];
        if (token !== undefined && token.includes("/") || token?.includes(".")) {
          mentionFrecency.record(token, "file");
        }
      }
    }
    if (options.asMessage !== true && asksBeside(line)) return;
    // Interactive /statusline picker (bare `/statusline` or `/statusline config`); `/statusline on|off` stays backend-routed
    if (options.asMessage !== true && /^\/statusline(?:\s+config)?$/iu.test(line)) {
      // It opens once its code is there, as the themes do.
      void statusLinePickerScreen.load().then(() => {
        setStatusLinePickerOpen(true);
      });
      return;
    }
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
        dispatch({ type: "system", text: safeTuiText(mcpAddWords.loading(offer.name)) });
        void liveActivity.handle.track(`connecting MCP ${safeTuiText(offer.name)}`, controller.reconnectMcp(offer.name))
          .then((res) => { dispatch({ type: "system", text: safeTuiText(res.ok ? mcpAddWords.ready(offer.name, controller.permissionMode?.()) : res.note) }); })
          .catch(() => { dispatch({ type: "system", text: safeTuiError("TUI-MCP-002", "MCP bridge") }); });
        return;
      }
      if (answer === "skip") {
        pendingMcpBridgeRef.current = undefined;
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: safeTuiText(mcpAddWords.later(offer.name)) });
        return;
      }
      if (answer === "select") {
        // The offer stays pending: the list re-asks with [Y/n] (per-tool toggles are a later packet).
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: formatMcpBridgeOfferToolList(offer) });
        return;
      }
      pendingMcpBridgeRef.current = undefined;
      dispatch({ type: "system", text: safeTuiText(mcpAddWords.later(offer.name)) });
    }
    if (line.length === 0) { return; }
    // The message that came back, sent as it stands: the failed try is tried again, it is no second message.
    if (accessQuestion?.inBox !== undefined && !accessTried && line === accessQuestion.inBox.trim() && refusedMessage.shows(submittedDraft)) {
      setInput("");
      refusedMessage.sent();
      controller.repeatAfterAccessQuestion?.();
      return;
    }
    // The first words anybody tries. Alone in the box they do what `/exit` and `/` do; beside other words they are a message.
    if (options.asMessage !== true && /^(?:exit|quit|help)$/iu.test(line)) { if (/^help$/iu.test(line)) setInput("/"); else submit("/exit"); return; }
    // Who asks for another model in words gets the list. Esc there brings the words back, and sent once more they are a message.
    const isWish = options.asMessage !== true && !state.status.busy && wantsAnotherModel(line) && modelWordsBack.current !== line;
    modelWordsBack.current = undefined;
    if (isWish) { setInput(""); submit("/model"); modelWish.current = line; return; }
    const reachesModel = options.asMessage === true || !/^[/!]/u.test(line);
    // Before it goes on with an open turn: the row above the box says what another window does with that one by now.
    if (reachesModel && remoteIdentity === undefined && controller.hasInterruptedTurn?.() === true) otherWindow.look(draftSessionId);
    const ruleRefusal = reachesModel ? controller.modelRuleRefusal?.() : undefined;
    if (ruleRefusal !== undefined) {
      const before = refusedMessage.take();
      const refused = { text: submittedDraft, pastes: pastesIn(submittedDraft, composerDraft.pastes()) };
      rememberInputLine(line);
      setInput("");
      if (before !== undefined) keepUnsent(before);
      keepUnsent(refused);
      typingReplaces.current = false;
      holdRefused();
      dispatch({ type: "system", text: safeTuiText(ruleRefusal) });
      return;
    }
    if (reachesModel) { refusedMessage.sent(); isKeyAwaited.current = false; }
    // W1-13 — swap the composer's atomic paste tokens back to their real payloads: what RUNS and
    // what the durable history REMEMBERS is the full paste (so the token's "sent in full" is true and
    // recall works across sessions); the transcript echo and this session's ↑ keep the short token so
    // a 300-line paste never floods the scrollback or the composer. Ledger lifetime = the draft's:
    // submit empties the composer, so the entries are done whether or not their tokens survived
    // editing (a line remembered in token form keeps its own copy for recall).
    const submitPastes = composerDraft.pastes();
    const pasted = [...pastedRef.current, ...submitPastes.map(({ payload }) => payload)]; pastedRef.current = [];
    const full = rememberInputLine(line);
    const routed = line.startsWith("/") ? full.trim() : line; // a command reads its arguments, not a paste token
    composerDraft.retainCurrentPastes();
    /** Part of `line` (a slash command's message tail) with its paste tokens swapped for their payloads, like `full`. */
    const expandedPart = (part: string): string => expandPastePlaceholders(part, submitPastes).text;
    const pastedStart = pastedStartRef.current; pastedStartRef.current = undefined;
    if (pastedStart !== undefined && pastedStart !== "" && full.trimStart().startsWith(pastedStart)) controller.beginsWithPaste?.(full);
    const again = pastedEarlierRef.current.filter((one) => isStillIn(full, one)); pastedEarlierRef.current = [...pastedEarlierRef.current, ...pasted].slice(-200);
    if (pasted.length + again.length > 0) controller.holdsPasted?.(full, [...pasted, ...again]);
    // A model turn for `text` (echo) carrying `payload`. Enter while busy always queues. Immediate
    // course correction is explicit via Ctrl+S or `/steer`, so a side question can never silently
    // replace the active objective.
    const queueMessage = (echo: string, payload: string, options?: TuiTurnQueueAddOptions): void => {
      const shouldEchoNow = options?.run === undefined && options?.echoOnDrain !== false;
      const echoId = options?.echoId ?? (shouldEchoNow ? nextEchoId() : undefined);
      const queued = turnQueue.add(
        payload,
        echo,
        shouldEchoNow ? { ...options, echoOnDrain: false, ...(echoId !== undefined ? { echoId } : {}) } : { ...options, ...(echoId !== undefined ? { echoId } : {}) },
      );
      if (queued.accepted) {
        if (echoId !== undefined) queueEchoIdsRef.current.set(queued.item.id, { echoId, input: queued.item.input });
        if (shouldEchoNow && echoId !== undefined) dispatch({ type: "localEcho", text: echo, echoId, delivery: "waiting" });
        else if (echoId !== undefined) dispatch({ type: "updateLocalEcho", echoId, delivery: "waiting" });
        return;
      }
      if (shouldEchoNow && echoId !== undefined) dispatch({ type: "localEcho", text: echo, echoId, delivery: "refused" });
      else if (echoId !== undefined) dispatch({ type: "updateLocalEcho", echoId, delivery: "refused" });
      dispatch({ type: "system", text: formatTuiTurnQueueAddRefusal(queued) });
    };
    /** The swarm that holds the answer hears it now, and Omega reads it with what the swarm found. */ const sayToSwarm = (echo: string, payload: string, isForAgents: boolean): void => { const echoId = nextEchoId(), intoTurn = isForAgents && steerController?.steer(payload, echo, echoId).registered === true; if (intoTurn) pendingSteerEchoIdsRef.current.push({ echoId, text: payload.trim() }); dispatch({ type: "localEcho", text: echo, ...(intoTurn ? { echoId, delivery: "steering" as const, steered: true as const } : {}) }); swarmLive?.hears(payload, intoTurn ? echoId : undefined); }; const sendAsMessage = (echo: string, payload: string): void => {
      // The ref knows about a busy period before it is painted: the start of the session, or a turn that
      // began just now.
      if ((state.status.busy || controllerBusyRef.current || drainsNextRef.current) && !(options.asMessage !== true && isBusySafeSlashCommand(line))) { const goesTo = resolveEnterDisposition({ busy: true, whom: swarmLive?.whom(payload) }); if (goesTo === "agents" || goesTo === "swarm") sayToSwarm(echo, payload, goesTo === "agents"); else queueMessage(echo, payload); return; }
      if (inPlaceOf === undefined || controller.takeLastOut === undefined) { sendNow(echo, payload); return; }
      pendingTurnSubmitRef.current = true; // until the old one is out no second message goes
      setPendingTurnSubmit(true);
      // What stands on the screen stays there, and a line says what is out of the chat.
      void controller.takeLastOut(inPlaceOf).catch(() => ({ note: "Your earlier message stays. This one goes behind it." })).then(({ note }) => {
        dispatch({ type: "system", text: note });
        sendNow(echo, payload);
      });
    };
    const sendNow = (echo: string, payload: string): void => {
      // Paint the composer as busy in the same batch as the local echo. Otherwise the deferred
      // submit briefly renders the idle prompt, and PTY drivers that wait for that prompt can send
      // the next command while this turn is only queued on the event loop.
      const submitSeq = ++pendingTurnSubmitSeqRef.current;
      pendingTurnSubmitRef.current = true;
      setPendingTurnSubmit(true);
      const submitEchoId = nextEchoId();
      dispatch({ type: "localEcho", text: echo, echoId: submitEchoId }); controller.willSubmit?.(payload); // closing the chat before its submit keeps it
      // Ink holds a trailing ESC for one turn of the event loop so it can join an Alt chord. A
      // synchronous provider submit can keep that flush from running, causing the next letter to
      // arrive as Alt+letter and disappear. Let Ink flush its pending escape before starting work;
      // the pending ref keeps Esc in this submit-to-busy window an interrupt rather than an idle edit.
      deferControllerSubmitUntilInkFlush(() => {
        try { controller.willSubmit?.(undefined);
          if (controllerBusyRef.current) queueMessage(echo, payload, { echoOnDrain: false, echoId: submitEchoId }); else controller.submit(payload); // a second submit would stop the first turn
          if ((state.status.keylessFallback === true || controller.waitsForService?.() === true) && controller.signInRefusal === undefined) askForModel(); // the message is kept, and sent once a model is connected and chosen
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
    // A bare `!` runs nothing and shows the quick-shell help, as in line mode; it is never a model turn.
    if (line.startsWith("!")) {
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
      const chosen = preferencesRef.current?.editor, links = answerLinks(reply?.text ?? "", workspaceRoot, controller.answerLinkWorkspaces?.() ?? [], undefined, env ?? process.env, () => chosen);
      const wantsEditor = /^\/links editor(?:\s+(\S+))?$/u.exec(line);
      if (wantsEditor !== null) { wantEditor(wantsEditor[1]?.toLowerCase() ?? ""); return; }
      const copy = /^\/links copy (\d+)$/u.exec(line);
      const open = /^\/links open (\d+)$/u.exec(line);
      if (copy || open) {
        const target = links[Number((copy ?? open)![1]) - 1];
        if (!target) dispatch({ type: "system", text: "No such link. Use /links to list targets." });
        else if (copy) {
          const delivery = deliverCopy(target.label);
          const result = delivery === "clipboard" ? "Copied" : delivery === "osc52" ? "Sent to terminal clipboard" : "Copy manually";
          dispatch({ type: "system", text: `${result}: ${target.label}` });
        } else if (!(target.filePath !== undefined && lookInside(target.filePath, target.line)) && !clicks.openListed(target)) {
          void openAnswerLink(target, { env: env ?? process.env, suspendTerminal: runTerminalEditor })
            .then((result) => {
              dispatch({ type: "system", text: result.ok ? `Opened: ${target.label}` : `Couldn't open ${target.label}: ${safeTuiText(result.reason)}` });
            });
        }
      } else if (line !== "/links" || !links.length) {
        dispatch({ type: "system", text: links.length ? "Use /links, /links open N, /links copy N, or /editor." : "No web links or workspace files in the last answer." });
      } else {
        dispatch({ type: "message", message: { id: `links-${state.messages.length}`, role: "system",
          text: links.map(({ label }, i) => `${i + 1}. ${label}`).join("\n"), answerLinks: links } });
        if (links.some(({ filePath }) => filePath !== undefined)) dispatch({ type: "system", text: editorWords(env ?? process.env, chosen) });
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
        const receipt = json
          ? copyReceiptJson(target, delivery, ordinal)
          : pagerCommand.raw === true
            ? `${copyReceiptLine(target.entry, delivery)} (raw Markdown)`
            : copyReceiptLine(target.entry, delivery);
        dispatch({ type: "system", text: receipt });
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
    const steerCmd = parseSteerCommand(routed); if (swarmLive !== undefined && !(/^\/swarms?(?:\s|$)/iu.test(routed) && answersCommand("/swarm"))) { const toOne = steerCmd?.target.kind === "society" ? `@${steerCmd.target.role} ${steerCmd.text}` : routed; if (swarmLive.isFor(toOne)) { const isAnswering = steerController?.canSteerNow?.() ?? state.status.busy, isNew = /^\/swarms?\s+(?:new|start|add)\s/iu.test(routed); if (!isNew || isAnswering) dispatch({ type: "localEcho", text: line }); const taken = swarmLive.take(toOne, isAnswering); if (taken?.send !== undefined) sendAsMessage(line, taken.send); else if (isNew && !isAnswering) dispatch({ type: "localEcho", text: line }); return; } }
    if (steerCmd !== undefined) {
      const echoId = nextEchoId();
      const ack = steerController !== undefined
        ? (steerCmd.target.kind === "society"
            ? steerController.steerMember(steerCmd.target.role, steerCmd.text, steerCmd.text, echoId)
            : steerController.steer(steerCmd.text, steerCmd.text, echoId))
        : undefined;
      if (ack?.registered === true) {
        pendingSteerEchoIdsRef.current.push({ echoId, text: steerCmd.text.trim() });
        dispatch({ type: "localEcho", text: line, echoId, delivery: "steering", steered: true });
        dispatch({ type: "system", text: ack.receipt, steerEchoId: echoId });
        return;
      }
      // OMEGA-QA-003 — `/steer` is the keyboard-independent path to the same policy, so it must reach
      // the same three outcomes. Not registered + busy means work is running that cannot absorb a
      // steer: queue it (submitting here would start a SECOND turn beside that work). Not registered
      // + idle is an ordinary message, which is what the idle notice has always said.
      if (resolveSteerDisposition({ busy: state.status.busy, modelTurnSteerable: false }) === "queue") {
        const queued = turnQueue.add(steerCmd.text, steerCmd.text, { echoOnDrain: false, echoId });
        if (queued.accepted) queueEchoIdsRef.current.set(queued.item.id, { echoId, input: queued.item.input });
        dispatch({ type: "localEcho", text: line, echoId, delivery: queued.accepted ? "waiting" : "refused" });
        dispatch({ type: "system", text: queued.accepted
          ? formatSteerQueuedInsteadReceipt(liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel)
          : formatTuiTurnQueueAddRefusal(queued), ...(queued.accepted ? { steerEchoId: echoId } : {}) });
        return;
      }
      dispatch({ type: "localEcho", text: line });
      dispatch({ type: "system", text: formatSteerIdleNotice() });
      controller.submit(steerCmd.text);
      return;
    }
    // TUI-native slash commands drive React state directly; backend slash commands go through the real
    // registry bridge; everything else is a task for the model. Routing is a pure tested function.
    routeChatSubmit(routed, {
      help: () => { setHelpAsList(true); setQuickHelpOpen(true); },
      trust: (reset) => { dispatch({ type: "localEcho", text: line }); runTrustCommand(reset); },
      modelPicker: (query) => {
        if (isModelListRefreshQuery(query)) { dispatch({ type: "localEcho", text: line }); void runModelListRefresh(dispatch, () => controller.refreshModelOptions?.(), env); return; } // `/model refresh`, `/models refresh`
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
        modelAskedRef.current += 1;
        const activeGw = loadGatewayAuth(env) ?? gatewayAuth;
        const wantsGatewayPicker =
          activeGw !== undefined &&
          (query === undefined || query.trim() === "" || query.trim().toLowerCase() === "gateway");
        if (wantsGatewayPicker && activeGw !== undefined) {
          dispatch({ type: "localEcho", text: line });
          openGatewayModels(activeGw, () => { controller.refreshModelOptions?.(); dispatch({ type: "showModelPicker", show: true }); });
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
          const gateway = isIdForGatewayInUse(query, target, state.status.vendor) && target.modelId !== state.status.model ? gatewayNow() : undefined;
          if (gateway !== undefined && target.modelId !== undefined) {
            const id = target.modelId, asked = modelAskedRef.current, chat = controller.currentSessionId?.();
            const askingNote = setTimeout(() => dispatch({ type: "system", text: `Asking the gateway for ${id}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
            let lateTimer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<undefined>((done) => { lateTimer = setTimeout(done, GATEWAY_LIST_MS, undefined); });
            void askGatewayFor(id, async () => (await loadGatewayClient()).fetchGatewayModels({ ...gateway, env: env ?? process.env }), late).then((has) => {
              clearTimeout(askingNote);
              clearTimeout(lateTimer);
              if (modelAskedRef.current !== asked || controller.currentSessionId?.() !== chat) return; // another model was asked for meanwhile, or another chat is open
              if (has.kind === "unlisted") dispatch({ type: "system", text: notListedLine(id, modelSaid(state.status.model), has.instead) });
              else take({ ...target, modelId: has.kind === "listed" ? has.id : id });
            });
            return;
          }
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
        openAllModels();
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
        starAgainRef.current(); setTranscriptKey((k) => k + 1);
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
        tally.clear(); setOpenSteps(undefined); restoredStepsRef.current = { after: 0, rows: [] };
        dispatch({ type: "clear" });
        setTodoModel(undefined); // W2-04 — a fresh conversation has no inherited plan
        starAgainRef.current(); setTranscriptKey((k) => k + 1);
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
          dispatch({ type: "system", text: emptyStateForPerson("stop") });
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
        if (fullscreen) sayInBox(`${next ? "Steps stay open now" : "Steps are one line again"}${saveOk ? "" : savedSuffix(saveOk)}`);
        else dispatch({ type: "system", text: `output mode: ${next ? "verbose (full tool output + thinking)" : "compact (truncated)"}${savedSuffix(saveOk)}` });
      },
      editor: (name) => { dispatch({ type: "localEcho", text: line }); wantEditor(name); },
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
      scrollSpeed: (speed) => {
        const set = preferencesRef.current?.scrollSpeed ?? undefined;
        if (speed === undefined && fullscreen) { openScrollSpeed(); return; }
        dispatch({ type: "localEcho", text: line });
        // Where the terminal scrolls the chat no report comes here.
        const where = fullscreen ? "" : " Here your terminal scrolls the chat, at its own speed: this counts while the message box stays at the bottom, /message-box.";
        if (speed === undefined || speed === "status") dispatch({ type: "system", text: `${stepsInWords(set, usualWheel())}. /scroll-speed 1 to 10 changes it.${where}` });
        else setScrollSpeed(speed, where);
      },
      mouse: (mode) => {
        dispatch({ type: "localEcho", text: line });
        if (mode === "status") {
          dispatch({
            type: "system",
            text: mouseCapturePref
              ? "Mouse capture is on (drag to select & copy, wheel scrolls, Shift/Option+drag uses native terminal selection). /mouse off disables capture."
              : "Mouse capture is off (drag freely with your terminal's native selection & Cmd+C). /mouse on restores wheel scrolling & clickable cards.",
          });
          return;
        }
        const next = mode === "toggle" ? !mouseCapturePref : mode === "on";
        setMouseCapturePref(next);
        const saveOk = persistPreference({ mouseCapture: next });
        dispatch({
          type: "system",
          text: next
            ? `Mouse capture is on${savedSuffix(saveOk)} · drag selects & copies, wheel scrolls, Shift/Option+drag uses native selection.`
            : `Mouse capture is off${savedSuffix(saveOk)} · your terminal now owns drag-to-select & copy natively (/mouse on restores wheel scrolling).`,
        });
      },
      find: (words) => {
        if (!fullscreen) {
          if (words !== "") return false;
          openTranscriptPager(undefined, true); // as Ctrl+F
          return true;
        }
        findFor.current = words;
        setBottomPage({ kind: "find" });
        return true;
      },
      focus: (mode) => {
        dispatch({ type: "localEcho", text: line });
        if (!fullscreen) {
          dispatch({ type: "system", text: "The focus view needs the message box at the bottom: /message-box. Here, Ctrl+T shows the whole chat." });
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
        const saveOk = persistPreference({ focus: next, ...(next && preferencesStoreRef.current?.load().messageBox === undefined ? { messageBox: "bottom" as const } : {}) });
        dispatch({ type: "system", text: `${next ? "focus view ON" : "focus view off"} — latest answer, failures, and edited files stay visible${savedSuffix(saveOk)}` });
      },
      sessions: () => openSessionPicker(), permissions: controller.cyclePermissionMode === undefined ? undefined : openPermissions, speed: controller.dispatchSlash === undefined || state.status.speed === undefined ? undefined : () => setSpeedOpen(true), effort: controller.dispatchSlash === undefined ? undefined : (state.status.effortLevels ?? []).length > 0 ? () => setEffortOpen(true) : state.status.keylessFallback !== true ? undefined : () => {
        dispatch({ type: "localEcho", text: line });
        dispatch({ type: "system", text: unlistedNow === undefined ? "First connect a model." : "First choose a model." });
        submit("/model");
      },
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
      readChat: (word) => openTranscriptPager(word),
      continueTurn: () => {
        // RESUME-AFTER-CANCEL: `/continue` first tries to re-run a just-cancelled turn (a society run
        // or long turn stopped by Esc). If nothing is pending, fall back to the session picker — the
        // D5 behavior — so `/continue` is never a dead end.
        if (verbose || controller.hasInterruptedTurn?.() !== true) dispatch({ type: "localEcho", text: line });
        const resumed = (controller.resumeInterrupted?.() ?? false) || (controller.resumeGoalCheckpoint?.() ?? false);
        if (!resumed) {
          const work = remoteIdentity === undefined ? controller.workElsewhere?.() ?? chatAtWorkElsewhere(draftSessionId, env ?? process.env) : undefined;
          if (work === undefined) { openSessionPicker(); return; }
          otherWindow.look(draftSessionId);
          dispatch({ type: "system", text: workElsewhereText(work) });
        } else if (remoteIdentity === undefined) otherWindow.look(draftSessionId);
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
      keys: (all) => { dispatch({ type: "localEcho", text: line }); dispatch({ type: "system", text: all === true ? renderKeybindings(resolvedKeymap) : keysInShort(resolvedKeymap) }); },
      vim: (mode) => {
        // `/vim on|off` SETS (idempotent — `/vim off` with vim off stays off); bare toggles; `status`
        // and `--json` only report. It used to toggle on every argument, so `/vim off` could turn it ON.
        dispatch({ type: "localEcho", text: line });
        if (mode === "status") {
          dispatch({ type: "system", text: `Vim keys are ${vimEnabled ? "on. /vim off turns them off." : "off. /vim on turns them on."}` });
          return;
        }
        const next = mode === "toggle" ? !vimEnabled : mode === "on";
        if (next === vimEnabled && mode !== "toggle") {
          dispatch({ type: "system", text: `Vim keys are already ${next ? "on" : "off"}.` });
          return;
        }
        setVimEnabled(next);
        const saveOk = persistPreference({ vim: next });
        dispatch({ type: "system", text: next
          ? `Vim keys are on${savedSuffix(saveOk)}. Esc stops typing, i types again. /vim off turns them off.\nWhile typing is stopped: ${VIM_KEYS}`
          : `Vim keys are off${savedSuffix(saveOk)}.` });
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
            indicator: savedPrefs?.indicator ?? "star",
            hardwareCursor,
            atBottom,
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
        // A screen reader follows what the terminal prints, so the terminal scrolls then (message-box.ts opens the next chat so too).
        setAtBottom(on ? false : (restored?.atBottom ?? atBottom));
        const skin = resolveSkin(appearance.skin);
        // Apply live using the SAME setters the individual /motion /theme /skin /indicator handlers use.
        // Under NO_COLOR the surface is already hex-free, so the theme stays plain and the skin keeps only
        // its wordmark (never re-introducing accents) — mirrors the /theme + /skin handlers above.
        const effectiveThemeName = noColor ? "plain" : appearance.theme;
        goByGroundOf(effectiveThemeName); const baseTheme = resolveTuiTheme(effectiveThemeName);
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
        dispatch({ type: "system", text: accessProfileReceipt(on, suffix, restored !== undefined) });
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
          dispatch({ type: "system", text: renderWorkflowModeInspect(controller.workflowMode?.(), isClaudeCodeRoute(state.status.providerId)) });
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
        dispatch({ type: "system", text: renderWorkflowModeSetReceipt(mode, isClaudeCodeRoute(state.status.providerId)) });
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
      talk: (target, message) => {
        const clearWords = new Set(["all", "off", "none", "everyone", "clear"]);
        // `message` reads the expanded line; the echo keeps the typed tail, so a paste shows as its short token.
        const typedTail = line.trim().replace(/^\/\S+\s+\S+\s*/u, "");
        const sendTalk = (text: string): void => sendAsMessage(expandedPart(typedTail).trim() === text.trim() ? typedTail : text, text);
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
          if (message !== undefined) sendTalk(message);
          return;
        }
        if (message !== undefined && !SOCIETY_ROLES.includes(t)) {
          // A sentence after an unknown name is most likely a question typed after /talk: send nothing.
          dispatch({ type: "system", text: `"${t}" isn't a team role, so nothing was sent. Use /talk <role> <message> with one of: ${SOCIETY_ROLES.join(", ")}.` });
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
        if (message !== undefined) sendTalk(message);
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
        if (!jsonRequested && openMemory()) return;
        memoryAsTextRef.current = false;
        dispatch({ type: "localEcho", text: line });
        const inspect = controller.inspectProjectMemory?.();
        if (inspect !== undefined) {
          void inspect.then((text) => {
            dispatch({
              type: "system",
              text: jsonRequested ? `${text}\n${TUI_MEMORY_JSON_UNSUPPORTED}` : text
            });
          }).catch(() => dispatch({ type: "system", text: "◇ couldn't read memory just now." }));
          return;
        }
        const recall = controller.recallUserFacts?.();
        if (recall === undefined) {
          dispatch({ type: "system", text: "◇ memory isn't available in this session." });
          return;
        }
        void recall.then((facts) => {
          dispatch({
            type: "system",
            text: facts.length === 0
              ? "◇ No saved facts yet. /remember <fact> saves one."
              : `◇ saved facts (${facts.length}):\n${facts.map((f) => `  • ${f}`).join("\n")}\n/memory search <q>  ·  /forget <what>`
          });
        }).catch(() => dispatch({ type: "system", text: "◇ couldn't read memory just now." }));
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
        const isBare = opts === undefined || Object.values(opts).every((value) => value !== true);
        if (isBare && (query ?? "").trim() === "" && controller.thingsNow !== undefined && openMemory()) return;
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
        /** As a list to choose from. Whoever writes on meanwhile gets the text in the chat: a list would come over the message. */
        const sent = sentCountRef.current;
        const showFound = (asked: string, targets: readonly ForgetShown[], wasYes: boolean): void => {
          const found = foundIn(asked, targets, wasYes);
          if (found.facts.length > 0 && sentCountRef.current === sent && !overlayActiveRef.current && !composerDraft.hasNonWhitespace()) { setForgetAsked(found); return; }
          pendingForgetQueryRef.current = { query: asked, ids: shownIds(targets), isClose: targets.some(({ isClose }) => isClose === true) };
          dispatch({ type: "system", text: forgetPreview(asked, targets, wasYes) });
        };
        const runForget = (targetQuery: string, ids?: ReadonlySet<string>) => {
          const fn = ids === undefined ? controller.forgetUserFact?.(targetQuery) : controller.forgetUserFact?.(targetQuery, false, ids);
          if (fn === undefined) {
          dispatch({ type: "system", text: "◇  memory isn't available in this session." });
            return;
          }
          void fn.then(async (gone) => {
            const closest = gone.length > 0 || ids !== undefined ? [] : (await controller.previewForgetUserFact?.(targetQuery, true)) ?? [];
            if (closest.some(({ isClose }) => isClose === true)) { showFound(targetQuery, closest, true); return; }
            const item = (g: (typeof gone)[number]) => `  • ${g.content}   ${g.verified ? "✓" : g.isInOthers === true ? "✓ another saved fact has its words, too" : "· not confirmed"}${g.proofSha256.length > 0 ? ` proof ${g.proofSha256.slice(0, 12)}…` : ""}`;
            const isKnownGone = (g: (typeof gone)[number]): boolean => g.verified || g.isInOthers === true, confirmed = gone.filter(isKnownGone), unconfirmed = gone.filter((g) => !isKnownGone(g));
            const canUndo = controller.undoForgetUserFact !== undefined;
            const undoHint = canUndo ? "\n  Run /forget undo to restore." : "";
            const files = (gone[0]?.files ?? []).map((line) => `\n ${line}`).join("");
            const [first] = gone;
            if (first !== undefined && unconfirmed.length === 0) {
              const proof = (sha: string): string => (sha === "" ? "" : `   proof ${sha.slice(0, 12)}…`);
              const what = gone.length === 1 ? ` ${first.content}${proof(first.proofSha256)}` : `\n${gone.map((g) => `  • ${g.content}${proof(g.proofSha256)}`).join("\n")}`;
              dispatch({ type: "system", text: `✓ Forgotten:${what}${files}${canUndo ? `\n/forget undo brings ${gone.length === 1 ? "it" : "them"} back.` : ""}` });
              return;
            }
            dispatch({
              type: "system",
              text: gone.length === 0
                ? `◇  nothing remembered matched "${targetQuery}" — /memory to see what I remember.`
                : `◇  forgot ${gone.length} thing${gone.length === 1 ? "" : "s"}:${confirmed.length > 0 ? `\n erased + re-read-confirmed absent:\n${confirmed.map(item).join("\n")}` : ""}${unconfirmed.length > 0 ? `\n erased, not confirmed:\n${unconfirmed.map(item).join("\n")}` : ""}${files}${undoHint}`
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
          runForget(pending.query, pending.ids);
          return;
        }
        if (query === undefined || query.trim().length === 0) {
          dispatch({ type: "system", text: "◇  /forget <what> [--yes] | /forget confirm | /forget cancel | /forget undo — shows the saved facts that have all of these words before erasing. Use /memory to see what I remember." });
          return;
        }
        if (/^rule\s/iu.test(query) && controller.keptRules !== undefined) {
          void forgetAmongRules(controller.keptRules, query).then((done) => dispatch({ type: "system", text: done?.line ?? "No such rule. /memory shows them." }), () => dispatch({ type: "system", text: "◇  could not read memory; nothing was forgotten" }));
          return;
        }
        void (controller.keptRules === undefined ? undefined : forgetAmongRules(controller.keptRules, query).then((left) => { if (left !== undefined) dispatch({ type: "system", text: left.line }); }, () => undefined));
        if (opts?.yes === true || controller.previewForgetUserFact === undefined) {
          const shown = pendingForgetQueryRef.current?.query === query && !pendingForgetQueryRef.current.isClose ? pendingForgetQueryRef.current.ids : undefined; // the list of these words was shown
          pendingForgetQueryRef.current = null;
          runForget(query, shown);
          return;
        }
        void controller.previewForgetUserFact(query).then((targets) => {
          if (targets.length === 0) {
            dispatch({ type: "system", text: `◇  nothing remembered matched "${query}" — /memory to see what I remember.` });
            return;
          }
          showFound(query, targets, false);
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
            ? `◇ queued (${turnQueue.size()}) — will run after the current turn finishes`
            : formatTuiTurnQueueAddRefusal(queued) });
          return;
        }
        controller.submit(prompt);
      },
      skills: () => {
        if (openThings(line)) return;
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
          largeTeamYes.current ??= new LargeTeamYes(controller.societyConfig?.().maxAgents); const question = largeTeamYes.current.toSay(value, controller.chatLimitUsd?.()); if (question !== undefined) { dispatch({ type: "system", text: question }); return; } const applied = controller.setSocietyAgents?.(value);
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
        modelListBehindRef.current = false; accountsBehindRef.current = false; wayRef.current = undefined;
        const trimmedLine = line.trim().toLowerCase();
        if (trimmedLine === "/auth" || trimmedLine.startsWith("/auth ") || (requested !== undefined && requested.includes("--provider"))) {
          dispatch({ type: "localEcho", text: line }); sayKeyHome("stores");
          controller.refreshModelOptions?.(); withProviderAccounts(() => setAccountsOpen(true));
          return;
        }
        // Honor `/login <provider>` by validating the vendor (resolving aliases such as gemini→google,
        // claude→anthropic, gpt/codex→openai, grok→xai) and rejecting unknown names before opening any menu.
        if (requested !== undefined && requested.trim().length > 0) {
          const requestedToken = requested.trim().split(/\s+/u)[0]!;
          const resolvedArg = resolveVendorArgument(withVendorIds([requestedToken]));
          dispatch({ type: "localEcho", text: line });
          if (isServiceAddress(requestedToken)) { askKeyOf({ address: requestedToken, from: "chat" }); return; }
          if (resolvedArg.kind === "unknown") {
            dispatch({ type: "system", text: unknownVendorMessage(resolvedArg.token, "login").trim() });
            return;
          }
          if (resolvedArg.kind === "vendor" && isLocalServerVendor(resolvedArg.vendor)) {
            // A server on this computer takes no key: it runs, or it has to be started.
            const vendor = resolvedArg.vendor;
            connectLocalServer(vendor, (down) => dispatch({ type: "system", text: `${down}, then type /login ${vendor} again. It needs no key.` }));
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
          if (!state.onboarding) {
            sayKeyHome("stores"); controller.refreshModelOptions?.();
            withProviderAccounts(() => { if (hasAccounts(accountsNow(), isInUse)) setAccountsOpen(true); else setAuthOverlayOpen(true); });
            return;
          }
        }
        sayKeyHome("stores"); controller.refreshModelOptions?.(); setAuthOverlayOpen(true);
      },
      logout: (requested) => {
        if (!isFromListRef.current) dispatch({ type: "localEcho", text: line }); // else nobody wrote it
        isFromListRef.current = false;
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
            ...(dropGateway && currentGateway !== undefined ? [`Future AGI (${currentGateway.user.email})`] : []),
            ...vendorsToRemove.map((v) => signInName(v, loadedCredentials[v], addedAddress(v, env ?? process.env, workspaceRoot)))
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
                : taken ?? NO_SIGN_IN_SAVED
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
        })();
      },
      credits: () => {
        dispatch({ type: "localEcho", text: line });
        const current = loadGatewayAuth(env) ?? gatewayAuth;
        if (!current) {
          dispatch({ type: "system", text: "Not logged in to Future AGI AI Gateway. Run `omega login --device` or `/login` to view live credits." });
          return;
        }
        void loadGatewayClient()
          .then(async (gw) => {
            const fresh = await gw.ensureFreshGatewayAuth(current, { env: env ?? process.env });
            if (fresh.accessToken !== current.accessToken) setGatewayAuth(fresh);
            return await gw.fetchGatewayCredits({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
          })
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
          void loadGatewayClient()
            .then(async (gw) => {
              const fresh = await gw.ensureFreshGatewayAuth(current, { env: env ?? process.env });
              if (fresh.accessToken !== current.accessToken) setGatewayAuth(fresh);
              return await gw.fetchGatewayCredits({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
            })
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
              statusMessage: `${!applied.ok ? "⚠" : dryRun ? "◇" : "✓"} ${applied.summary}`,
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
            gatewayUrl: baseGatewayUrl, env: env ?? process.env,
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
        const refusal = controller.permissionModeRefusal?.(resolved.mode);
        if (refusal !== undefined) {
          dispatch({ type: "system", text: `Not applied: ${refusal}` });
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
        const parsed = parseMcpAddArgs(argv);
        dispatch({ type: "localEcho", text: shownMcpAdd(argv, parsed) }); if (parsed.ok && parsed.note !== undefined) dispatch({ type: "system", text: parsed.note });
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
          dispatch({ type: "system", text: safeTuiText(mcpAddWords.connecting(parsed.entry)) });
          void liveActivity.handle.track(`connecting MCP ${safeTuiText(parsed.entry.name)}`, probeAdd(parsed.entry))
            .then((res) => {
              if (res.ok && res.connected && res.name !== undefined && controller.thingsNow !== undefined && !overlayActiveRef.current && !composerDraft.hasNonWhitespace()) {
                const addedName = res.name, addedTools = res.toolNames ?? []; void import("./things.js").then(({ addedServerQuestion }) => setThings(addedServerQuestion(addedName, addedTools, { run: submitWizardCommand, later: (text) => dispatch({ type: "system", text }) }))).catch(() => {});
                return;
              }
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
      mcpDiscover: (source) => {
        dispatch({ type: "localEcho", text: `/mcp discover${source !== undefined ? ` ${source}` : ""}` });
        void import("../mcp-external-bridge.js")
          .then(({ discoverExternalMcpServers, formatExternalMcpDiscoveryReport, parseExternalMcpSource }) => {
            const parsed = parseExternalMcpSource(source);
            if (parsed === undefined) {
              dispatch({ type: "system", text: `Unknown MCP origin "${source ?? ""}" — use hermes, claude, codex, or all.` });
              return;
            }
            const discovery = discoverExternalMcpServers({
              env: env ?? process.env,
              ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
              ...(parsed !== "all" ? { sources: [parsed] } : {}),
            });
            dispatch({ type: "system", text: safeTuiText(formatExternalMcpDiscoveryReport(discovery, "chat")) });
          })
          .catch((error: unknown) => {
            dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP discover") });
          });
      },
      mcpImport: (argv) => {
        dispatch({ type: "localEcho", text: `/mcp import${argv.length > 0 ? ` ${argv.join(" ")}` : ""}` });
        void import("../mcp-external-bridge.js")
          .then(({ formatExternalMcpImportReceipt, importExternalMcpServers, parseExternalMcpSource }) => {
            const allowSecrets = argv.includes("--allow-secrets");
            const overwrite = argv.includes("--overwrite");
            const pos = argv.filter((a) => !a.startsWith("--"));
            const parsed = parseExternalMcpSource(pos[0]);
            if (parsed === undefined) {
              dispatch({ type: "system", text: `Unknown MCP origin "${pos[0] ?? ""}" — use hermes, claude, codex, or all.` });
              return;
            }
            const result = importExternalMcpServers({
              target: parsed,
              scope: "user",
              allowSecrets,
              overwrite,
              env: env ?? process.env,
              ...(workspaceRoot !== undefined ? { workspaceRoot, cwd: workspaceRoot } : {}),
            });
            dispatch({ type: "system", text: safeTuiText(formatExternalMcpImportReceipt(result, "chat", "user")) });
            const toConnect = result.imported.filter((item) => item.enabled);
            if (toConnect.length > 0 && controller.reconnectMcp !== undefined) {
              const reconnect = controller.reconnectMcp.bind(controller);
              void liveActivity.handle
                .track(
                  `connecting ${toConnect.length} imported MCP server${toConnect.length === 1 ? "" : "s"}`,
                  (async () => {
                    const notes: string[] = [];
                    for (const item of toConnect) {
                      const res = await reconnect(item.name);
                      notes.push(res.note);
                    }
                    return notes;
                  })(),
                )
                .then((notes) => {
                  if (notes.length > 0) dispatch({ type: "system", text: safeTuiText(notes.join("\n")) });
                })
                .catch((error: unknown) => {
                  dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP reconnect") });
                });
            }
          })
          .catch((error: unknown) => {
            dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP import") });
          });
      },
      mcpBridge: (target, allowSecrets) => {
        dispatch({ type: "localEcho", text: `/mcp bridge ${target}${allowSecrets ? " --allow-secrets" : ""}` });
        void import("../mcp-external-bridge.js")
          .then(({ formatExternalMcpImportReceipt, importExternalMcpServers }) => {
            const result = importExternalMcpServers({
              target: { serverName: target },
              scope: "user",
              allowSecrets,
              env: env ?? process.env,
              ...(workspaceRoot !== undefined ? { workspaceRoot, cwd: workspaceRoot } : {}),
            });
            dispatch({ type: "system", text: safeTuiText(formatExternalMcpImportReceipt(result, "chat", "user")) });
            const imported = result.imported.find((item) => item.enabled);
            if (imported !== undefined && controller.reconnectMcp !== undefined) {
              dispatch({ type: "system", text: `Connecting to ${imported.name}…` });
              void liveActivity.handle
                .track(`bridging MCP ${safeTuiText(imported.name)}`, controller.reconnectMcp(imported.name))
                .then((res) => { dispatch({ type: "system", text: safeTuiText(res.note) }); })
                .catch((error: unknown) => { dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP reconnect") }); });
            }
          })
          .catch((error: unknown) => {
            dispatch({ type: "system", text: mcpCommandFailureText(error, "TUI-MCP-004", "MCP bridge") });
          });
      },
      mcpTools: (target) => {
        dispatch({ type: "localEcho", text: `/mcp tools ${target}` });
        if (controller.mcpToolSelection === undefined) {
          dispatch({ type: "system", text: "MCP tool selection isn't available yet (still starting up)." });
          return;
        }
        dispatch({ type: "system", text: `Asking ${target} for its tools…` });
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
        dispatch({ type: "system", text: target !== undefined ? `Connecting to ${target}…` : "Connecting to your tools…" });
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
        dispatch({ type: "system", text: `Turning ${target} ${enable ? "on" : "off"}…` });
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
      schedule: (argv, rawArgs) => sayWhatFailed((text) => dispatch({ type: "system", text }), () => {
        // Phase V — `/schedule …`: parse, then create/list/cancel via the controller. Firing is wired separately
        // (controller.onScheduledFire → the queue). Human-initiated only (slash dispatch is keystroke-only).
        dispatch({ type: "localEcho", text: `/schedule ${rawArgs ?? argv.join(" ")}` });
        const cmd = parseScheduleCommand(argv, Date.now(), rawArgs);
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
          const tasks = controller.listScheduledTasks().filter(isListedScheduledTask);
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
          .then((created) => {
            const sessionOnly = controller.schedulesSessionOnly?.() === true ? SCHEDULE_SESSION_ONLY_NOTE : "";
            dispatch({ type: "system", text: `◇ scheduled ${created.id}: ${describeScheduledTask(created)}${sessionOnly}` });
          })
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
      undo: (force = false, file?: string) => {
        const echo = ["/undo", ...(force ? ["--force"] : []), ...(file !== undefined ? [file] : [])].join(" ");
        dispatch({ type: "localEcho", text: echo });
        // Reverting files the running turn is still writing races it; stop the turn first.
        if (refuseSessionMutationWhileBusy("/undo")) { return; }
        if (file !== undefined && controller.undoFile !== undefined) {
          const result = controller.undoFile(file, force);
          dispatch({ type: "system", text: result.note });
          return;
        }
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
        if (openThings(command)) return;
        // W1-13 — the backend gets the expanded payload; the echo keeps the short token.
        dispatch({ type: "localEcho", text: command === routed ? line : command });
        // A manual `/compact` rewrites the shared model history and `/fork` switches the live session
        // into the branch — neither under a running turn (its settle would land in the wrong record).
        const mutation = sessionMutatingBackendSlash(command);
        if (mutation !== undefined && refuseSessionMutationWhileBusy(mutation)) { return; }
        if (command.trim() === "/delete" && remoteIdentity === undefined && controller.dispatchSlash !== undefined) {
          if (!refuseSessionMutationWhileBusy("/delete")) { setAsksToDelete(true); }
          return;
        }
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
  const composerBusy = state.status.busy || pendingTurnSubmit; const toolNowOf = (tools: readonly import("./types.js").TuiTool[]) => { /* what a command prints on another machine is not heard here */ if (remoteIdentity !== undefined || state.status.managed !== undefined) return {}; if (oldestToolWait() !== undefined) toolHearing.excuse(Date.now()); const toolNow = toolHearing.heard(tools.filter((tool) => tool.state === "running").map(({ id }) => id), Date.now()); return toolNow === undefined ? {} : { toolNow }; };
  modelActivityRef.current = () => {
    const live = liveStreamStore.getSnapshot();
    const waitingFor = localModelWait(state.status.model) ?? answerCheckWait();
    const { failover: _failover, statusNotice: _notice, ...source } = liveActivity.handle.source({
      statusLabel: live.statusLabel ?? state.status.statusLabel, tools: [], streaming: live.streaming, thinking: live.thinking, waitingFor, answerWait: ownWait() ?? unansweredRequest(),
    });
    return { ...describeLiveActivity({ ...source, now: Date.now() }), waitingFor };
  };
  const runRows = useSyncExternalStore(tally.subscribe, () => tally.getSnapshot().rows.length);
  /** The running rows say what the lines about a team, its plan and its helpers say, also while something covers them. */
  const runRowsSayIt = runRows > 0 && !verbose;
  const listLeavesRoom = !coversChat && (bottomPage === undefined ? sideIsBeside : bottomPage.kind !== "look" && rows >= TWO_ROWS_FROM), runRowsShown = runRowsSayIt && (!otherOverlayActive || findIsOpen || listLeavesRoom);
  /** One of them names the team or counts the helpers; the rows of a stop, of a pause and of a small window do not. */
  const runRowsNameTeam = useSyncExternalStore(tally.subscribe, () => tally.getSnapshot().rows.some((row) => row.team === true));
  const stepsKey = ![...resolvedKeymap.values()].some((binding) => binding.ctrl && !binding.meta && binding.input === "o");
  const findKey = ![...resolvedKeymap.values()].some((binding) => binding.ctrl && !binding.meta && binding.input === "f");
  findIsHereRef.current = findKey;
  const liveTeamProgressKey = useSyncExternalStore(agentRows.below.subscribe, () =>
    todoModel?.source === "live" ? liveJobsProgressKey(agentRows.below.current().jobs) : "",
  );
  if (todoModel?.source === "live" && todoBoardStartedAtRef.current === undefined && team.boards.message !== undefined) {
    todoBoardStartedAtRef.current = team.boards.message.startedAt;
  }
  const activeTodoBoardStartedAt =
    todoModel?.source === "live"
      ? (todoBoardStartedAtRef.current ?? team.boards.message?.startedAt ?? team.boards.ofNewest?.startedAt)
      : undefined;
  const liveTodo = useMemo(
    () =>
      todoModel?.source === "live"
        ? syncTodoModelWithJobs(todoModel, agentRows.below.current().jobs, {
            activeBoardStartedAt: activeTodoBoardStartedAt,
          })
        : todoModel,
    [todoModel, liveTeamProgressKey, agentRows.below, activeTodoBoardStartedAt],
  );
  const plan = liveTodo?.source === "live" ? liveTodo : undefined;
  const { inRun: teamOfRun } = team;
  // The live row says the numbers of the rows below the box.
  const teamOfRunNow = useMemo(() => (teamOfRun?.headline === undefined ? teamOfRun : { ...teamOfRun, headline: () => agentRows.liveWords() ?? teamOfRun.headline!() }), [teamOfRun, agentRows.liveWords]);
  useEffect(() => {
    tally.facts({
      ...(plan !== undefined && plan.totalCount > 1 ? { plan: { done: plan.doneCount, total: plan.totalCount, now: plan.steps.find(({ state: at }) => at === "running")?.title, finished: plan.steps.filter(({ state: at }) => at === "done").map(({ title }) => title), steps: plan.steps } } : {}),
      // The row of the team counts its background tasks, and those of other teams too.
      ...(teamOfRunNow !== undefined ? { team: teamOfRunNow } : { helpers: state.status.bgTasks }),
      ...(sessionCostBudgetUsd !== undefined && state.status.costPriced ? { money: { spent: state.status.costUsd, limit: sessionCostBudgetUsd } } : {}),
      used: { tokens: state.status.usedTokens ?? 0, dollars: state.status.usedUsdIsPart === true ? undefined : state.status.usedUsd },
    });
  }, [tally, plan, teamOfRunNow, state.status.bgTasks, state.status.usedTokens, state.status.usedUsd, state.status.costUsd, state.status.costPriced, sessionCostBudgetUsd]);
  const bottom = { tray: liveActivity.tray, scheduled: liveActivity.scheduled, broken: liveActivity.broken, boards: team.boards, below: agentRows.below, cardShown: approvalShown, hasRightSide: agentRows.sideOwnsRows, onTick: liveActivity.handle.tick };
  // Beside a list there is room for them in a higher window. A question of Omega has the rows for itself; the bottom row goes on counting.
  const rowsBesideList = (listLeavesRoom || findIsOpen) && !isLowWindow(rows), rowsStand = agentRows.height > 0 && !approvalShown && (!isCovered || pageInPlace || rowsBesideList);
  /** The rows of the agents, and from 30 rows on an empty one below them. */
  const rowsBelowBox = rowsStand ? agentRows.height + (isLowWindow(rows) ? 0 : 1) : 0;
  /** With the first Esc: whether all agents of the message stop. Where the running rows do not say it, the box does. */
  const asksToStop = team.stopAsked(), stopWords = asksToStop && !runRowsSayIt && team.boards.message !== undefined ? stopRow(team.boards.message, insideMargins(cols) - 1).map(({ text }) => text).join("") : undefined;
  useInput((_, key) => { if (!key.escape) team.dropStop(); }, { isActive: asksToStop });
  const activityLineShown = state.status.busy && !isCovered && state.societyTree?.rootId === undefined && state.status.statusLabel !== "finalizing";
  const workflowReceipt = state.status.workflowReceipt;
  // Post-turn run report: NEVER auto-rendered after an ordinary reply. Default is one plain settled
  // line (only when agents/planned tasks/background work actually ran — `workflowReceiptSettledLine`
  // returns undefined for a plain answer), with /verbose too: the rows below the box say the rest.
  const workflowReceiptSettled =
    !state.status.busy &&
    !isCovered &&
    workflowReceipt !== undefined &&
    state.societyTree?.rootId === undefined;
  // A failed or stopped turn leaves no receipt: the one still held is an earlier turn's.
  // The row about the team says more. It goes with the next message; the line about the same turn must not come in its place.
  const receiptOfTeam = useRef<typeof workflowReceipt>(undefined);
  if (team.ownsKey) receiptOfTeam.current = workflowReceipt;
  const workflowReceiptLine = workflowReceiptSettled && !team.ownsKey && receiptOfTeam.current !== workflowReceipt && (liveActivity.settle?.outcome ?? "done") === "done"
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
  // Ctrl-D (EOF) on an empty idle composer exits cleanly, matching `--help` ("End with /exit, /quit or EOF.").
  const endOfInputRef = useRef<() => void>(() => undefined);
  endOfInputRef.current = () => {
    if (isAtWork || overlayActive || searchActiveRef.current || liveSlashAnswer() !== undefined) return;
    leave();
  };
  const stableEndOfInput = useCallback(() => endOfInputRef.current(), []);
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
  const stableMenuActive = useCallback((active: boolean) => {
    menuActiveRef.current = active;
  }, []);
  const [listOpened, setListOpened] = useState(preferencesRef.current?.listOpened ?? 0);
  const openBottomList = useCallback(() => {
    cameFrom.current = undefined;
    setBottomPage({ kind: "all" });
    const times = (preferencesRef.current?.listOpened ?? 0) + 1;
    if (times <= LIST_KNOWN_AFTER) { persistPreference({ listOpened: times }); setListOpened(times); }
  }, [setBottomPage]);
  // On the first screen Down marks the first of the last chats, and the list comes after them.
  const lastChatsRef = useRef<LastChatsKeys>(undefined), openBelowBox = useCallback(() => { if (lastChatsRef.current?.ownsDown() !== true && !agentRows.enter()) openBottomList(); }, [openBottomList, agentRows.enter]);
  const openJob = (opens: JobPage): void => {
    if (approvalShown) return;
    if ("task" in opens) { if (team.open) team.closeBoard(); setBottomPage({ kind: "work", id: opens.task, isFromRows: true }); return; }
    setBottomPage(undefined);
    team.openBoard(opens);
  };
  /** The question that has waited the longest in what a row opens. */
  const questionIn = (opens: JobPage | "all"): string | undefined => {
    const now = rowsNow.current?.current(), job = opens === "all" || now === undefined ? undefined : jobAt(now, opens);
    return [...(job?.agents() ?? [])].flatMap(({ needs, end }) => (needs === undefined || end !== undefined ? [] : [needs])).sort((a, b) => a.at - b.at)[0]?.id;
  };
  agentRows.does.current = {
    below: openBottomList,
    open: ({ opens, needsYou }) => {
      if (approvalShown) return;
      // The question waits behind what is open now. It comes up as after any other screen: with the first keys held back.
      if (needsYou && activeApproval !== undefined) { questionSeam.openQuestion(questionIn(opens)); if (team.open) team.onEffect({ kind: "question" }); else setBottomPage(undefined); return; }
      if (opens !== "all") { openJob(opens); return; }
      if (team.open) team.closeBoard();
      setBottomPage({ kind: "jobs" });
    },
  };
  // One step back: the mark comes to the row that was opened, as long as nobody has written meanwhile.
  const isAway = team.open || bottomPage !== undefined || approvalShown, wasAway = useRef(false);
  useEffect(() => { if (wasAway.current && !isAway) agentRows.cameBack(); wasAway.current = isAway; }, [isAway]);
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
  useEffect(() => { if (stepsRequested === undefined && !permissionsOpen && !team.open && !state.showModelPicker && accessQuestion === undefined && !(cameFrom.current === "whole" && pagerOpen)) cameFrom.current = undefined; }, [stepsRequested, permissionsOpen, team.open, state.showModelPicker, accessQuestion, pagerOpen]);
  const takeWaiting = useCallback(() => turnQueue.popLast({ messagesOnly: true }), [turnQueue]);
  const stableEscapeConsumed = useCallback(() => {
    composerEscAtRef.current = Date.now();
  }, []);
  const settleDueEscapeRef = useRef<() => boolean>(() => false);
  settleDueEscapeRef.current = () => idleEscClearIsDue() && idleEscClearRef.current?.run() === true;
  const stableSettleDueEscape = useCallback(() => settleDueEscapeRef.current(), []);
  const stableQuickHelp = useCallback(() => { setHelpAsList(false); setQuickHelpOpen(true); }, []);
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
  const isEmpty = !state.messages.some((message) => isRaw || !drawsNothing(message)), headerPrintedRef = useRef<typeof transcriptKey>(undefined);
  // The star beside the words of a new chat. One that opens with its messages has none.
  const [mayHaveStar] = useState(() => isEmpty && remoteIdentity === undefined);
  // What is new, the notice and the last chats belong to the start of the program. The star belongs to every new page: it comes again after
  // `/new` and `/clear`, and moves again.
  const [firstTranscript, setFirstTranscript] = useState(transcriptKey), isProgramStart = transcriptKey === firstTranscript;
  const [starTranscript, setStarTranscript] = useState<number>(), isStarAgain = remoteIdentity === undefined && transcriptKey === starTranscript;
  starAgainRef.current = () => { forgetStar(); setStarRests(false); setStarTranscript(keyNow.current + 1); };
  const signWidths = useSignWidths(); // the star is only drawn where its signs take one cell
  const starDrawn = useMemo(() => {
    if (!((mayHaveStar && isProgramStart) || isStarAgain) || show === undefined || version === undefined) return undefined;
    const isTTY = stdout?.isTTY === true, from = env ?? process.env;
    const look = startLook({ env: from, depth: tuiColourDepth(), skin: skinName, isTTY, isPlain: plain || accessProfileIsOn({ motion: motionLevel, theme: themeName, skin: skinName }) });
    return look === undefined ? undefined : { look, version, rows, moves: startMoves(from, motionLevel, isTTY) };
  }, [mayHaveStar, isProgramStart, isStarAgain, show, version, env, stdout, skinName, themeName, plain, motionLevel, rows, theme, signWidths]);
  // While it moves it stands above the message box and is drawn again with it. As soon as it rests, by itself or for the first key, it is
  // printed as everything else: what opens over the box, or a window of another size, then finds the few rows of an ordinary chat.
  const [starRests, setStarRests] = useState(() => starIsStill() || (initialDraft ?? "") !== "" || (initialSubmits ?? []).length > 0), onStarRest = useCallback(() => setStarRests(true), []);
  // Once in the life of a home. It counts as said when it has been drawn, and only from then on anything is sent (telemetry/config.ts).
  const [notice] = useState(() => (telemetryNoticeIsDue(env ?? process.env, { workspaceRoot: workspaceRoot ?? process.cwd() }) ? CHAT_TELEMETRY_NOTICE : undefined));
  // A chat that is opened again stands at its end, and its first words are out of sight: there the notice is a line of its own.
  const isOpenedAgain = fullscreen && state.messages.some(({ id }) => id.startsWith("sys-resumed-")), saysNotice = notice !== undefined && isProgramStart && !isOpenedAgain;
  const starSizeNow = starDrawn === undefined || (fullscreen && chatOnly) ? undefined : starSize(cols, rows);
  const rowsOfNotice = !saysNotice || starSizeNow === undefined || noticeStandsBeside(starSizeNow, cols, news ?? NO_NEWS, notice) ? 0 : NOTICE_ROWS_BELOW;
  // With the notice below it the start can be higher than the window: then it is printed at once and goes up like any other text.
  const isTooHigh = starSizeNow !== undefined && rowsOfNotice > 0 && !hasRoomBelow(starSizeNow, rows, rowsOfNotice);
  const starMoves = starSizeNow !== undefined && starDrawn!.moves && !starRests && !isLastFrame && !isTooHigh;
  // Printed, the star would be cut in half when the chat goes up. So where the window has room for it and for a menu over the box, it stays
  // above the box until the first message is sent, and leaves with it.
  const starStays = starSizeNow !== undefined && !isLastFrame && !isTooHigh && hasRoomBelow(starSizeNow, rows, rowsOfNotice + ROWS_OF_A_MENU), starIsOpen = starMoves || starStays;
  // A card needs the rows for itself: the star waits, and comes when it is answered. That answer stands below the star at once where it has
  // room, and is printed with the header a few seconds later; anything else that has to be said ends the motion.
  const isEmptyBelow = !state.messages.some((message) => (isRaw || !drawsNothing(message)) && !(starIsOpen && !isRaw && remoteOrigin === undefined && (saysSafety(message) || message.text === TRUSTED_FROM_NOW_ON)));
  const nothingDrawn = !fullscreen && isEmptyBelow, starWaits = overlayActive && (starIsOpen || (folderBegun !== undefined && isFolderAsked && trustCommand === undefined)); // the first screen has no header above the question either
  if (!fullscreen && (!isEmptyBelow || isTooHigh || (overlayActive && !starWaits))) headerPrintedRef.current = transcriptKey;
  const headerWaits = nothingDrawn && headerPrintedRef.current !== transcriptKey;
  const trustAnswer = headerWaits && starIsOpen && hasRoomBelow(starSizeNow, rows, 2 + rowsOfNotice) ? state.messages.find(({ text }) => text === TRUSTED_FROM_NOW_ON) : undefined;
  const skinWord = resolveSkin(skinName)?.wordmark, ownWord = resolveSkin(DEFAULT_SKIN_NAME)!.wordmark, isRenamed = skinWord !== undefined && skinWord !== ownWord;
  const knownSafety = state.messages.find(saysSafety)?.text, safetyForHeader = isRaw || remoteOrigin !== undefined ? undefined : knownSafety;
  const printedHeader = useRef<{ readonly key: number; readonly safety: string | undefined }>(undefined);
  if (headerPrintedRef.current === transcriptKey && printedHeader.current?.key !== transcriptKey) printedHeader.current = { key: transcriptKey, safety: safetyForHeader };
  const safetyLine = fullscreen ? (isRaw || remoteOrigin !== undefined ? undefined : neededAtStart(safetyAtStart(state.messages))) : headerWaits ? safetyForHeader : printedHeader.current?.safety;
  /** What the chat prints below its header: without the line that the header has said. */
  const belowHeader = (messages: readonly TuiMessage[]): readonly TuiMessage[] => (printedHeader.current?.safety === undefined ? messages : withoutSafety(messages));
  const printedKey = fullscreen ? printed.current?.key : transcriptKey;
  const printedMessages = headerWaits ? NO_MESSAGES : belowHeader(fullscreen ? (printed.current?.messages ?? NO_MESSAGES) : committedMessages);
  const chatEnd = redrawnEnd.current === undefined || redrawnEnd.current.key !== printedKey ? undefined : endOfChat(redrawnEnd.current, printedMessages, (message) => isRaw || !drawsNothing(message), rows);
  // With the message box at the bottom the start stands in the same rows of the window on every screen, until somebody speaks. Where a
  // question or a list needs the rows of the star, its place is dark meanwhile, and the words beside it stay where they are.
  const isStart = isProgramStart && nobodySpoke && !hasSpokenRef.current;
  const starIsAway = fullscreen && isCovered && starSizeNow !== undefined && !cardFitsBelow(starSizeNow, cols, rows);
  // What `/new` and `/clear` say of themselves stands below the star and moves nothing.
  const phase = starIsAway ? "away" : (fullscreen ? isEmptyBelow || isStarAgain : headerWaits) && starMoves ? "moves" : "printed";
  const isStarPage = isStart || (isStarAgain && nobodySpoke);
  // Printed into the terminal, the star of a new chat stands above its first line and stays there.
  const starHasLeft = fullscreen ? !isStarPage : !headerWaits && starStays && !isStarAgain;
  const isStartPage = fullscreen && isStarPage && starSizeNow !== undefined && hasStartPage(cols, rows);
  const emptyBox = !namesLastChat || !firstStart || hasSpokenRef.current ? ASKS_WHAT_TO_DO : FIRST_TRY;
  const rowsAbove = fullscreen ? rowsAboveStart(isStarPage ? starSizeNow : undefined, cols, rows) : 0;
  const picture = useMemo(() => (starDrawn === undefined || starHasLeft ? undefined : { ...starDrawn, phase, onRest: onStarRest } as const), [starDrawn, starHasLeft, phase, onStarRest]);
  const mcpAtStart = useMemo(() => (picture === undefined || remoteIdentity !== undefined ? undefined : serversAtStart(controller.thingsNow?.servers())), [picture === undefined, remoteIdentity, controller, state.status.statusLabel, state.status.toolCount, state.messages.length]);
  // The last chats of this folder, until somebody has spoken. The header is drawn again with the box only while the star stands over it.
  const looksForLastChat = namesLastChat && !firstStart && remoteIdentity === undefined && (initialSubmits ?? []).length === 0;
  const [hadChats] = useState(() => looksForLastChat && mayHaveChats(workspaceRoot ?? process.cwd())), [chatsLeft, setChatsLeft] = useState<ChatsInCard | "none" | undefined>(hadChats ? undefined : "none");
  const startChats = fullscreen ? chatsAtStart({ size: starSizeNow, columns: cols, rows, news: news ?? NO_NEWS, notice: saysNotice && rowsOfNotice > 0 ? notice : undefined }) : undefined;
  const placeOfCard = startChats?.place ?? cardPlace({ size: starSizeNow, columns: cols, rows, fitsBeside: headerWaits && cardFitsBeside(starSizeNow, cols, news ?? NO_NEWS) }), chatsThere = startChats?.chats ?? CHATS_IN_CARD, isAiry = startChats?.isAiry === true;
  // It stands there also while the chat gets ready, or opens one of them: nothing beside the star moves. The keys go there only when nothing runs.
  const mayShowCard = looksForLastChat && isStart && placeOfCard !== "row", isCardThere = mayShowCard && (fullscreen || !overlayActive);
  const shownChats = useMemo(() => (isCardThere && typeof chatsLeft === "object" ? { ...chatsLeft, chats: chatsLeft.chats.slice(0, chatsThere) } : undefined), [isCardThere, chatsLeft, chatsThere]);
  const lastChats = useLastChatsKeys({ card: composerBusy || overlayActive ? undefined : shownChats, onOpen: (id) => resumeSessionInTui(id), onAll: () => openSessionPicker(), onBelow: () => openBottomList() });
  lastChatsRef.current = lastChats;
  const lastChatsCard = useMemo(() => (shownChats === undefined ? undefined : <LastChats theme={theme} {...shownChats} marked={lastChats.marked} isAiry={isAiry} draftStore={composerDraft} isAsleep={composerBusy || overlayActive} {...(placeOfCard === "beside" ? {} : { columns: cols })} />), [shownChats, theme, lastChats.marked, isAiry, composerDraft, composerBusy, overlayActive, placeOfCard, cols]);
  const isCardBelow = placeOfCard === "below", cardIsBeside = mayShowCard && (placeOfCard === "beside" || isCardBelow) && (hadChats || chatsLeft !== "none"), cardIsAbove = mayShowCard && placeOfCard === "above" && chatsLeft !== "none";
  const [externalMcpHint, setExternalMcpHint] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (remoteIdentity !== undefined || workspaceRoot === undefined) return;
    let active = true;
    void import("../mcp-external-bridge.js")
      .then(({ discoverExternalMcpServers }) => {
        if (!active) return;
        const report = discoverExternalMcpServers({ env: env ?? process.env, workspaceRoot });
        if (!active) return;
        const entries = report.servers ?? [];
        if (entries.length > 0) {
          const bySource = new Map<string, number>();
          for (const srv of entries) bySource.set(srv.source, (bySource.get(srv.source) ?? 0) + 1);
          const top = [...bySource.entries()].sort((a, b) => b[1] - a[1])[0];
          if (top !== undefined) {
            const label = top[0] === "hermes" ? "Hermes" : top[0] === "claude-code" ? "Claude Code" : top[0] === "cursor" ? "Cursor" : top[0];
            setExternalMcpHint(`${top[1]} in ${label} — /mcp import ${top[0]}`);
          }
        }
      })
      .catch(() => {
        // Fail-soft: never block startup on external config discovery
      });
    return () => { active = false; };
  }, [remoteIdentity, workspaceRoot, env]);
  const connectedMcpCount = (state.status as { readonly mcpConnected?: number }).mcpConnected;
  const brandingMcpStatus = typeof connectedMcpCount === "number" && connectedMcpCount > 0
    ? `${connectedMcpCount} MCP server${connectedMcpCount === 1 ? "" : "s"} connected`
    : externalMcpHint;
  const brandingHeader = useMemo(() => (
    <Box flexDirection="column" marginTop={rowsAbove}>
      <Branding
        key={starTranscript}
        theme={theme}
        chatOnly={chatOnly}
        {...(mcpAtStart === undefined ? {} : { mcp: mcpAtStart })}
        {...(remoteIdentity === undefined && state.status.branch !== undefined ? { branch: state.status.branch } : {})}
        {...(remoteIdentity === undefined ? { cwd: workspaceRoot ?? process.cwd() } : {})}
        columns={cols}
        news={remoteOrigin === undefined && isProgramStart && (isStart || !fullscreen) ? news : NO_NEWS}
        {...(saysNotice ? { notice } : {})}
        safetyComes={headerWaits && remoteOrigin === undefined}
        {...(picture === undefined ? {} : { picture })}
        {...(starDrawn === undefined || (state.status.model === "echo" && state.status.keylessFallback !== true) ? {} : { model: modelOnScreen(state.status) })}
        {...(cardIsBeside ? { card: lastChatsCard ?? (true as const), isCardBelow } : {})}
        {...(starHasLeft && starDrawn !== undefined ? { version: starDrawn.version } : {})}
        {...(isRenamed ? { name: skinWord } : {})}
        {...(safetyLine === undefined ? {} : { safety: safetyLine })}
        {...(brandingMcpStatus === undefined ? {} : { mcp: brandingMcpStatus })}
      />
      {remoteOrigin !== undefined ? (
        <Text color={theme.muted}>{`  On the server ${remoteOrigin}`}</Text>
      ) : null}
    </Box>
  ), [
    cols,
    remoteIdentity,
    chatOnly,
    state.status.branch,
    workspaceRoot,
    safetyLine, isRenamed, skinWord,
    headerWaits, news, isProgramStart, saysNotice, notice, picture, starDrawn, starHasLeft, state.status.model, state.status.keylessFallback, cardIsBeside, isCardBelow, lastChatsCard, rowsAbove, isStart, fullscreen, mcpAtStart, starTranscript,
    remoteOrigin,
    theme,
  ]);

  const isNoticeDrawn = saysNotice && teamPhase === "chat" && !(headerWaits && starWaits) && !(fullscreen && isCovered);
  useEffect(() => {
    if (isNoticeDrawn) maybeConsumeFirstRunTelemetryNotice(env ?? process.env, { workspaceRoot: workspaceRoot ?? process.cwd() });
  }, [isNoticeDrawn, env, workspaceRoot]);

  // The messages of a chat that is opened again come in one go: the line stands below them.
  useEffect(() => {
    if (notice === undefined || !isOpenedAgain) return undefined;
    const timer = setTimeout(() => dispatch({ type: "message", message: { id: "before-chat-notice", role: "system", text: notice.replace(/^It /u, "Omega ") } }), 0);
    return () => clearTimeout(timer);
  }, [notice, isOpenedAgain]);

  // The chat this folder was left with. It is looked up once the chat itself is there, and the row for it is kept until then.
  const [lastChat, setLastChat] = useState<LastChat | undefined>(undefined);
  useEffect(() => {
    if (!looksForLastChat || isEmpty || controller.listSessions === undefined) return;
    let isWanted = true;
    void withDeadline(controller.listSessions(), LAST_CHAT_WAIT_MS).then(async (chats) => {
      if (fromTerminal) await inputTurn(); // naming them is work for a moment, and the session gets ready right now
      if (!isWanted) return;
      const openNow = chatsOpenNow(env ?? process.env);
      lastChatSince.current = performance.now(); setLastChat(lastChatOf(chats, openNow)); setChatsLeft(chatsForCard(chats, openNow) ?? "none");
    }).catch(() => undefined); // a start without this row is a start as any other
    return () => { isWanted = false; };
  }, [looksForLastChat, isEmpty]);
  /** Only what stands on the screen counts: a low window has no room for these rows, and there an Enter does nothing. */
  const hasRowAbove = !composerBusy && rows >= 16;
  cutOffChatRef.current = lastChat?.wasCutOff === true && !mayShowCard && nobodySpoke && !hasSpokenRef.current && hasRowAbove ? lastChat.id : undefined;
  const leftShown = leftOpen !== undefined && hasRowAbove && !state.status.busy && !nobodySpoke && lastSpoken(state.messages) === leftOpen.behind ? leftOpen : undefined;
  goesOnRef.current = leftShown?.since;
  const otherShown = otherWindow.other?.chat === draftSessionId && hasRowAbove && !state.status.busy ? otherWindow.other : undefined;
  otherWindowRef.current = otherShown;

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
  const chatPictures = useChatPictures({
    enabled: workspaceRoot !== undefined && remoteIdentity === undefined && !isRead,
    env: env ?? process.env,
    colorCapability,
    isPlain: plain === true || isRead,
    stdout,
    theme,
    window: { columns: cols, rows },
    busy: state.status.busy,
  });
  waysDown.current = { hasKeys: !overlayActive && slashQuestion === undefined && !isSearching, escStops: state.status.busy, hasMouse: chatHasMouse };

  // W4-02 — the open configurator's built props (theme/skin/spinner picker), or undefined when none is
  // open; keeps the overlay mount below a thin branch in the ternary chain.
  const activeConfigurator = configurator !== undefined ? buildConfigurator(configurator) : undefined;

  // Where the chat has not the whole screen the team board is as high as the window and stands on a screen of its own: the chat above it waits as it is.
  if (teamPhase !== "chat" && !pageInPlace) {
    const boardHasBar = rows >= TWO_ROWS_FROM;
    return (
      <TuiCrashBoundary
        recoverOnce
        {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}
      >
        <KeepsPaste.Provider value={keepPaste}><ChatPictures.Provider value={chatPictures}>
        <Box ref={liveBudget.rootRef} flexDirection="column">
          {fullscreen ? null : (
            <Transcript
              theme={theme}
              messages={belowHeader(teamChatAbove.current ?? state.messages)}
              columns={cols}
              resetKey={transcriptKey}
              progressGrouping={progressGrouping}
              {...(verbose ? { outputMax: 1000 } : {})}
              {...(plain ? { plain: true } : {})}
              {...(isRead ? { saysWho: true } : {})} {...(isLowWindow(rows) ? { isLow: true } : {})}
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
          {teamPhase === "view" && boardHasBar ? <BottomRows draftStore={composerDraft} offersList={false} theme={theme} status={effectiveStatus} columns={cols} rows={1} motion={motionLevel} {...bottom} /> : null}
        </Box>
        </ChatPictures.Provider></KeepsPaste.Provider>
      </TuiCrashBoundary>
    );
  }

  const saveApiKey = (vendor: string, key: string, pick = apiKeyPick?.vendor === vendor ? apiKeyPick : undefined): void => {
    keyFieldUnaskedRef.current = false;
    keyAsksCompanyRef.current = false;
    setApiKeyPick(undefined);
    setApiKeyOverlayOpen(false);
    if (accessQuestion !== undefined) setAccessTried(true); // the question comes back only when this key does not work
    const connected = lastConnectedRef.current;
    const name = API_KEY_OVERLAY_VENDORS.find(({ id }) => id === vendor)?.label.replace(/ \(.*\)$/u, "") ?? vendor;
    const checkingNote = setTimeout(() => dispatch({ type: "system", text: `Checking the key with ${name}…` }), MODEL_SWITCH_PENDING_NOTE_MS);
    let waitingId: number | undefined;
    loginStoppedByCommandRef.current = false;
    connectsWhile(controller.loginApiKey?.(vendor, key, {
      stop: vimEnabled ? "/login cancel" : "Esc",
      onWaiting: (line) => {
        clearTimeout(checkingNote);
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
      if (!r.ok) setAccessTried(false);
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
      const notInUse = r.notInUse === undefined ? "" : ` ${r.notInUse}`, notChecked = `${r.insteadOf === undefined ? "" : ` It is used instead of the one in ${r.insteadOf}.`}${r.notChecked === undefined ? "" : ` ${r.notChecked}`}`;
      const saved = `✓ ${name} API key saved.${notInUse}${notChecked}`;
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
        dispatch({ type: "system", text: `✓ ${name} API key saved. Your project model is unchanged (use /model ${vendor} to switch).${notInUse}${notChecked}` });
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
        ? `✓ ${name} API key saved.${notChecked} Switching to ${pick.modelId}…`
        : notInUse !== "" ? saved : `${saved} Keeping ${targetModelId}…` });
      if (notInUse === "" || !preserveActiveModel) switchModelFromPicker(vendor, targetModelId, targetRequested);
    }).catch(() => {
      pendingLogin.end(waitingId);
      // No floating rejection: mirror the !r.ok failure copy so a store/IO throw reads the same.
      pickAnotherWay(safeTuiError("TUI-AUTH-002", "Saving the key"));
    }).finally(() => clearTimeout(checkingNote)));
  };
  saveApiKeyRef.current = saveApiKey;
  if (chatPhase === "between") {
    return (
      <TuiCrashBoundary recoverOnce {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}>
        <KeepsPaste.Provider value={keepPaste}><ChatPictures.Provider value={chatPictures}>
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
        </ChatPictures.Provider></KeepsPaste.Provider>
      </TuiCrashBoundary>
    );
  }
  const runningAnswer = (
    <LiveStreamingRegion
      liveStreamStore={liveStreamStore}
      {...(verbose ? {} : { tally })}
      {...(fullscreen ? {} : { liveRef: liveBudget.liveRef, maxRows: Math.min(liveBudget.maxRows, underList.liveRows) })}
      theme={theme}
      tools={state.tools}
      settledRun={state.toolRun}
      frames={spinnerFrames}
      motion={activeApproval !== undefined ? "off" : motionLevel}
      columns={cols}
      fullscreen={fullscreen}
      messages={committedMessages}
      activityLine={activityLineShown}
      isRead={isRead}
    />
  );
  // On a page the box has the height that it had in the chat. One row of words more or less is known from the words, a menu over it is gone.
  const boxNow = keptMessages(waitingLines, rows), boxRows = composerDraft.hasNonWhitespace() ? boxHeight.current : RESTING_ROWS + boxNow.length;
  const pageRows = Math.max(4, rows - boxRows - rowsBelowBox - bottomRowCount(rows, cols, isRaw));
  const agentRowsHere = rowsStand ? (
    <Box flexDirection="column" flexShrink={0} height={rowsBelowBox}>
      <AgentRows theme={theme} below={agentRows.below} height={agentRows.height} columns={cols} marked={agentRows.marked} hasStar={!composerBusy} motion={motionLevel} boxRef={agentRows.boxRef} />
    </Box>
  ) : null;
  return (
    <TuiCrashBoundary
      recoverOnce
      {...(onRenderCrash !== undefined ? { onCrash: onRenderCrash } : {})}
    >
      <KeepsPaste.Provider value={keepPaste}><ChatPictures.Provider value={chatPictures}>
      {/* R3 — full-screen app mode: a fixed-height root with a bounded auto-scroll transcript (justifyContent
          flex-end + overflow hidden clips the OLDEST and pins the newest at the bottom — the live region + composer
          + status stay pinned below). Default (scrollback) keeps the proven Ink <Static> native-scrollback transcript. */}
      <Box ref={liveBudget.rootRef} flexDirection="column" paddingRight={sideColumns} {...(fullscreen ? { height: Math.max(8, rows), overflow: "hidden" as const } : {})}>
      {/* While the message box is at the bottom this stays as it is, so that coming back writes only what is new. */}
      {fullscreen && printed.current === undefined ? null : (
        <Transcript
          theme={theme}
          messages={chatEnd ?? printedMessages}
          columns={cols}
          resetKey={printedKey!}
          progressGrouping={progressGrouping}
          {...(verbose ? { outputMax: 1000 } : {})}
          {...(plain ? { plain: true } : {})}
          {...(isRead ? { saysWho: true } : {})} {...(isLowWindow(rows) ? { isLow: true } : {})}
          {...(headerPrintedRef.current === printedKey && chatEnd === undefined ? { header: brandingHeader } : {})}
        />
      )}
      {fullscreen ? (
        <>
          {/* The transcript is BOTTOM-aligned so the conversation grows up from just above the composer — real
              chat-app behavior. The alt-screen has no native scrollback, so PageUp/PageDown and the wheel scroll it
              a row at a time; the bar at the right edge shows where one is. */}
          {focusMode ? (
            <Box paddingLeft={2} flexShrink={0}>
              <Text color={theme.accent} bold>focus · latest turn · /focus off restores the full transcript</Text>
            </Box>
          ) : null}
          {pageInPlace ? (
            <Box flexDirection="column" flexShrink={0} height={pageRows} overflow="hidden">
              <TeamBoard
                theme={theme} board={team.board!} view={team.view} columns={cols} rows={rows} height={pageRows} top={focusMode ? 1 : 0} motion={motionLevel}
                model={state.status.model} others={team.boards.boards.length - 1} elsewhere={team.elsewhere} part={team.part}
                controls={() => societyControl?.available?.() === true} onEffect={team.onEffect}
              />
            </Box>
          ) : <CopiesOnClick.Provider value={(env ?? process.env).OMEGA_TUI_FULLSCREEN_MOUSE !== "0"}><WorkFlow.Provider value={hasWorkCards ? workSource : undefined}><FullscreenTranscript
            theme={theme}
            messages={fsTranscript.visible}
            begins={omegaRows}
            gap={fsTranscript.gap}
            regionRef={liveBudget.windowRef}
            viewportRef={fsTranscript.viewportRef}
            contentRef={fsTranscript.contentRef}
            columns={cols}
            progressGrouping={progressGrouping}
            {...(verbose ? { outputMax: 1000 } : {})}
            {...(plain ? { plain: true } : {})}
            {...(isRead ? { saysWho: true } : {})} {...(isLowWindow(rows) ? { isLow: true } : {})}
            expandedPartIds={fsTranscript.expandedPartIds}
            togglePartExpanded={fsTranscript.togglePartExpanded}
            selectMode={fsTranscript.selectMode.mode()}
            start={brandingHeader}
          >
            {runningAnswer}
          </FullscreenTranscript></WorkFlow.Provider></CopiesOnClick.Provider>}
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

      {/* OMEGA_SOCIETY_TREE keeps the whole team above the input while it works; without it the rows below the box say who works. */}
      {env?.OMEGA_SOCIETY_TREE === undefined || pageInPlace ? null : <TeamChatLine
        theme={theme} team={team} columns={cols} motion={motionLevel}
        {...(state.status.societyWait !== undefined ? { wait: state.status.societyWait } : {})}
        above={streamingBodyLineBudget}
        door={stepsKey && team.ownsKey ? "Ctrl+O" : "/team"} saidAbove={runRowsSayIt && (runRowsNameTeam || approvalShown)}
        rows={rows} isCovered={otherOverlayActive || approvalShown || isRead || verbose}
      />}
      {workflowReceiptLine !== undefined && !pageInPlace ? (
        <Box marginTop={1} paddingLeft={2}>
          <Text color={workflowReceiptLine.tone === "warn" ? theme.warn : theme.muted}>{workflowReceiptLine.label}</Text>
        </Box>
      ) : null}
      </Box>{/* end of the chrome group above the live block */}

      {underList.isCovered && lastQuestion !== undefined ? (
        <Box marginTop={1} flexShrink={0}><YouRow theme={theme} columns={cols} words={oneLine(lastQuestion.text)} /></Box>
      ) : null}
      {fullscreen ? null : runningAnswer}

      {/* What stays in the terminal after `/exit` is the chat: no message box and no bottom rows, one empty row, then the closing line. */}
      {isLastFrame ? <Text> </Text> : null}
      {/* F16 — the chrome group below the live block (see the group above); it closes after the status bar. */}
      <Box flexDirection="column" flexShrink={0} display={isLastFrame ? "none" : "flex"}>
      {/* The live activity line stays for the WHOLE busy period, streaming included: phase, elapsed, tokens, retry
          countdowns and "no data for N s" (components/WorkingIndicator.tsx). R20 — the live society panel IS the working
          indicator, so the line steps aside while it's up. M10K-012 — also after the final answer settles (`finalizing`). */}
      <Box ref={liveBlockRef} flexDirection="column" flexShrink={0}>
      {!verbose && (!otherOverlayActive || findIsOpen || listLeavesRoom) ? (
        <RunStatus theme={theme} tally={tally} columns={cols} rows={rows} calm={isRead} motion={motionLevel} frames={spinnerFrames} stepsKey={stepsKey} escIsTaken={findIsOpen || bottomPage !== undefined || (fullscreen && !fsTranscript.atEnd())} stepsAreAbove={workIsOpen} />
      ) : null}
      {state.societyTree !== undefined && state.societyTree.totalAgents > 0 && !isCovered && !hasWorkCards ? (
        (() => {
          societyLiveCardScreen.load();
          return (
            <SocietyLiveCard
              theme={theme}
              tree={state.societyTree}
              columns={cols}
              motion={motionLevel}
            />
          );
        })()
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
        buildActivity={(input) => ({ ...toolNowOf(input.tools), ...liveActivity.handle.source({ ...input, verbose, aboutModel: tally.aboutModel(input.room), awaitsFirstWord: tally.awaitsFirstWord(), waitingFor: localModelWait(state.status.model) ?? answerCheckWait(), answerWait: ownWait() ?? unansweredRequest(), toolWait: oldestToolWait() }) })}
      />
      {boundedPendingEchoes.visible.length > 0 && !pageInPlace ? (
        <Box flexDirection="column" flexShrink={0}>
          {boundedPendingEchoes.hiddenCount > 0 ? (
            <Box {...wordMargins(cols)}>
              <Text color={theme.dim} wrap="truncate-end">{`(+${boundedPendingEchoes.hiddenCount} more waiting)`}</Text>
            </Box>
          ) : null}
          {boundedPendingEchoes.visible.map((message) => (
            <MessageLine
              key={message.id}
              theme={theme}
              message={message}
              columns={cols}
              {...(fullscreen ? { fullscreen: true } : {})}
              {...(plain ? { plain: true } : {})}
              {...(isRead ? { saysWho: true } : {})}
              {...(isLowWindow(rows) || rows <= 36 || boundedPendingEchoes.hiddenCount > 0 ? { isLow: true } : {})}
            />
          ))}
        </Box>
      ) : null}
      </Box>

      {pageInPlace ? null /* the rows and the bottom row say who needs you */ : approvalHeldBehind && activeApproval !== undefined ? (
        <ApprovalWaitingBanner theme={theme} request={activeApproval} pendingCount={state.approvals.length} columns={cols} hasComposerDraft={composerDraft.hasNonWhitespace()} />
      ) : findIsOpen && coversChat ? (
        <Text color={theme.warn} bold wrap="truncate-end">{"\u26A0 A question waits for you \u00B7 Esc shows it"}</Text>
      ) : null}

      {pageInPlace ? (
        <RestingBox theme={theme} columns={cols} rows={rows} height={boxRows} words={composerDraft.read()} kept={boxNow} note={ctrlCExitHint ? "Ctrl+C again leaves" : undefined} />
      ) : cardIsDrawn ? (
        <ApprovalOverlayWithDraft
          key={activeApproval.id}
          draftStore={composerDraft}
          baseRows={
            rows
              - (ctrlCExitHint || pasteIsSlow ? 1 : 0)
              - (scheduleDaemonArmed && verbose ? 1 : 0)
              // One row for the bottom of the screen is in the card's own count.
              - (bottomRowCount(rows, cols, isRaw) - 1)
              - (runRowsShown ? runRows + 1 : 0)
              - (waitsBelowCard ? 1 : 0)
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
          {...(fullscreen && !pagerOpen ? { pageChat: fsTranscript.page } : {})}
          onClosePager={() => setPagerSource(undefined)}
          {...(approvalTimeoutMs !== undefined ? { timeoutMs: approvalTimeoutMs } : {})}
          onDecide={(decision, cause, words) => decideApproval(activeApproval, decision, cause, words)}
          onTellInstead={(reason) => decideApproval(activeApproval, "deny", undefined, reason)}
          onInterrupt={() => interruptFromApproval(activeApproval)}
          {...(state.status.busy && steerController !== undefined ? { onSteer: () => steerNow(steerController, true) } : {})}
          onAbandonSubmit={() => {
            const decision = activeApprovalSubmission?.decision ?? "deny";
            approvalSubmission.release(activeApproval.id, approvalReleaseReason(decision, "user", 0));
          }}
          // The auto-deny TIMER fires regardless of /motion, but with motion off the countdown is
          // frozen — so without this receipt the deny lands with no visible cause. The transcript
          // line does not ride the motion tick; it prints the moment the clock decides.
          onAutoDeny={() => dispatch({ type: "system", text: "◇ nobody answered, so nothing ran (auto-denied after timeout). Ask again and the question comes back." })}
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
          onWholeChat={state.messages.some(({ hasEarlier }) => hasEarlier === true) ? (words) => { findDoor.closed(coversChat); setBottomPage(undefined); openTranscriptPager(words); } : undefined}
          {...(activeApproval !== undefined && approvalTimeoutMs !== undefined ? { closesAfterMs: approvalTimeoutMs } : {})}
        />
      ) : termsCard !== undefined ? (
        // X03 — asked here, over the wizard and every menu, before anything says a browser is opening.
        <SubscriptionTermsCard
          theme={theme} columns={cols} rows={rows}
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
          ceremony={trustCeremony} rows={rows} inventory={folderBrings.inventory} folder={folderBrings.state} loosens={folderBrings.loosens} level={folderBrings.level} onSettingsChanged={folderBrings.readAgain} maxInventoryRows={Math.max(2, rows - 17)}
          columns={cols}
          onDecide={(...answer) => {
            if (autoOpenLoginMenu && state.onboarding) takeEarlyKey(); // the ways to connect come next
            decideDirectoryTrust(...answer);
          }}
          {...(trustCommand !== undefined ? { current: trustCommand.current, opensOn: trustCommand.opensOn, saved: trustCommand.saved, ...(trustCommand.leftOut === undefined ? {} : { answers: trustCommand.leftOut.answers, marks: LEAVE_OUT, leftOut: trustCommand.leftOut.says }) } : { opensOn: launchTrustOpensOn, keysWereTaken, begun: folderGoesOn })} {...(trustCommand?.isForGood === true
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
            void loadGatewayClient()
              .then(async (gw) => {
                const fresh = await gw.ensureFreshGatewayAuth(current, { env: env ?? process.env });
                if (fresh.accessToken !== current.accessToken) setGatewayAuth(fresh);
                return await gw.fetchGatewayCredits({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
              })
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
            void loadGatewayClient()
              .then(async (gw) => {
                const fresh = await gw.ensureFreshGatewayAuth(current, { env: env ?? process.env });
                if (fresh.accessToken !== current.accessToken) setGatewayAuth(fresh);
                return await gw.fetchGatewayCredits({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
              })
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
        <GatewayModelPicker
          theme={theme}
          models={gatewayModelPicker.models}
          {...(isInUse("gateway") ? { currentModel: state.status.model } : { isNew: gatewayModelPicker.isAsked !== true, startWith: (controller.modelOptionsNow?.() ?? state.modelOptions).find((option) => option.vendor === "gateway")?.defaultModel })}
          loading={gatewayModelPicker.loading}
          columns={cols}
          terminalRows={rows}
          connectedProviders={listProviderSummaries(env)}
          activeProvider={loadAuthKeyring(env).activeProvider}
          {...(gatewayModelPicker.initialQuery !== undefined ? { initialQuery: gatewayModelPicker.initialQuery } : {})}
          onSelect={(chosen) => {
            setGatewayModelPicker(undefined);
            updateStoredGatewayBalance({ defaultModel: chosen.id }, env);
            setGatewayAuth((prev) => (prev !== undefined ? { ...prev, defaultModel: chosen.id } : prev));
            // By the account, not by the name of the model: another account can have one of the same name.
            switchModelFromPicker("gateway", chosen.id, undefined, true, undefined, undefined, (model) => `✓ ${modelSaid(model)} answers from now on, in your scripts too.`);
          }}
          onCancel={() => setGatewayModelPicker(undefined)}
        />
      ) : subscribeOverlay !== undefined ? (
        <Suspense fallback={null}><SubscribeCardOverlay
          theme={theme}
          data={subscribeOverlay}
          columns={cols}
          onText={(text, isPaste) => { setSubscribeOverlay(undefined); takeForMessage(text, isPaste); }}
          onClose={() => setSubscribeOverlay(undefined)}
          onRefresh={() => {
            const current = loadGatewayAuth(env) ?? gatewayAuth;
            if (!current) return;
            void loadGatewayClient()
              .then(async (gw) => {
                const fresh = await gw.ensureFreshGatewayAuth(current, { env: env ?? process.env });
                if (fresh.accessToken !== current.accessToken) setGatewayAuth(fresh);
                return await gw.fetchGatewayCredits({ gatewayUrl: fresh.gatewayUrl, authUrl: resolveGatewayAuthUrl(fresh), accessToken: fresh.accessToken, env: env ?? process.env });
              })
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
              setMigrateOverlay((prev) => (prev !== undefined ? { ...prev, statusMessage: `◇ ${dry.summary}` } : undefined));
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
          onText={(text, isPaste) => { setMigrateOverlay(undefined); takeForMessage(text, isPaste); }}
        /></Suspense>
      ) : accountsOpen ? (
        <AccountsScreen
          theme={theme}
          options={accountsNow()}
          named={namesOfSaved(listProviderSummaries(env))}
          address={(vendor) => addedAddress(vendor, env ?? process.env, workspaceRoot)}
          isInUse={isInUse}
          env={env ?? process.env}
          columns={cols}
          rows={rows}
          onAdd={() => { accountsUnaskedRef.current = false; setAccountsOpen(false); accountsBehindRef.current = true; setAuthOverlayOpen(true); }}
          onStep={takeAccountStep}
          onKey={(text) => { keyFieldTextRef.current += text; keyFieldUnaskedRef.current = true; accountsBehindRef.current = true; setAccountsOpen(false); setApiKeyPick(undefined); setApiKeyOverlayOpen(true); }}
          openedItself={accountsUnaskedRef.current}
          onBack={() => { accountsUnaskedRef.current = false; setAccountsOpen(false); }}
        />
      ) : mcpToolsChecklist !== undefined ? (
        <Suspense fallback={null}><McpToolsChecklistOverlay
          key={mcpToolsChecklist.opened}
          theme={theme}
          server={mcpToolsChecklist.server}
          items={mcpToolsChecklist.items}
          isChosen={(mcpToolsChecklist.selection?.enabledTools ?? mcpToolsChecklist.selection?.disabledTools) !== undefined}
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
          onText={(text, isPaste) => { setMcpToolsChecklist(undefined); takeForMessage(text, isPaste); }}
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
              gatewayUrl: baseGatewayUrl, env: env ?? process.env,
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
          {...(modelsOf !== undefined ? { account: modelsOf.vendor, listed: modelsOf.listed, refused: modelsOf.refused, openedItself: modelsOf.isAsked !== true } : { used: usedModelsRef.current, typed: modelSearchRef.current, onTyped: (text: string) => { modelSearchRef.current = text; } })}
          {...modelInUse}
          autoModel={state.status.autoModel === true}
          {...(controller.setAutoModel !== undefined ? {
            onSelectAuto: () => {
              closeModels();
              controller.setAutoModel!(state.status.autoModel !== true);
            }
          } : {})}
          {...(controller.dispatchSlash !== undefined && modelsOf === undefined ? { speed: state.status.speed, onSpeed: (fast: boolean) => runBackendSlash(`/fast ${fast ? "on" : "off"}`) } : {})}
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
          onRefresh={() => runModelListRefresh(dispatch, () => controller.refreshModelOptions?.(), env)}
          // F31 / F26 — Enter on the model in use rebinds nothing. It is a choice all the same, so it is saved like every other one, and one line says
          // so. Esc saves nothing and leaves nothing behind. The list of a new account takes the model also when it is in use already, and Esc
          // goes one step back there: to the ways to connect, or to the whole list where the company was picked in it.
          onKeep={(vendor, modelId) => {
            if (modelsOf !== undefined) { takeModelOf(vendor, modelId); return; }
            closeModels();
            // After a sign-out it is the choice of the key or account that is left, so it does bind.
            // A chat that could not start has kept nothing yet either.
            if (controller.awaitsModelChoice?.() === true || controller.hasStartupFailure?.() === true) { pickModelOrAskForKey(vendor, modelId); return; }
            const isSaved = saveKeptModel(controller, state.status, vendor, modelId, {
              ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
              // Omega had taken it by itself, and now the person has chosen it: it counts for their other folders too, as with a switch.
              ...(isModelTakenRef.current ? { savesFor: "person" as const, env: env ?? process.env, works: providerWorks } : {}),
            });
            if (isSaved) isModelTakenRef.current = false;
            dispatch({ type: "system", text: `${modelKeptLine(state.status, modelId)}${isSaved ? " (saved for this project)" : ""}` });
          }}
          onCancel={() => {
            const words = modelWish.current;
            closeModels();
            if (words !== undefined) { modelWordsBack.current = words; setInput(words); return; }
            if (modelsOf === undefined && cameFrom.current === "model") { backToBottomList(); return; }
            if (modelsOf === undefined) { if (state.status.keylessFallback === true) dispatch({ type: "system", text: modelKeptLine(state.status, state.status.model) }); return; }
            if (modelsOf.refused !== undefined) return; // the message box, with the message in it
            if (wayRef.current === undefined && modelListBehindRef.current) { modelListBehindRef.current = false; dispatch({ type: "showModelPicker", show: true }); return; }
            if (state.status.keylessFallback === true || state.onboarding || controller.hasStartupFailure?.() === true) setAuthOverlayOpen(true); // else the model of now goes on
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
          onText={(text, isPaste) => { setResourceManagerOpen(false); takeForMessage(text, isPaste); }}
        />
      ) : editorAsked ? (
        <EditorQuestion theme={theme} columns={cols} env={env ?? process.env} chosen={preferencesRef.current?.editor}
          onChoose={(id) => { setEditorAsked(false); takeEditor(id); }} onBack={() => setEditorAsked(false)} onText={(text, isPaste) => { takeForMessage(text, isPaste); setEditorAsked(false); }} />
      ) : oldRulesShown ? (
        <OldRulesQuestion theme={theme} columns={cols} found={oldRules} onAnswer={(follow) => { setOldRules([]); setOldRulesShown(false); if (follow) followFacts(oldRules); }} onText={(text, isPaste) => { takeForMessage(text, isPaste); setOldRulesShown(false); }} />
      ) : memoryShown !== undefined ? (
        <MemoryScreen theme={theme} columns={cols} rows={rows} rules={memoryShown.rules} facts={memoryShown.facts} unused={memoryShown.unused} files={memoryShown.files} onFile={() => { setMemoryShown(undefined); submitWizardCommand("/instructions"); }}
          onTakeAway={(rule) => {
            setMemoryShown(undefined);
            void controller.keptRules?.remove(rule.id).catch(() => false).then((gone) => dispatch({ type: "system", text: gone === true ? ruleGoneLine(rule) : `Still a rule, it could not be taken away: ${rule.words}` }));
          }}
          onForget={(fact) => { setMemoryShown(undefined); forgetWhole(fact); }}
          onFollow={(words, everyChat) => { setMemoryShown(undefined); followFacts([{ words, everyChat }]); }}
          onAll={() => { setMemoryShown(undefined); memoryAsTextRef.current = true; submitWizardCommand("/memory"); }}
          onClose={() => setMemoryShown(undefined)}
          onText={(text, isPaste) => { takeForMessage(text, isPaste); setMemoryShown(undefined); }} />
      ) : things !== undefined ? (
        <ThingsScreen key={things.title} theme={theme} columns={cols} rows={rows} things={things} onClose={() => setThings(undefined)}
          onText={(text, isPaste) => { takeForMessage(text, isPaste); setThings(undefined); }} />
      ) : forgetAsked !== undefined ? (
        <ForgetList theme={theme} columns={cols} rows={rows} asked={forgetAsked}
          onForget={(facts) => { setForgetAsked(undefined); forgetThese(forgetAsked.typed, facts.map(({ content }) => content), new Set(facts.map(({ id }) => id)), new Set(forgetAsked.facts.filter((fact) => !facts.includes(fact)).map(({ id }) => id))); }}
          onClose={() => setForgetAsked(undefined)}
          onText={(text, isPaste) => { takeForMessage(text, isPaste); setForgetAsked(undefined); }} />
      ) : permissionsOpen ? (
        <PermissionPicker theme={theme} columns={cols} rows={rows} editsAllowed={effectiveStatus.editsAllowed} current={controller.permissionModePending?.() === true ? undefined : controller.permissionMode?.()}
          onLevel={(level) => { cameFrom.current = undefined; setPermissionsOpen(false); submitWizardCommand(`/mode ${level}`); }}
          yeses={() => controller.standingYeses?.() ?? []}
          onTakeBack={(yes) => controller.takeBackYes?.(yes) ?? ""} leftAlone={controller.skillsNotUsed?.()}
          onText={(text, isPaste) => { cameFrom.current = undefined; takeForMessage(text, isPaste); setPermissionsOpen(false); }}
          onCancel={() => { setPermissionsOpen(false); backToBottomList(); }} />
      ) : effortOpen ? (
        <EffortPicker theme={theme} columns={cols} model={state.status.model === undefined ? "the model" : modelSaid(state.status.model)} levels={effortSlashArgChoices(state.status) ?? []}
          current={state.status.effortModelDecides === true ? undefined : state.status.effort}
          onLevel={(level) => { setEffortOpen(false); submitWizardCommand(`/effort ${level}`); }}
          onText={(text, isPaste) => { setEffortOpen(false); takeForMessage(text, isPaste); }}
          onCancel={() => setEffortOpen(false)} />
      ) : scrollSpeedOpen ? (
        <ScrollSpeedList theme={theme} columns={cols} set={preferencesRef.current?.scrollSpeed ?? undefined} usual={usualWheel()} canTry={chatHasMouse && !sizesOf(cols, rows).listHidesChat} room={Math.floor(rows / 3)}
          onMark={(choice) => { triedSpeedRef.current = choice; }}
          onChoose={(choice) => { closeScrollSpeed(); setScrollSpeed(choice); }}
          onText={(text, isPaste) => { closeScrollSpeed(); takeForMessage(text, isPaste); }}
          onCancel={closeScrollSpeed} />
      ) : speedOpen && state.status.speed !== undefined ? (
        <SpeedPicker theme={theme} columns={cols} speed={state.status.speed}
          onSpeed={(fast) => { setSpeedOpen(false); submitWizardCommand(`/fast ${fast ? "on" : "off"}`); }}
          onModels={() => { setSpeedOpen(false); dispatch({ type: "showModelPicker", show: true }); }}
          onText={(text, isPaste) => { setSpeedOpen(false); takeForMessage(text, isPaste); }}
          onCancel={() => setSpeedOpen(false)} />
      ) : sessionPickerOpen ? (
        <SessionPicker
          theme={theme}
          sessions={sessions}
          elsewhere={otherFolderChats} notLookedInto={notLookedInto}
          {...(workspaceRoot !== undefined ? { folder: safeTuiText(workspaceRoot.split(/[\\/]/u).filter((part) => part.length > 0).at(-1) ?? workspaceRoot) } : {})}
          running={liveActivity.tray.entries.filter(({ endedAt }) => endedAt === undefined).length}
          columns={cols}
          rows={rows}
          whyNotOpen={(chat) => controller.whyNotOtherFolderChat?.(chat)}
          onOpenElsewhere={(chat) => {
            setSessionPickerOpen(false);
            openOtherFolderChat(chat);
          }}
          {...(controller.loadSessionTranscript !== undefined
            // W2-09: Ctrl+E peek reads the session's persisted transcript through the controller.
            ? { loadPeek: (id: string) => controller.loadSessionTranscript!(id) }
            : {})}
          {...(controller.searchInChats !== undefined ? { searchInside: (words: string) => controller.searchInChats!(words) } : {})}
          onResume={(id) => {
            setSessionPickerOpen(false);
            resumeSessionInTui(id);
          }}
          {...(controller.dispatchSlash !== undefined && remoteIdentity === undefined ? { onDelete: deleteSavedChat } : {})}
          onCancel={() => setSessionPickerOpen(false)}
        />
      ) : bottomPage !== undefined && bottomPage.kind !== "find" ? (
        <BottomLists findText={`Find words in this chat${findKey ? " · Ctrl+F" : ""}`} onFind={fullscreen ? undefined : () => openTranscriptPager(undefined, true)}
          theme={theme} status={effectiveStatus} tally={tally} tray={liveActivity.tray} jobs={agentRows.below.current()} openJob={openJob} team={team} columns={cols} rows={rows - (runRowsShown ? runRows + 1 : 0) - rowsBelowBox}
          page={bottomPage} turnTo={(page) => setBottomPage(page?.kind === "files" && page.list === NO_LIST ? undefined : page)} motion={motionLevel}
          onText={captureOverlayDraft} onPaste={pasteIntoDraft}
          openWholeChat={() => { cameFrom.current = "whole"; openTranscriptPager(); }}
          openSteps={() => { cameFrom.current = "steps"; setStepsRequested({ kind: "all", asList: true }); }}
          openModels={() => { submitWizardCommand("/model"); cameFrom.current = "model"; }}
          openPermissions={() => { cameFrom.current = "level"; openPermissions(); }}
          signInAgain={signInAgain === undefined ? undefined : { name: signInAgain, run: () => openSignInAgain() }}
          signInWait={signInCard.browser === undefined ? undefined : signInWaitRows({
            openPage: () => { openPage(signInCard.browser!.page); signInCard.sayOfPage("Asked your browser to open it again."); },
            copyLink: () => signInCard.sayOfPage(copiedWords(deliverCopy(signInCard.browser!.page))),
            showLink: signInCard.showLink,
            useCode: () => { codeInstead.current = true; pendingLogin.cancel(); },
          })}
          // From the board one Esc leads to the chat: the answer may stand there by then, and the list would cover its end.
          openHelpers={() => team.openBoard()}
          // An agent in the background has its page on the board: its task, its steps, and the way to stop it.
          showWork={(id) => (team.boards.hasTask(id) ? team.openBoard() : controller.dispatchSlash?.(`/task ${id} --follow`))}
          stopWork={(id) => { void refreshProcessesAsync().then(() => cancelProcessRow(id)); }}
          letGoWork={(id) => { controller.letGoProcess?.(id); void refreshProcessesAsync(); }}
          shorten={() => submitWizardCommand("/compact")}
          unsaved={copyOfUnsavedChat(currentLiveChatSessionRef()?.recordId ?? "")}
          copyTo={(file) => submitWizardCommand(`/export ${file}`)}
          copyElsewhere={() => { composerDraft.stageCommand("/export "); dispatch({ type: "system", text: `Write the folder for the copy behind /export and press Enter, for example /export ${OTHER_DISK}` }); }}
          money={controller.money?.(silentVoice)}
          ask={(question) => { cameFrom.current = "money"; setAccessQuestion(question); }}
          files={() => chatFiles(state.messages, tally.files, tally.steps.output)}
          showLines={(file, lines, back) => setDiffShown({ diff: lines.diff, label: file.name, ofChat: lines, back })}
          fileChoices={(file) => fileChoices(file, { env: env ?? process.env, copy: deliverCopy, opensAsItIs, editor: preferencesRef.current?.editor === READ_HERE ? undefined : preferencesRef.current?.editor, inThisWindow: runTerminalEditor, askThenOpen: (one) => clicks.openLater(one), say: sayNote })}
          {...(controller.canUndoFile !== undefined ? { canUndoFile: (filePath: string) => controller.canUndoFile!(filePath) } : {})}
          {...(controller.undoFile !== undefined ? { undoFile: (filePath: string) => { if (refuseSessionMutationWhileBusy("/undo")) return; const res = controller.undoFile!(filePath, false); dispatch({ type: "system", text: res.note }); } } : {})}
          {...(controller.redoFile !== undefined ? { redoFile: (filePath: string) => { if (refuseSessionMutationWhileBusy("/redo")) return; const res = controller.redoFile!(filePath); dispatch({ type: "system", text: res.note }); } } : {})}
          noScreen={noScreen} toOpen={toOpen}
        />
      ) : processPanelOpen ? (
        <Box flexDirection="column">
          <ProcessPanel
            {...windowSize}
            theme={theme}
            processes={processes}
            {...(processResources !== undefined ? { resources: processResources } : {})}
            {...(processSelId !== undefined ? { selectedId: processSelId } : {})}
            onCancel={(id) => {
              // W2-05 — the selected row and no other (no interrupt fall-through).
              cancelProcessRow(id);
            }}
            onLetGo={(id) => { setProcessPanelOpen(false); controller.letGoProcess?.(id); void refreshProcessesAsync(); }}
            onKey={handleProcessPanelKey}
            onText={(text, isPaste) => { setProcessPanelOpen(false); takeForMessage(text, isPaste); }}
          />
        </Box>
      ) : statusLinePickerOpen ? (
        <StatusLinePicker
          theme={theme}
          {...(statusLineItems !== undefined ? { initialItems: statusLineItems } : {})}
          initialThemeColors={statusLineThemeColors}
          columns={cols}
          rows={rows}
          onCommit={(cfg) => {
            setStatusLineItems(cfg.items);
            setStatusLineThemeColors(cfg.useThemeColors);
            const saveOk = persistPreference({ statusLineItems: cfg.items, statusLineThemeColors: cfg.useThemeColors });
            setStatusLinePickerOpen(false);
            dispatch({ type: "system", text: `✓ statusline updated (${cfg.items.length} items)${savedSuffix(saveOk)}` });
          }}
          onCancel={() => setStatusLinePickerOpen(false)}
        />
      ) : activeConfigurator !== undefined && configurator?.kind === "theme" ? (
        <ThemePicker
          theme={theme}
          currentName={activeConfigurator.currentName}
          onPreview={activeConfigurator.onPreview}
          onCommit={activeConfigurator.onCommit}
          onCancel={activeConfigurator.onCancel}
          onText={(text, isPaste) => { activeConfigurator.onCancel(); takeForMessage(text, isPaste); }}
          rows={rows}
          columns={cols}
        />
      ) : activeConfigurator !== undefined ? (
        // W4-02 — the live-preview configurator (`/skin` · spinner). Arrow to preview the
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
          onText={(text, isPaste) => { activeConfigurator.onCancel(); takeForMessage(text, isPaste); }}
          maxRows={Math.max(5, rows - 10)}
          columns={cols}
        />
      ) : signInCard.view !== undefined ? (
        <SignInCard
          theme={theme}
          view={signInCard.view}
          columns={cols}
          rows={rows}
          onCopy={(text) => copiedWords(deliverCopy(text))}
          onOpenPage={openPage}
          onBack={signInCard.hideLink}
          onPaste={(text) => { if (signInCard.view?.kind === "key") signInWithGatewayKey(text, signInCard.view.goesTo); else signInCard.paste(text); }}
          onKey={signInCard.view.name === GATEWAY_NAME ? (given) => { keyInstead.current = true; pendingLogin.cancel(); askGatewayKey(given === undefined ? {} : { given }); } : undefined}
          onStop={() => { if (!pendingLogin.cancel()) { signInCard.close(); openLoginMenuUnasked(); } }}
          onText={takeForMessage}
        />
      ) : authOverlayOpen ? (
        <AuthOverlay picked={authPicked}
          theme={theme}
          columns={cols}
          terminalRows={rows}
          localServers={runningServers}
          {...(wayRef.current !== undefined ? { startAt: wayRef.current } : {})}
          {...(loginMenuUnaskedRef.current ? { openedItself: true, typedBefore: composerDraft.hasNonWhitespace() && !mayBeKey(composerDraft.read()) && !hasKeptWords(keptInBoxRef.current, composerDraft.read()), boxHolds: !composerDraft.hasNonWhitespace() ? undefined : isMessage(composerDraft.read()) ? "message" as const : "text" as const } : {})}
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
            if (accountsBehindRef.current) { accountsBehindRef.current = false; setAccountsOpen(true); return; }
            // The menu of a first start has nothing behind it but the message box.
            if (guideHidden && state.onboarding) { dispatch({ type: "onboarding", show: false }); persistOnboardingDecline(); }
          }}
          onStrayInput={addStray}
          {...(loginMenuUnaskedRef.current ? { onSend: () => {
            const text = composerDraft.read();
            const [command = "", ...rest] = text.trim().split(/\s+/u);
            if (namesCommand(command) && !rest.some((word) => mayBeKey(word))) { loginMenuUnaskedRef.current = false; setAuthOverlayOpen(false); submitRef.current(text); return true; } // a command, such as /exit
            if (!isMessage(text) || hasKeptWords(keptInBoxRef.current, text)) return false; // nobody has typed the words of the last start here
            submitRef.current(text);
            return true;
          } } : {})}
          onKeyText={(text) => { keyFieldTextRef.current += text; }}
          onAddress={(address) => { givenAddressRef.current = { address, from: "menu" }; }}
          onChoose={(method: AuthMethod) => {
            keyFieldUnaskedRef.current = loginMenuUnaskedRef.current || keyFieldTextRef.current !== ""; // a key was pasted at the list: the field takes it
            loginMenuUnaskedRef.current = false; accountsBehindRef.current = false;
            takeEarlyKey();
            if (earlyKeyRef.current !== "" && method === "apikey") {
              keyFieldTextRef.current = earlyKeyRef.current;
              keyFieldUnaskedRef.current = true; // it takes the text that came before it
            }
            earlyKeyRef.current = "";
            wayRef.current = method;
            const givenAddress = method === "own-address" ? givenAddressRef.current : undefined;
            givenAddressRef.current = undefined;
            const free = method.startsWith("free:") ? wayWithoutKey(method.slice("free:".length)) : keyPageInstead(method, env ?? process.env);
            setAuthOverlayOpen(false); setAuthPicked(undefined); if (method.startsWith("own-cli:")) { dispatch({ type: "system", text: ownCliInTerminal(method.slice("own-cli:".length)) }); return; } // the other program needs the terminal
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
                : free === undefined && oauthMethodToVendor(method) !== undefined || method === "claude-code" || method === "reuse" || reuseVendor !== undefined
                  ? "oauth-browser"
                  : "api-key";
              const mappedProvider =
                free?.vendor ?? oauthMethodToVendor(method) ??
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
            if (free !== undefined && isLocalServerVendor(free.vendor)) {
              connectLocalServer(free.vendor, (down) => { dispatch({ type: "system", text: `${down}, then choose it again.` }); setAuthOverlayOpen(true); });
              return;
            }
            if (free !== undefined) {
              setApiKeyPick({ vendor: free.vendor, source: "login", makeAt: free, ...(free.model !== undefined ? { modelId: free.model } : {}) });
              setApiKeyOverlayOpen(true);
              return;
            }
            if (method === "own-address") {
              setOwnService(givenAddress ?? "menu");
              return;
            }
            if (method.startsWith("local:")) {
              goOnWith(method.slice("local:".length));
              return;
            }
            const specificReuseVendor = reuseMethodToVendor(method);
            if (method === "reuse" || specificReuseVendor !== undefined) {
              const targetVendors = specificReuseVendor !== undefined ? [specificReuseVendor] : AUTH_MENU_REUSABLE_LOGINS.filter((vendor) => foundLoginRefusal(vendor, env) === undefined);
              void controller.loginReuse?.(targetVendors).then((r) => {
                if (r.ok) { goOnWith(r.vendor, foundLoginWords(specificReuseVendor, accountName(r.vendor ?? "")), r.models); return; }
                pickAnotherWay(signInFailureText(r.reason, "That login is no longer on this computer."));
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
                    dispatch({ type: "system", text: "Not signed in, nothing changed." });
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
            } else if (method === "gateway" || oauthMethodToVendor(method) !== undefined) {
              const vendor = oauthMethodToVendor(method);
              const name = vendor === undefined ? GATEWAY_NAME : vendor === "openai" || vendor === "anthropic" ? accountName(vendor) : CONNECT_OAUTH_PROVIDERS[vendor]?.label ?? configuredOAuthProviderLabel(vendor) ?? vendor;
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
              keyInstead.current = false;
              const isElsewhere = codeInstead.current;
              codeInstead.current = false;
              const signIn = async (hooks: TuiOAuthLoginWaitHooks): Promise<TuiOAuthLoginResult | undefined> => vendor === undefined ? await controller.gatewaySignIn?.browser(hooks) : await controller.loginOAuth?.(vendor, hooks);
              const before = pendingLogin.view === undefined ? undefined : signInRun.current;
              if (before !== undefined) { before.isReplaced = true; signInCard.close(); pendingLogin.cancel(); }
              const start = (hooks: TuiOAuthLoginWaitHooks) => before === undefined ? signIn(hooks) : before.ended.then(async () => await signIn(hooks));
              const running = start({
                card: signInCard.cardFor(name),
                isElsewhere,
                confirmTerms: (request) => new Promise<boolean>((answer) => { setTermsCard({ request, answer }); }),
                // The rows above the message box say it, but not for a sign-in that has nothing to wait for.
                onProceed: () => { queueMicrotask(() => { if (waitingId === undefined) dispatch({ type: "system", text: `Signing in to ${name}.` }); }); },
                onWaiting: (info) => {
                  waitingId = pendingLogin.begin({ ...info, label: name });
                  if (state.onboarding) {
                    setupStoodAside = true;
                    setupStandsAsideRef.current = true; // the guide keeps its step for when it comes back
                    dispatch({ type: "onboarding", show: false });
                  }
                }
              });
              const run = { isReplaced: false, name, ended: running.catch(() => undefined) };
              signInRun.current = run;
              void running.then((r) => {
                pendingLogin.end(waitingId);
                if (r === undefined || keyInstead.current || (run.isReplaced && !r.ok)) return;
                if (r.asksKey !== undefined) { askGatewayKey({ note: r.asksKey }); return; }
                signInCard.close();
                if (!r.ok && codeInstead.current) { restoreSetup(); setAuthPicked(method); setAuthOverlayOpen(true); return; }
                codeInstead.current = false;
                if (!r.ok) setAccessTried(false);
                if (r.cancelled === true) {
                  restoreSetup();
                  // Esc is one step back, to the plans. Who typed `/login cancel` is done with it.
                  if (!loginStoppedByCommandRef.current) {
                    dispatch({ type: "system", text: r.reason ?? LOGIN_STOPPED });
                    openLoginMenuUnasked();
                    return;
                  }
                  dispatch({ type: "system", text: `${r.reason ?? LOGIN_STOPPED} /login to start again.` });
                  return;
                }
                if (r.timedOut === true) {
                  restoreSetup();
                  const what = r.reason ?? "Nobody signed in in time. Nothing was changed.";
                  const isWithoutModel = state.onboarding || state.status.keylessFallback === true;
                  dispatch({ type: "system", text: isWithoutModel ? what : `${what} /login to try again.` });
                  if (isWithoutModel) openLoginMenuUnasked();
                  return;
                }
                if (r.declined === true) {
                  // Declined on the card: back to the menu with one line, inside onboarding or not.
                  dispatch({ type: "system", text: `${before === undefined ? r.reason ?? TERMS_DECLINED_LINE : `Not signed in. The sign-in to ${before.name} that waited has ended too.`} Pick another way to connect below.` });
                  openLoginMenuUnasked();
                  return;
                }
                if (r.ok) {
                  restoreSetup();
                  if (vendor === undefined) setGatewayAuth(loadGatewayAuth(env));
                  goOnWith(r.vendor, `✓ ${r.says ?? `Signed in to ${name}.`}`, r.models, r.price);
                  return;
                }
                restoreSetup();
                pickAnotherWay(signInFailureText(r.reason, "The sign-in did not complete."));
              }).catch(() => {
                signInCard.close();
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
        <OwnServiceScreen
          theme={theme}
          columns={cols}
          host={{ env: env ?? process.env, ...(workspaceRoot !== undefined ? { cwd: workspaceRoot } : {}) }}
          {...(typeof ownService === "object" && "address" in ownService ? { startAddress: ownService.address, rekeyed: ownService.rekeyed } : typeof ownService === "object" ? { saved: ownService.saved, onMessage: (text: string) => { setOwnService(undefined); setInput(text); } } : {})}
          onBack={() => {
            setOwnService(undefined);
            if (ownService === "menu" || (typeof ownService === "object" && ownService.from === "menu")) setAuthOverlayOpen(true);
            else if (typeof ownService === "object" && ownService.from === "accounts") setAccountsOpen(true);
            else if (typeof ownService === "object" && ownService.from === "models") dispatch({ type: "showModelPicker", show: true });
          }}
          onConnected={(vendor, model) => {
            setOwnService(undefined);
            controller.refreshModelOptions?.();
            if (typeof ownService === "object" && "saved" in ownService) {
              if (model !== undefined) keepModelOf(vendor, model);
              // Its list came: the chat goes on with the best of it, as it does at a start where the server answers at once.
              switchModelFromPicker(vendor, model ?? customProviderModels(vendor, env ?? process.env)[0], undefined, model !== undefined, ...(ownService.saved.refused !== undefined ? ["same-provider" as const] : []));
              return;
            }
            // The service in use, added again with another key, goes on with the model of now.
            if (!state.onboarding && isInUse(vendor)) switchModelFromPicker(vendor, state.status.model);
            else goOnWith(vendor);
          }}
        />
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
          {...(apiKeyPick?.makeAt !== undefined ? { makeAt: apiKeyPick.makeAt } : apiKeyPick?.modelId !== undefined ? { switchTo: apiKeyPick.modelId } : {})}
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
            } else if (accessQuestion !== undefined && apiKeyPick?.source === "question") {
              setApiKeyPick(undefined); // the question stands there again
            } else if (apiKeyPick !== undefined && apiKeyPick.source !== "login" && apiKeyPick.source !== "retry") {
              setApiKeyPick(undefined);
              dispatch({ type: "system", text: "no key saved — the model is unchanged." });
            } else if (accountsBehindRef.current) {
              accountsBehindRef.current = false;
              setAccountsOpen(true);
            } else {
              // One step back: to the ways to sign in, as they stood when the key field was chosen there.
              loginMenuUnaskedRef.current = menuOpenedItself;
              setAuthOverlayOpen(true);
            }
          }}
          onSubmit={(...given: Parameters<typeof saveApiKey>) => { accountsBehindRef.current = false; return saveApiKey(...given); }}
        />
      ) : mcpSecretEnvVar !== undefined ? (
        <McpSecretOverlay
          theme={theme}
          columns={cols}
          envVarName={mcpSecretEnvVar}
          purpose={chatSecretOverlay ? "chat" : "mcp"}
          {...(keyWanted.current?.help !== undefined ? { help: keyWanted.current.help } : {})}
          onCancel={() => { setMcpSecretEnvVar(undefined); setChatSecretOverlay(false); const wanted = keyWanted.current; keyWanted.current = undefined; wanted?.answer(undefined); }}
          onSubmit={(value) => {
            const name = mcpSecretEnvVar;
            const forChatShell = chatSecretOverlay;
            setMcpSecretEnvVar(undefined);
            setChatSecretOverlay(false);
            const wanted = keyWanted.current; keyWanted.current = undefined; if (wanted !== undefined) { wanted.answer(value); return; }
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
          word={pagerWord}
          raw={rawMode}
          rows={Math.max(6, rows - 7 - bottomRowCount(rows, cols, isRaw))}
          columns={cols}
          onClose={() => { setPagerSource(undefined); if (cameFrom.current === "whole") backToBottomList(); }} {...(pagerFinds ? { finds: () => findDoor.opened() } : {})}
          onToggleRaw={() => setRawSourceMode((v) => !v)}
          onEdit={editTranscriptEntry}
          onCopyQuote={(entry) => quoteReceiptLine(entry, deliverCopy(quoteAnswerText(entry.rawText)))}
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
          rows={Math.max(12, rows - 3 - bottomRowCount(rows, cols, isRaw))}
          isLow={isLowWindow(rows)}
          onClose={() => { setStepsRequested(undefined); backToBottomList(); }}
          onText={(text, isPaste) => { cameFrom.current = undefined; setStepsRequested(undefined); takeForMessage(text, isPaste); }}
          onCopy={(text) => copiedWords(deliverCopy(text))}
          {...(team.board?.exists === true ? { onTeam: () => { if (cameFrom.current !== undefined) cameFrom.current = "helpers"; setStepsRequested(undefined); team.openBoard(); } } : {})}
        />
      ) : diffShown !== undefined ? (
        <DiffView
          theme={theme}
          diff={diffShown.diff}
          label={diffShown.label}
          {...(workspaceRoot !== undefined ? { workspaceRoot } : {})}
          {...(diffShown.ofChat === undefined ? {} : { ofChat: diffShown.ofChat })}
          columns={cols}
          rows={Math.max(10, rows - 8)}
          onClose={() => { setDiffShown(undefined); if (diffShown.back !== undefined) setBottomPage(diffShown.back); }}
          onText={(text, isPaste) => { setDiffShown(undefined); takeForMessage(text, isPaste); }}
          onCopy={(text) => copiedWords(deliverCopy(text))}
          {...(workspaceRoot !== undefined ? { onOpenFile: (filePath: string) => clicks.openFile({ path: path.resolve(workspaceRoot, filePath) }) } : {})}
          {...(workspaceRoot !== undefined ? {
            onPreviewFile: (filePath: string) => {
              setDiffShown(undefined);
              const list = chatFiles(state.messages, tally.files, tally.steps.output);
              const abs = path.resolve(workspaceRoot, filePath);
              const found = list.files.find((f) => f.path === abs || f.name === filePath) ?? {
                name: filePath,
                path: abs,
                word: "changed",
                showsItself: false,
                isToEdit: true,
              };
              setBottomPage(pageFor(found, list));
            },
          } : {})}
          {...(controller.canUndoFile !== undefined ? { canUndoFile: (filePath: string) => controller.canUndoFile!(filePath) } : {})}
          {...(controller.undoFile !== undefined ? { onUndoFile: (filePath: string) => resolveSessionMutationDisposition({ busy: busyRef.current }) !== "run" ? { ok: false, note: formatSessionMutationRefusedReceipt("/undo", liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel) } : controller.undoFile!(filePath, false) } : {})}
          {...(controller.redoFile !== undefined ? { onRedoFile: (filePath: string) => resolveSessionMutationDisposition({ busy: busyRef.current }) !== "run" ? { ok: false, note: formatSessionMutationRefusedReceipt("/redo", liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel) } : controller.redoFile!(filePath) } : {})}
        />
      ) : quickHelpOpen && helpAsList ? (
        <HelpList
          theme={theme}
          commands={commandEntries}
          columns={cols}
          rows={rows}
          click={remoteIdentity === undefined ? clickWords(env ?? process.env) : undefined}
          onSelect={(command) => {
            setQuickHelpOpen(false);
            const [name] = command.split(" <");
            if (name === command) submitWizardCommand(command);
            else composerDraft.stageCommand(`${name} `);
          }}
          onClose={() => setQuickHelpOpen(false)}
          onText={(text, isPaste) => { setQuickHelpOpen(false); takeForMessage(text, isPaste); }}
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
          key={accessQuestion.title}
          theme={theme}
          choices={accessQuestion.inBox === undefined ? accessQuestion.choices : waysBelow(accessQuestion)}
          {...(accessQuestion.title === undefined ? {} : { title: accessQuestion.title })}
          waits={accessQuestion.other === undefined ? accessQuestion.waits : 0}
          happensAlone={goesOnAt !== undefined}
          onTouched={() => controller.holdLimitWait?.()}
          onChoose={(choice) => goOnAfterAccessEnded(accessQuestion, choice)}
          onStrayInput={addStray}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
          draft={composerDraft.read}
          columns={cols} rows={rows}
        />
      ) : keyQuestion.question !== undefined ? (
        <KeyQuestion
          theme={theme}
          asked={keyQuestion.question} columns={cols}
          onAnswer={keyQuestion.answer}
          onStrayInput={addStray}
          onStrayErase={() => composerDraft.edit(Array.from(composerDraft.editable()).slice(0, -1).join(""))}
        />
      ) : undoQuestion !== undefined ? (
        <UndoQuestion
          theme={theme}
          plan={undoQuestion}
          columns={cols}
          rows={rows}
          {...(() => {
            const lastUser = [...state.messages].reverse().find((m) => m.role === "user")?.text;
            return lastUser !== undefined ? { revertedPrompt: lastUser } : {};
          })()}
          onRestorePrompt={(promptText) => { composerDraft.edit(promptText); }}
          onAnswer={(answer, undoneFiles) => {
            setUndoQuestion(undefined);
            if (answer === "picked") {
              const count = undoneFiles?.length ?? 0;
              const remaining = controller.undoPlan?.()?.files?.length ?? 0;
              dispatch({
                type: "system",
                text: count > 0
                  ? `Undone: ${undoneFiles!.join(", ")}${remaining > 0 ? ` · ${remaining} ${remaining === 1 ? "file" : "files"} remaining` : ""}`
                  : UNDO_LEFT,
              });
              return;
            }
            if (answer === "leave" || answer === "message") { dispatch({ type: "system", text: answer === "leave" ? UNDO_LEFT : UNDO_LEFT_FOR_MESSAGE }); return; }
            // A scheduled message can have begun meanwhile.
            if (refuseSessionMutationWhileBusy("/undo")) { return; }
            if (answer === "keep-files") {
              dispatch({ type: "system", text: "Chat reverted; file changes kept in workspace." });
              return;
            }
            controller.undoEdits?.(answer === "anyway", undoQuestion);
          }}
          {...(controller.undoFile !== undefined ? { onUndoFile: (filePath: string, force: boolean) => resolveSessionMutationDisposition({ busy: busyRef.current }) !== "run" ? { ok: false, note: formatSessionMutationRefusedReceipt("/undo", liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel) } : controller.undoFile!(filePath, force) } : {})}
          {...(controller.redoFile !== undefined ? { onRedoFile: (filePath: string) => resolveSessionMutationDisposition({ busy: busyRef.current }) !== "run" ? { ok: false, note: formatSessionMutationRefusedReceipt("/redo", liveStreamStore.getSnapshot().statusLabel ?? state.status.statusLabel) } : controller.redoFile!(filePath) } : {})}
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
          onRestorePrompt={(promptText) => { composerDraft.edit(promptText); }}
          replaced={controller.replacedMessages?.() ?? []}
          onBringBack={(nth) => {
            setRewindPoints(undefined);
            if (refuseSessionMutationWhileBusy("/rewind")) { return; }
            void controller.bringBack?.(nth).then(({ note }) => note, () => "That message could not come back.").then((text) => dispatch({ type: "system", text }));
          }}
          onCancel={() => setRewindPoints(undefined)}
          onText={(text, isPaste) => { setRewindPoints(undefined); takeForMessage(text, isPaste); }}
        />
      ) : asksToDelete ? (
        <YesNoQuestion
          theme={theme}
          title="Delete this chat?"
          question="All its messages go, in every window, and what memory kept of them. A goal and side notes that you set go too. What you asked Omega to remember stays, and so do files. This cannot be taken back."
          yes="delete the chat"
          no="keep it"
          columns={cols}
          onStrayInput={captureOverlayDraft}
          draft={composerDraft.read}
          onAnswer={(yes) => {
            setAsksToDelete(false);
            if (yes) { submitWizardCommand("/delete confirm"); }
            else { dispatch({ type: "system", text: "Nothing was deleted." }); }
          }}
        />
      ) : pendingLogoutConfirm !== undefined ? (
        <YesNoQuestion
          theme={theme}
          title={isOnlyKeys(pendingLogoutConfirm.summaryLabels) ? "Remove the key?" : "Sign out?"}
          question={`Omega deletes from this computer: ${pendingLogoutConfirm.summaryLabels.join(" and ")}. ${isOnlyKeys(pendingLogoutConfirm.summaryLabels) ? "/login takes a new one." : "/login signs in again."}${withKeyHome("deletes", pendingLogoutConfirm.homes)}`}
          yes={isOnlyKeys(pendingLogoutConfirm.summaryLabels) ? "remove it" : "sign out"}
          no={isOnlyKeys(pendingLogoutConfirm.summaryLabels) ? "keep it" : "stay signed in"}
          columns={cols}
          onStrayInput={captureOverlayDraft}
          draft={composerDraft.read}
          onAnswer={(yes) => {
            setPendingLogoutConfirm(undefined);
            if (yes) { executeLogoutPlan(pendingLogoutConfirm); }
            else { dispatch({ type: "system", text: isOnlyKeys(pendingLogoutConfirm.summaryLabels) ? "The key stays. Nothing was changed." : "Still signed in. Nothing was changed." }); }
          }}
        />
      ) : sideIsBeside ? (
        <RestingBox theme={theme} columns={cols} rows={rows} height={boxRows} words={composerDraft.read()} kept={boxNow} note={ctrlCExitHint ? "Ctrl+C again leaves" : undefined} />
      ) : sideIsAsked ? sidePanel : (
        <>
          {otherShown === undefined ? null : <StartGap theme={theme} columns={cols} lastChat={otherWindowRow(otherShown)} />}
          {leftShown === undefined ? null : <StartGap theme={theme} columns={cols} lastChat={lastChatRow(leftShown.chat, pageColumns(insideMargins(cols)), true)} />}
          {cardIsAbove && hasRowAbove ? (lastChatsCard === undefined ? <CardGap /> : <Box marginTop={1} flexShrink={0}>{lastChatsCard}</Box>)
            : nobodySpoke && hasRowAbove && !cardIsBeside && !isStartPage ? <StartGap theme={theme} columns={cols} mayHaveLastChat={looksForLastChat && !hasSpokenRef.current} lastChat={lastChat === undefined || hasSpokenRef.current ? undefined : lastChatRow(lastChat, pageColumns(insideMargins(cols)))} /> : null}
          {pendingLogin.view === undefined || (pendingLogin.view.flow !== "browser" && signInCard.nextTryAt === undefined) ? null : <Box paddingX={marginOf(cols)} marginTop={1}><SignInWait theme={theme} view={pendingLogin.view} isOpened={signInCard.browser?.isOpened} nextTryAt={signInCard.nextTryAt} note={signInCard.browser?.note} escStops={!vimEnabled} columns={cols} motion={motionLevel} /></Box>}
          {queuedItems.length > 0 ? (
            <QueuedMessages
              theme={theme}
              queued={waitingLines.map(({ line, isHeld }, index) => ({ id: queuedItems[index]?.id ?? index, text: line, isHeld })) /* a paste is one word here too, never its text */}
              columns={cols}
              canSteerNow={steerController !== undefined && (steerController.canSteerNow?.() ?? true)}
            />
          ) : null}
          {effectiveStatus.activeGoal !== undefined ? (
            <ActiveGoalBanner theme={theme} goal={effectiveStatus.activeGoal} columns={cols} motion={motionLevel} />
          ) : null}
          <Box ref={boxInChat} flexDirection="column" flexShrink={0}>{fullscreen && !isRead ? <JumpToBottom theme={theme} isUp={!fsTranscript.atEnd()} hasNewBelow={fsTranscript.hasNewBelow} columns={cols} onScrollToBottom={jumpToBottom} pillRef={jumpPill} viewportRef={fsTranscript.viewportRef} contentRef={fsTranscript.contentRef} /> : null}<RowsForStar.Provider value={isStartPage ? rowsForStar(rows) : 0}><Composer
          mentionFrecencyScore={stableMentionScore}
          key={slashQuestion?.id ?? "composer"}
          theme={theme}
          answeringQuestion={slashQuestion !== undefined}
          draftStore={composerDraft}
          uncontrolledDraft={slashQuestion === undefined}
          value={slashAnswer?.draft ?? ""}
          onChange={stableComposerChange}
          onSubmit={slashQuestion === undefined ? stableComposerSubmit : stableQuestionSubmit} holdsEnter={holdsEnter}
          onHistorySearchActive={stableHistorySearchActive}
          onEndOfInput={stableEndOfInput}
          onMenuActiveChange={stableMenuActive}
          motion={motionLevel}
          onEscapeConsumed={stableEscapeConsumed} {...(remoteIdentity === undefined ? { onBelow: accessQuestion?.inBox !== undefined && !accessTried ? () => setWaysShown(true) : openBelowBox } : {})} {...(lastChats.marked === undefined && agentRows.marked === undefined && !workIsMarked ? {} : { isAside: true })} isForRows={agentRows.ownsKey} {...(stopWords === undefined ? {} : { isAsked: true })}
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
            ...(messageDraft !== undefined ? { messageDraft } : {}),
            ...(messageDraft !== undefined && refusedMessage.shows(messageDraft)
              ? { messageDraftNote: controller.modelRuleRefusal?.() === undefined ? `${accessQuestion?.tries === undefined ? "" : `tried ${accessQuestion.tries} times · `}${accessQuestion?.inBox === GO_ON ? GO_ON_NOTE : KEPT_MESSAGE_NOTE}` : REFUSED_MESSAGE_NOTE, onMessageDraftReplaced: refusedMessage.setAside, onMessageDraftEdited: () => { typingReplaces.current = false; refusedMessage.sent(); setMessageDraft(undefined); } }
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
          clickRef={boxClickRef}
          mouseRef={boxMouseRef}
          copySelectedRef={boxCopySelectedRef}
          onCopySelection={stableComposerCopy}
          busy={composerBusy}
          columns={cols} rows={rows}
          kept={keptMessages(waitingLines, rows)}
          note={slashQuestion === undefined ? noteWithRows({ says: stopWords === undefined ? agentRows.says : undefined, saysOfMarked: agentRows.saysOfMarked }, boxNote({ waiting: waitingLines, rows, isBusy: composerBusy, waitsForCommand: liveActivity.tray.entries.some((entry) => entry.holdsChat === true), takesWordsNow: steerController !== undefined && (steerController.canSteerNow?.() ?? true) })) : undefined}
          said={ctrlCExitHint ? "Ctrl+C again leaves" : (composerDraft.hasNonWhitespace() ? stopWords : undefined) ?? escAgain.said ?? changeLast.said ?? (pasteIsSlow ? "Your paste is still coming in · Esc takes what is there" : enterAgain.said === undefined ? undefined : NOT_SENT[enterAgain.said]) ?? boxSaying.said}
          isSaidStrongly={ctrlCExitHint || stopWords !== undefined || (escAgain.said === undefined && enterAgain.said !== undefined)}
          placeholder={
            // OMEGA-QA-011 — an open question owns the composer. Saying "working… Esc to interrupt"
            // while the command is waiting on the user is the exact inversion of what is happening.
            slashQuestion !== undefined
              ? "Your answer"
              : agentRows.saysOfMarked !== undefined ? agentRows.saysOfMarked
              : stopWords !== undefined ? stopWords /* here, so that the box stays as high as it is */
              : registryAsks !== undefined ? registryAsks
              : composerBusy
              ? nobodySpoke && state.status.statusLabel === "starting" ? emptyBox /* as on the first screen */ : WRITE_WHILE_IT_WORKS
              : addressee !== undefined
                ? `A message to ${addressee} (/talk all: to Omega again)`
                : state.status.keylessFallback === true || startWaitsForService
                  ? pendingLogin.view !== undefined ? "Write here, it goes out once you are signed in" : isConnecting ? WRITE_WHILE_IT_WORKS : waitsForModel() || unlistedNow !== undefined ? "First choose a model: /model" : "First connect a model: /login"
                  : emptyBox
          }
          /></RowsForStar.Provider></Box>
          {agentRowsHere}
          {/* W2-04 — the receipt-fed plan checklist, anchored under the prompt: statuses flip only
              on task-tree execution events (live) or persisted receipts (resume), never on prose. */}
          {liveTodo !== undefined && !runRowsShown && !rowsStand ? <TodoPanel theme={theme} model={liveTodo} /> : null}
        </>
      )}

      {/* TUI-B08 (X16) — an overlay replaces the composer, and text typed while it is up goes to the draft (each
          overlay's onStrayInput). It used to be kept but invisible; the draft now shows under the overlay, as the
          composer line it will be when the overlay closes. */}
      {overlayActive ? agentRowsHere : null}
      {waitsBelowCard ? <Box {...wordMargins(cols)}><Text color={theme.muted} wrap="truncate-end">{waitingBelowCard(waiting, insideMargins(cols))}</Text></Box> : null}
      {pageInPlace || !isCovered && overlayActive ? null : overlayActive ? (isFolderAsked ? null /* the question shows the words itself */ : <Box {...wordMargins(cols)}><OverlayStrayDraft theme={theme} draftStore={composerDraft} /></Box>) : enterAgain.said ? <EnterAgainEnds enterAgain={enterAgain} draftStore={composerDraft} /> : null}
      {!isCovered || pageInPlace ? null /* the last row of the box says it */ : ctrlCExitHint && !isFolderAsked /* that question says it itself */ ? (
        <Box {...wordMargins(cols)}><Text color={theme.warn} wrap="truncate-end">{"Ctrl+C again leaves"}</Text></Box>
      ) : pasteIsSlow ? (
        <Box {...wordMargins(cols)}><Text color={theme.muted} wrap="truncate-end">{"Your paste is still coming in · Esc takes what is there"}</Text></Box>
      ) : findWaits && coversChat ? (
        <Box {...wordMargins(cols)}><Text color={theme.muted} wrap="truncate-end">{"Ctrl+F finds words in the chat once this is answered or closed"}</Text></Box>
      ) : null}
      {/* The rows at the bottom of the screen say what runs, in one place; /verbose keeps the rows about it. */}
      {/* W2-08 — HUD chip: shown ONLY while the schedule daemon's heartbeat file is fresh. */}
      {scheduleDaemonArmed && verbose ? (
        <Text color={theme.muted} wrap="truncate-end">{"◇ daemon armed — schedules fire without this terminal"}</Text>
      ) : null}
      {/* A browser or device sign-in that is still waiting: what, for how long, and how to stop it. */}
      {pendingLogin.view !== undefined && pendingLogin.view.flow !== "browser" && verbose ? (
        <PendingLoginLine theme={theme} view={pendingLogin.view} escCancels={!vimEnabled} motion={motionLevel} />
      ) : null}
      {/* The idle tip: above the status bar (the frame's last row), hidden while the draft holds text. */}
      <TipsBar
        theme={theme}
        visible={tipsEnabled && !runRowsShown && !rowsStand && !isCovered && rows > 12}
        draftStore={composerDraft} turnCount={state.turnsSettled}
        motion={motionLevel} columns={cols}
      />
      {/* Nothing runs before the question about the folder is answered, so nothing stands below it. */}
      {trustCeremonyOpen && trustCommand === undefined ? null : <BottomRows
        // While the recent chats stand on the start, Down goes to them first, and they say so.
        draftStore={composerDraft} offersList={hasList && !rowsStand && !agentRows.sideOwnsRows && listOpened < LIST_KNOWN_AFTER && !(mayShowCard && chatsLeft !== "none")}
        // Only where it is the first line of the list: what runs stands above it.
        opens={hasList && noScreen === undefined && signInAgain === undefined && !rowsStand && !agentRows.sideOwnsRows && !liveActivity.tray.entries.some(({ status }) => status === "running") && !team.boards.boards.some(({ exists, endedAt }) => exists && endedAt === undefined) ? nameToOpen : undefined}
        theme={theme}
        status={remoteIdentity === undefined ? effectiveStatus : withoutLocalWorkspace(effectiveStatus)} details={isRaw}
        columns={cols} rows={rows}
        {...bottom}
        {...(pendingLogin.view !== undefined ? { signIn: signInCard.nextTryAt !== undefined ? () => "waits for the network" : signInWords(pendingLogin.view, !vimEnabled) } : {})}
        goesOnAt={goesOnAt}
        frames={spinnerFrames}
        motion={motionLevel}
        // While it is paused or stopped the running rows say so: "done" below them would contradict.
        {...(!fullscreen && liveActivity.settle !== undefined && !(runRowsSayIt && !state.status.busy) ? { settle: liveActivity.settle } : {})}
        society={societyMode || societyAuto}
        {...(sessionCostBudgetUsd !== undefined ? { costBudgetUsd: sessionCostBudgetUsd } : {})}
        {...(statusLineItems !== undefined ? { statusLineItems } : {})}
        statusLineThemeColors={statusLineThemeColors}
        {...(side.badge !== undefined ? { btwUnreadBadge: side.badge } : {})}
        {...(state.societyTree !== undefined && state.societyTree.totalAgents > 0
          ? { societyCounts: { agents: state.societyTree.totalAgents, tools: state.societyTree.totalTools } }
          : {})}
      />}
      </Box>{/* end of the chrome group below the live block */}
      {sideColumns === 0 ? null : <Box position="absolute" marginLeft={cols} flexShrink={0}>{sidePanel}</Box>}
      </Box>
      </ChatPictures.Provider></KeepsPaste.Provider>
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

import { checkManagedProviderSwitchPolicy } from "../../auth/switch-policy.js"; import { beginsWithFile, beginsWithTopFile, opensNoTurn } from "../begins-with-file.js";
// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { useFolderBrings, useTrustReach } from "./use-directory-trust-inventory.js"; import { allowFolder, LEAVE_OUT, leftOutQuestion, refuseFolder, reviewFolder, TAKEN_OVER, type LeftOutQuestion } from "../folder-review.js"; import { forgetFolderThings } from "../folder-things.js"; import { forgetLeftOpen, noteLeftOpen } from "../left-open-folder.js"; import type { FolderBegun } from "./folder-question-words.js"; import { overlayBackendUnavailable, nameUnlistedModels } from "../../connect/model-registry-providers.js"; import { sessionProvidersNote, startAfterTrustAnswer } from "./trust-restart.js"; import { confirmProjectProviders, forgetProjectProviders, forgottenProvidersNote, unconfirmedProvidersNotice } from "../../connect/project-provider-boundary.js"; import { askUnlistedService, ownAddress, unlistedService, type UnlistedService } from "../unlisted-service.js"; import { customProviderModels } from "../custom-providers/options.js"; import { canChat } from "./model-order.js";
import { useFirstRunLoginMenu, usePendingLogin } from "./use-pending-login.js";
import { useSignInCard } from "./use-sign-in-card.js";
// The rows of the agents below the message box.
import { FROM_COLUMNS, FROM_ROWS, pageHasRightSide } from "./page.js"; import { jobAt, type JobPage } from "./agent-groups.js"; import { useAgentRows } from "./use-agent-rows.js"; import { AgentRows } from "./components/AgentRows.js"; import { RestingBox, RESTING_ROWS } from "./components/RestingBox.js"; import { stopRow } from "./team-now.js"; import type { BottomSources } from "./use-bottom-running.js";
import { keyPageInstead } from "./key-page-instead.js";
import { GATEWAY_NAME } from "./gateway-sign-in.js";
import { defaultOpenBrowser } from "../../open-browser.js";
import { dotenvKeyLine } from "./first-run-login.js";
import { NO_PENDING_LOGIN_LINE, isLoginCancelRequest } from "./pending-login.js";
import { wordToCopy } from "../../copy-line.js"; import { isServiceAddress, ONLY_THE_ADDRESS, shownCommand } from "../../connect/service-address.js"; import { addedAddress, forgetAdded, type GivenAddress, isKeylessServer, removeKeyless, testAdded } from "./added-servers.js"; import { PendingLoginLine } from "./components/PendingLoginLine.js"; import { type AccountStep, connectedAccounts, hasAccounts, isOnlyKeys, namesOfSaved, signInName, withSavedSignIns } from "./account-rows.js"; import { SignInWait } from "./components/SignInWait.js"; import { signInWaitRows } from "./sign-in-wait-rows.js"; import { LOGIN_STOPPED } from "./pending-login.js"; import { foundLoginWords } from "./connect-rows.js"; import { accountName } from "../ended-access.js";
// Imported last for the same reason: the live activity line, its settled summary and the background tray.
import { wantsAnotherModel } from "./model-wish.js"; import { bottomRowCount, levelChanged, levelWords, LIST_KNOWN_AFTER, TWO_ROWS_FROM } from "./bottom-rows.js"; import { signInWords } from "./use-bottom-running.js"; import { useEscAgain } from "./esc-again.js"; import { useBoxSaying } from "./box-saying.js"; import { useChangeLast } from "./change-last.js"; import { ranSinceMessage } from "./up-lines.js"; import { BottomLists, useBottomList } from "./use-bottom-list.js";
import { useLiveActivity } from "./use-live-activity.js";
import { useChatOnlyNote } from "./use-chat-only-note.js"; import { FindDoor, WORD_IS_OVER_MS, type FindAnswer } from "./find-door.js"; import { firstModelWords } from "../newest-model-of-key.js"; import { NO_SIGN_IN_SAVED } from "../plain-answers.js"; import { cardFitsBelow, hasRoomBelow, hasStartPage, ROWS_OF_A_MENU, rowsAboveStart, starSize, startLook, startMoves, type StartShow, RowsForStar, rowsForStar } from "./start-picture.js"; import { forgetStar, starIsStill } from "./components/StartStar.js"; import { COPY_CODE, CopiesOnClick } from "./components/surface/AnswerParts.js"; import { tuiColourDepth } from "./theme.js"; import { LastChats } from "./components/LastChats.js"; import { cardPlace, CHATS_IN_CARD, mayHaveChats, type ChatsInCard } from "./last-chats-card.js"; import { useLastChatsKeys, type LastChatsKeys } from "./use-last-chats.js"; import { chatsForCard, chatsOpenNow, LAST_CHAT_WAIT_MS, lastChatRow, LAST_CHAT_READABLE_MS, lastChatOf, lastSpoken, leftInTheMiddle, SAME_ENTER_MS, type LastChat } from "./last-chat.js"; import { drawnOnOwnScreen, drawsNothing, safetyAtStart } from "./plain-screen.js"; import { CHAT_TELEMETRY_NOTICE, maybeConsumeFirstRunTelemetryNotice, telemetryNoticeIsDue } from "../../telemetry/config.js"; import { chatAtWorkElsewhere, isOpenElsewhere } from "../live-sessions.js"; import { otherWindowRow, useOtherWindow, type OtherWindow } from "./use-other-window.js"; import { fromTheStart } from "./fullscreen-scroll.js"; import { insideMargins, isLowWindow, marginOf, pageColumns, wordMargins, sizesOf } from "./page.js";
import { inPieces } from "./long-run.js";
import { createTrustEnterHold } from "./trust-enter-hold.js";
import { withEarlyEnter } from "./folder-question-start.js";
import { estimateMessageLines } from "./fullscreen-scroll.js";
import { modelRowsForVendor } from "./model-catalog.js";

const NO_MESSAGES: readonly TuiMessage[] = [];
const NO_NEWS: readonly string[] = [];
/** `omega --model anthropic/claude-opus-5-6` is the model that the list has as `claude-opus-5-6`: one line there. A service whose own ids begin with its name keeps them. */
function withoutOwnCompany(model: string, option: TuiModelOption | undefined, env: NodeJS.ProcessEnv | undefined): string {
  if (option === undefined || !model.startsWith(`${option.vendor}/`)) return model;
  const ids = modelRowsForVendor(option.vendor, option.defaultModel, undefined, undefined, option.authMode, env, true).map(({ id }) => id);
  const bare = model.slice(option.vendor.length + 1);
  return !ids.includes(model) && ids.includes(bare) ? bare : model;
}
/** Behind a file that was clicked stands no list. */
const NO_LIST: FilesOfChat = { files: [], isCut: false };
/** The drawing of the chat with this key writes only its end. `from`: the first message of it, 0 for all of them; known with the first picture. */
interface RedrawnEnd {
  readonly key: number;
  /** The widest window that its rows were printed in: there they were the fewest. */
  readonly columns: number;
  from?: number;
  /** The same list for the same messages, so that the chat is not drawn again for it. */
  last?: { readonly of: readonly TuiMessage[]; readonly end: readonly TuiMessage[] };
}
/** Stands in the place of the messages that are not written once more. */
const REST_IS_ABOVE: TuiMessage = { id: "sys-chat-goes-on-above", role: "system", text: "The rest of this chat stands further up. Ctrl+T shows the whole chat." };
/** So many rows a message had at the least: a link, a table and marks of Markdown are shorter on the screen than as they are written. */
function fewestRows(message: TuiMessage, columns: number): number {
  if (message.role === "tool") return 1;
  const written = estimateMessageLines({ ...message, text: message.text.trim() }, columns) - 2; // without a name and an empty row
  return Math.max(1, /[[\]`|*_#<>]|\n\s*\n/u.test(message.text) ? Math.floor(written / 2) : written);
}
/**
 * The last messages of the chat, behind the line that says where the rest is. Undefined: all of them. They are at least all that stood in the
 * window, which was cleared: one that is above it as well stands in the terminal twice, and none is lost.
 */
function endOfChat(redrawn: RedrawnEnd, messages: readonly TuiMessage[], isDrawn: (message: TuiMessage) => boolean, windowRows: number): readonly TuiMessage[] | undefined {
  if (redrawn.from === undefined) {
    let from = messages.length;
    for (let used = 0; from > 0 && used < windowRows; ) {
      from -= 1;
      if (isDrawn(messages[from]!)) used += fewestRows(messages[from]!, redrawn.columns);
    }
    // What stands before the first drawn message is not seen: then nothing is left out.
    redrawn.from = messages.slice(0, from).some(isDrawn) ? from : 0;
  }
  if (redrawn.from === 0) return undefined;
  if (redrawn.last?.of !== messages) redrawn.last = { of: messages, end: [REST_IS_ABOVE, ...messages.slice(redrawn.from)] };
  return redrawn.last.end;
}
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
function runModelListRefresh(dispatch: (event: TuiEvent) => void, afterRefresh?: () => void, env?: NodeJS.ProcessEnv): Promise<string> {
  dispatch({ type: "system", text: "refreshing the model list…" });
  return loadModelListRefresh()
    .then(async (m) => {
      const result = await m.refreshModelList({ trigger: "manual", env: env ?? process.env });
      return { text: m.formatModelListRefresh(result), reachedNetwork: result.status === "refreshed" || result.status === "failed" };
    })
    .catch(() => ({ text: "model list refresh failed: kept the previous list.", reachedNetwork: false }))
    .then(async ({ text, reachedNetwork }) => {
      dispatch({ type: "system", text });
      if (reachedNetwork) afterRefresh?.();
      return text;
    });
}

// Imported last (imports are hoisted) so the line numbers above stay put for the docs that cite them.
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
import { answerCheckWait, followAnswerChecks } from "../answer-check-wait.js"; import { modelSigns, unansweredRequest } from "../held-request.js"; import { ownWait } from "../own-wait.js";
import { UNDO_LEFT, UNDO_LEFT_FOR_MESSAGE, type UndoPlan } from "../undo-plan.js";
import { EnterAgainEnds, NOT_SENT, useEnterAgain } from "./components/enter-again.js"; import { keyRuns } from "./held-key.js"; import { clearedJustNow, hasKeptWords, isTooEarly, keptInBox, takeUnsentWords, wasCleared, wordsAreIn, type KeptInBox, type UnsentWords } from "./unsent-words.js";
import { vendorToOAuthMethod } from "./auth-menu-offers.js";
import type { AccessChoice } from "../ended-access.js";
import type { TuiAccessQuestion, TuiOAuthLoginResult, TuiOAuthLoginWaitHooks } from "./types.js";
import type { ConnectVendor } from "../../connect/store.js";
import { maskSecretShapes } from "../../environment-variable-name.js";

/** Whether any part of an unsent text looks like a key: one of a known form, a long random one, or one of this environment. */
function mayHoldKey({ text, held = "", pastes }: ComposerDraft): boolean {
  return [text, held, ...pastes.map(({ payload }) => payload)].some((part) => maskSecretShapes(part) !== part);
}

// Imported last as well: the running rows, the closing rows and the list of steps.
import { accessProfileIsOn } from "./access-profile.js";
import { describeLiveActivity } from "./live-activity.js"; import { createToolHearing } from "./live-activity-tracker.js";
import { createRunTally, type RunTally, type RunTallyOptions } from "./run-status.js";
import { isPendingToolState } from "./tool-result-status.js";
import { RunStatus } from "./components/RunStatus.js";
import { VIM_KEYS } from "./vim-mode.js";
import type { StepsRequest } from "./components/StepsView.js";
const stepsViewScreen = laterScreen(() => import("./components/StepsView.js").then((m) => m.StepsView)), StepsView = stepsViewScreen.Screen;
function stepsRequest(args: string): StepsRequest {
  const text = args.trim();
  if (text === "") return { kind: "all" };
  if (/^failed$/iu.test(text)) return { kind: "failed" };
  const n = /^#?(\d[\d,]*)$/u.exec(text)?.[1];
  return n === undefined ? { kind: "words", words: text } : { kind: "step", n: Number(n.replaceAll(",", "")) };
}
import { useOverTheChat } from "./use-over-the-chat.js"; import { questionAbove, useQuestionUnderList } from "./use-question-under-list.js"; import { oneLine } from "./step-words.js"; import { YouRow } from "./components/surface/YouBlock.js";
import { QueuedMessages } from "./components/QueuedMessages.js";
import { isBaseLayoutCmdC } from "./clipboard.js";
import { isBusySafeSlashCommand } from "./busy-input-policy.js";
import { createSessionDraftStash } from "./composer-draft-store.js";
import { createMentionFrecencyStore } from "./mention-frecency.js";
import { extractDirectMentions } from "../input-completion.js";
import { sideQuestionIn } from "./slash-asks.js"; import { sideThreadDock, useSideThread } from "./use-side-thread.js";
import { reprobeTerminalBackgroundOnFocus } from "./terminal-background.js";
import type { StatusLineItemId } from "./preferences.js";
import { pageFor } from "./look/look-page.js";
import { ChatPictures } from "./components/Picture.js";
import { useChatPictures } from "./inline-media.js";
import { changesInWords, fitsWindow } from "./diff-rows.js";
import { changesTheState, createStatusFrames, STATUS_FRAME_MS, VERBOSE_STATUS_FRAME_MS } from "./status-frames.js";
import { savedLine } from "./left-out-of-memory.js"; import { shortOnScreen } from "./resumed-transcript.js"; import { isClosingRow, textInRow } from "./terminal-row.js"; import { workBeforeAnswer } from "./work-before-answer.js"; import { pageOfAgent, agentsInPicture, teamBetween } from "./work-flow.js"; import { isCardAddress, isWorkAddress, nextMarked, pageIn, rowAround, workAddress, WorkFlow, WorkFlowState, workKey, type WorkFlowSource } from "./work-flow-state.js";
import { clickWords, copiedWords, ownMarkingWord, stepsClosedNotice, waitingBelowCard, type WaitingMessage } from "./run-words.js"; import { boxNote, keptMessages, noteWithRows } from "./box-words.js";
import type { TuiMessage } from "./types.js";

import { resolveSkillsStorePath } from "../skills-registry.js";
import { useCommandsLook } from "./places-look.js";
import { savedChatLine } from "../chat-to-copy.js";
// The team board, last for the same reason.
import { TeamBoard, TeamChatLine } from "./components/TeamBoard.js";
import { teamLogPlaceOf, teamRequest, useCardAfterBoard, useQuietEsc, useTeamBoard, useTeamCards, whoAsks, type TeamBoardSeams } from "./use-team-board.js";
import { useChatScreen, useOwnScreen } from "./use-own-screen.js";
// The question before a key in a message is sent, last for the same reason.
import { isAskedAbout } from "../key-question.js";
import { KeyQuestion } from "./components/KeyQuestion.js";
import { useKeyQuestion } from "./use-key-question.js";
// Where a page without a field puts a paste, last for the same reason.
import { KeepsPaste } from "./picker-input.js"; import { ownLevelStays } from "../folder-level.js";
import { inputTurn } from "./load-app.js"; import { loopTurn } from "../../loop-turn.js"; import { clickedSteps, createStepsInChat, newestSteps, runAt, toggled, type OpenSteps } from "./open-steps.js";
import { API_KEY_OVERLAY_VENDORS } from "./components/ApiKeyOverlay.js";
import { modelsOfOwnServer } from "../own-server-model.js";
import { asksOwnServer } from "../config.js";
import { isLocalServerVendor, probeLocalServer, type LocalServerVendor } from "../../connect/local-server-probe.js";
import { localServerDown, localServerEmpty } from "../local-server-start-line.js";
import { wayWithoutKey } from "../ways-without-key.js";
import { enterScreen, groundBackAfterCrash, leaveScreen } from "./own-ground.js";
import { useOwnGround } from "./use-own-ground.js";
import { GO_ON } from "../trouble.js";
import { omegaDebugEnabled } from "../debug-receipt-lines.js"; import { whereRowGoes } from "./run-rows.js";
import { neededAtStart } from "./plain-screen.js";
import { SWARM_COMMAND, tuiSwarmLiveOf } from "../swarm-live-screen.js";
import { ownCliInTerminal } from "../../connect/own-cli.js";
