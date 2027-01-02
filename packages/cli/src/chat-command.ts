import { HEADLESS_ENGINEERING_GUIDANCE } from "@omega/core/prompt-discipline";
import { cliVersion } from "./cli-version.js";
import { haveOwnTemporaryFolder } from "./chat/refused-anyway.js";
import { AsyncScope } from "./async-scope.js";
import { keepProgramWarnings, makeRoomForExitListeners } from "./exit-listeners.js";
import path from "node:path";
import { commandOwnsProcess } from "./bin-process.js";
import {
  recordEgressHostSource,
  snapshotEgressHostEntries,
  type EgressHostSource
} from "./chat/status-formatters.js";
import { canFoldDefaultHistory, canRetryAutoCompactHistory } from "./chat/compact-surface.js"; import { debugReceiptLinesEnabled, onlyATestFailed, verifyTreeReceiptLineForChat, withDebugReceiptFilter } from "./chat/debug-receipt-lines.js"; import { failedTestOfTurn } from "./chat/tui/turn-progress-guard.js";
import { ensureChatPlanContext, saveChatPlanProposal } from "./chat/plan-file.js";
import {
  autoCompactOptInFilePath, autoCompactSavedOptIn, autoCompactionThresholdsFor, chatAutoCompactEnabled, compactionKeepRecentTurnsFor, createAutoCompactionMonitor, formatAutoCompactAutoRunIntro,
  formatAutoCompactConsentPrompt, formatAutoCompactFailedNote, formatAutoCompactForecastIntro, formatAutoCompactForecastLine
} from "./chat/auto-compaction.js";
import { contextWindowForModel } from "./chat/tui/context-ledger.js"; import { overlaySessionVendor } from "./connect/model-registry-overlay.js"; import { askWhereItRuns } from "./chat/free-call.js";
import { addedEndpointOf } from "./connect/added-endpoint.js";
import { withKnownCredentialMemoryWrites } from "./chat/known-credential-memory.js";
import { sleepOrStop, TurnPlace, askBeforeRepeat, CLAIMS_NOT_KEPT, durableTurnRunId, outcomeUnknownLine, repeatNeedsApproval, ToolClaims, localOnlyProviderRefusal, localOnlyRefusesOption, remoteChatRouteBlockReason, sendsNothingWhenRefused } from "./chat/durable-turn.js"; import { runWorkspaceLifecycleHooks } from "./chat/lifecycle-hooks.js"; import { createFolderWarner, leftOutNotice } from "./chat/folder-review.js"; import { chatNobodyCanAnswer, chatReducedRunStopOption, dispatchHoldingReducedRunStop, reducedDirectoryRunStop, refusedToolNames, renderReducedRunStop, reportReducedRunRefusals, takeReducedRunRefusals } from "./chat/reduced-run-stop.js";
import { drainDueScheduledTaskStore, ScheduledRuns, scheduledLineRefusal, scheduledPromptRefusal, scheduledWorkflowLine, waitingWorkflowNotice, waitsForItsWorkflow, type ScheduledTask } from "./chat/scheduler.js";
import { resolvesToSavedWorkflow } from "./chat/saved-workflow-lane.js";
import { workspaceOmegaStoresTrusted, workspaceOmegaWithheldNotice, workspaceScheduledTaskStore } from "./chat/scheduler-store.js";
import { createScheduleSurfaceBeaconWriter } from "./schedule-daemon.js"; import { upgradeChatMemoryFile } from "./user-data-migration.js"; import { answeredMemoryProblem, sayMemoryUnusable } from "./chat/memory-command-problem.js"; import { answeredScheduleProblem, saySchedulesNotSaved } from "./chat/schedule-surface.js";
import {
  estimateContextTokens,
  estimatePromptOverheadTokens,
  extractPlaybookFromRecord,
  formatUserMessageSanitizationNotice,
  sanitizeUserMessageText,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  teeWithDefaultTraceEgress,
  type AgentSpec,
  type ContentPart,
  type JsonObject,
  type MemoryStore,
  type ModelProvider,
  type RunInput,
  type RunOutput,
  type ToolResult,
  type TraceEvent
} from "@omega/core";
import { ChatSentinel } from "./chat-sentinel.js";
import { armSteer, endsWithInterruptedTurn, foldSteeringInput, steerableInterruptNotice, turnToGoOn, type ArmedSteer } from "./chat-steering.js";
import {
  classifyCognition,
  renderCognitionHeader,
  type CognitionClassification
} from "./chat-cognition-header.js";
import {
  chatSessionSummaries,
  peekChatSessions,
  persistPinnedContexts as persistSessionPinnedContexts,
  persistTaskTreeReceipts,
  persistTranscript,
  persistWorkflowReceipt,
  resolveSessionStorePath,
  restorePinnedContexts,
  restoreRealtimeAttachment,
  restoreTaskTreeReceipts,
  restoreWorkflowReceipt,
  listChatSessionSummaries,
} from "./chat/session-controls.js";
import {
  formatContinueResolutionFailure,
  liveChatSessionRef,
  resolveLiveChatSessionRecordId,
  parseChatContinueFlag,
  resolveContinueTarget
} from "./chat/session-switch.js";
import {
  applyLaunchBrowserAutonomy, applyOperatorControlFrame,
  chatRichEnabled,
  createChatOperatorState,
  launchRequestsFullAccess,
  operatorSnapshot
} from "./chat/operator-state.js";
import { createChatReasoningEffortProvider } from "./chat/reasoning-effort-provider.js"; import { ChatTurnPrompts, keepsOneSystemPrompt } from "./chat/stable-prompt.js"; import { ChatBefore } from "./chat/chat-before.js"; import { withRoomForThePerson } from "./chat/about-the-person.js";
import { chatEffortProviderBindings, chatEffortRouteFor, takesNoEffort, openAiAuthModeFromProvider, type ChatEffortRoute } from "./chat/model-effort-profile.js";
import {
  createChatHealthRuntime
} from "./chat/health-runtime.js";
import { renderChatTurnStatusline } from "./chat/statusline-runtime.js";
import { currentGitBranch } from "./chat/git-branch.js";
import { createChatActiveTurnActivity } from "./chat/active-turn-activity.js";
import { resolveChatHomeShortcut } from "./chat/home-shortcuts.js";
import { createChatBackgroundRuntime, permissionModeForChatRun } from "./chat/background-runtime.js"; import { createBesideAnswer } from "./chat/utils.js";
import { formatBackgroundExitNotice } from "./chat/background-tasks.js";
import { defaultPackageScriptCommand } from "./chat/package-scripts.js";
import { checkManagedModePolicy } from "./chat/managed-settings.js"; import { carriedSettings } from "./chat/carried-settings.js";
import { credentialMayAnswer, evaluateChatManagedLaunchPolicy, launchModelRefusal, type ManagedLaunchEvaluationInput } from "./chat/managed-launch-policy.js"; import { looserDefaultModeLine } from "./chat/managed-mode.js";
import { resolvePermissionProfile, type PermissionProfile } from "./chat/permission-profiles.js";
import { isForgedTool } from "./chat/forge-surface.js";
import { chatSurfaceOperatorToolNames } from "./chat/mcp-tool-selection.js";
import { createNotifyRouter, fileNotifySettingsStore, notifySettingsFilePath } from "./chat/notify-sinks.js";
import { decorateTurnError, isTlsCertificateVerificationError } from "./chat/auth-error-hint.js";
import { turnFailureHeadline, type TuiNotifyEvent } from "./chat/tui/notify-policy.js";
import { notifyTerminal, resetTerminalTitle } from "./chat/tui/notify.js";
import type { ChatSandboxPolicyOptions } from "./chat/sandbox-policy.js";
import { bucketDurationMs, classifyEndpointKind, classifyTelemetryErrorClass, getTelemetryClient, telemetryHttpStatus } from "./telemetry/index.js";
import { createChatAutonomyTools } from "./chat/chat-autonomy-tools.js";
import { chatOrchestrationScriptsRequested, createChatOrchestrationScriptStudioRecorder, ORCHESTRATION_SCRIPT_TOOL_NAME } from "./chat/orchestration-script-tool.js";
import { formatChatBackgroundMergeReceiptNotice, mergeNotCompleteRecord, type ChatPendingBackgroundMerge } from "./chat/background-merge-receipt.js";
import {
  runOutputWithAdditionalToolResults
} from "./chat/elastic-member-tool-events.js";
import {
  appendTaskTreeReceiptsFromToolResults,
  type ChatTaskTreeReceiptRecord,
} from "./chat/task-tree-receipts-tool.js";
import { guardTaskTreeTurnFinalAnswer } from "./society/final-answer.js";
import {
  chatSubagentsFor
} from "./chat/workspace-subagents.js";
import { chooseAssistantContent } from "./chat-command/assistant-content.js";
import {
  CHAT_COMMAND_QUIT_COMMANDS,
  CHAT_COMMAND_STOP_COMMANDS,
  isHomeControlCenterCommand
} from "./chat-command/commands.js";
import { resolveChatCommandStartup } from "./chat-command/startup.js";
import { chatArgsWithResume, chatFullscreenIgnoredNotice, chatLaunchError, chatScreenOpens, launchRefusalSentence, maybeRunChatTui, shouldRouteToChatTui, unknownChatTuiFlags } from "./chat-command/tui-routing.js"; import { limitsNotInForce } from "./chat-command/protecting-flag-values.js";
import { chatAttachmentArguments, chatPromptArgument, expandBackendModelArgument, pluginDirectoriesFromChatArgs, separateFlagValues, singleTurnInput, splitAtPromptText, withoutScriptTitle, asksForPipe, EMPTY_PROMPT, NO_MESSAGE, noMessage, normalizeChatShortFlags, withAskWord } from "./chat-command/launch-args.js"; import type { PipedMessage } from "./chat-command/piped-message.js"; import { PASSED_OVER_TOKEN, passedOverLines } from "./chat-command/joined-flags.js";
import { buildChatAttachmentInput, type ChatAttachmentRef } from "./chat/attachment-input.js"; import { filesForModel } from "./chat/mentioned-files.js";
import { CHAT_TIMEOUT_EXIT_CODE, formatChatTimeout, parseChatTimeout } from "./chat/chat-timeout.js";
import { formatUnsupportedChatSpendFlagError, unsupportedChatSpendFlags } from "./chat/spend-cap-guard.js";
import { resolveChatProfileEnvironment } from "./chat/config.js";
import {
  CHAT_HARD_BUDGET_EXIT_CODE,
  checkHardBudgetRoutePricing,
  createChatHardBudgetController,
  findChatHardBudgetExceededError, goOnWithNewLimit, raiseWithBudget,
  parseMaxBudgetUsdFlag,
  type ChatHardBudgetController
} from "./chat/hard-budget.js";
import {
  formatOutputSchemaPromptInstruction,
  loadOutputSchemaFlag,
  parseChatInputFormatFlag,
  jsonlSpeakerLine, parseJsonlChatLine,
  validateJsonAgainstOutputSchema
} from "./chat/structured-io.js";
import { lineModeUpdates, maybeShowChatUpdateNotice } from "./chat-command/update-notice.js"; import { startIsGood } from "./chat/start-is-good.js";
import { createChatCommandTurnTrace, runChatCommandTurnRuntime } from "./chat-command/run-turn.js";
import { createChatExplorationBudget } from "./chat/exploration-budget.js";
import { createChatCommandMemberToolBridge } from "./chat-command/member-tool-bridge.js";
import { createOrchestrationChipLineBridge } from "./chat-command/orchestration-chip-line.js";
import {
  applyPinnedContext,
  type ChatPinnedContext,
} from "./chat/context-files.js";
import {
  handleQuickShell,
  resolveFileMentions, type ResolveFileMentionsResult
} from "./chat/input-workflow.js";
import { withoutGitIgnoredEntries } from "./chat/git-check-ignore.js";
import { resolveEditorSelectionMention } from "./ide-command.js";
import { filterBenchmarkIsolationTools } from "./chat/tool-runtime.js";
import {
  renderUnknownSlashCommand
} from "./chat/command-palette.js";
import { chatHelpText } from "./chat/help-text.js";
import {
  type ChatTyping,
  createChatBufferedLineQueueController,
  lineSource
} from "./chat/input-source.js";
import { createChatCompletionSource, listMentionPathEntries } from "./chat/input-completion.js";
import { assembleMultilineInputLines } from "./chat/input-buffer.js";
import {
  createChatSessionRuntime, chatSessionNotSavedNotice,
  renderChatSessionStart
} from "./chat/session-runtime.js";
import {
  chatOutputColumns,
  createChatInputCoordinator, reportUnreadableInput,
  installInterruptTrigger,
  isChatOutputTty,
  isInteractiveChatIo, isTypedAtTerminal, speaksToPerson, writeBesideAnswer,
  showsAnswerOnly
} from "./chat/terminal-io.js"; import { omegaRow, youSaid } from "./chat/who-speaks-in-lines.js";
import {
  CHAT_AGENT_ID,
  chatAgent,
  chatMemberBaseAgentSpec,
  resolveMemoryStorePath,
  resolveChatUserId,
  resolveProjectId,
  type ChatOperatingEnvironment
} from "./chat/agent-runtime.js";
import { localeReplyInstruction, resolveOmegaReplyLocale } from "./chat/locale.js";
import {
  inspectTuiSelfAwarenessHooks,
  isTuiCapabilityInquiry,
  type OmegaTuiSelfAwarenessInput,
  type OmegaTuiSelfAwarenessMcpServer
} from "./chat/tui-self-awareness.js";
import { memberSafeTools } from "./society/tool-member-runner.js";
import { addUnsettledTurn, chatPreviewPrice, countTurnRequest, createChatSessionSpend, estimateChatTurnCostUsd, modelCallChild, priceChatTurn, type ChatSessionCost, type ChatTurnRequests } from "./chat/turn-cost.js"; import { costFactsForQuestion } from "./chat/cost-question.js";
import { previewInputCost as estimateInputPreview } from "./chat/input-cost-preview.js";
import { createAtifTrajectoryRecorder, resolveAtifPath, resolveLaunchReasoningEffort, resolvePositiveIntLaunchOption, type AtifTrajectoryRecorder } from "./chat/atif-trajectory.js"; import { createChatOutputLimit, fitOutputLimit } from "./chat/left-out-output-limit.js";
import { createRequire } from "node:module";
import { formatVerificationCaveat } from "./chat/interactive-verification.js"; import { asksForALook } from "./chat/look-verdict.js"; import { keptLine } from "./chat/kept-files.js";
import { chatCompletionFileCheck } from "./chat/completion-contract-surface.js";
import { writtenFilesFromToolResults } from "./chat/written-files.js";
import { createChatMemoryTools } from "./chat/memory-tools.js";
import { createChatMemoryStore, withChatMemoryWritePolicy } from "./chat/chat-memory-policy.js";
import { createMemoryStatusTool } from "./chat/memory-status-tool.js";
import { createToolingStatusTool } from "./chat/tooling-status-tool.js";
import { createSocietyStatusTool } from "./chat/society-status-tool.js";
import { createWorkflowStatusTool } from "./chat/workflow-status-tool.js";
import { createFrameworkStatusTool } from "./chat/framework-status-tool.js";
import { createHarnessStatusTool } from "./chat/harness-status-tool.js";
import { createOrganismStatusTool } from "./chat/organism-status-tool.js";
import { createComponentStatusTool } from "./chat/component-status-tool.js";
import { createRealtimeStatusTool } from "./chat/realtime-status-tool.js";
import { contextTokensAfter } from "./chat/request-size.js";
import { createSafetyStatusTool } from "./chat/safety-status-tool.js";
import {
  collectProjectInstructions,
  projectInstructionSystemText
} from "./chat/project-instructions.js";
import { refreshInstructionSpec, restoreInstructionSpec, trackMemberInstructionFiles } from "./chat/instruction-prompt-refresh.js";
import { InstructionFileEvents, instructionFileCwd } from "./chat/instruction-file-events.js";
import {
  createChatActiveTurnCommandQueue,
  emptyChatActiveTurnQueueSnapshot,
  type ChatActiveTurnCommandQueue,
  type ChatActiveTurnQueueSnapshot
} from "./chat/active-turn-command-queue.js"; import { beginsWithFile } from "./chat/begins-with-file.js";
import {
  checkpointCompletedTurn,
  checkpointFailedTurn,
  checkpointInterruptedTurn
} from "./chat/turn-checkpoint.js"; import { tagOfSentAgain } from "./chat/transcript-turns.js";
import { formatChatConfigDiagnostics, loadChatConfig, loadChatConfigWithDiagnostics, swarmWorktreeNow, warningsForChatOutput } from "./chat/config.js";
import { withConfiguredChatStateDirectory } from "./chat/state-directory.js";
import {
  createChatSlashComposition,
  type ChatSlashContext
} from "./chat/slash-command-composition.js"; import { createForgottenRecords } from "./chat/forgotten-records.js";
import {
  DEFAULT_CHAT_MAX_RETRIES, resolveExplicitMaxRetries, resolveMaxRetries, resolveRetryWindowMs,
} from "./chat/retry-policy.js";
import {
  applyGovernedChatRsiTurn,
} from "./chat/rsi-session.js";
import {
  detectCorrection,
  learnConvention,
  resolveLearningEnabled
} from "./chat/learning-workflow.js";
import {
  chatApprovalPosture, chatReducedTrustNotice,
  makeChatApproveTool, withOrchestrationScriptGateRecording,
  quickShellEscalation,
  requestChatConfirmation
} from "./chat/approval-gate.js"; import { chatSocietyMemberCopyTools, resolveSocietyMemberCopiesFromArgs, teamWriting } from "./chat/society-member-copies.js"; import { levelInTheCopy } from "./chat/in-the-copy.js"; import { keptForModel, keptForPerson } from "./chat/files-for-later.js";
import { createRefusedTeamChanges, enforceDeclinedWrites, liftDeclinedWritesForNewUserTurn } from "./chat/declined-write-gate.js";
import { earlierRulesNotCounted, loadApprovalRules } from "./chat/approval-rules.js";
import { ensureWorkspaceOmegaDirGitignore } from "./chat/omega-dir-gitignore.js";
import {
  directoryTrustAllowsRelaxations,
  directoryTrustAutoApprovalGate,
  directoryTrustWithheldFiles,
  directoryTrustUsedLine, directoryTrustWithheldLine, levelInFolder,
  resolveGitRoot
 } from "./chat/directory-trust.js"; import { chatBegins } from "./chat/far-start.js";
import { saysGitLeftAlone } from "./chat/git-left-alone.js"; import { letYesCoverWhatCameLater } from "./chat/directory-trust.js"; import { endFolderLevelWithTrust } from "./chat/folder-level.js"; import { ownProfileInWords, rulesThatHoldFurther } from "./chat/profile-rules.js"; import { applyDirectoryTrustArgv, trustCeremonyNeededAfterArgv } from "./chat/directory-trust-argv.js"; import { noteLeftOpen, staysUnasked } from "./chat/left-open-folder.js"; import { lineModeTrustAnswerReader, lineModeTrustCardAsks, runLineModeNewThingsCard, runLineModeTrustCard } from "./chat/directory-trust-line-card.js"; import { LOAD_SKILL_TOOL_NAME, learnedSkillRows, loadLiveLearnedSkillSet, withheldSkillsNotice } from "./chat/learned-skills-loader.js";
import { sanitizeSkillToken } from "./chat/skills-registry.js";
import {
  shouldEmitSentinel,
  toChatSentinelRecord,
  toToolResultRecord,
  turnActionSignature,
  turnMadeProgress,
  usageTokenCount
} from "./chat/stream-records.js";
import { oneShotFailureContext, renderFailedTurnOutput, renderPostTurnActions, renderSuccessfulTurnOutput } from "./chat/turn-output.js";
import { resolveChatInitiator } from "./chat/run-initiator.js";
import { laidOutLine } from "./consent-text.js";
import { sanitizeExternalTerminalText } from "./chat/terminal-text-sanitizer.js";
import { openSocietyBrain } from "./society/brain-store.js";
import type { SocietyBrain } from "./society/brain.js";
import { createExecutionVerifier } from "./society/execution-verifier.js";
import {
  contentToText,
  deriveCognitionSignal,
  hasFlag,
  isJsonObject,
  numberField,
  numericValueAfter,
  stringArg,
  valueAfter,
  writeOut
} from "./chat/utils.js";
import {
  chatHelpRequested,
  chatWorkspaceRoot
} from "./chat/startup-runtime.js";
// What a chat says while the setup of its project is not finished comes from chat/setup-surface.ts. It is
// loaded where it is said, below: most chats never say it, and each of them would read a tenth of a
// megabyte for it before the message box takes a key (packages/cli/scripts/bundle-start-graph.mjs holds
// that file out of every start).
import { chatOwnShell, chatSandboxNetworkHost, chatSessionSandboxStartLine, noCommandRunsNoticeOnce, unknownShellConfinementNotice } from "./chat/sandbox-policy.js";
import { chatProviderBackendId } from "./chat/provider-catalog.js";
import { buildLineModeAutoModelCandidates, formatAutoModelTurnReceipt, noModelLeftLine, selectAutoModelForTurn } from "./chat/auto-model-selector.js";
import { catalogModelsForVendor } from "./chat/tui/model-catalog.js";
import { VENDOR_PROFILES } from "./connect/backend.js"; import { notingOwnNumber } from "./connect/local-answer-end.js";
import { clientModelTotalTimeoutMs } from "./model-total-timeout.js";
import { registerChatWorkflowRuntimeProvider } from "./chat/workflow-runtime-provider.js";
import { goesOnElsewhere, onPreviousDefault, resolveAutoModelBackend } from "./chat/previous-default-model.js"; import { createAutoModelRefusals, pictureReaders, readsTextOnly } from "./chat/auto-model-newest.js"; import { personTypesLines } from "./chat/own-slash-commands.js"; import { isAllowed } from "./chat/start-default-model.js"; import { namesModelRefusal } from "./chat/model-refusals.js";
import { canChatOn, type ConnectVendor } from "./connect/store.js";
import { profileConnectStore } from "./chat/profiles.js";
import { createChatToolRuntime } from "./chat/tool-runtime.js";
import { mayKeepFetchedPage } from "./chat/fetched-page-save-consent.js";
import { readUnconfinedAnswer } from "./chat/plugin-confinement.js";
import { buildChatWorkflowRunInput } from "./chat/workflow-run-input.js";
import { operatorRouteOptsIntoSignalRouting, organismSignalAutoRouteEnabled } from "./chat/organism-workflow-choice.js";
import { createChatWorkflowRouteState } from "./chat/workflow-route-state.js";
import { buildChatWorkflowTurnReceipt, type ChatWorkflowTurnReceipt } from "./chat/workflow-turn-receipt.js";
import type {
  ChatCommandIo,
  ChatConfirmRequest,
  ChatEditDelta, ChatEditReply,
  ChatLearnedRecord,
  ChatToolCallRecord,
  ChatTurnRecord
} from "./chat/types.js";
export type { ChatInitiator } from "./chat/run-initiator.js";

export type {
  ChatAuditOpView,
  ChatAuditView,
  ChatCommandIo,
  ChatConfirmRequest,
  ChatEditDelta,
  ChatLearnedRecord,
  ChatLearnedView,
  ChatMemoryRecordView,
  ChatResumeRecord,
  ChatSentinelRecord,
  ChatToolCallRecord,
  ChatToolResultRecord,
  ChatTurnRecord
} from "./chat/types.js";

/**
 * `omega chat` — Phase 1A + 1B of the Omega Chat program: the minimal REAL interactive agent loop,
 * now with a small, real, governed tool set running under a sandbox.
 *
 * It is an **in-process runtime driver** (PROJECT_OVERVIEW "Decisions": v1 is not an HTTP/SSE
 * server-client). The loop drives `OmegaApp.runtime.run(...)` directly so it can own the live
 * `onModelStreamEvent` / `onToolResult` hooks, exactly as the frontend architecture specifies.
 *
 * Phase 1A (kept): read a turn → run the agent → stream the assistant reply (`model.stream.delta`
 * text) → carry history → next turn → clean exit on quit/EOF.
 *
 * Phase 1B: the chat agent is given **read file**, **edit/write file**,
 * **run command (through the sandbox)**, and **search** tools, and the run executes under a
 * `LocalSandbox` with an allow/deny + anti-leak policy. Tool activity renders interleaved with the
 * stream as compact cards (file-edit / shell / read-search per UX spec §4.3); in `--json` mode tool
 * calls + results appear in the structured `ChatTurnRecord`. Reuses existing primitives:
 * `createCorePersonalTools` (file_read/file_write/file_list/terminal_exec) and the core
 * `LocalSandbox` (`SandboxAntiLeakPolicy`). The only new wrapper is a thin grep-like `file_search`
 * tool, because no core/bench tool provides search; it rides the same sandbox via `listFiles`/
 * `readFile`, so it inherits the same allow/deny + anti-leak guarantees.
 *
 * Phase 2B (this slice): **lifelong learning** — a correction issued in ONE session becomes a
 * durable, governed convention the agent applies in LATER sessions of the same project WITHOUT being
 * re-instructed. This is the program's key differentiator (PRD success metric: "learning gain vs a
 * memory/learning-OFF control"), and it reuses the 2A primitives end-to-end — no new memory/learning
 * surface.
 *
 *   - CAPTURE (a deterministic correction signal): a `/correct <text>` or `/learn <text>` command, OR
 *     a natural lead-in (`always …` / `from now on …` / `remember: …`) at the START of a turn. The
 *     command form is the canonical, unambiguous mechanism; the lead-in routes to the SAME capture
 *     path for ergonomics. The detected convention is the text after the command/lead-in.
 *   - PROMOTE (the governed gate): the captured convention is run through the real core promotion gate
 *     `createOmegaAdaptationPromotionGate` — the model-learning rail's safety gate (promote a learned
 *     adaptation only if it improves on a held-out check without forgetting). We frame a minimal,
 *     one-task holdout where the baseline (no convention) FAILS the convention's own applicability
 *     check and the candidate (with the convention) PASSES, so the gate deterministically returns a
 *     `promote` decision with a provenance fingerprint. The gate's decision + fingerprint is stamped
 *     onto the stored record; a `reject` (empty/blank correction) writes nothing.
 *   - STORE (a normal governed record, reversible by 2C): on `promote`, the loop writes ONE
 *     `workspace`-scoped governed memory record (`kind: "procedural"`) whose `content` is the
 *     convention text, tagged `["convention", "learned", "project"]` (+ derived topic tags so a later
 *     recurring task's keywords surface it), provenance-stamped in `metadata` (capture command, gate
 *     id/fingerprint/decision, source session). It lives in the SAME 2A store and is a plain record a
 *     2C rollback can delete — nothing here is special-cased.
 *   - APPLY (existing 2A context assembly): because it is a `workspace`-scoped record bound to the
 *     project id, a FRESH session in the same project recalls it via `assembleContextPack` into the
 *     system message (rendered under "Relevant memory") with no re-instruction — and the fail-closed
 *     `matchesScopedIdentity` keeps it out of every other project.
 *   - CONTROL (the falsifiable switch): `--no-learning` (alias `--learning off`) disables capture +
 *     promotion. With learning OFF, no convention record is written, so later sessions recall nothing
 *     and do NOT apply the convention — the memory/learning-OFF control that proves the effect is the
 *     learning, not the base model (moats-doc method, at product level).
 *   - `--json`: a turn that captured + promoted a convention records a `learned` projection
 *     (the convention text, scope, gate decision/fingerprint, stored record id).
 *
 * Phase 2C (this slice): **memory/learning transparency + rollback** — the learning differentiator
 * made trustworthy. In-session slash commands inspect what the agent remembers + has learned for the
 * CURRENT project (with provenance), audit a record's op-history, and roll a learned convention back.
 * Read/inspect + one governed delete — no new stores, no new protocol.
 *
 *   - `/memory` — what the agent remembers for THIS project (governed-memory inspect): each scoped
 *     record's id, recency, scope, and content (UX §4.8 memory table). Current project only.
 *   - `/learned` — the learned conventions (the 2B `convention`-tagged procedural records) with their
 *     gate provenance: how it was learned (`corrected`/`from a`), the applied-evidence, the convention
 *     text (UX §4.8 learned table).
 *   - `/audit <id>` — the provenance + op-history for one scoped record: origin/promotion provenance
 *     from its metadata, plus the op-log (what/when/who) drawn from the store's actor-audited op log.
 *   - `/rollback <id>` — retract a learned convention via a GOVERNED `delete(id, { actor })`: the op log
 *     records a `record.delete` carrying the before-image + the actor, and because the durable record is
 *     gone the agent STOPS recalling/applying the convention in subsequent turns (falsifiable). A clear
 *     effect message confirms it; it's reversible-by-design (re-learn) and the audit trail survives.
 *   - `--json` makes the inspect commands (`/memory`, `/learned`, `/audit`) emit ONE structured record
 *     per invocation instead of the human card/table.
 *
 *   CRITICAL — scope-bound recall, NOT `store.list()`: `list(scope)` is NOT tenant-filtered (a
 *   documented core residual) and would surface OTHER projects' records, breaking the very isolation
 *   2A proves. The inspect commands instead use a FAIL-CLOSED, workspace-scoped recall
 *   (`recallProjectRecords`) that admits a `workspace`-scoped record ONLY when its `workspaceId` equals
 *   the current `projectId` — the same identity rule the runtime's `matchesScopedIdentity` enforces. A
 *   missing/mismatched project id surfaces nothing (fail-closed), so project B can never see project A.
 *
 * Phase 3A (this slice): **durable, resumable sessions**. The chat session's TURN TRANSCRIPT (the
 * ordered user/assistant history) is persisted to a durable, file-backed store keyed by `--session
 * <id>`, so a kill BETWEEN turns loses nothing and a FRESH process resuming the same session id
 * continues the conversation with full context. This is conversation durability — DISTINCT from the
 * 2A governed-memory recall (which is kept): 2A surfaces scoped facts into the system message; 3A
 * restores the literal dialogue so the agent's next run sees every prior turn even before any recall.
 *
 *   - STORE (reuse, no new primitive): the transcript rides the core `DurableRunStore` (`runs.ts` —
 *     the same durable-run substrate the durability methodology prescribes). A `FileDurableRunStore`
 *     at `<workspace>/.omega/chat-sessions.json` (overridable via `--session-store`, injectable via
 *     `io.sessionStore`) holds ONE `DurableRunRecord` per chat session; the chat `--session <id>` is
 *     stamped into the record's `metadata.chatSessionId` (the resume key) and the ordered turns into
 *     `metadata.transcript` (a JSON array of `{ role, content }`). No new store, no new file format.
 *   - CHECKPOINT (per-turn durability): after every settled turn — normal, interrupted, or failed —
 *     the loop appends the turn's user+assistant messages to the record's transcript and `update()`s
 *     the durable record. A process killed BETWEEN turns therefore loses nothing; the next process
 *     reloads the last persisted transcript. (Mid-tool-call rollback — recovering a turn killed WHILE
 *     a tool was executing — is the deeper durable-task-journal concern and is explicitly DEFERRED.)
 *   - RESUME (two-process continuity): on `omega chat --session <id>` in a fresh process, the loop
 *     looks up the record by `chatSessionId`. If found with a non-empty transcript, the prior turns
 *     are reconstructed into `history` so the agent's next run RECEIVES them (full context), and a
 *     brief `↺ resumed N turns` marker renders (UX §4.7 resumed-from-checkpoint). A brand-new session
 *     id finds no record and starts empty — no false resume.
 *   - `--json`: a resumed start emits ONE `ChatResumeRecord` (session id, restored turn count, durable
 *     record id) before any turn records, so a structured consumer sees the resume happened.
 *
 * Phase 3C (this slice): **protection — risk-tier confirmation**. A destructive/irreversible shell
 * command no longer runs unprompted: it is gated through the runtime's DESIGNED tool-approval seam
 * (`approveTool` on `createOmega`, with `approvalRiskThreshold: "high"`). `terminal_exec` is wired
 * `approval: { mode: "always" }`, so the runtime routes EVERY shell call to the chat approval handler,
 * handing it the full command via `ToolApprovalRequest.arguments`. The handler classifies the concrete
 * command with the REAL core classifier `classifyOmegaCommandRisk`: **low/moderate** auto-approve (no
 * prompt — UX §6.1 auto-run tiers); **high/critical** are GATED — it asks `io.confirm` (the injectable
 * confirmation seam; tests answer deterministically with no real stdin) rendering what/why/reach/
 * reversible (UX §4.6/§6.2). FAIL-CLOSED: anything but an explicit yes denies, and in a non-interactive
 * context with no `io.confirm` a risky command is denied WITHOUT prompting — a destructive action never
 * runs unattended (§6.3). A denial returns `approved: false`, which the runtime turns into a blocked
 * tool result; the command is not executed and the session continues. CRITICALLY this is NOT a bypass
 * of the 1B sandbox: the denylist/anti-leak still execute on an APPROVED command, so an outright-
 * forbidden command (`rm`, `.git`) stays BLOCKED by the sandbox regardless of confirmation — the gate
 * only governs the risky-but-allowed gray zone.
 *
 * Phase 2A: **session + project-scoped governed memory**. The chat agent is given a
 * PERSISTENT governed memory store (a core `FileMemoryStore` at `<workspace>/.omega/chat-memory.json`
 * by default, overridable via `--memory-store`) so memory survives across sessions and processes. Its
 * `memory` policy is enabled with scopes `session` + `workspace`, `writeUserMessages` +
 * `writeAssistantMessages` on, and a small `topK`. A **project (workspace) id** — derived from the
 * sandbox root's directory name by default, overridable via `--project` / `--workspace-id` — threads
 * into every run as `RunInput.workspaceId`, and `--session <id>` threads as `RunInput.sessionId`
 * (resume). The runtime's `assembleContextPack` recalls scope-matched records into the system message
 * before each turn, and the FAIL-CLOSED `matchesScopedIdentity` (memory.ts) ensures a workspace-scoped
 * record only surfaces when the query supplies the matching `workspaceId` — so a different project
 * never sees this project's facts. Because the runtime's built-in conversation writers only persist at
 * `session` scope, the chat loop ALSO writes one `workspace`-scoped record per turn (the user's stated
 * fact) so a fresh session in the SAME project recalls it while a different project does not. Learning
 * promotion (2B), the `/memory` transparency/inspect/rollback commands (2C), and run durability/resume
 * (3A) are still deferred.
 *
 * Phase 1C: **interrupt / cancel (barge-in)**. Each turn runs under its OWN
 * `AbortController` (never reused — a cancelled turn can't poison the next, the "spurious-reconnect
 * race" lesson). A `SIGINT` (Ctrl-C) while a turn is streaming aborts the in-flight turn through the
 * existing core abort seam (`runtime.run(..., { signal })` → model request `signal` → `streamModel
 * Response`/`throwIfRuntimeAborted` reject the in-flight call). The partial output is closed with an
 * `⊘ interrupted` marker (UX §4.5), the transcript is not corrupted, and the session returns to the
 * prompt **resumable** — the next turn proceeds on a fresh controller. Late stream deltas from the
 * aborted turn are dropped by a per-turn render guard so nothing renders after the interrupt. A
 * second Ctrl-C at an idle prompt (no turn in flight) exits cleanly. In `--json` mode an interrupted
 * turn records `interrupted: true` instead of a normal completion. The trigger is injectable
 * (`io.onTurnStart`) so a test fires the interrupt mid-turn deterministically — no real SIGINT
 * timing, no network.
 *
 * The protection boundary is layered: the **sandbox** (1B) hard-blocks a forbidden path or denylisted
 * command outright, and the **confirmation gate** (3C, above) prompts for the risky-but-allowed gray
 * zone before it runs. `file_read`/`file_list`/`file_write`/`file_search` are governed by the sandbox
 * (`approval: never`); only `terminal_exec` routes through the interactive gate (`approval: always`).
 *
 * Everything is IO-injectable (the `audit-command` / `runtime-session-command` shape) so the loop
 * is fully testable without a TTY, a network, or a real model: tests pass a scripted line `stdin`,
 * an in-memory `stdout`, `isTty: false`, a fixture streaming `provider`, and a temp `workspace`.
 */
/** How long a piped session waits, once its input ends, for background lanes still running. */
const CHAT_LANE_SETTLE_ON_INPUT_END_MS = 60_000;

export async function chatCommand(
  args: readonly string[],
  io: ChatCommandIo = {
}
): Promise<number> {
  if (args[0] === "send") {
    const { chatSendCommand } = await import("./chat/operator-send.js");
    return chatSendCommand(args.slice(1), io);
  }
  makeRoomForExitListeners(); if (process.stdin.isTTY && process.stdout.isTTY) keepProgramWarnings(); // a script reads them on stderr
  args = normalizeChatShortFlags(withAskWord(args)); const typedFlags = splitAtPromptText(args).flags; const { flags, promptText } = splitAtPromptText(separateFlagValues(args)); args = flags;
  const names = withPlainNames(args, io.env ?? process.env); args = names.args; rememberLaunch(args, names.env);
  if (names.env !== (io.env ?? process.env)) io = { ...io, env: names.env }; chatBegins(io.env); if (process.platform === "win32" && !await (await import("./chat/far-folder.js")).chatMayOpen(args, promptText, io)) return 1; // before anything of the folder is read
  if ((io.stdinIsTty ?? process.stdin.isTTY === true) && (io.isTty ?? process.stdout.isTTY === true) && chatScreenOpens([...args, ...promptText], io)) keepBeforeChat();
  if (names.changed.length > 0) {
    stopStartupProgress(); // or the notice lands on the end of its line
    (io.stderr ?? process.stderr).write(plainNamesNotice(names.changed));
  }
  // Set while setup holds the signal listeners and the tool runtime, before the loop's own cleanup takes
  // them over: a throw in setup releases them here.
  const setup: ChatSetupRelease = {};
  let exitCode: number;
  let sessionIo = io;
  try {
    // `--worktree <name>` makes or reopens the worktree and moves the launch into it. Another chat in the
    // same folder never stops a launch: a person's chat says so once it is registered (anotherChatNotice in
    // chat/live-sessions.ts), and a script's prints nothing more.
    const resumed = chatArgsWithResume(args, (rest) => fullScreenOpens(rest, io, promptText));
    const launch = await applyChatWorktreeLaunch(resumed.args, resumed.named ? { ...io, resumeNamed: true } : resumed.list === true ? { ...io, chatList: true } : io);
    if (launch.exitCode !== undefined) return launch.exitCode; const place = chatWorkspaceRoot(launch.args, launch.io);
    if (process.platform === "win32" && place !== chatWorkspaceRoot(args, io) && !await (await import("./chat/far-folder.js")).chatMayOpen(launch.args, promptText, launch.io)) return 1; // the folder of --worktree <name>
    notePassedOverFlags(typedFlags, launch); sessionIo = launch.io; if (!chatHelpRequested(launch.args)) {
      const profileResolution = resolveChatProfileEnvironment(
        chatWorkspaceRoot(launch.args, launch.io),
        launch.io.env ?? process.env
      );
      // An absent env stays absent (the process's own) unless a project profile changed it.
      const changedEnv = launch.io.env !== undefined || profileResolution.env !== process.env;
      sessionIo = { ...launch.io, ...(changedEnv ? { env: profileResolution.env } : {}), profile: profileResolution.profile };
    }
    exitCode = await runChatCommand(launch.args, sessionIo, setup, promptText);
    const held = setup.heldMessage;
    if (held !== undefined) {
      setup.heldMessage = undefined;
      const { setupForHeldMessage } = await import("./chat-command/env-key-question.js");
      if (!await setupForHeldMessage(held, launch.args, sessionIo)) return 1;
      exitCode = await runChatCommand(launch.args, { ...sessionIo, firstMessage: held }, setup, promptText);
    }
    for (let again = setup.signIn; again !== undefined; again = setup.signIn) {
      setup.signIn = undefined;
      const next = await signInAgain(again, launch.args, sessionIo); setup.kept = next.kept; setup.stands = next.stands;
      exitCode = await runChatCommand(next.args, next.io, setup, promptText).finally(next.stands);
    }
  } finally {
    await setup.release?.();
  }
  return finishChatRelaunch(sessionIo, exitCode); // /cd restarts the chat in its new folder
}

interface ChatSetupRelease {
  release?: (() => Promise<void>) | undefined; /** What `omega chat -p` read from its pipe: it can be read only once. */ fromPipe?: PipedMessage;
  /** A message typed with no model connected: the chat ended so setup can run, and starts again with it. */
  heldMessage?: string | undefined;
  /** The provider ended the sign-in or key, and the person signs in again: the chat ended so that can run, and goes on. */
  signIn?: SignInAgain | undefined;
  /** The messages that were not sent before that sign-in. */
  kept?: KeptMessages | undefined;
  /** The chat stands again after that sign-in. */
  stands?: (() => void) | undefined;
}

/** The body of {@link chatCommand}. It hands the caller the release of what setup holds, and clears it once the loop's own cleanup takes over. */
async function runChatCommand(
  args: readonly string[],
  io: ChatCommandIo,
  setup: ChatSetupRelease, promptText: readonly string[] // what followed `--`
): Promise<number> {
  if (chatHelpRequested(args)) {
    writeOut(io, chatHelpText());
    return 0;
  }
  // Only the bin, which passes no io, makes chat own SIGINT and SIGTERM. A prompt argument replaces
  // stdin below, so this is read first. An in-process caller keeps its signals and its exit: one that
  // injects stdin or stdout, and an in-process main() that passes no io.
  const ownsProcessSignals = commandOwnsProcess() && io.stdin === undefined && io.stdout === undefined;

  // Reserve stdout for the live protocol. Session notices, slash commands and approval
  // prompts still reach the operator without getting mixed into event records.
  const eventsOutput = hasFlag(args, "--events") && hasFlag(args, "--json") ? io.stdout ?? process.stdout : undefined;
  if (eventsOutput !== undefined) {
    io = { ...io, stdout: { isTTY: isChatOutputTty(io), write: process.stderr.write.bind(process.stderr) } };
  }

  // GATE-CMP-018 — refuse the hard `--spend-*` caps BEFORE the surface fork below, so the refusal
  // covers BOTH chat surfaces. The TUI's own fail-closed launch validator (`unknownChatTuiFlags`)
  // runs only inside `maybeRunChatTui`, i.e. only when routing to the TUI: classic/`--json`/
  // non-TTY/injected-io launches never reach it, so a check placed there would have repaired one
  // surface and left its twin silently accepting the cap. Placed above `maybeShowChatUpdateNotice`
  // too, so an unhonored ceiling fails before any startup work rather than after it.
  {
    const unsupportedSpendFlags = unsupportedChatSpendFlags(args);
    if (unsupportedSpendFlags.length > 0) {
      const msg = formatUnsupportedChatSpendFlagError(unsupportedSpendFlags);
      if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: msg.trim() })}\n`);
      else { writeOut(io, msg); if (io.stdout === undefined && process.stdout.isTTY !== true && process.stderr.isTTY === true) process.stderr.write(msg); } // stdout goes into a file, and a person reads stderr
      return 1;
    }
  }

  let fromPipe = false; const sessionMessaging = args.includes("--session-messaging");
  if (sessionMessaging) {
    args = args.filter((arg) => arg !== "--session-messaging");
    io = { ...io, env: { ...(io.env ?? process.env), OMEGA_SESSION_MESSAGING: "1" } };
  }
  // `chat --help` promises unknown --flags are refused at launch with a did-you-mean. The same launch
  // validator `maybeRunChatTui` applies now runs here for EVERY surface: before this, a piped/non-TTY,
  // `--json` or `--no-tui` launch (e.g. `omega chat --print hello < /dev/null`) printed the banner, ran
  // 0 turns and exited 0 with the flag silently dropped.
  {
    const verifyTreeLaunch = parseVerifyTreeLaunchArgs(args);
    const cvLaunch = parseContractVerifierLaunchArgs(verifyTreeLaunch.strippedArgs);
    if (verifyTreeLaunch.error !== undefined || cvLaunch.error !== undefined) {
      process.stderr.write(verifyTreeLaunch.error ?? cvLaunch.error!);
      return 2;
    }
    args = cvLaunch.strippedArgs;
    if (verifyTreeLaunch.mode !== undefined || cvLaunch.setting !== undefined) {
      io = { ...io, env: { ...(io.env ?? process.env),
        ...(verifyTreeLaunch.mode !== undefined ? { [CHAT_VERIFY_TREE_ENV]: verifyTreeLaunch.mode } : {}),
        ...(cvLaunch.setting !== undefined ? { [CHAT_CONTRACT_VERIFIER_ENV]: cvLaunch.setting } : {}) } };
    }
    const unknownFlags = unknownChatTuiFlags(args, io.env ?? process.env);
    if (unknownFlags.includes("--provider")) {
      const { writeChatUnknownFlagRefusal } = await import("./chat-command/provider-flag-refusal.js");
      return writeChatUnknownFlagRefusal(io, unknownFlags, args);
    }
    fromPipe = setup.fromPipe !== undefined || (io.stdin === undefined && process.stdin.isTTY !== true && asksForPipe([...args, ...promptText])); const checked = fromPipe ? args.filter((arg) => arg !== "-p") : [...args, ...promptText]; const launchRefusal = chatLaunchError(checked, io.env ?? process.env);
    if (launchRefusal !== undefined) {
      // The exit-2 usage error goes to stderr and leaves stdout empty (a --json refusal envelope prints to stdout); the exit-1 refusals print to stdout.
      if (launchRefusal.exitCode === 2 && launchRefusal.stdout !== true) process.stderr.write(launchRefusal.message);
      else { writeOut(io, launchRefusal.message); if (io.stdout === undefined && process.stdout.isTTY !== true && process.stderr.isTTY === true && !hasFlag(args, "--json")) process.stderr.write(`${launchRefusalSentence(checked, io.env ?? process.env)}\n`); }
      return launchRefusal.exitCode;
    } for (const line of limitsNotInForce(args)) { stopStartupProgress(); process.stderr.write(line); }
  }

  const timeoutSpec = parseChatTimeout(args);
  if (timeoutSpec.error !== undefined) {
    if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: timeoutSpec.error })}\n`);
    else (io.stderr ?? process.stderr).write(`${timeoutSpec.error}\n`);
    return 2;
  }
  const hardBudgetFlag = parseMaxBudgetUsdFlag(args);
  if (hardBudgetFlag.error !== undefined) {
    if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: hardBudgetFlag.error })}\n`);
    else process.stderr.write(`${hardBudgetFlag.error}\n`);
    return 2;
  }
  const inputFormatFlag = parseChatInputFormatFlag(args);
  if (inputFormatFlag.error !== undefined) {
    if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: inputFormatFlag.error })}\n`);
    else process.stderr.write(`${inputFormatFlag.error}\n`);
    return 2;
  }
  const outputSchemaFlag = loadOutputSchemaFlag(args, chatWorkspaceRoot(args, io));
  if (outputSchemaFlag.error !== undefined) {
    if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: outputSchemaFlag.error })}\n`);
    else process.stderr.write(`${outputSchemaFlag.error}\n`);
    return 2;
  }

  // A prompt given as an argument (`omega chat --json "hello"`) is one turn: it runs, its reply or JSON
  // record is printed, and chat exits without reading stdin. It used to be dropped, so the command printed
  // nothing and exited 0. `--model <backend>:<model>` names the backend, as `omega agents run --model`
  // does, instead of falling back to the offline echo model (chat-command/launch-args.ts).
  if (fromPipe) { setup.fromPipe ??= await (await import("./chat-command/piped-message.js")).readPipedMessage(); const { text, problem } = setup.fromPipe; if (text === undefined) { if (hasFlag(args, "--json")) writeOut(io, `${JSON.stringify({ ok: false, error: problem === NO_MESSAGE ? EMPTY_PROMPT : problem })}\n`); else process.stderr.write(`${problem === NO_MESSAGE ? noMessage() : problem}\n`); return 2; } promptText = ["--", text]; args = args.filter((arg) => arg !== "-p"); io = { ...io, messageOnly: true }; } const verifyGateLaunchError = chatVerifyGateLaunchError(args); if (verifyGateLaunchError !== undefined) { process.stderr.write(verifyGateLaunchError); return 2; /* a usage error, as chatLaunchError's exit 2 */ } args = flagsWithJoinedTitle(args, io, promptText); const continued = await resolveContinueWord(expandBackendModelArgument(args), io, promptText); if (continued.exitCode !== undefined) return continued.exitCode; args = continued.args; // `--continue "<a session's title>"`
  const promptArgument = chatPromptArgument([...args, ...promptText]);
  // One turn with no session after it: a start that fails says so and exits (chat-command/startup.ts).
  const oneShot = promptArgument !== undefined && !(hasFlag(args, "--tui") && fullScreenOpens(promptArgument.rest, io, []) && chatAttachmentArguments(promptArgument.rest).attachments.length === 0); // --tui: the full screen opens and sends it
  if (promptArgument !== undefined) {
    args = promptArgument.rest;
    io = oneShot ? { ...io, stdin: singleTurnInput(promptArgument.text), oneShot: true, ...(!hasFlag(args, "--json") && showsAnswerOnly(io) ? { answerOnly: true } : {}) } : { ...io, firstMessage: promptArgument.text }; // read by every surface below (ChatCommandIo.oneShot)
  } args = args.filter((arg) => arg !== PASSED_OVER_TOKEN); // the words are read, so its place is no longer needed
  // `--image` and `--attach` are launch-level input, not prompt text. Strip them after the shared
  // launch validation so their paths never become a positional prompt or an unknown startup option.
  const parsedAttachmentArguments = chatAttachmentArguments(args);
  args = parsedAttachmentArguments.rest;
  const launchAttachments = parsedAttachmentArguments.attachments;
  // Keep an attachment launch in the line surface after the flags are stripped from argv. The TUI
  // attachment composer is interactive and does not consume launch-level paths, so never silently
  // discard an explicit --image/--attach just because --tui was also supplied.
  if (launchAttachments.length > 0) args = [...args.filter((arg) => arg !== "--tui"), "--no-tui"];

  // Resolve the user-level state setting before --continue and before either surface opens a store.
  // The project config is only allowed to supply this value through the user-only safety floor in config.ts.
  const stateWorkspace = chatWorkspaceRoot(args, io);
  io = withTypedOrg(withConfiguredChatStateDirectory(io, stateWorkspace, loadChatConfig(stateWorkspace, io.env ?? process.env).stateDir), launchArgValue(args, "--org"));

  const person = personAtTerminal(io, hasFlag(args, "--json")); // read before the surfaces below wrap `io`
  if (person) lookForFilesIn({ folders: () => [stateWorkspace], env: io.env ?? process.env, editor: editorChosenIn(io.env ?? process.env) }); // files that an answer names open with a click

  // W1-12 — `--continue [title]`: resolve the newest (or title-matched) saved session into an
  // explicit `--session <id>` BEFORE surface routing, so the TUI and line mode both open the same
  // durable record. An explicit `--session` wins; a title matching nothing or several sessions
  // lists candidates and exits without starting a session.
  {
    const resolved = await resolveContinueSessionArgs(args, io);
    if (resolved.exitCode !== undefined) {
      return resolved.exitCode;
    }
    args = resolved.args;
  }

  // U1: on a real interactive launch, print an INSTANT cached "update available" notice and refresh in the
  // background (detached) — never blocks startup. Skipped for --json/automation/injected io.
  await maybeShowChatUpdateNotice(args, io, firstScreen()?.say);

  // Enforce managed settings, --permission-profile, --sandbox-network, mode locks, login/org policy,
  // and explicit model allowlists BEFORE routing into the TUI or classic line mode so neither surface
  // can bypass enterprise launch policy.
  let saidLaunchNotes: readonly string[] = []; {
    const preflightEnv = io.env ?? process.env;
    const preflightWorkspace = chatWorkspaceRoot(args, io);
    const preflight = evaluateChatManagedLaunchPolicy({
      args,
      workspaceRoot: preflightWorkspace,
      env: preflightEnv,
      preflightOnly: true
    });
    if (!preflight.ok && !(preflight.guessedLoginMethod === true && await credentialMayAnswer(args, preflightWorkspace, preflightEnv))) {
      const isJsonLaunch = hasFlag(args, "--json");
      const msg = preflight.blockedByManagedSettings
        ? `Blocked by managed settings: ${preflight.reason}`
        : preflight.reason;
      if (isJsonLaunch) {
        writeOut(io, `${JSON.stringify({ ok: false, ...(preflight.blockedByManagedSettings ? { blockedByManagedSettings: true } : {}), error: preflight.reason })}\n`);
      } else {
        writeOut(io, `${msg}\n`);
        if (io.stdout === undefined) {
          // Ensure stderr also sees the refusal when stdout is redirected.
          process.stderr.write(`${msg}\n`);
        }
      }
      return 2;
    }
    if (preflight.ok) {
      for (const note of (saidLaunchNotes = preflight.notes)) (io.stderr ?? process.stderr).write(`omega chat: ${note}\n`);
      if (preflight.sandboxNetworkNotice !== undefined) (io.stderr ?? process.stderr).write(`omega chat: ${preflight.sandboxNetworkNotice}\n`);
    }
    const confinementNotice = !preflight.ok || shouldRouteToChatTui(args, io) ? undefined : unknownShellConfinementNotice(preflightEnv, preflight.sandboxPolicyOptions.confineShell, false); // the full screen says it in the chat
    if (confinementNotice !== undefined) (io.stderr ?? process.stderr).write(`omega chat: ${confinementNotice}\n`);
  }

  // No look at other running chats here: scripts pass this point too.

  // Full-screen Ink TUI (the premium chat surface). DEFAULT for a real interactive human launch; opt out
  // with --classic / --no-tui. Never auto-selected when io is injected (tests/automation), when --json is
  // set, or when stdin is not a real TTY — those keep the line-based path. Dynamically imported so the
  // React/Ink deps never load unless the TUI is actually used.
  const refusedBackend = (await import("./chat-command/unknown-backend-refusal.js")).refuseUnknownChatBackend(args, io); // exit 2 for an unknown backend
  if (refusedBackend !== undefined) return refusedBackend;
  const envKeyLaunch = await (await import("./chat-command/env-key-question.js")).launchWithEnvKeyQuestion(args, io, shouldRouteToChatTui(args, io));
  if ("exitCode" in envKeyLaunch) return envKeyLaunch.exitCode;
  args = envKeyLaunch.args; io = { ...io, ...(envKeyLaunch.firstMessage === undefined ? {} : { firstMessage: envKeyLaunch.firstMessage }), ...(envKeyLaunch.draft === undefined ? {} : { draft: envKeyLaunch.draft }) };
  noteChatWorkspace(args, io); const tuiCode = await maybeRunChatTui(args, io);
  // Line mode has no scripted demo: `--demo` there is the offline echo, never a saved provider.
  if (hasFlag(args, "--demo") && valueAfter(args, "--backend") === undefined) args = [...args, "--backend", "echo"];
  if (tuiCode !== undefined) {
    return tuiCode;
  } await firstScreen()?.leave(); // the line chat needs the terminal
  const fullscreenIgnored = chatFullscreenIgnoredNotice(args); if (fullscreenIgnored !== undefined) process.stderr.write(fullscreenIgnored); // line mode has no full screen

  // The trust question comes before the session reads anything from the directory (its config, instruction files,
  // agents and skills). `--trust-directory trusted|reduced` answers it in advance; otherwise a person at a terminal is
  // asked (directory-trust-line-card.ts). A directory left undecided, and every run with nobody to ask, is reduced.
  // GATE-CMP-019 (producer side) — the flag is documented for "scripted launches" (help-text.ts), and a scripted
  // launch is the one that passes `--no-tui`, so line mode applies it through the same receipted API as the TUI: a
  // malformed assertion is reported rather than read as consent, and (TUI-B08) a re-decision of a recorded directory
  // prints its receipt; turning a recorded `reduced` into `trusted` needs stdin and stdout at a terminal.
  let saidAtTrust: readonly string[] = []; // a message that was typed at the question
  {
    const trustWorkspaceRoot = chatWorkspaceRoot(args, io);
    const trustEnv = io.env ?? process.env;
    const trustGitRoot = resolveGitRoot(trustWorkspaceRoot);
    // Nobody can be asked: a script that ran in this folder yesterday runs today, whatever hook came since the yes. One line names it (leftOutNotice).
    if (io.personTyped !== true) letYesCoverWhatCameLater(io.confirm === undefined && !lineModeTrustCardAsks(io, { json: hasFlag(args, "--json"), oneShot }));
    const trustArgv = applyDirectoryTrustArgv({
      args,
      workspaceRoot: trustWorkspaceRoot,
      env: trustEnv,
      ...(trustGitRoot !== undefined ? { gitRoot: trustGitRoot } : {}),
      interactive: io.isTty ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
    });
    // Reported, not swallowed: a malformed assertion leaves the directory undecided (which is reduced), and the
    // operator has to see that their answer did not land. F29 — a VALID assertion whose receipt could not be saved
    // is still applied to this process (held in hand); the line says it was not saved and the next launch asks again.
    if (trustArgv.error !== undefined) {
      process.stderr.write(`omega chat: ${trustArgv.error}\n`);
    }
    if (trustArgv.notice !== undefined) {
      process.stderr.write(`omega chat: ${trustArgv.notice}\n`);
    }
    if (setup.kept === undefined // asked already: the chat only stood aside for a sign-in
      && lineModeTrustCardAsks(io, { json: hasFlag(args, "--json"), oneShot })) {
      const write = (text: string): void => writeOut(io, text);
      const card = {
        workspaceRoot: trustWorkspaceRoot, env: trustEnv, ...(trustGitRoot !== undefined ? { gitRoot: trustGitRoot } : {}),
        write, atStart: true, readAnswer: lineModeTrustAnswerReader(io, write), send: (message: string) => { saidAtTrust = [message]; }
      };
      if (trustCeremonyNeededAfterArgv(trustArgv, { workspaceRoot: trustWorkspaceRoot, env: trustEnv })) {
        const folder = { workspaceRoot: trustWorkspaceRoot, env: trustEnv };
        if (!(await staysUnasked(folder)) && await runLineModeTrustCard(card) === undefined && saidAtTrust !== undefined) await noteLeftOpen(folder);
      }
      // What came into a trusted folder since the yes is a question of its own.
      else if (directoryTrustAllowsRelaxations({ workspaceRoot: trustWorkspaceRoot, env: trustEnv })) await runLineModeNewThingsCard(card);
    }
  }

  const launchBaseEnv = io.env ?? process.env;
  const launchContextWindow = resolvePositiveIntLaunchOption(args, "--context-window", launchBaseEnv, ["OMEGA_CONTEXT_WINDOW", "OMEGA_MODEL_CONTEXT_WINDOW"]);
  const launchMaxOutputTokens = resolvePositiveIntLaunchOption(args, "--max-output-tokens", launchBaseEnv, ["OMEGA_MAX_OUTPUT_TOKENS"]);
  if (launchContextWindow !== undefined || launchMaxOutputTokens !== undefined) {
    io = {
      ...io,
      env: {
        ...launchBaseEnv,
        ...(launchContextWindow !== undefined ? { OMEGA_CONTEXT_WINDOW: String(launchContextWindow), OMEGA_MODEL_CONTEXT_WINDOW: String(launchContextWindow) } : {}),
        ...(launchMaxOutputTokens !== undefined ? { OMEGA_MAX_OUTPUT_TOKENS: String(launchMaxOutputTokens) } : {})
      }
    };
  }
  const startupResult = await resolveChatCommandStartup(args, io, CHAT_COMMAND_QUIT_COMMANDS, { oneShot, ...(promptArgument !== undefined ? { prompt: promptArgument.text } : {}) });
  if (startupResult.kind === "exit") {
    return startupResult.code;
  }
  const { startup, startupActivity } = startupResult; args = startupResult.args ?? args;
  if (startupResult.stdin !== undefined) io = { ...io, stdin: startupResult.stdin, stdinIsTty: io.stdinIsTty ?? (io.stdin === undefined ? process.stdin.isTTY === true : isInteractiveChatIo(io)) };
  let activeTurnCommands: ChatActiveTurnCommandQueue | undefined;
  let refreshActiveTurnActivity: ((snapshot?: ChatActiveTurnQueueSnapshot) => void) | undefined;
  let stopActiveTurnActivity: (() => void) | undefined;
  const {
    json,
    workspaceRoot,
    config,
    configDiagnostics,
    cfgArgs,
    rich,
    usingReadline,
    provider: startupProvider,
    chatVendor,
    keylessFallback
  } = startup.runtime; if (startup.runtime.projectModelLine !== undefined) (io.stderr ?? process.stderr).write(`${startup.runtime.projectModelLine}\n`);
  const pluginDirectories = pluginDirectoriesFromChatArgs(args, workspaceRoot);
  // `model` is the session's model: the id the backend resolved (`claude-fable-5-1` for `--model fable`), which prices turns;
  // `requestedModel` keeps the name typed for it. Turns route through `activeProviderId`, so an echo session can show a name it never registers.
  let { model, activeProviderId } = startup.runtime; let askedBackend: string = chatVendor ?? startup.runtime.liveTerminalUx.backend;
  let requestedModel = startup.runtime.requestedModel !== undefined ? { name: startup.runtime.requestedModel, model } : undefined;
  let autoModelMode = startup.runtime.autoModel === true; const autoModelRefusals = createAutoModelRefusals(io.env ?? process.env); const signedOutProviders = new SignedOutProviders(savedKeyPlaces(keyHomes(io.env ?? process.env), io.env ?? process.env)); signedOutProviders.look([askedBackend]); let saidRemoved: ProviderCredential | undefined;
  let activeProvider = startupProvider; const lineRoute = (): ChatSessionRoute => chatSessionRoute(askedBackend, model, activeProvider);
  // The provider the chat is on: where it started, then the one a `/model <provider>/<model>` moved to. The echo demo has none.
  const startupBackend = startup.runtime.liveTerminalUx.backend;
  let switchedVendor: string | undefined;
  let activeVendor = startup.runtime.boundRoute;
  const vendorInUse = (): string | undefined => switchedVendor ?? chatVendor; const endpointInUse = (): string | undefined => vendorInUse() ?? startup.runtime.requestedBackend; // an added server is no vendor of Omega's own
  startupActivity.stop();
  // Same backfill as the TUI entry: an existing `.omega/` gets its self-ignoring `.gitignore` first.
  ensureWorkspaceOmegaDirGitignore(workspaceRoot);
  (json ? writeOut : writeBesideAnswer)(io, formatChatConfigDiagnostics(warningsForChatOutput(configDiagnostics, json || io.oneShot === true || !isInteractiveChatIo(io) ? io.stderr ?? process.stderr : undefined), { json }));
  const isTty = isInteractiveChatIo(io);
  let signalTurnController: AbortController | undefined;
  const slashSignals = new AsyncScope<AbortSignal>();
  const liveSlashCommands = new Set<AbortController>();
  const getControlPromptSignal = () => slashSignals.getStore() ?? signalTurnController?.signal;
  const inputCoordinator = createChatInputCoordinator({
    ...io,
    stdinIsTty: io.stdinIsTty ?? (io.stdin !== undefined ? isTty : process.stdin.isTTY === true),
    getControlPromptSignal
  });
  const chatEnv = io.env ?? process.env;
  // Notification hooks are runtime events, not terminal-only effects. Keep line mode and headless
  // sessions observable by invoking the same declarative hook runner used by the TUI router.
  const emitLineModeNotification = async (reason: string, message: string): Promise<void> => {
    await runWorkspaceLifecycleHooks({
      workspaceRoot,
      env: chatEnv,
      event: "Notification",
      reason,
      message
    }).catch(() => undefined);
  };
  const emitManagedStartupRefusal = (reason: string, managed = true): number => {
    if (json) {
      writeOut(io, `${JSON.stringify({ ok: false, ...(managed ? { blockedByManagedSettings: true } : {}), error: reason })}\n`);
    } else {
      const text = `${managed ? "Blocked by managed settings: " : ""}${reason}\n`;
      writeOut(io, text);
      if (io.stdout === undefined && process.stdout.isTTY !== true) process.stderr.write(text); // stdout can be redirected
    }
    return 2;
  };
  const startedLaunch: ManagedLaunchEvaluationInput = {
    args,
    workspaceRoot,
    env: chatEnv,
    resolvedModel: model, started: startup.runtime,
    ...(chatVendor !== undefined && chatVendor.length > 0 ? { resolvedVendor: chatVendor } : startup.runtime.storedChoiceLine !== undefined && startup.runtime.requestedBackend !== undefined ? { resolvedVendor: startup.runtime.requestedBackend } : {}) // an endpoint the person added
  };
  const launchPolicy = evaluateChatManagedLaunchPolicy(startedLaunch);
  if (!launchPolicy.ok) {
    return emitManagedStartupRefusal(launchPolicy.reason, launchPolicy.blockedByManagedSettings);
  }
  // OMEGA_LOCAL_ONLY: a chat whose messages would leave this computer does not start. `--model auto` chooses again at each message, only what stays here.
  const leavesHere = localOnlyProviderRefusal(startupProvider, askedBackend, chatEnv);
  if (leavesHere !== undefined && !(autoModelMode && detectAllProviderOptions(chatEnv).some((option) => option.configured && !localOnlyRefusesOption(option, chatEnv)))) return emitManagedStartupRefusal(leavesHere, false);
  const { payerLine } = startup.runtime;
  if (payerLine !== undefined) {
    (io.stderr ?? process.stderr).write(isInteractiveChatIo(io) ? `  ${payerLine}\n` : `omega: ${payerLine}\n`);
  }
  if (isInteractiveChatIo(io) && !json && io.oneShot !== true) {
    const serverLine = await localServerStartLine({ vendor: chatVendor, model, env: chatEnv, fetch: io.fetch }).catch(() => undefined);
    if (serverLine !== undefined) writeOut(io, `  ${serverLine}\n`);
  }
  const managedStartup = launchPolicy.managed; for (const note of launchPolicy.notes) if (!saidLaunchNotes.includes(note)) (io.stderr ?? process.stderr).write(`omega chat: ${note}\n`); // a folder trusted in this start
  const envEffort = normalizeChatEffortMode((chatEnv.OMEGA_MODEL_EFFORT ?? "").trim());
  const operatorState = applyLaunchBrowserAutonomy(
    createChatOperatorState(
      envEffort !== undefined
        ? { ...(config.terminalPreferences ?? {}), effort: envEffort }
        : config.terminalPreferences
    ),
    args
  ); // --browser-approve, as the full-screen terminal applies it
  let activeProfileCache: PermissionProfile | undefined = launchPolicy.profile;
  if (activeProfileCache !== undefined) {
    operatorState.permissionProfile = activeProfileCache.name;
    operatorState.permissionMode = activeProfileCache.mode;
  } else if (config.permissionMode !== undefined) {
    operatorState.permissionMode = config.permissionMode;
  } else if (launchPolicy.requestedMode === undefined) operatorState.permissionMode = managedStartup.settings.modes?.defaultMode ?? operatorState.permissionMode;
  operatorState.permissionMode = carriedSettings().mode ?? operatorState.permissionMode; // `/cd` keeps it
  const isCompanyDefault = activeProfileCache === undefined && (config.permissionMode ?? launchPolicy.requestedMode ?? carriedSettings().mode) === undefined;
  if (
    config.thinking === "off" ||
    config.thinking === "minimal" ||
    config.thinking === "low" ||
    config.thinking === "medium" ||
    config.thinking === "high" ||
    config.thinking === "xhigh" ||
    config.thinking === "max"
  ) {
    operatorState.effort = config.thinking;
  }
  const launchEffort = resolveLaunchReasoningEffort(args, chatEnv);
  if (launchEffort?.wire !== undefined) {
    operatorState.effort = launchEffort.wire;
    operatorState.effortChosen = true;
  } else if (launchEffort?.raw === "off" || launchEffort?.raw === "none") {
    operatorState.effort = "off";
    operatorState.effortChosen = true;
  }
  let turnApprovalsAsked = 0;
  let turnApprovalsGranted = 0;
  let turnApprovalsDenied = 0;
  let sessionTelemetryInputTokens = 0;
  let sessionTelemetryOutputTokens = 0;
  let sessionTelemetryCostUsd = 0; let onLineApprovalPrompt: ((request: ChatConfirmRequest) => void) | undefined;
  const promptIo = {
    ...inputCoordinator.promptIo,
    stdinIsTty: io.stdinIsTty ?? (io.stdin !== undefined || process.stdin.isTTY === true), onApprovalPrompt: (request: ChatConfirmRequest) => { onLineApprovalPrompt?.(request); },
    getPermissionProfile: (): PermissionProfile | undefined => {
      if (operatorState.permissionProfile === undefined) return activeProfileCache;
      if (activeProfileCache?.name.toLowerCase() === operatorState.permissionProfile.toLowerCase()) return activeProfileCache;
      const lookedUp = resolvePermissionProfile(operatorState.permissionProfile, workspaceRoot, chatEnv);
      activeProfileCache = lookedUp.ok ? lookedUp.profile : undefined;
      return activeProfileCache;
    },
    onToolApprovalDecision: (ev: { readonly asked: boolean; readonly outcome: string }) => {
      if (ev.asked) turnApprovalsAsked += 1;
      if (ev.outcome === "granted") turnApprovalsGranted += 1;
      else if (ev.outcome === "denied") turnApprovalsDenied += 1;
    }
  };
  const activityIndicatorEnabled = !json && isTty && isChatOutputTty(io);
  // Opt-in autonomous tool approval. `--dangerously-allow-all-tools` (aliases `--yolo`, `--full-access`)
  // sets the loud FULL-ACCESS posture so a headless / delegated / deploy run can auto-approve high-risk
  // tools (web fetch, MCP/connector calls) when the operator EXPLICITLY asks. This is NEVER inferred:
  // without the flag the gate stays fail-closed (the S0/B1 default posture is byte-unchanged). The flag
  // exists so an agent can actually USE connectors/web in unattended real-task runs.
  if (launchRequestsFullAccess(args)) {
    const fullAccessCheck = checkManagedModePolicy(managedStartup.settings, "full-access");
    if (!fullAccessCheck.allowed) {
      return emitManagedStartupRefusal(fullAccessCheck.reason);
    }
    operatorState.permissionMode = "full-access";
    // In --json mode, keep the stream pure (one turn-record per line); the posture is still applied.
    if (!json) {
      if (!speaksToPerson(io, operatorState.verboseMode)) writeBesideAnswer(io, "⚠ FULL-ACCESS mode: every tool call is auto-approved (--dangerously-allow-all-tools). Use only for trusted, sandboxed, or supervised runs.\n");
    }
  } else {
    const initialModeCheck = checkManagedModePolicy(managedStartup.settings, operatorState.permissionMode);
    if (!initialModeCheck.allowed) {
      if (checkManagedModePolicy(managedStartup.settings, "default").allowed) {
        operatorState.permissionMode = "default";
      } else if (checkManagedModePolicy(managedStartup.settings, "plan").allowed) {
        operatorState.permissionMode = "plan";
      } else {
        return emitManagedStartupRefusal(initialModeCheck.reason);
      }
    } else if (isCompanyDefault) {
      const line = looserDefaultModeLine(managedStartup, operatorState.permissionMode);
      if (line !== undefined) { stopStartupProgress(); (io.stderr ?? process.stderr).write(`omega chat: ${line}\n`); }
    } else if (operatorState.permissionMode === "full-access" && !json) {
      if (!speaksToPerson(io, operatorState.verboseMode)) writeBesideAnswer(io, "⚠ FULL-ACCESS mode: every tool call is auto-approved (from chat config). Use only for trusted, sandboxed, or supervised runs.\n");
    }
  }
  if (hardBudgetFlag.budgetUsd !== undefined) {
    await askWhereItRuns({ providerId: activeProviderId, model, ...(activeProvider.route !== undefined ? { route: activeProvider.route } : {}), endpoint: endpointInUse() });
    const pricingCheck = checkHardBudgetRoutePricing({ endpoint: endpointInUse(),
      budgetUsd: hardBudgetFlag.budgetUsd,
      providerId: activeProviderId,
      model,
      route: startupProvider.route
    });
    if (!pricingCheck.ok) {
      if (json) {
        writeOut(io, `${JSON.stringify({ ok: false, code: "OMEGA_CHAT_BUDGET_UNPRICED_ROUTE", error: pricingCheck.message })}\n`);
      } else {
        writeOut(io, `${pricingCheck.message}\n`);
      }
      inputCoordinator.close();
      return 2;
    }
  }
  // Without a limit it only counts, so that `/budget` can say what was used and set one.
  const hardBudget = createChatHardBudgetController({
    budgetUsd: hardBudgetFlag.budgetUsd, isAgent: () => isInsideSociety() || currentHelper() !== undefined,
    getContext: () => ({ providerId: activeProviderId, model, route: activeProvider.route, endpoint: endpointInUse() }), spentUsd: carriedSettings().spentUsd, uncountedCalls: carriedSettings().uncountedCalls, person, goOn: (limitUsd) => person ? raiseWithBudget(limitUsd) : hasNoRecord(sessionRecord.id) ? undefined : goOnWithNewLimit(limitUsd, liveChatSessionRef(sessionStore)?.sessionId ?? sessionId)
  });
  const launchSandboxPolicyOptions: ChatSandboxPolicyOptions = {
    ...launchPolicy.sandboxPolicyOptions,
    ...(config.sandbox?.protectIgnoredPaths === true ? { protectIgnoredPaths: true } : {})
  };
  // The route the session's model is served on, for the model-aware effort and speed tier: the same route the
  // `/effort` and `/fast` commands describe, so what they say is what the next request carries.
  // The OpenAI auth route (an API key, or the subscription backend) is read off the provider in use, the route
  // its requests take; any other provider leaves it unknown, which offers no OpenAI fast tier.
  const beside = createBesideAnswer(io, !json && isTty && io.oneShot !== true); const stopFolderLevel = endFolderLevelWithTrust(operatorState, { workspaceRoot, env: io.env ?? process.env, args, onEnd: (line) => { if (!json && isInteractiveChatIo(io)) beside.say(`\n  ${line}\n`); else (io.stderr ?? process.stderr).write(`omega chat: ${line}\n`); } }); // lines that no answer is about
  const rulesInUse = new RulesInUse(chatEnv, (line) => { if (isInteractiveChatIo(io)) beside.say(`\n  ${line}\n`); else (io.stderr ?? process.stderr).write(`omega: ${line}\n`); }); rulesInUse.admit(startupProvider, () => launchModelRefusal(startedLaunch));
  let lineInnerProvider: ModelProvider = startupProvider; const lineTurnPrompts = new ChatTurnPrompts(), chatBefore = new ChatBefore();
  const saidWithoutEffort = new Set<string>();
  const lineEffortRoute = (): ChatEffortRoute => {
    const authMode = openAiAuthModeFromProvider(lineInnerProvider);
    const fallbackVendor = endpointInUse();
    const routeVendor =
      vendorInUse() ??
      addedEndpointOf(lineInnerProvider) ??
      (fallbackVendor !== undefined && fallbackVendor !== "echo" && fallbackVendor !== "auto" ? fallbackVendor : undefined);
    return chatEffortRouteFor({
      model,
      providerId: activeProviderId,
      ...(routeVendor !== undefined ? { vendor: routeVendor } : {}),
      ...(authMode !== undefined ? { authMode } : {}),
      env: io.env ?? process.env
    });
  };
  // Every model call this session makes is counted here, once. `/cost`, the session budgets and the hard cap read the
  // same records; a call sent outside every turn and side task still reaches the session.
  let countUnownedCall: ((call: ModelCallRecord) => void) | undefined; const refusedTeamChanges = createRefusedTeamChanges(true, (mode) => levelInFolder(mode, { workspaceRoot, env: io.env ?? process.env })); let accessQuestion: LineAccessQuestion | undefined; // after a sign-in, key or plan ended (chat/line-access-ended.ts)
  const modelCalls = createModelCallMeter({
    getContext: () => ({ providerId: activeProviderId, model, route: activeProvider.route, endpoint: endpointInUse() }), prepare: (pricing) => hardBudget.prepare(pricing),
    hold: (pricing, leaf, request) => hardBudget.hold(pricing, leaf, request), beforeCall: (pricing) => hardBudget.beforeCall(pricing),
    onCall: (call, pricing) => hardBudget.recordCall(call, pricing),
    onUnowned: (call) => countUnownedCall?.(call), onLeaf: (leaf) => { fitOutputLimit(leaf, args, io.env ?? process.env, io.oneShot === true ? undefined : (line) => { const goOn = pauseChatActivity(io); process.stderr.write(`omega chat: ${line}\n`); goOn(); }); sendOnceAfterText(leaf); withChatProviderPace(leaf, isInsideSociety, resolveExplicitMaxRetries(cfgArgs, io.env ?? process.env) !== 0, io.env ?? process.env, { onRetry: sayLongPause() }); },
  });
  const turnResends = createTurnResends((request) => request.agent.id === agent.spec.id); const saidElsewhere = new Set<string>(); const decorateReasoningProvider = (nextProvider: ModelProvider, vendor: string = vendorInUse() ?? askedBackend): ModelProvider => {
    const elsewhere = signInElsewhereLine(nextProvider, io.env ?? process.env);
    if (elsewhere !== undefined && !saidElsewhere.has(elsewhere)) { saidElsewhere.add(elsewhere); if (isInteractiveChatIo(io)) writeOut(io, `  ${elsewhere}\n`); else (io.stderr ?? process.stderr).write(`omega: ${elsewhere}\n`); }
    lineInnerProvider = nextProvider; const metered = sendsNothingWhenRefused(rulesInUse.guard(modelCalls.wrapProvider(nextProvider), nextProvider), localOnlyProviderRefusal(nextProvider, vendor, io.env ?? process.env)); // a society's retry goes around the meter: each attempt is counted
    return createChatReasoningEffortProvider(withLineModelRetry(metered, resolveExplicitMaxRetries(cfgArgs, io.env ?? process.env) ?? (valueAfter(cfgArgs, "--backend") === "bedrock" ? DEFAULT_CHAT_MAX_RETRIES : undefined), { ...turnResends, ...(io.sleep !== undefined ? { sleep: io.sleep } : {}), script: json || !isTypedAtTerminal(io), rateLimits: resolveExplicitMaxRetries(cfgArgs, io.env ?? process.env) === undefined }), { callProvider: societyCallProvider(metered, io.env ?? process.env, resolveExplicitMaxRetries(cfgArgs, io.env ?? process.env)),
      ...chatEffortProviderBindings(operatorState, lineEffortRoute),
      // The launch level goes out as given only on the provider it was given for, until `/effort` changes it, and never to a
      // model that is known to refuse one: each of those answered with a 400.
      ...(launchEffort?.wire !== undefined
        ? {
            getExplicitWireEffort: () => {
              if (switchedVendor !== undefined || operatorState.effort !== launchEffort.wire) return undefined;
              if (!takesNoEffort(lineEffortRoute())) return launchEffort.wire;
              if (!saidWithoutEffort.has(model)) {
                saidWithoutEffort.add(model);
                (io.stderr ?? process.stderr).write(`${isInteractiveChatIo(io) ? "\n  " : "omega: "}${model} takes no reasoning effort, so the level "${launchEffort.wire}" is left out.\n`);
              }
              return undefined;
            }
          }
        : {}),
      getModel: () => model,
      getProviderId: () => activeProviderId,
      forwardLimits: chatAutoCompactEnabled(args, io.env ?? process.env)
    });
  };
  const reasoningProvider = decorateReasoningProvider(startupProvider);
  activeProvider = reasoningProvider; const showDebugReceiptLines = (): boolean => debugReceiptLinesEnabled({ verbose: operatorState.verboseMode, env: io.env ?? process.env }); if (!json) io = withDebugReceiptFilter(io, showDebugReceiptLines); // receipt lines only under /verbose or OMEGA_DEBUG; --json keeps every field.
  const editUndoStack: ChatEditDelta[] = [], filesRead = new FilesReadInWindow(() => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId); const askedEdits = new AskedEdits();
  const editRedoStack: ChatEditDelta[] = []; let editReply: ChatEditReply = { turn: 0 }; const messageReplies: ChatEditReply[] = [], passedMessages = new PassedMessages(messageReplies); // the newest message, and all of them
  let pendingBackgroundMerge: ChatPendingBackgroundMerge | undefined, mergeOfTurn: ChatPendingBackgroundMerge | undefined;
  let sharedSocietyBrain: SocietyBrain | undefined;
  let activeElasticSessionId: string | undefined;
  let elasticVerifyNode: ReturnType<typeof createExecutionVerifier> | undefined;
  const memberToolBridge = createChatCommandMemberToolBridge(); memberToolBridge.delegateSociety.attachMoneyLimit(() => hardBudget.budgetUsd !== undefined); memberToolBridge.delegateSociety.attachModelPlace(() => isPatientLocalProvider(lineInnerProvider));
  const swarm = new SwarmOfChat({ costOf: (usage) => priceChatTurn({ providerId: activeProviderId, usage, model, route: activeProvider.route, endpoint: endpointInUse() }), limitUsd: () => hardBudget.budgetUsd }); swarm.hasMoneyLimit = () => memberToolBridge.delegateSociety.hasMoneyLimit(); swarm.isOnThisComputer = () => memberToolBridge.delegateSociety.isOnThisComputer(); swarm.readOnlyMcpSummary = (trusted) => readOnlyMcpDisclosure(memberToolBridge.delegateSociety.memberBinding()?.tools ?? [], trusted); void import("./chat/team-copies-tidy.js").then(({ tidyCopies }) => tidyCopies(io.env ?? process.env)).catch(() => {});
  memberToolBridge.delegateSociety.attachSocietyStreamSink((event) => swarm.event(event));
  memberToolBridge.delegateSociety.attachTeamWatchSink((event) => swarm.watch(event));
  const laneReports = new LaneReports((event) => swarm.watch(event), () => tasksBehind()); let tasksBehind = (): Parameters<typeof LaneReports.prototype.began>[0][] => [];
  const getSubagents = () => chatSubagentsFor(workspaceRoot, { env: io.env ?? process.env });
  const autonomyTools = createChatAutonomyTools({
    provider: reasoningProvider, workspaceRoot, hasMoneyLimit: memberToolBridge.delegateSociety.hasMoneyLimit, isOnThisComputer: memberToolBridge.delegateSociety.isOnThisComputer, isTeamClosed: () => teamIsClosed(companyToolRules(io.env ?? process.env), promptIo.getPermissionProfile()?.tools),
    getProvider: () => activeProvider,
    mergeCoordinator: {
      getEditStackSize: () => editUndoStack.length,
      setPendingBackgroundMerge: (next) => { pendingBackgroundMerge = next; },
    },
    createElasticMemberRunner: memberToolBridge.createElasticMemberRunner,
    onElasticMemberToolResult: memberToolBridge.onElasticMemberToolResult,
    createSocietyMemberRunner: memberToolBridge.createSocietyMemberRunner,
    onSocietyMemberToolResult: memberToolBridge.onSocietyMemberToolResult,
    // Line mode prints the plan `run_task_tree` is about to dispatch, with each node Omega added labelled.
    onTaskTreePlan: (plan) => { tellPlan((event) => swarm.watch(event), plan); return memberToolBridge.onTaskTreePlan(plan); },
    onSocietyStreamEvent: (event) => swarm.event(event), onTeamWatch: (event) => swarm.watch(event),
    getSocietyBrain: () => sharedSocietyBrain,
    getSocietySessionId: () => activeElasticSessionId,
    getSocietyVerifyNode: () => elasticVerifyNode,
    getElasticBrain: () => sharedSocietyBrain,
    getElasticSessionId: () => activeElasticSessionId,
    getElasticVerifyNode: () => elasticVerifyNode,
    // SOC-S2 — task-tree lanes and societies count their calls into the session (set up below, before any turn).
    getSessionSpend: () => sessionSpend,
    // Opt-in (--orchestration-scripts / OMEGA_ORCHESTRATION_SCRIPTS=1); off, the tool is not built.
    orchestrationScripts: {
      enabled: chatOrchestrationScriptsRequested(args, io.env ?? process.env),
      permissionMode: () => levelInFolder(operatorState.permissionMode, { workspaceRoot, env: io.env ?? process.env }),
      getSubagents,
      journalRoot: workspaceRoot,
      env: io.env ?? process.env, studioRecorder: createChatOrchestrationScriptStudioRecorder(args, io.env ?? process.env),
    },
    getSocietyMemberCopies: () => resolveSocietyMemberCopiesFromArgs(cfgArgs) ? { memberCopies: true, workspaceRoot, ...refusedTeamChanges.card((request) => requestChatConfirmation(promptIo, isTty, request), (line) => { process.stderr.write(`\n${line}\n`); }) } : undefined,
  });
  // A live orchestration-script run shows its progress chip on the turn's activity line and prints a settle line.
  const orchestrationChipLine = createOrchestrationChipLineBridge(autonomyTools.orchestrationRuns);
  const plainStart = !json && speaksToPerson(io, operatorState.verboseMode); // a person gets one safety line below (startSafetyLine)
  const isTrusted = (): boolean => directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env }), /* a person hears in one line what an untrusted folder brings (heldFromFolderLine); full access from the shell keeps every line */ oneHeldLine = plainStart || (io.answerOnly === true && operatorState.permissionMode !== "full-access" && chatNobodyCanAnswer(io, isTty) !== undefined); let isMemoryHeld = false; const sayOfMemory = (line: string): void => { if (oneHeldLine && !isTrusted() && isMemoryHeldNotice(line)) isMemoryHeld = true; else process.stderr.write(`${line}\n`); }; if (!oneHeldLine) process.stderr.write(chatReducedTrustNotice({ workspaceRoot, env: io.env ?? process.env, fullAccess: operatorState.permissionMode === "full-access", nobodyCanAnswer: chatNobodyCanAnswer(io, isTty), answerOnly: io.answerOnly === true })); // ruling 92: one line, in a reduced directory
  const furtherRules = chatNobodyCanAnswer(io, isTty) === undefined && !json ? rulesThatHoldFurther(promptIo.getPermissionProfile?.(), workspaceRoot, io.env ?? process.env) : undefined; if (furtherRules !== undefined) process.stderr.write(`omega chat: ${furtherRules}\n`); // once after the update
  process.stderr.write(leftOutNotice({ workspaceRoot, env: io.env ?? process.env })); const keptFiles = keptForPerson(workspaceRoot); if (keptFiles !== undefined) process.stderr.write(`omega chat: ${keptFiles}\n`); startupActivity.setLabel("loading chat tools", "MCP, browser, and local tool inventory");
  startupActivity.start();
  // X9/X20: built-in tools + society delegation + MCP/platform tools, wrapped with `tool_search`, plus the governed sandbox handles.
  recordEarlierMcpServersAtStart(io.env ?? process.env);
  const toolRuntime = await (async () => {
    try {
      return await createChatToolRuntime({
        provider: reasoningProvider,
        browserDismissConsent: ["1", "true", "yes", "on"].includes((io.env ?? process.env).OMEGA_BROWSER_DISMISS_CONSENT?.trim().toLowerCase() ?? ""),
        browserConfirm: () => (request) => requestChatConfirmation(promptIo, isTty && !json, request), // read when asked: the prompt is built after the runtime
        pageRules: () => ({ profile: promptIo.getPermissionProfile(), canAsk: isTty && !json && io.oneShot !== true && io.nobodyAnswers !== true, where: ownProfileInWords(promptIo.getPermissionProfile(), workspaceRoot, io.env ?? process.env) }),
        mayKeepPage: (path) => { const mode = refusedTeamChanges.permissionMode(operatorState.permissionMode); return mayKeepFetchedPage({ path, mode, profile: promptIo.getPermissionProfile(), env: io.env ?? process.env, changesRefused: refusedTeamChanges.refused() && mode !== "auto-edit", personIsThere: promptIo.confirm !== undefined || hasInteractiveApprovalInput(promptIo, isTty && !json) }); },
        getSessionSpend: () => sessionSpend,
        config,
        workspaceRoot,
        ...(pluginDirectories.length > 0 ? { pluginDirectories } : {}),
        io,
        json,
        isTty,
        // REVIEW-33 — this runtime only serves classic/line-mode chat (the TUI returned above),
        // where `/mcp key` / `/mcp reconnect` don't exist: failure hints get the shell/restart fixes.
        mcpHintSurface: "line",
        ...(lineModeTrustCardAsks(io, { json, oneShot }) ? {
          askPluginUnconfined: async (question: string) => {
            startupActivity.stop();
            const write = (text: string): void => { writeOut(io, text); };
            return await readUnconfinedAnswer(question, lineModeTrustAnswerReader(io, write, { freshOnly: true }));
          }
        } : {}),
        getExtraReadDirs: () => [...operatorState.extraReadDirs, ...mergeReadDirs(mergeOfTurn, pendingBackgroundMerge)],
        getExtraWritableDirs: () => operatorState.extraWritableDirs ?? [],
        beforeStatusWrite: () => startupActivity.stop(),
        extraTools: autonomyTools.tools, delegateSociety: memberToolBridge.delegateSociety,
        fullAccess: operatorState.permissionMode === "full-access", plainStart, answerOnly: io.answerOnly === true,
        sandboxPolicyOptions: {
          ...launchSandboxPolicyOptions,
          ...(config.setup?.shellEnvironment !== undefined ? { shellEnvironment: config.setup.shellEnvironment } : {})
        }
      });
    } finally {
      startupActivity.stop();
    }
  })();
  const {
    tools,
    mcpToolNames,
    mcpNotes,
    mcpDiagnostics,
    sandboxFactory,
    mentionSandbox
  } = toolRuntime;
  const chatTelemetry = getTelemetryClient({ env: chatEnv, workspaceRoot, isTty });
  const chatTelemetrySurface = json ? "json" : "line";
  const chatSessionStartedAt = Date.now();
  chatTelemetry.capture("tui_session_started", {
    ...(chatVendor ? { backend: chatVendor } : {}),
    ...(model ? { model } : {}),
    endpoint_kind: classifyEndpointKind(chatEnv["OMEGA_BASE_URL"] ?? chatEnv["AGENTCC_BASE_URL"]),
    permission_mode: operatorState.permissionMode,
    is_resumed: parseChatContinueFlag(args).requested || args.includes("--resume"),
    surface: chatTelemetrySurface,
    mcp_server_count: mcpDiagnostics.length
  });
  if (mcpDiagnostics.length > 0) {
    const connectedCount = mcpDiagnostics.filter((d) => d.status === "imported").length;
    const failedCount = mcpDiagnostics.filter((d) => d.status === "unavailable" && !(d.error ?? "").includes("managed")).length;
    const blockedCount = mcpDiagnostics.filter((d) => d.status === "unavailable" && (d.error ?? "").includes("managed")).length;
    chatTelemetry.capture("tui_mcp_connected", {
      server_count: mcpDiagnostics.length,
      connected_count: connectedCount,
      failed_count: failedCount,
      blocked_count: blockedCount
    });
  }
  // A script approval this chat left waiting on the server is withdrawn when the chat ends.
  const closeScriptApprovals = (): Promise<void> => autonomyTools.orchestrationScriptRecorder?.remoteApprovals?.close().catch(() => undefined) ?? Promise.resolve();
  try { elasticVerifyNode = createExecutionVerifier(mentionSandbox, { env: io.env ?? process.env, notice: beside.say }); } catch (error) { await toolRuntime.dispose().catch(() => undefined); throw error; }

  // On shutdown, stop the MCP children before exiting. Without a listener Node terminates
  // immediately, and a stdio server that ignores stdin EOF can be orphaned.
  // During an interactive line-mode turn the per-turn trigger owns the first SIGINT.
  let eventStream: ReturnType<typeof import("./event-stream.js").createEventStream> | undefined;
  const failedPipedTurns: number[] = [], mergesNotComplete = new Set<string>(); let turnsAnswered = 0, pipedCommandFailed = false; const stdinIsTerminal = io.stdinIsTty ?? (io.stdin !== undefined ? isTty : process.stdin.isTTY === true); const settledLanes = !json && isTty && stdinIsTerminal && !oneShot ? new SettledLaneResults() : undefined; /* a script: its output and its model input stay as they are */ // the failed turns of a piped session; later turns still run (piped-turn-status.ts has the exit status)
  // Loaded before the signals are taken over, so a turn creates its stream with no await in the shutdown window.
  const eventStreamModule = eventsOutput === undefined ? undefined : await import("./event-stream.js");
  const recordToolArguments = !hasFlag(args, "--no-record-tool-arguments") && process.env.OMEGA_RECORD_TOOL_ARGUMENTS !== "0";
  const newTurnEventStream = (): typeof eventStream => eventsOutput === undefined || eventStreamModule === undefined ? undefined
    : eventStreamModule.createEventStream((line) => eventsOutput.write(line), { approvals: true, recordArguments: recordToolArguments });
  const signalShutdownDeadlineMs = 2_000;
  // Set by the first handled signal in every mode: the loop starts no new turn or command after it.
  let stopping = false;
  // The pending signal exit (after the final record and dispose, within the deadline); the finally awaits it.
  let signalShutdown: Promise<never> | undefined;
  let turnSignalOwned = false; let turnInterruptSent = false;
  let finishLegacySignalTurn: (() => void) | undefined;
  // From the start of a turn's request to the end of its loop pass, which writes its record.
  let turnInFlight = false;
  // The writes of the legacy JSON records to process.stdout: a signal's exit waits for them, so an
  // asynchronous stdout cannot cut a record written in the shutdown window.
  let legacyRecordWrite: Promise<void> | undefined;
  // A legacy JSON record goes out through this io: on process.stdout each write gets a completion callback.
  const legacyRecordIo: ChatCommandIo = !json || eventsOutput !== undefined || (io.stdout ?? process.stdout) !== process.stdout ? io : {
    ...io,
    stdout: {
      isTTY: isChatOutputTty(io),
      write: ((value: string) => {
        let done!: () => void;
        const written = new Promise<void>((resolve) => { done = resolve; });
        // Outside the promise: a write that throws reaches the caller as an unwrapped write does.
        const accepted = process.stdout.write(value, () => done());
        legacyRecordWrite = Promise.all([legacyRecordWrite, written]).then(() => undefined);
        return accepted;
      }) as NodeJS.WriteStream["write"]
    }
  };
  // The legacy JSON turn whose record is not out: an error that escapes the loop writes its failure record.
  let legacyTurnAwaitingRecord: { readonly turn: number; readonly line: string; readonly sessionId: string; readonly progress?: FailedTurnProgress } | undefined;
  const shutdownDeadline = (): Promise<void> => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, signalShutdownDeadlineMs);
    // Event mode writes its terminal record in the signal handler. Legacy mode needs the loop
    // alive through turn settlement, even if a stuck promise has no I/O handle.
    if (eventsOutput !== undefined) timer.unref();
  });
  let timedOut = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const timeoutMessage = timeoutSpec.milliseconds === undefined
    ? undefined
    : `omega chat timed out after ${formatChatTimeout(timeoutSpec.milliseconds)}`;
  const startTimeout = (): void => {
    if (timeoutSpec.milliseconds === undefined) return;
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      for (const command of liveSlashCommands) command.abort();
      if (timeoutMessage !== undefined) {
        (json ? io.stderr ?? process.stderr : io.stdout ?? process.stdout).write(`${timeoutMessage}\n`);
      }
      if (ownsProcessSignals) {
        // The same bounded shutdown as a signal: the turn's record, the MCP children and the script
        // approvals settle (or the deadline passes) before the exit, so no server is left running.
        shutdownWith(CHAT_TIMEOUT_EXIT_CODE, (writeFinal) => eventStream?.finish("failed", undefined, timeoutMessage, writeFinal));
        return;
      }
      stopping = true;
      inputCoordinator.close();
      signalTurnController?.abort();
    }, timeoutSpec.milliseconds);
  };
  /**
   * Stop the chat and exit with `code` once the active turn's record is written, the MCP children are
   * stopped and pending script approvals are withdrawn, or once the shutdown deadline passes.
   * `finishEvents` writes the event stream's terminal record in --events mode.
   */
  const shutdownWith = (code: number, finishEvents: (writeFinal?: (line: string) => void) => void): void => {
    stopping = true; sayIfStillStopping(io);
    inputCoordinator.close();
    // A natural drain of the event loop ends with this code too.
    process.exitCode = code;
    if (eventsOutput === undefined) {
      // The active turn writes its record in the loop, not in the signal handler: an aborted turn
      // says interrupted, and a turn past its model reply writes its normal record.
      const turnFinished = !turnInFlight ? undefined : new Promise<void>((resolve) => {
        finishLegacySignalTurn = resolve;
      });
      signalTurnController?.abort();
      const recordWritten = Promise.resolve(turnFinished).then(() => legacyRecordWrite);
      signalShutdown = Promise.race([Promise.allSettled([recordWritten, toolRuntime.dispose({ leaving: true }), closeScriptApprovals()]), shutdownDeadline()])
        .then(() => process.exit(code));
      return;
    }
    let finalWritten!: () => void;
    const finalWrite = new Promise<void>((resolve) => { finalWritten = resolve; });
    let finalPending = false;
    // An empty write can be swallowed by the stdout masker; wait on the actual final record.
    const writeFinal = eventsOutput === process.stdout ? (line: string): void => {
      process.stdout.write(line, () => finalWritten());
      finalPending = true;
    } : undefined;
    signalShutdown = Promise.race([Promise.allSettled([finalWrite, toolRuntime.dispose({ leaving: true }), closeScriptApprovals()]), shutdownDeadline()])
      .then(() => process.exit(code));
    try {
      finishEvents(writeFinal);
    } catch {
      // A failed final write keeps the exit code; the shutdown above proceeds.
    } finally {
      if (!finalPending) finalWritten();
    }
    signalTurnController?.abort(); // Stop the active request/retries without making exit wait for the provider.
  };
  const exitOnSignal = (signal: NodeJS.Signals): void => {
    const code = signal === "SIGINT" ? 130 : 143;
    // Last wins: a second signal of either kind during the shutdown exits at once with its own code.
    if (stopping) process.exit(code);
    // During an interactive turn the per-turn trigger owns the first SIGINT.
    if (signal === "SIGINT" && turnSignalOwned) {
      return;
    }
    if (signal === "SIGINT" && liveSlashCommands.size > 0) {
      for (const command of liveSlashCommands) command.abort();
      return;
    }
    shutdownWith(code, (writeFinal) => eventStream?.finish("interrupted", undefined, undefined, writeFinal));
  };
  const onSigint = (): void => exitOnSignal("SIGINT");
  const onSigterm = (): void => exitOnSignal("SIGTERM");
  if (ownsProcessSignals) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }
  // From here to the loop's own try, a throw in setup removes the listeners and stops the MCP children,
  // after a pending signal exit as the loop's finally does.
  setup.release = async () => {
    if (signalShutdown !== undefined) await signalShutdown;
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    await closeScriptApprovals();
    await toolRuntime.dispose().catch(() => undefined);
  };
  // A prompt argument's one turn gets its stream at the takeover: a signal from here on writes its interrupted record.
  // It is provisional, written only by a signal, while no model turn has taken it over.
  let eventStreamProvisional = false;
  if (oneShot) {
    eventStream = newTurnEventStream();
    eventStreamProvisional = eventStream !== undefined;
  }
  startTimeout();

  // Phase 2A: a PERSISTENT governed memory store so session + project memory survives across
  // sessions and processes. Injectable (tests share one store across invocations); otherwise a core
  // `FileMemoryStore` at the resolved path (default `<workspace>/.omega/chat-memory.json`). The store
  // is reused as-is — no new memory primitive.
  // `graph: true`: associative recall over the same governed records (see the TUI controller for the
  // rationale). Non-TUI chat is the same product surface and must not have a weaker memory.
  const resolvedChatMemoryPath = resolveMemoryStorePath(args, workspaceRoot, chatEnv); const namedMemory = hasFlag(args, "--memory-store"), readNamedMemory = oneShot && namedMemory; // a one-shot run asks no trust question: the file its flag names is read, as `omega run` reads it
  if (io.memory === undefined) {
    const { ensureMemoryStoreMigrated, upgradeFolderMemoryBeside } = await import("./user-data-migration.js"); await upgradeFolderMemoryBeside(resolvedChatMemoryPath, io.env ?? process.env, sayOfMemory);
    await ensureMemoryStoreMigrated(resolvedChatMemoryPath, {
      env: io.env ?? process.env, named: namedMemory, ...(readNamedMemory ? { heldUse: () => "read-only" as const } : {}),
      notice: (line) => {
        sayOfMemory(line);
      }
    });
  }
  let pastTurnsFile: string | undefined; const wordsOfChats = createWordsOfChats({ place: () => io.provider !== undefined ? AT_A_PROVIDER : placeOfModel(askedBackend, model, chatEnv, lineInnerProvider), pastTurnsFile: () => pastTurnsFile, earlier: () => earlierChats({ env: chatEnv, workspaceRoot, asked: askedBackend, pastTurnsFile }), openChat: () => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, helpers: () => backgroundRuntime.getBackgroundTasks(), chosen: () => isChosenStart(startup.runtime.requestedBackend) }); const mayReadWorkflow = wordsOfChats.ofWindow(() => lastWorkflowReceipt === undefined ? [] : [lastWorkflowReceipt], (one) => one), workflowForModel = () => lastWorkflowReceipt !== undefined && mayReadWorkflow(lastWorkflowReceipt) ? lastWorkflowReceipt : undefined;
  const memory: MemoryStore = withRankedRecall(withPutFacts(withoutDeletedChats(withOwnWordsOnly(withChatUserMemory(withKnownCredentialMemoryWrites(
    io.memory === undefined ? createChatMemoryStore(resolvedChatMemoryPath, io.env ?? process.env, readNamedMemory, namedMemory) : withChatMemoryWritePolicy(io.memory),
    io.env ?? process.env
  ), resolveChatUserId(args), wordsOfChats, () => projectHadUsers(workspaceRoot, resolveSessionStorePath(args, workspaceRoot, io.env ?? process.env))))), io.memory === undefined ? putFactsPlace(args, { workspaceRoot, project: resolveProjectId(args, workspaceRoot), env: chatEnv }) : undefined));
  sharedSocietyBrain = brainWithoutDeletedChats(withChatUserBrain(brainWithPlace(openSocietyBrain(args, { workspaceRoot, env: io.env ?? process.env }), wordsOfChats), resolveChatUserId(args)), memory, workspaceRoot, () => dropWhatWasDeleted(sessionStore, sessionRecord.id));
  const toolWorkspaceId = resolveProjectId(args, workspaceRoot);
  // the one resolved `--user` value for every run, tool and session call of this chat.
  const userId = resolveChatUserId(args);
  // Keep the trigger identity separate from the executing agent identity for audit consumers.
  const initiator = resolveChatInitiator(args, io.env ?? process.env);
  let activeToolSessionId = "chat-session";
  const forgottenRecords = createForgottenRecords();
  const savedFacts = isInteractiveChatIo(io) && !json && !oneShot && io.oneShot !== true ? fewFacts(memory, () => ({ projectId: toolWorkspaceId, sessionId: "", agentId: CHAT_AGENT_ID, ...(userId !== undefined ? { userId } : {}) })) : undefined; 
  const memoryTools = createChatMemoryTools({
    ...(oneShot ? {} : { onForgotten: forgottenRecords.keep }), // a single answer has no later line for /forget undo
    memory, cards: operatorState.approvedToolCalls.sources,
    ...(sharedSocietyBrain !== undefined ? { brain: sharedSocietyBrain } : {}),
    workspaceId: toolWorkspaceId,
    ...(userId !== undefined ? { userId } : {}),
    agentId: CHAT_AGENT_ID,
    getSessionId: () => activeToolSessionId,
    ...(savedFacts === undefined ? { unasked: { typedHere: wordsOfChats.typedHere, say: () => { process.stderr.write(SAVED_UNASKED); } } } : { keptRules: { place: { env: io.env ?? process.env, workspaceRoot, whose: userId }, typedNow: wordsOfChats.typedNow, typedHere: wordsOfChats.typedHere, onlyAsWhole: true }, factNamed: savedFacts.idOf }),
  });
  let activeToolProjectId = toolWorkspaceId;
  let runtimeFlagshipOrgans = false;
  let runtimeForgeEnabled = false;
  let runtimePreactionDeny = false;
  let lastRunOutput: RunOutput | undefined;
  let lastTraceSink: InMemoryTraceSink | undefined;
  const workflowRouteState = createChatWorkflowRouteState();
  const preferredOrganismTaskTreeRoute = (): "auto" | "society" | "elastic" => {
    const mode = workflowRouteState.getMode();
    if (mode === "society") return "society";
    if (mode === "organism" || mode === "direct") return "auto";
    return "elastic";
  };
  let taskTreeReceipts: ChatTaskTreeReceiptRecord[] = [];
  let backgroundTasksForSocietyStatus: readonly {
    readonly ranAt?: string;
    readonly id?: string;
    readonly task?: string;
    readonly target?: string;
    readonly status?: string;
  }[] = [];
  let lastWorkflowReceipt: ChatWorkflowTurnReceipt | undefined;
  const memoryStatusTools = [createMemoryStatusTool({
    memory,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getAgentId: () => CHAT_AGENT_ID,
    ...(userId !== undefined ? { userId } : {}),
    getBrain: () => sharedSocietyBrain,
    getLastWorkflowReceipt: workflowForModel,
  })];
  const toolingStatusTools = [createToolingStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getTools: () => tools,
    getMcpToolNames: () => mcpToolNames,
    getMcpServers: () => config.mcpServers ?? [],
    getMcpNotes: () => mcpNotes,
    getMcpDiagnostics: () => mcpDiagnostics,
    getSubagents: () => chatSubagentsFor(workspaceRoot, { env: io.env ?? process.env }),
    getLastWorkflowReceipt: workflowForModel,
    getFlags: () => ({
      learningEnabled: resolveLearningEnabled(cfgArgs),
      rsiEnabled: hasFlag(args, "--rsi"),
      flagshipOrgans: runtimeFlagshipOrgans,
      forgeEnabled: runtimeForgeEnabled,
    }),
  })];
  const societyStatusTools = [createSocietyStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getModel: () => model,
    getProviderId: () => activeProviderId,
    getTools: () => tools,
    getSubagents: () => chatSubagentsFor(workspaceRoot, { env: io.env ?? process.env }),
    getBrain: () => sharedSocietyBrain,
    getRouting: () => ({
      mode: workflowRouteState.getMode(),
      preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
    }),
    getBackgroundTasks: () => backgroundTasksForSocietyStatus.filter(wordsOfChats.admitsHelper),
    getTaskTreeReceiptCount: () => taskTreeReceipts.length,
    getLastWorkflowReceipt: workflowForModel,
    getFlags: () => ({
      fixedSocietyMemberTools: true,
      elasticMemberTools: true,
      taskTreeLiveSocietyTree: true,
    }),
  })];
  const workflowStatusTools = [createWorkflowStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getRoute: () => ({
      mode: workflowRouteState.getMode(),
      override: workflowRouteState.getMode(),
      preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
    }),
    getTools: () => tools,
    getMcpServers: () => config.mcpServers ?? [],
    getTaskTreeReceiptCount: () => taskTreeReceipts.length,
    getLastWorkflowReceipt: workflowForModel,
  })];
  const frameworkStatusTools = [createFrameworkStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getModel: () => model,
    getProviderId: () => activeProviderId,
    getTools: () => tools,
    getLastRunId: () => lastRunOutput?.id,
    getLastTraceEvents: () => lastTraceSink?.events.length ?? 0,
    getLastWorkflowReceipt: workflowForModel,
    getFlags: () => ({
      learningEnabled: resolveLearningEnabled(cfgArgs),
      rsiEnabled: hasFlag(args, "--rsi"),
      flagshipOrgans: runtimeFlagshipOrgans,
      forgeEnabled: runtimeForgeEnabled,
      preactionDeny: runtimePreactionDeny,
      whyAvailable: (lastTraceSink?.events.length ?? 0) > 0,
    }),
  })];
  const harnessStatusTools = [createHarnessStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getTools: () => tools,
    getLastWorkflowReceipt: workflowForModel,
    getFlags: () => ({
      harnessRuntimeAttached: false,
      durableRuntime: false,
    }),
  })];
  const organismStatusTools = [createOrganismStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getModel: () => model,
    getProviderId: () => activeProviderId,
    getTools: () => tools,
    getMcpServers: () => config.mcpServers ?? [],
    getRoute: () => ({
      mode: workflowRouteState.getMode(),
      override: workflowRouteState.getMode(),
      preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
    }),
    getTaskTreeReceiptCount: () => taskTreeReceipts.length,
    getBackgroundTasks: () => backgroundTasksForSocietyStatus.filter(wordsOfChats.admitsHelper),
    getLastWorkflowReceipt: workflowForModel,
    getFlags: () => ({
      setupConfigured: config.setup?.completedAt !== undefined,
      sharedSocietyBrain: sharedSocietyBrain !== undefined,
      learningEnabled: resolveLearningEnabled(cfgArgs),
      rsiEnabled: hasFlag(args, "--rsi"),
      flagshipOrgans: runtimeFlagshipOrgans,
      forgeEnabled: runtimeForgeEnabled,
      preactionDeny: runtimePreactionDeny,
      fixedSocietyMemberTools: true,
      elasticMemberTools: true,
    }),
  })];
  let realtimeAttachment: ReturnType<typeof restoreRealtimeAttachment>;
  const realtimeTools = [createRealtimeStatusTool({
    workspaceRoot,
    getProjectId: () => activeToolProjectId,
    getSessionId: () => activeToolSessionId,
    getAgentId: () => CHAT_AGENT_ID,
    getModel: () => model,
    getProviderId: () => activeProviderId,
    getAttachment: () => realtimeAttachment,
    getLastWorkflowReceipt: workflowForModel,
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  })];
  const safetyTools = [createSafetyStatusTool({
    workspaceRoot,
    getOperatorState: () => operatorState,
    getConfiguredReadRoots: () => config.setup?.sandboxRoots ?? [],
    getLastWorkflowReceipt: workflowForModel,
  })];
  const componentTools = [createComponentStatusTool({
    getTools: () => tools,
    getLastWorkflowReceipt: workflowForModel,
  })];
  toolRuntime.addSearchableTools(memoryTools);
  toolRuntime.addSearchableTools(memoryStatusTools);
  toolRuntime.addSearchableTools(toolingStatusTools);
  toolRuntime.addSearchableTools(societyStatusTools);
  toolRuntime.addSearchableTools(workflowStatusTools);
  toolRuntime.addSearchableTools(frameworkStatusTools);
  toolRuntime.addSearchableTools(harnessStatusTools);
  toolRuntime.addSearchableTools(organismStatusTools);
  toolRuntime.addSearchableTools(realtimeTools);
  toolRuntime.addSearchableTools(safetyTools);
  toolRuntime.addSearchableTools(componentTools);
  tools.splice(0, tools.length, ...swarm.tellsIn(tools));
  tools.push(...filterBenchmarkIsolationTools([
    ...memoryTools,
    ...memoryStatusTools,
    ...toolingStatusTools,
    ...societyStatusTools,
    ...workflowStatusTools,
    ...frameworkStatusTools,
    ...harnessStatusTools,
    ...organismStatusTools,
    ...realtimeTools,
    ...safetyTools,
    ...componentTools,
  ], io.env ?? process.env)); let skillNotes: string[] | undefined = []; const learnedSkills = await loadLiveLearnedSkillSet({ workspaceRoot, pluginRoots: pluginDirectories, env: io.env ?? process.env, off: hasFlag(args, "--no-learned-skills"), ...(json ? {} : { note: (text: string) => { if (skillNotes === undefined) writeBesideAnswer(io, text); else skillNotes.push(text); } }) }); const isOneSkillLine = oneHeldLine && !isTrusted() && !hasFlag(args, "--no-learned-skills") && learnedSkills.skipped.length === 0; if (!isOneSkillLine) for (const text of skillNotes) writeBesideAnswer(io, text); skillNotes = undefined; /* a broken skill is still named, and a later load speaks for itself */ tools.push(...learnedSkills.registeredTools); toolRuntime.addSearchableTools(learnedSkills.registeredTools); if (!oneHeldLine) process.stderr.write(withheldSkillsNotice(learnedSkills)); const workspaceTransactions = oneShot ? createSafeWorkspaceTransactions(workspaceRoot) : undefined; if (workspaceTransactions !== undefined) { const snapshotTool = createWorkspaceSnapshotTool(workspaceTransactions); tools.push(snapshotTool); toolRuntime.addSearchableTools([snapshotTool]); } // SW-TOOLS-11 + CLTH transactional workspace checkpoints

  // Phase 3C protection: an interactive confirmation gate for destructive/irreversible commands,
  // wired through the runtime's DESIGNED tool-approval seam (`approveTool` on `createOmega`). The
  // chat tools wire `terminal_exec` with `approval: { mode: "always" }`, so the runtime routes EVERY
  // terminal_exec call through `resolveToolApproval` → this handler, which hands the runtime the full
  // command via `request.arguments`. The handler classifies the concrete command with the REAL risk
  // classifier (`classifyOmegaCommandRisk`); low/moderate auto-approve (no prompt), high/critical
  // prompt `io.confirm` (fail-closed). A denial returns a blocked tool result and the session
  // continues. The sandbox denylist/anti-leak still runs at execution time on APPROVED commands, so
  // the 1B hard blocks (rm -rf, .git/.env) stay blocked regardless of confirmation — this gate is the
  // gray zone (risky-but-allowed), never a bypass of the hard blocks.
  const runtimePermissionMode = () => levelInTheCopy(refusedTeamChanges.permissionMode(permissionModeForChatRun(operatorState.permissionMode))); const projectChecks = createProjectCheckMiddleware({ workspaceRoot, isOn: (agentId) => agentId === CHAT_AGENT_ID && verifyTreeController.getMode() !== "off" && !insideBackgroundLane(), mayRun: (command, cwd) => runsUnasked(command, cwd, { isTrusted: refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env }))(), level: runtimePermissionMode(), approvedCommandPrefixes: operatorState.approvedCommandPrefixes }) });
  const sessionEgressHostSources = new Map<string, Set<EgressHostSource>>();
  let saidNotCounted = false;
  const approveTool = makeChatApproveTool({ ...promptIo, sessionToolApprovals: operatorState.approvedToolCalls, swarm }, isTty, mentionSandbox, json, () => operatorState.approvedCommandPrefixes, (file) => undoKeepsDeletedFile(workspaceRoot, file),
  true, // "session" on a command's card covers exactly that line, for the rest of this chat (operatorState.approvedToolCalls)
  runtimePermissionMode,
  // W1-05 durable "always" rules bite in LINE MODE too — same store the TUI overlay saves to and
  // `/permissions rules` lists on this surface, read fresh per approval so a `/permissions revoke`
  // applies immediately; a store whose hash chain fails verification is IGNORED (fail-closed).
  () => {
    const rulesSnapshot = loadApprovalRules(workspaceRoot);
    const notCounted = saidNotCounted ? undefined : earlierRulesNotCounted(rulesSnapshot);
    if (notCounted !== undefined) { saidNotCounted = true; process.stderr.write(`omega chat: ${notCounted}\n`); }
    return rulesSnapshot.chainOk ? rulesSnapshot.rules : [];
  },
  // GATE-CMP-019 — directory trust bites HERE too. This argument was `undefined`, which the gate
  // reads as `?? true`: a directory the operator answered "reduced" for still replayed both
  // remembered auto-approvals (a `/approve <prefix>` session entry and a saved durable "always"
  // rule) the moment the session ran in line mode instead of the TUI. Same decision store, same
  // constructor as the other two assemblies, read fresh per approval.
  refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env })),
  () => operatorState.browserAutonomy, undefined, getSubagents,
  (host, kind) => { recordEgressHostSource(sessionEgressHostSources, host, kind); });
  // GATE-CT-018 — a decline binds the FILE, not just the tool call that asked. Wrapping here (rather
  // than inside the gate) keeps the refusal ABOVE every remembered approval: a saved "always" rule
  // must not outrank a decline the operator gave a moment ago in this same conversation.
  // The calls that may change something, written down before they run: a chat whose process ended in the middle of one says so and does not run it again by itself.
  const claimedSession = (): string => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId;
  const toolClaims = new ToolClaims({
    folder: () => stepsFolder(sessionStore, claimedSession()), session: claimedSession,
    changes: (name) => !tools.some((tool) => tool.name === name && countsAsReadOnlyTool(tool)), describe: describeCall,
    sayNotKept: () => void (io.stderr ?? process.stderr).write(`${CLAIMS_NOT_KEPT}\n`)
  });
  const sayUnknownOutcomes = (): void => {
    const canAsk = person && !oneShot && !json;
    for (const claim of toolClaims.look()) {
      const line = sanitizeExternalTerminalText(outcomeUnknownLine(claim, canAsk));
      if (canAsk) writeOut(io, `\n  ${line}\n`); else (io.stderr ?? process.stderr).write(`omega chat: ${line}\n`);
    }
  };
  const approveToolGoverned = askBeforeRepeat(toolClaims, enforceDeclinedWrites({
    approveTool: withOrchestrationScriptGateRecording(askedEdits.heard(approveTool), autonomyTools.orchestrationScriptRecorder),
    declinedWritePaths: operatorState.declinedWritePaths,
    workspaceRoot,
    permissionMode: runtimePermissionMode,
    editsAllowed: () => operatorState.approvedToolCalls.editFolders.length > 0
  }), (question) => requestChatConfirmation(promptIo, isTty, { ...question, risk: "high", factor: "it may have run already" }));
  // Phase 6B: opt-in default-deny pre-action authorizer. With `--preaction-deny`, every tool call is
  // intercepted BEFORE execution; only tools whose read-only claim counts (`countsAsReadOnlyTool`) are trusted to pass
  // through. The chat-owned Omega runtime module constructs the authorizer and flagship framework
  // organs so this loop stays focused on terminal session orchestration.
  // S5 Glass Mind — PER-RUN TRACE SINK: a shared InMemoryTraceSink accumulates all runtime trace events
  // across turns. Before each turn we snapshot the current event count; after the turn we slice from
  // that index to construct a per-turn view for /why attribution. Additive: no behavior change, no extra
  // output. The sink is passed into createOmega so the runtime writes into it automatically.
  const sharedTraceSink = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
  const atifOutputPath = resolveAtifPath(args, chatEnv);
  const detectedCliVersion = cliVersion();
  const envOmegaVersion = chatEnv.OMEGA_VERSION?.trim();
  const atifCliVersion = detectedCliVersion !== "0.0.0-dev"
    ? detectedCliVersion
    : (envOmegaVersion !== undefined && envOmegaVersion.length > 0 ? envOmegaVersion : detectedCliVersion);
  const atifRecorder: AtifTrajectoryRecorder | undefined = atifOutputPath !== undefined
    ? createAtifTrajectoryRecorder({
        outputPath: atifOutputPath,
        sessionId: () => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId,
        agentName: "omega",
        agentVersion: atifCliVersion,
        modelName: model,
        ...(launchEffort?.raw !== undefined ? { reasoningEffort: launchEffort.raw } : {}),
        tools,
        priceUsage: (usage, responseModel, serviceTier) => {
          const targetModel = responseModel ?? model;
          const priced = priceChatTurn({
            providerId: activeProviderId,
            usage,
            call: serviceTier === undefined ? {} : { serviceTier },
            model: targetModel,
            ...(activeProvider.route !== undefined ? { route: activeProvider.route } : {})
          });
          if (priced?.usd !== undefined) return { usd: priced.usd };
          const estimated = estimateChatTurnCostUsd(activeProviderId, usage, targetModel, vendorInUse());
          return estimated !== undefined ? { usd: estimated } : undefined;
        }
      })
    : undefined;
  let activeTurnTraceBuffer: TraceEvent[] | undefined; const firstPieces = createFirstPieces(); firstPieces.listen(sharedTraceSink); createRefusedPictures((line) => { process.stderr.write(`omega chat: ${line}\n`); }).listen(sharedTraceSink); const capturingTraceSink = createCapturingTraceSink(sharedTraceSink, () => activeTurnTraceBuffer); const turnActivityTrace = createChatCommandTurnTrace(capturingTraceSink, eventsOutput !== undefined || atifRecorder !== undefined);
  const rsiEnabled = hasFlag(args, "--rsi");

  // GATE-CMP-019 (twin) — the directory-trust CORE/SEAM DELTA names TWO relaxations "reduced" is
  // meant to withhold: the remembered terminal auto-approvals above, and folding UNTRUSTED repo
  // instruction files (AGENTS.md/CLAUDE.md/…) into the system prompt. The TUI passes this; line mode
  // did not, so a reduced directory's CLAUDE.md was still read to the model here. Fresh per read, so
  // a mid-session decision applies to the next `/instructions reload`.
  const instructionFileEvents = new InstructionFileEvents(); let instructionTrust = false; // the gate the cached prompt was built with
  // A reload passes `fresh`: a new config load applies this moment's trust to the project config's setup fields.
  const readProjectInstructions = (fresh = false) => collectProjectInstructions({
    workspaceRoot,
    cwd: instructionFileCwd(workspaceRoot),
    env: io.env ?? process.env,
    touchedPaths: instructionFileEvents.touchedPaths,
    config: fresh ? loadChatConfig(workspaceRoot, io.env ?? process.env) : config,
    trustAllowsFileInstructions: instructionTrust = directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env })
  });
  let projectInstructionStatus = readProjectInstructions();
  let projectInstructionText = projectInstructionSystemText(projectInstructionStatus);
  // TUI-B08 (X15) — one launch line when trust keeps the instruction files out (it used to be silent). Line mode
  // has no /trust, so it names the flag that re-decides; on stderr, so a --json stream stays one record per line.
  const withheldLine = directoryTrustWithheldLine(directoryTrustWithheldFiles(projectInstructionStatus), "omega chat --trust-directory trusted (at a terminal)");
  if (withheldLine !== undefined && !oneHeldLine) process.stderr.write(`omega chat: ${withheldLine}\n`); const heldLine = !oneHeldLine || isTrusted() ? undefined : heldFromFolderLine({ instructionFiles: directoryTrustWithheldFiles(projectInstructionStatus), memory: isMemoryHeld, skills: learnedSkills.withheldFiles?.length ?? 0, storedSkills: isOneSkillLine && learnedSkills.stored && (learnedSkills.withheld ?? learnedSkills.projectWithheld) !== undefined }, plainStart ? "/trust" : "omega", !plainStart); if (heldLine !== undefined && !plainStart) process.stderr.write(`${heldLine}\n`);
  let lineRunInput: RunInput | undefined; let onPageLook: OnPageLook | undefined; const unseenPages = new Set<string>();
  const posture = chatApprovalPosture(runtimePermissionMode, refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot, env: io.env ?? process.env })), { env: io.env ?? process.env, profile: promptIo.getPermissionProfile, root: () => workspaceRoot });
  const refusedAnswers = person && !oneShot ? createRefusedAnswers((refused) => renderRefusedAnswer(io, refused, chatRichEnabled(rich, operatorState), refusedAnswers?.isPrinted(refused.answer))) : undefined;
  const { createChatOmegaRuntime } = await import("./chat/omega-runtime.js");
  const {
    app,
    preActionAuthorizer,
    preactionDeny,
    flagshipOrgans,
    forgeEnabled, forgeTools,
    composeAgentInstructions,
    toolSurface, reducedRunStop
  } = createChatOmegaRuntime({ // refusedAnswers: a person sees an answer that the check refused (chat/refused-answer.ts); a one-shot run prints one answer
    args,
    cfgArgs,
    provider: reasoningProvider,
    getProvider: () => activeProvider,
    model: activeProviderId,
    tools,
    // MCP servers are operator-enabled; Omega MCP v3.1 smart routing auto-defers >12 MCP tools behind tool_search unless opted out.
    oneShot, personAtTerminal: person, ...(refusedAnswers !== undefined ? { onAnswerRefused: (run, refused) => run !== undefined && run.input === lineRunInput && refusedAnswers.refused(refused) } : {}), onAnswerCheck: (run) => run !== undefined && run.input === lineRunInput ? noteAnswerCheck() : undefined,
    alwaysVisibleToolNames: [
      ...chatSurfaceOperatorToolNames({ // as in the full-screen chat: a large catalog waits behind `tool_search`, saved forged tools too
        mcpToolNames: [...mcpToolNames],
        forgedToolNames: tools.filter(isForgedTool).map((tool) => tool.name),
        ...(toolRuntime.mcpSmartRouting !== undefined ? { smartRouting: toolRuntime.mcpSmartRouting } : {}),
      }),
      ...learnedSkills.registeredTools.map((tool) => tool.name),
      ...(autonomyTools.orchestrationRuns !== undefined && tools.some((tool) => tool.name === ORCHESTRATION_SCRIPT_TOOL_NAME)
        ? [ORCHESTRATION_SCRIPT_TOOL_NAME] : []),
    ],
    // Benchmark hard isolation attests the exact inventory, so it keeps the full surface here too.
    hardIsolationProven: toolRuntime.hardIsolationProven, forgeHost: { workspaceRoot, toolSearch: toolRuntime, writeReceipt: (text) => writeOut(io, text), writeNote: (text) => { if (json) (io.stderr ?? process.stderr).write(text); else writeBesideAnswer(io, text); } }, // forgeHost: the forge's store directory, the tool_search index and its startup lines (chat-forge-wiring.ts)
    memory, ...(savedFacts === undefined ? {} : { memoryOfRuns: withoutFactsInBlock(memory, savedFacts) }),
    cardFacts: () => operatorState.approvedToolCalls.facts.seenBy(toolRuntime.browserProvider), outsideFiles: () => operatorState.approvedToolCalls.outside,
    approveTool: approveToolGoverned, onPageLook: (page, seen, row) => onPageLook?.(page, seen, row), onPageUnseen: (line, isToCheck) => { if (isToCheck !== true || (!oneShot && person)) unseenPages.add(line); },
    // Plan mode reaches the gate for EVERY writer, and a reduced directory for every network tool.
    ...posture, approvalRequired: repeatNeedsApproval(toolClaims, posture.approvalRequired),
    sandboxFactory,
    // The runtime writes into the SAME shared sink `/why` reads back, and — only when an
    // operator configured a collector or a trace file — into the egress beside it. The activity
    // adapter observes only the foreground run's existing lifecycle, never its draft content.
    trace: teeWithDefaultTraceEgress(turnActivityTrace),
    isTty, projectChecks: projectChecks.middleware, editHistory: { undoStack: editUndoStack, redoStack: editRedoStack, reply: () => editReply, filesRead, isPerson: isTty && !json && io.oneShot !== true && io.nobodyAnswers !== true },
    json, ...chatReducedRunStopOption(io, isTty, workspaceRoot), // nobody can answer: a reduced directory stops the run at its first command or network tool
    onLifecycleHookAudit: createFolderWarner({ workspaceRoot, env: io.env ?? process.env }, (line) => { beside.say(`omega chat: ${line}\n`); }, (line) => { (io.stderr ?? process.stderr).write(`omega chat: ${line}\n`); }), io: { ...io, getPermissionProfile: promptIo.getPermissionProfile } // skipped .omega/hooks.json entries, once per error set
  });
  runtimeFlagshipOrgans = flagshipOrgans;
  runtimeForgeEnabled = forgeEnabled;
  runtimePreactionDeny = preactionDeny;
  const effectiveEnv = io.env ?? process.env;
  const verifyTreeController: VerifyTreeController = createVerifyTreeController({
    initialMode: resolveVerifyTreeMode({ args, env: effectiveEnv, config }),
    env: effectiveEnv,
    persistToUserConfig: isInteractiveChatIo(io)
  });
  const explicitMemoryStorePath = valueAfter(args, "--memory-store");
  const memoryScopedTrajectoryStore =
    explicitMemoryStorePath !== undefined && config.trajectdb?.storePath === undefined
      ? path.join(path.dirname(path.resolve(workspaceRoot, explicitMemoryStorePath)), "trajectories.jsonl")
      : undefined;
  const vitestIsolatedTrajectoryStore =
    memoryScopedTrajectoryStore === undefined
    && process.env["VITEST"] !== undefined
    && io.env?.["OMEGA_HOME"] === undefined
    && io.env?.["HOME"] === undefined
    && config.trajectdb?.storePath === undefined
    && userId === undefined
      ? path.join(workspaceRoot, ".omega", "trajectories.jsonl")
      : undefined;
  const echoBackendOnly = valueAfter(args, "--backend")?.trim().toLowerCase() === "echo"
    && config.trajectdb?.storePath === undefined
    && effectiveEnv["OMEGA_TRAJECTDB_URL"] === undefined
    && effectiveEnv["TRAJECTDB_URL"] === undefined;
  const trajectDbBridge = pastTurnsWithoutDeletedChats(pastTurnsWithPlace(createTrajectDbBridge({
    workspaceRoot,
    env: effectiveEnv,
    ...(userId !== undefined ? { userId } : {}),
    ...(config.trajectdb !== undefined ? { config: config.trajectdb } : {}),
    ...(memoryScopedTrajectoryStore !== undefined
      ? { storePath: memoryScopedTrajectoryStore }
      : vitestIsolatedTrajectoryStore !== undefined
        ? { storePath: vitestIsolatedTrajectoryStore }
        : {}),
    persistConfig: isInteractiveChatIo(io), notice: (line) => { (io.stderr ?? process.stderr).write(`${line}\n`); }
  }), wordsOfChats), memory, () => dropWhatWasDeleted(sessionStore, sessionRecord.id)); pastTurnsFile = trajectDbBridge.storePath;
  if (
    io.provider === undefined
    || effectiveEnv["OMEGA_TRAJECTDB_URL"] !== undefined
    || (config.trajectdb !== undefined && ownField(config.trajectdb, "url") !== undefined)
  ) {
    void trajectDbBridge.warmupAutoDetect();
  }
  let livingMemoryCoordinator: LivingMemoryCoordinator | undefined;
  let lineSlashCommandsFn: () => readonly string[] = () => [];
  const ownTemporaryFolder = haveOwnTemporaryFolder(mentionSandbox);
  const lineChatEnvironment = (detail?: "compact" | "detailed"): ChatOperatingEnvironment => {
    const replyLanguageInstruction = localeReplyInstruction(resolveOmegaReplyLocale(effectiveEnv, operatorState.locale));
    const base: ChatOperatingEnvironment = {
      cwd: workspaceRoot,
      model: activeProviderId,
      permissionMode: operatorState.permissionMode,
      browserAutonomy: operatorState.browserAutonomy,
      toolSurface, ownTemporaryFolder,
      ...(replyLanguageInstruction !== undefined ? { replyLanguageInstruction } : {}),
      ...(userId !== undefined ? { userId } : {}), ...(isInteractiveChatIo(io) && !json && !oneShot && io.oneShot !== true ? { answerFromRecalledEvidence: false } : {}) // a person gets the notes without the order to answer "not in memory", as in the full screen
    };
    if (oneShot || io.oneShot === true || toolSurface.mode === "lean") {
      return base;
    }
    const mcpServers: OmegaTuiSelfAwarenessMcpServer[] = mcpDiagnostics.map((diag) => ({
      name: diag.name,
      status: diag.status === "imported" ? "connected" : "unavailable",
      ...(diag.status === "imported" ? { toolCount: diag.toolCount } : {})
    }));
    const vtStats = verifyTreeController.getStats();
    const tdbStatus = trajectDbBridge.getStatus();
    const tdbUrl = ownField(tdbStatus, "url");
    const lmTelemetry = livingMemoryCoordinator?.telemetry();
    const selfAwareness: OmegaTuiSelfAwarenessInput = {
      surface: "cli",
      registeredSlashCommands: lineSlashCommandsFn(),
      model: activeProviderId,
      workspacePath: workspaceRoot,
      permissionMode: operatorState.permissionMode,
      mcpServers,
      mcpToolCount: mcpToolNames.size,
      ...(toolRuntime.mcpSmartRouting !== undefined ? {
        mcpSmartRouting: {
          active: toolRuntime.mcpSmartRouting.active,
          deferredCount: toolRuntime.mcpSmartRouting.deferredCount,
          totalMcpTools: toolRuntime.mcpSmartRouting.totalMcpTools,
          savedTokens: toolRuntime.mcpSmartRouting.savedTokens,
          savingsPct: toolRuntime.mcpSmartRouting.savingsPct
        }
      } : {}),
      loadedSkills: learnedSkills.entries.map((entry) => entry.name),
      forgedTools: forgeTools,
      hooks: inspectTuiSelfAwarenessHooks(workspaceRoot, io.env ?? process.env),
      memory: {
        enabled: true,
        learningEnabled: resolveLearningEnabled(cfgArgs),
        scopes: userId !== undefined && userId.length > 0 ? ["session", "user", "workspace"] : ["session", "workspace"]
      },
      ...(lmTelemetry !== undefined ? {
        livingMemory: {
          enabled: lmTelemetry.enabled,
          autoRecall: lmTelemetry.enabled,
          autoCapture: lmTelemetry.enabled,
          recallCount: lmTelemetry.recallCount,
          episodesCaptured: lmTelemetry.episodesCaptured,
          episodesSinceLastDream: lmTelemetry.episodesSinceLastDream,
          dreamCount: lmTelemetry.dreamCount,
          dreamReady: lmTelemetry.dreamReady
        }
      } : {}),
      verifyTree: {
        mode: vtStats.mode,
        ...(vtStats.lastReceipt !== undefined ? { lastVerdict: vtStats.lastReceipt.verdict } : {}),
        totalRuns: vtStats.totalRuns,
        totalRollbacks: vtStats.totalRollbacks
      },
      trajectDb: {
        connected: tdbStatus.connected,
        ...(tdbUrl !== undefined ? { url: tdbUrl } : {}),
        storePath: tdbStatus.storePath,
        totalTrajectories: tdbStatus.totalTrajectories,
        recallEnabled: tdbStatus.recallEnabled
      },
      instructionFiles: {
        loaded: projectInstructionStatus.sources
          .filter((source) => source.included && source.kind === "file")
          .map((source) => source.path ?? source.title),
        withheldCount: projectInstructionStatus.sources.filter(
          (source) => !source.included && source.omittedReason === "not trusted"
        ).length
      },
      sandbox: {
        mode: toolRuntime.hardIsolationProven ? "docker" : "local workspace",
        isolated: toolRuntime.hardIsolationProven
      },
      browser: {
        available: tools.some((tool) => tool.name === "browser_open"),
        autonomy: operatorState.browserAutonomy
      },
      deployCliAvailable: true
    };
    return {
      ...base,
      tuiSelfAwareness: selfAwareness,
      ...(detail !== undefined ? { tuiSelfAwarenessDetail: detail } : {})
    };
  };
  const initialChatAgent = chatAgent(activeProviderId, tools, projectInstructionText, lineChatEnvironment());
  let memberBaseAgentSpec: AgentSpec = initialChatAgent.spec;
  let lastLineBaseInstructions: string = initialChatAgent.spec.instructions;
  let refreshMemberToolBridge = (): void => {}; let memoryBlockSection = ""; // the project memory-block section the composed prompt ends with ("" sends none)
  const composeChatAgent = (next: ReturnType<typeof chatAgent>): ReturnType<typeof chatAgent> => ({
    ...next,
    spec: {
      ...next.spec,
      instructions: withChatMemoryBlockSection(learnedSkills.composeInstructions(composeAgentInstructions(next.spec.instructions)), memoryBlockSection),
      // Registered for a folder that withholds its skills: load_skill joins the request once a trust decision loads one.
      ...(learnedSkills.tools.length === 0 && learnedSkills.registeredTools.length > 0 && next.spec.tools !== undefined ? { tools: next.spec.tools.filter((name) => name !== LOAD_SKILL_TOOL_NAME) } : {})
    }
  });
  let agent = composeChatAgent(initialChatAgent);
  let composedMode = operatorState.permissionMode; // the approval mode this prompt names
  app.registerAgent(agent);
  /** Take a prompt composed for this chat: the refreshes before a turn know it as its own. */
  const adoptComposedAgent = (next: ReturnType<typeof chatAgent>): void => {
    memberBaseAgentSpec = next.spec;
    lastLineBaseInstructions = next.spec.instructions;
    composedMode = operatorState.permissionMode;
    agent = composeChatAgent(next);
    app.registerAgent(agent);
    refreshMemberToolBridge();
  };
  const composeAgentAgain = (): void => adoptComposedAgent(chatAgent(activeProviderId, tools, projectInstructionText, lineChatEnvironment()));
  const renderProjectPrompt = (text: string | undefined) => chatAgent(activeProviderId, tools, text, lineChatEnvironment()).spec.instructions; const instructionTrustChanged = () => instructionTrust !== directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env });
  const reloadProjectInstructions = (): typeof projectInstructionStatus => {
    projectInstructionStatus = readProjectInstructions(true);
    const previous = projectInstructionText;
    projectInstructionText = projectInstructionSystemText(projectInstructionStatus);
    const wasDefaultBase = memberBaseAgentSpec.instructions === lastLineBaseInstructions;
    memberBaseAgentSpec = refreshInstructionSpec(memberBaseAgentSpec, previous, projectInstructionText, renderProjectPrompt);
    if (wasDefaultBase) lastLineBaseInstructions = memberBaseAgentSpec.instructions;
    agent = composeChatAgent({ ...agent, spec: memberBaseAgentSpec });
    app.registerAgent(agent);
    refreshMemberToolBridge();
    return projectInstructionStatus;
  };
  // Directory trust changed in this session (`/trust`, or a decision another process records): read the learned skills
  // again so a project skill the folder withheld reaches the index and load_skill before the next model turn.
  const refreshLearnedSkills = async (): Promise<readonly string[]> => {
    if (!learnedSkills.trustChanged()) return [];
    const before = new Set(learnedSkills.entries.map((entry) => entry.name));
    await learnedSkills.reload();
    agent = composeChatAgent({ ...agent, spec: memberBaseAgentSpec });
    app.registerAgent(agent);
    refreshMemberToolBridge();
    return learnedSkills.tools.length > 0 ? learnedSkills.entries.map((entry) => entry.name).filter((name) => !before.has(name)) : [];
  };

  const sessionRuntime = await createChatSessionRuntime({
    args,
    workspaceRoot,
    io,
    agent: agent.spec,
    rsiEnabled
  });
  const {
    sessionId,
    projectId,
    sessionStore,
    sessionRecord,
    history,
    restoredTurns: liveRestoredTurns, restoredTurnCount,
    restoredInputHistory
  } = sessionRuntime; const restoredTurns = liveRestoredTurns + restoredTurnCount.summarized + restoredTurnCount.uncountedSummaries; // a resumed fold counts its summary
  instructionFileEvents.restore(sessionId, sessionRecord, sessionStore, workspaceRoot); const notSavedNotice = json ? undefined : chatSessionNotSavedNotice(sessionRecord.id); if (notSavedNotice !== undefined) writeOut(io, `${notSavedNotice}\n`);
  activeElasticSessionId = sessionId;
  activeToolSessionId = sessionId;
  activeToolProjectId = projectId;
  realtimeAttachment = restoreRealtimeAttachment(sessionRecord);
  operatorState.title = sessionRuntime.restoredTitle ?? operatorState.title;
  taskTreeReceipts = [...restoreTaskTreeReceipts(sessionRecord)];
  const mayReadTree = wordsOfChats.ofWindow(() => taskTreeReceipts, ({ id }) => id), treesForModel = () => taskTreeReceipts.filter(mayReadTree); autonomyTools.attachTaskTreeReceipts(treesForModel, () => taskTreeReceipts.length); wordsOfChats.chatOpened();
  if (sessionRuntime.restoredRsiSpec !== undefined) {
    memberBaseAgentSpec = restoreInstructionSpec(sessionRuntime.restoredRsiSpec, projectInstructionText, renderProjectPrompt);
    agent = composeChatAgent({ ...agent, spec: memberBaseAgentSpec });
    app.registerAgent(agent);
  }
  let pendingLineSwarmCoordinatorTurn = false; refreshMemberToolBridge = () => {
    const nestingDepth = resolveSocietyDepth(cfgArgs);
    memberToolBridge.configure({
      ...(nestingDepth !== undefined && nestingDepth > DEFAULT_MAX_DEPTH ? { nestingDepth } : {}),
      runtime: { ...trackMemberInstructionFiles(app.runtime, () => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, instructionFileEvents), providers: app.runtime.providers },
      // Members are sent their own tools, so their prompt is rendered for those tools.
      baseAgent: chatMemberBaseAgentSpec(memberBaseAgentSpec, memberSafeTools(tools), memoryBlockSection),
      tools,
      sessionId,
      workspaceId: projectId,
      ...(userId !== undefined ? { userId } : {}), ...(resolveSocietyMemberCopiesFromArgs(cfgArgs) ? { memberCopies: chatSocietyMemberCopyTools({ workspaceRoot, tools }) } : {}), writing: teamWriting({ workspaceRoot, tools, places: swarm.places, worktrees: () => swarmWorktreeNow(workspaceRoot, io.env ?? process.env), level: runtimePermissionMode, history: { undoStack: editUndoStack, redoStack: editRedoStack, reply: () => editReply }, ...(isTty && io.nobodyAnswers !== true ? { confirm: refusedTeamChanges.watch((request) => requestChatConfirmation(promptIo, isTty, request)) } : {}), say: (line) => { process.stderr.write(`\n${line}\n`); } }), ensureModelProvider: (desiredModel) => ensureLineSwarmWorkerModelProvider({ desiredModel, providers: app.runtime.providers, fallbackVendor: vendorInUse() ?? askedBackend, injectedProvider: io.provider !== undefined ? activeProvider : undefined, overrides: memberToolBridge.delegateSociety.controls.getMemberRouteOverrides(), workspaceRoot, args, io }),
    });
  };
  let autoStartProvider: ModelProvider | undefined;
  const goOnWith = (nextProvider: ModelProvider, nextModel: string | undefined, vendor?: string): void => {
    const nextProv = decorateReasoningProvider(nextProvider, vendor);
    registerChatWorkflowRuntimeProvider(app.runtime.providers, nextProv);
    if (autoStartProvider !== undefined && nextProv !== autoStartProvider) autoStartProvider = undefined;
    activeProvider = nextProv;
    model = nextModel ?? nextProv.id; sayLeftOutLimit();
    activeProviderId = nextProv.id;
    composeAgentAgain();
  };
  onPreviousDefault(startupProvider, (next) => {
    rulesInUse.admit(next.provider, backendRulesCheck(next, chatEnv, vendorInUse() ?? activeProviderId));
    goOnWith(next.provider, next.model);
  });
  // Keep the saved sign-in as the first auto-model route. Once a turn or an explicit
  // rebind moves away from it, normal paid-key ranking resumes.
  autoStartProvider = autoModelMode ? activeProvider : undefined;
  refreshMemberToolBridge(); const memoryBlockSend = resolveChatMemoryBlockSend(cfgArgs); const readStanding = standingSectionReader({ memory, scope: () => ({ projectId, agentId: CHAT_AGENT_ID }), send: memoryBlockSend, rules: { env: io.env ?? process.env, workspaceRoot, whose: userId }, facts: savedFacts }); const refreshChatMemoryBlockSection = async (opening?: string): Promise<void> => { const standing = await readStanding(opening); if (standing === memoryBlockSection) return; memoryBlockSection = standing; agent = composeChatAgent({ ...agent, spec: memberBaseAgentSpec }); app.registerAgent(agent); refreshMemberToolBridge(); }; // read each turn, so a block made mid-session reaches the next turn
  // Phase 2B control switch: lifelong-learning capture/promotion is ON by default and disabled by
  // `--no-learning` (alias `--learning off`). With it OFF, a correction is NOT captured/promoted, so
  // no convention record is written and later sessions recall nothing — the falsifiable control that
  // proves the learning gain is the LEARNING, not the base model.
  const learningEnabled = resolveLearningEnabled(cfgArgs);
  wordsOfChats.whenThePlaceChanges(() => forgetEpisodes(app.runtime.embodiment?.memory)); livingMemoryCoordinator = createLivingMemoryCoordinator({
    memory,
    projectId,
    workspaceRoot,
    agentId: CHAT_AGENT_ID,
    ...(userId !== undefined ? { userId } : {}),
    enabled: learningEnabled,
    dreamStateDir: path.join(workspaceRoot, ".omega"),
    trajectDb: trajectDbBridge
  });
  void livingMemoryCoordinator.refreshDreamHistory();
  // Phase 3B recovery: a chat turn that fails on a TRANSIENT provider error (5xx / dropped connection
  // / rate limit / timeout) is retried with bounded exponential backoff so a provider blip does not
  // kill the session; a non-transient error (4xx / auth / content policy) fails the turn immediately,
  // and an interrupt is never retried. `--max-retries N` (default 3; 0 disables) sets the budget;
  // `--retry-window S` optionally keeps a trace-free turn pending after that budget.
  const maxRetries = resolveMaxRetries(cfgArgs, io.env ?? process.env);
  const retryWindowMs = resolveRetryWindowMs(cfgArgs, io.env ?? process.env);
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastAssistantMessage = sessionRuntime.lastAssistantMessage;
  const setupCompleted = config.setup?.completedAt !== undefined;
  if (io.answerOnly === true) mcpNotes.forEach((note) => process.stderr.write(`  ${note}\n`)); // a server that is missing changes the answer
  else renderChatSessionStart({
    io,
    json,
    agentId: agent.spec.id,
    model, requestedModel: requestedModel?.name,
    workspaceRoot,
    projectId,
    sessionId,
    durableRunId: sessionRecord.id,
    restoredTurns: liveRestoredTurns, restoredTurnCount, unreadNote: io.oneShot === true ? undefined : [unreadMessagesNote(sessionRecord), sessionOpenElsewhereNote(sessionId, io.env ?? process.env), turnsRemovedNote(sessionRecord), isTty && !json ? openKeptAnswers(operatorState.approvedToolCalls, { store: sessionStore, recordId: sessionRecord.id, workspaceRoot, env: io.env ?? process.env, mode: operatorState.permissionMode }) : undefined].filter((note) => note !== undefined).join("\n  ") || undefined,
    mcpNotes,
    setupConfigured: setupCompleted,
    keylessFallback, ...(plainStart ? { person: io.sessionStore === undefined && chattedBefore(Date.now(), io.env ?? process.env) ? "returning" : "first-start" } : {})
  });
  sayUnknownOutcomes();
  let sandboxLine: string | undefined; if (!json && isTty && restoredTurns === 0 && io.oneShot !== true) {
    // Fresh startup, before the first command: one Sandbox: line, only where chat's own shell runs here without a mount
    // namespace or the workspace's project asks for a network-none sandbox this host cannot confine (chatSandboxStartLine);
    // detail: omega doctor sandbox.
    const networkNoneNotice = await chatSessionSandboxStartLine(workspaceRoot, (project) => chatSandboxNetworkHost(project, io.sandboxNetworkHost), chatOwnShell(workspaceRoot, toolRuntime, io), chatOrchestrationScriptsRequested(args, io.env ?? process.env));
    if (networkNoneNotice !== undefined && (!plainStart || networkNoneNotice.includes("this project's"))) writeOut(io, `  ${networkNoneNotice}\n`); sandboxLine = networkNoneNotice;
  }
  if (plainStart) writeOut(io, `  ${startSafetyLine({ mode: levelInFolder(operatorState.permissionMode, { workspaceRoot, env: io.env ?? process.env }), trusted: directoryTrustAllowsRelaxations({ workspaceRoot, env: io.env ?? process.env }), sandboxLine, place: startWithoutQuestion(workspaceRoot, io.env ?? process.env), withheldFiles: directoryTrustWithheldFiles(projectInstructionStatus), held: heldLine, trustFix: "/trust" })}\n`); const gitLeftAlone = saysGitLeftAlone(workspaceRoot);
  if (!json && isTty && restoredTurns === 0 && !setupCompleted && io.oneShot !== true && (!plainStart || keylessFallback)) {
    // Setup-mode guidance is only needed before setup is complete; the Sandbox: line above remains useful afterward.
    const setupBackend = chatProviderBackendId(valueAfter(cfgArgs, "--backend"));
    const { buildChatSetupRequiredGuidance, formatChatSetupRequiredGuidance } = await import("./chat/setup-surface.js"); writeOut(io, formatChatSetupRequiredGuidance(buildChatSetupRequiredGuidance({
      workspaceRoot,
      projectId,
      config,
      backend: setupBackend,
      model,
      hasMcpServers: (config.mcpServers?.length ?? 0) > 0,
      preactionDeny,
      cause: "project-config",
      detail: "Project chat setup has not completed; run the setup action below before relying on this session for release work.",
      providerReady: true
    }), false));
  }

  let turn = 0; let heardOperator = false;
  // X6: session cost/token accumulation. Per-turn usage flows on RunOutput.usage; we sum it and (when
  // the model's price is known) a USD estimate, surfaced as a per-turn card + the `/cost` command.
  const sessionCost: ChatSessionCost = { inputTokens: 0, outputTokens: 0, usd: 0, priced: false, unpricedTurns: 0, unpricedReasons: [] }; const liveSessionEntry = !ownsProcessSignals || oneShot || json ? undefined : registerLiveSession({ sessionId, workspace: workspaceRoot, surface: "line", env: io.env ?? process.env, approvalsTracked: false, messaging: liveSessionMessagingEnabled(io.env ?? process.env), messageRefusal: () => chatSendRefusal(mentionSandbox, io.env ?? process.env) }); const liveSessionTimer = liveSessionEntry === undefined ? undefined : setInterval(() => liveSessionEntry.update({ sessionId: liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, state: turnInFlight ? "working" : "idle", costUsd: sessionCost.usd, costPriced: sessionCost.priced }), 1000); liveSessionTimer?.unref?.(); if (liveSessionEntry !== undefined) liveSessionEntry.onMessage((message) => { inputCoordinator.inject(`[message from session ${message.fromSessionId}]\n${message.text}`); }); if (liveSessionEntry !== undefined) showAnotherChatNotice(args, io, workspaceRoot, sessionId); // the live view (`omega sessions --live`)
  // The full-screen controller already routes these events. Classic line mode and one-shot/headless
  // launches use the same router, but the OSC-9/title escapes only ever reach a terminal: never in
  // --json, and never into a redirected file or pipe. The router's other sinks still fire.
  const lineNotifySettingsStore = fileNotifySettingsStore(notifySettingsFilePath(io.env ?? process.env));
  const lineNotifyWrite = (sequence: string): void => {
    if (json) return;
    if (isTty && isChatOutputTty(io)) (io.stdout ?? process.stdout).write(sequence);
    else if (process.stderr.isTTY === true) process.stderr.write(sequence);
  };
  const lineNotifyRouter = createNotifyRouter({
    loadSettings: () => lineNotifySettingsStore.load(),
    env: io.env ?? process.env,
    ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
    writeTerminal: (decision) => notifyTerminal(decision, lineNotifyWrite),
    onNotify: (payload) => {
      void runWorkspaceLifecycleHooks({
        workspaceRoot,
        env: io.env ?? process.env,
        event: "Notification",
        reason: payload.kind,
        message: payload.message
      }).catch(() => undefined);
    }
  });
  let lineNotifyTitlePending = false;
  const notifyLine = (event: TuiNotifyEvent): void => {
    lineNotifyTitlePending = lineNotifyRouter(event)?.title !== undefined;
  }; onLineApprovalPrompt = (request) => { notifyLine({ kind: "approval", command: request.origin === undefined ? request.command : `${request.origin} — ${request.command}`, ...(request.hasHiddenControlCharacters === true ? { hasHiddenControlCharacters: true } : {}) }); };
  const sentinelTokenBudget = numericValueAfter(cfgArgs, "--token-budget");
  const sentinelCostBudgetUsd = numericValueAfter(cfgArgs, "--cost-budget-usd");
  const sentinel = new ChatSentinel({
    ...(sentinelTokenBudget !== undefined ? { tokenBudget: sentinelTokenBudget } : {}),
    ...(sentinelCostBudgetUsd !== undefined ? { costBudgetUsd: sentinelCostBudgetUsd } : {})
  });
  // SOC-S2 — side calls (societies, task-tree and background lanes) join `sessionCost` as they finish; budgets bind a society.
  const sessionSpend = createChatSessionSpend({
    cost: sessionCost,
    getModel: () => model,
    priceUsage: (usage, attribution) => priceChatTurn({
      providerId: attribution?.providerId ?? activeProviderId,
      usage,
      model: attribution?.model ?? model,
      route: attribution?.route ?? activeProvider.route, endpoint: attribution === undefined ? endpointInUse() : undefined
    }),
    billed: () => sentinel.status, // S2-spend-b: a society checks the sentinel's own billed totals (thinking tokens included)
    ...(sentinelTokenBudget !== undefined ? { tokenBudget: sentinelTokenBudget } : {}),
    ...(sentinelCostBudgetUsd !== undefined ? { costBudgetUsd: sentinelCostBudgetUsd } : {})
  });

  countUnownedCall = (call) => sessionSpend.add(call.usage, "side", modelCallChild(call.agentId, call));

  // S5 Glass Mind — per-turn state for /why attribution and pre-turn cognition header:
  //   lastRunOutput: the RunOutput from the MOST RECENT completed turn (undefined before any turn runs).
  //   lastTraceSink: a per-turn InMemoryTraceSink sliced from sharedTraceSink after each run, holding
  //     only the trace events from that turn (so /why attributes the correct turn, not the session).
  //   lastCognitionClass: the CognitionClassification computed pre-turn (used for gate-agreement on
  //     the interactive confirm path AND stored additively on the --json turn record).
  let lastCognitionClass: CognitionClassification | undefined;
  lastWorkflowReceipt = restoreWorkflowReceipt(sessionRecord);
  wordsOfChats.chatOpened();
  if (io.sessionStore === undefined) forgetWaitingWork(chatSessionStoreV2Root(resolveSessionStorePath(args, workspaceRoot, io.env ?? process.env)), sessionId); // somebody is back in it
  const backgroundVerificationCommand = config.setup?.commands?.test?.trim() || defaultPackageScriptCommand(workspaceRoot, "test");
  const backgroundRuntime = await createChatBackgroundRuntime({
    app, cards: operatorState.approvedToolCalls.sources,
    provider: reasoningProvider,
    getProvider: () => activeProvider,
    memory, atOnePlace: wordsOfChats.atOnePlace, placeOfLane: wordsOfChats.goesTo, mayReadLane: wordsOfChats.admitsHelper,
    tools,
    io,
    // A lane's approval reads the SAME coordinated input the foreground gate reads — never a second
    // readline on stdin racing the REPL for the operator's next line.
    approvalIo: promptIo,
    isTty,
    json, sayBeside: beside.say,
    sessionStore,
    sessionRecord,
    sessionId,
    projectId,
    ...(userId !== undefined ? { userId } : {}),
    workspaceRoot,
    ...(backgroundVerificationCommand !== undefined ? { verificationCommand: backgroundVerificationCommand } : {}),
    getAgentSpec: () => agent.spec,
    getHistory: () => history,
    // GATE-CT-018 — a lane inherits the conversation's declines.
    declinedWritePaths: operatorState.declinedWritePaths,
    permissionMode: () => operatorState.permissionMode,
    browserAutonomy: () => operatorState.browserAutonomy,
    // The policy object the session's browser tools were built with, so the lanes attest what the tools enforce.
    browserOriginPolicy: toolRuntime.browserOriginPolicy,
    maxRetries,
    sleep,
    getSubagents,
    onLaneUsage: (usage, child) => sessionSpend.add(usage, "lanes", child), onTeamWatch: (event) => swarm.watch(event), onLaneNotice: (event) => { lineNotifyRouter(event); }, onTaskStarted: (task) => laneReports.began(task, "omega"), onTaskSettled: (event) => { laneReports.settled(); const settledLine = settledLanes?.add(event, liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, wordsOfChats.admitsHelper); if (settledLine !== undefined) beside.say(`\n  ${settledLine}\n`); notifyLine({ kind: "lane-settled", laneId: event.task.id, status: event.status, task: event.task.task }); if (event.status === "done" && event.task.worktree !== undefined) notifyLine({ kind: "merge-pending", taskId: event.task.id }); },
    ...(preActionAuthorizer !== undefined ? { preActionAuthorizer } : {})
  });
  const backgroundTasks = backgroundRuntime.tasks; tasksBehind = () => [...backgroundRuntime.tasks];
  backgroundTasksForSocietyStatus = backgroundTasks;
  const waitForRunningBackgroundTasks = backgroundRuntime.waitForRunningBackgroundTasks;
  const startBackgroundTask = backgroundRuntime.startBackgroundTask;
  autonomyTools.attachBackgroundRuntime(helpersForModel(backgroundRuntime, wordsOfChats.admitsHelper, () => treesForModel().map(({ task }) => task)));
  const resumeBackgroundTask = backgroundRuntime.resumeBackgroundTask;
  const pinnedContexts: ChatPinnedContext[] = restorePinnedContexts(sessionRecord); openEditHistory(sessionStore, sessionRecord.id, sessionRecord, { undoStack: editUndoStack, redoStack: editRedoStack });

  const healthRuntime = createChatHealthRuntime({
    workspaceRoot,
    projectId,
    sessionId,
    getSessionId: () => liveChatSessionRef(sessionStore)?.sessionId ?? sessionId,
    tools,
    mcpToolNames,
    mcpConfigured: config.mcpServers?.length ?? 0,
    mcpNotes,
    memoryStore: io.memory === undefined ? resolveMemoryStorePath(args, workspaceRoot, chatEnv) : "injected",
    sessionStore: io.sessionStore === undefined ? resolveSessionStorePath(args, workspaceRoot, chatEnv) : "injected",
    setupConfigured: setupCompleted,
    preactionDeny,
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
    getAgentId: () => agent.spec.id,
    getModel: () => model,
    getProvider: () => activeProvider, getLastExchange: () => lastExchangeOn(app.runtime.providers, activeProvider.id, agent.spec.id, history),
    getProviderId: () => vendorInUse() ?? activeProviderId,
    getTurn: () => turn,
    getHistory: () => history,
    getCost: () => sessionCost,
    getSentinel: () => sentinel.status,
    getBackgroundTasks: () => backgroundTasks,
    getLastRunId: () => lastRunOutput?.id,
    getLastTraceEvents: () => lastTraceSink?.events.length ?? 0,
    getRealtimeAttachment: () => realtimeAttachment,
    getPinnedContexts: () => pinnedContexts,
    getOperator: () => operatorSnapshot(operatorState), getSystemPrompt: () => agent.spec.instructions,
    ...(toolRuntime.getShellReadinessFailure !== undefined ? { getShellReadinessFailure: toolRuntime.getShellReadinessFailure } : {})
  });
  const {
    context: slashCtx,
    registry: slashRegistry,
    completionNames,
    emptyLineWizardCommand
  } = createChatSlashComposition({ sayAtOnce: (line) => { beside.say(`\n  ${line}\n`); return true; }, forgetResults: (id, deletedAt) => { filesRead.forget(id); settledLanes?.forget(id, deletedAt); }, anotherChat: () => { wordsOfChats.anotherChat(); forgetEpisodes(app.runtime.embodiment?.memory); }, chatOpened: wordsOfChats.chatOpened, chatBranched: (from) => filesRead.branchedFrom(from), personMoves: wordsOfChats.personMoves, getHardBudget: () => hardBudget, personTypes: () => person,
    forgottenRecords, ...(oneShot || !stdinIsTerminal ? { sayMemoryUnusable } : {}), keptRules: chatRules(io.env ?? process.env, workspaceRoot, userId), getSessionSpend: () => sessionSpend, // an automatic fold's helper call counts toward /cost and the budgets
    getEgressHosts: () => [...sessionEgressHostSources.keys()].sort(),
    getEgressHostEntries: () => snapshotEgressHostEntries(sessionEgressHostSources),
    args,
    cfgArgs,
    io,
    promptIo,
    getSignal: getControlPromptSignal,
    json,
    isTty,
    usingReadline,
    rich,
    activityIndicatorEnabled,
    workspaceRoot,
    projectId,
    pr: {
      io,
      json,
      workspaceRoot,
      getSignal: getControlPromptSignal,
      confirm: (request) => requestChatConfirmation(promptIo, isTty && !json, request)
    },
    ...(userId !== undefined ? { userId } : {}),
    sessionId,
    config,
    browserOriginPolicy: toolRuntime.browserOriginPolicy, ...chatBrowserControls(toolRuntime),
    provider: reasoningProvider,
    chatVendor,
    app,
    tools,
    mcpToolNames,
    mcpNotes, platformNotes: toolRuntime.platformNotes,
    mcpDiagnostics,
    sandboxPolicyOptions: launchSandboxPolicyOptions,
    getMcpServers: () => {
      const configured = config.mcpServers ?? [];
      const pluginServers = toolRuntime.pluginMcpServers ?? [];
      if (pluginServers.length === 0) return configured;
      const seen = new Set(configured.map((sv) => sv.name.toLowerCase()));
      const extra = pluginServers.filter((sv) => !seen.has(sv.name.toLowerCase()));
      return extra.length > 0 ? [...configured, ...extra] : configured;
    },
    ...(toolRuntime.getShellReadinessFailure !== undefined ? { getShellReadinessFailure: toolRuntime.getShellReadinessFailure } : {}),
    getMcpSmartRouting: () => toolRuntime.mcpSmartRouting,
    verifyTree: verifyTreeController,
    trajectDb: trajectDbBridge,
    livingMemory: livingMemoryCoordinator,
    mentionSandbox,
    previewInputCost: (input) => {
      const price = chatPreviewPrice({ providerId: activeProviderId, model, route: activeProvider.route, endpoint: endpointInUse() });
      return estimateInputPreview(input, mentionSandbox, price, price === undefined ? "price unknown for this model" : undefined, personTypesLines(io) && !json ? { forPerson: true } : {});
    },
    memory, placeOfModel: wordsOfChats.goesTo,
    operatorState,
    sessionStore,
    sessionRecord,
    history,
    restoredInputHistoryEntries: restoredInputHistory.length,
    sessionCost,
    sentinel,
    sentinelTokenBudget,
    sentinelCostBudgetUsd,
    maxRetries,
    getActiveTurnQueueSnapshot: () => activeTurnCommands?.snapshot() ?? emptyChatActiveTurnQueueSnapshot(),
    removeActiveTurnQueueItem: (id) => activeTurnCommands!.removeItem(id),
    editActiveTurnQueueItem: (id, text) => activeTurnCommands!.editItem(id, text),
    clearActiveTurnQueue: () => activeTurnCommands!.clearItems(),
    learningEnabled,
    rsiEnabled,
    flagshipOrgans,
    forgeEnabled, forgeTools,
    preactionDeny,
    editUndoStack, getLastMessage: () => editReply, passedMessages, onRewind: ({ remainingTurns, filesRestored }) => { if (filesRestored) passedMessages.tellBehindTurn(remainingTurns); }, learnedSkillRows: () => learnedSkillRows(learnedSkills), // SW-TOOLS-11: line-mode /skills lists the learned set
    editRedoStack,
    backgroundRuntime,
    getOrchestrationRuns: () => autonomyTools.orchestrationRuns, // /scripts
    backgroundTasks,
    taskTreeReceipts,
    pinnedContexts,
    persistPinnedContexts: () => persistSessionPinnedContexts(sessionStore, resolveLiveChatSessionRecordId(sessionStore, sessionRecord.id), pinnedContexts),
    healthRuntime,
    getModel: () => model, requestedModel: { get: () => requestedModel, set: (next) => { requestedModel = next; } },
    autoModel: { get: () => autoModelMode, set: (next) => { autoModelMode = next; } }, insteadOfDefault: () => insteadOfDefaultIn(accessQuestion),
    setModel: (next) => { model = next; },
    getActiveProviderId: () => activeProviderId,
    getEffortRoute: lineEffortRoute, ...(isTypedAtTerminal(io) ? { goOnWithRoute: async (route: SavedSessionRoute, id: string) => { const now = lineRoute(), env = runningChatEnvironment(workspaceRoot, io); if (sameSessionRoute(route, now) || environmentNamesRoute(env)) return undefined; const barred = await barredRoute(route, workspaceRoot, env, io), there = goOnCommand({ session: id, route: { backend: route.provider, model: route.model === route.provider ? undefined : route.model } }); return barred !== undefined ? sessionRouteLost(route, barred, now) : `This chat ran on ${sessionRouteName(route)}, and your next message goes to ${sessionRouteName(now)}. To go on there, leave with /exit before you send one, then: ${there.command}${andThen(there.note)}`; } } : {}),
    ...(io.provider === undefined ? { openWhereItRan: async (route: SavedSessionRoute, id: string) => { const env = runningChatEnvironment(workspaceRoot, io); return mayOpenAt(route, autoModelMode ? AT_A_PROVIDER : wordsOfChats.goesTo(), env) ? undefined : { stays: sessionRouteStays(route, id, lineRoute().provider, env, { inChat: true, place: wordsOfChats.goesTo() }) }; } } : {}),
    keepRouteIn: async (store, id, env) => { const place = wordsOfChats.goesTo(); if (place !== AT_A_PROVIDER) await saveSessionRoute(store, id, lineRoute(), env, place); },
    setActiveProviderId: (next) => { activeProviderId = next; },
    getActiveRoute: () => ({ backend: switchedVendor ?? startupBackend, provider: vendorInUse() ?? activeProviderId }),
    ...(io.provider === undefined
      ? { activeVendor: { get: () => activeVendor, set: (next: string) => { activeVendor = switchedVendor = askedBackend = next; } } }
      : {}),
    admitProvider: (next, rulesRefuse) => rulesInUse.admit(next, rulesRefuse),
    prepareProvider: decorateReasoningProvider,
    getProvider: () => activeProvider,
    setProvider: (next) => { activeProvider = next; },
    getAgent: () => agent, getMemoryBlockSend: () => memoryBlockSend,
    setAgent: adoptComposedAgent,
    getEnvironment: lineChatEnvironment,
    getProjectInstructionText: () => projectInstructionText,
    getToolSurface: () => toolSurface,
    getProjectInstructionStatus: () => (instructionTrustChanged() ? reloadProjectInstructions() : projectInstructionStatus), // a decision saved by another chat
    reloadProjectInstructions,
    applyDirectoryTrust: async () => {
      // `/trust` decided: the instruction files the preview lists, the skill index and load_skill follow the decision.
      const status = reloadProjectInstructions();
      const loaded = status.sources.filter((source) => source.kind === "file" && source.included).map((source) => source.title);
      const [withheld] = withheldSentence(directoryTrustWithheldFiles(status), "/trust");
      const skills = await refreshLearnedSkills().catch(() => []); const memoryNotes: string[] = []; if (io.memory === undefined) await upgradeChatMemoryFile(resolvedChatMemoryPath, io.env ?? process.env, (line) => { memoryNotes.push(line); }, namedMemory);
      return [...memoryNotes,
        ...(withheld !== undefined ? [withheld] : loaded.length > 0 ? [directoryTrustUsedLine(loaded)] : []),
        ...(skills.length > 0 ? [`Skills used from your next message on: ${skills.join(", ")}.`] : [])
      ];
    },
    getTurn: () => turn,
    setTurn: (next) => { turn = next; },
    getLastAssistantMessage: () => lastAssistantMessage,
    setLastAssistantMessage: (next) => { lastAssistantMessage = next; },
    getLastRunOutput: () => lastRunOutput,
    setLastRunOutput: (next) => { lastRunOutput = next; },
    getLastTraceSink: () => lastTraceSink,
    setLastTraceSink: (next) => { lastTraceSink = next; },
    getLastCognitionClass: () => lastCognitionClass,
    setLastCognitionClass: (next) => { lastCognitionClass = next; },
    getRealtimeAttachment: () => realtimeAttachment, getSocietyBrain: () => sharedSocietyBrain,
    setRealtimeAttachment: (next) => { realtimeAttachment = next; },
    setPendingBackgroundMerge: (next) => { pendingBackgroundMerge = next; },
    getWorkflowOverride: workflowRouteState.getMode,
    setWorkflowOverride: workflowRouteState.setMode,
    getLastWorkflowReceipt: () => lastWorkflowReceipt,
    setLastWorkflowReceipt: (next) => {
      lastWorkflowReceipt = next;
      void persistWorkflowReceipt(sessionStore, sessionRecord.id, next);
    }
  });
  lineSlashCommandsFn = () => slashRegistry.palette().map((entry) => entry.name);
  if (!oneShot && io.oneShot !== true && toolSurface.mode !== "lean" && memberBaseAgentSpec.instructions === lastLineBaseInstructions) {
    composeAgentAgain();
  }
  const dispatchLineCommand = async (line: string, isBesideTurn = false): Promise<boolean> => {
    const command = new AbortController();
    liveSlashCommands.add(command);
    const trimmed = line.trim();
    const slashName = trimmed.startsWith("/") && !beginsWithFile(trimmed) ? trimmed.split(/\s+/u)[0]!.toLowerCase() : undefined;
    const prevMode = operatorState.permissionMode; await dropWhatWasDeleted(sessionStore, sessionRecord.id);
    // The turn that is not finished here can be further, or finished, in another window: its rows come in before anything goes on from here.
    if (!isBesideTurn && turnToGoOn(history) !== undefined && (await goOnFromSavedChat(sessionStore, sessionRecord.id, undefined, io.env ?? process.env)) && !json && !oneShot) writeOut(io, "  Another window went on with this chat. What it wrote is in this one now too; /history shows it.\n");
    if (!isBesideTurn) memoryWorkBegins(memory); const gone = json || oneShot ? undefined : takeSharedSessionNotice(sessionStore, resolveLiveChatSessionRecordId(sessionStore, sessionRecord.id)); if (gone !== undefined) writeOut(io, `  ${gone}\n`);
    try {
      const handled = await slashSignals.run(command.signal, () => slashRegistry.dispatch(line, slashCtx));
      if (slashName !== undefined) {
        chatTelemetry.capture("tui_slash_command", { command_name: slashName, success: handled, surface: chatTelemetrySurface });
        if (slashName === "/resume" || slashName === "/fork" || slashName === "/export") {
          chatTelemetry.capture("tui_session_lifecycle", { action: slashName.slice(1), surface: chatTelemetrySurface });
        }
        if (operatorState.permissionMode !== prevMode && slashName !== "/permission-profile") {
          chatTelemetry.capture("tui_mode_changed", { from_mode: prevMode, to_mode: operatorState.permissionMode, source: "slash", surface: chatTelemetrySurface });
        }
      }
      return handled; } catch (error) { if (!answeredScheduleProblem(error, line, { io, json, script: oneShot || !stdinIsTerminal }) && !answeredMemoryProblem(error, line, { io, json, endsChat: true })) throw error; oneShotFailed ||= oneShot; pipedCommandFailed ||= !stdinIsTerminal; return true; // exits 1
    } finally {
      liveSlashCommands.delete(command);
    }
  };
  const completionSource = createChatCompletionSource({
    commandNames: completionNames,
    listPathEntries: async (dir) => withoutGitIgnoredEntries(workspaceRoot, dir, await listMentionPathEntries(dir, (rel) => mentionSandbox.listFiles(rel))),
    skillMentionNames: learnedSkills.entries
      .map((entry) => sanitizeSkillToken(entry.name))
      .filter((name): name is string => name !== undefined)
  });

  // Two-lane non-destructive steering (lane 2): after a barge-in this carries a marker into the NEXT turn, so the
  // follow-up line is folded as a course-correction over the preserved (partial) work, not a cold-start prompt.
  // Undefined except in the one turn immediately after an interrupt. See chat-steering.ts.
  let steerContext: ArmedSteer | undefined;
  let oneShotFailed = false; const outputLimit = createChatOutputLimit(args, io.env ?? process.env); const outputLimitInUse = () => ({ provider: activeProvider, vendor: vendorInUse() ?? activeVendor, model }); const sayLeftOutLimit = (): void => { const note = outputLimit.note(outputLimitInUse()); if (note !== undefined) process.stderr.write(`omega chat: ${note}\n`); }; // stderr also under --json, before the turn draws
  let hardBudgetExitCode: number | undefined;
  let structuredIoExitCode: number | undefined;
  let lastTurnFailed = false;
  let explicitExit = false; const endsOnReducedStop = (input: string): boolean => { reportReducedRunRefusals({ io, json, turn, line: input, latch: reducedRunStop }); const stop = reducedRunStop.stopped; if (stop !== undefined) { renderReducedRunStop({ io, json, turn, line: input, sessionId: liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, stop }); oneShotFailed = true; } return stop !== undefined; }; // a slash command's nested run that hit a reduced-directory stop ends chat as a model turn's stop does: the record, exit 1
  let typedFolder: TypedFolder | undefined; let homeShortcutArmed = !json && isTty && turn === 0 && history.length === 0;
  let exitAfterActiveTurnCommand = false;
  const bufferedLineQueue = createChatBufferedLineQueueController();
  activeTurnCommands = createChatActiveTurnCommandQueue({
    io,
    json,
    slashCtx,
    slashRegistry,
    stopCommands: CHAT_COMMAND_STOP_COMMANDS,
    loopCommands: CHAT_COMMAND_QUIT_COMMANDS,
    bufferedLineQueue, budgetAtOnce: person,
    onQueueChanged: (snapshot) => {
      refreshActiveTurnActivity?.(snapshot);
    },
    onImmediateCommand: async (activeLine) => {
      if (stopping) return;
      stopActiveTurnActivity?.();
      try {
        slashCtx.pendingTurnInput = undefined;
        slashCtx.replaceLatestTurn = undefined;
        const handled = await dispatchHoldingReducedRunStop(() => dispatchLineCommand(activeLine, true), reducedRunStop); // a stop is held for the turn to end on
        slashCtx.pendingTurnInput = undefined;
        slashCtx.replaceLatestTurn = undefined;
        if (!handled && activeLine.startsWith("/") && detectCorrection(activeLine) === undefined) {
          writeOut(io, renderUnknownSlashCommand(activeLine, slashRegistry.palette(), { json }));
        }
      } finally {
        refreshActiveTurnActivity?.();
      }
    },
    onLoopCommand: () => {
      explicitExit = true;
      exitAfterActiveTurnCommand = true;
    }
  }); setup.release = undefined; try { // closed by the `finally` after the loop: the MCP children and lanes are stopped on a throw too
  // W2-08 — line-mode chat ticks the scheduler store at input boundaries so clock-due
  // scheduled prompts fire as real turns. Keep them separate from operator input so they cannot
  // enter the multiline assembler, active-turn command queue, or physical approval reader.
  // A surface beacon tells the schedule daemon to defer while this terminal owns firing.
  const scheduledPrompts: { readonly id: string; readonly prompt: string }[] = []; const scheduleStore = () => workspaceScheduledTaskStore(workspaceRoot, io.env ?? process.env, saySchedulesNotSaved(io), userId); const personAtTerminal = !json && isTty && stdinIsTerminal && io.oneShot !== true; const scheduledRuns = new ScheduledRuns((reason) => { const notice = scheduleNotSavedNotice(reason); if (json) (io.stderr ?? process.stderr).write(`${notice}\n`); else writeOut(io, `\n  ${notice}\n`); }); const settleScheduledRuns = (running: (task: ScheduledTask) => boolean): void => { try { scheduledRuns.settle(scheduleStore(), Date.now(), running); } catch { /* the file cannot be read: the marks stay */ } };
  const markScheduleSurfaceAlive = createScheduleSurfaceBeaconWriter({ workspaceRoot, surface: "chat-line", env: io.env ?? process.env });
  const reportedScheduleRefusals = new Map<string, string>(), toldToWait = new Set<string>();
  let lastScheduleTickAt = 0;
  // In a folder that is not trusted the repo's `.omega/scheduled-tasks.json` is not drained: the store is this
  // session's own schedules (workspaceScheduledTaskStore). One plain notice says what was withheld.
  let omegaWithheldNoticeShown = false;
  const tickLineModeSchedules = async (): Promise<void> => {
    const nowMs = Date.now();
    if (nowMs - lastScheduleTickAt < 1_000) {
      return;
    }
    lastScheduleTickAt = nowMs;
    markScheduleSurfaceAlive(nowMs);
    if (!omegaWithheldNoticeShown && !workspaceOmegaStoresTrusted({ workspaceRoot, env: io.env ?? process.env })) {
      omegaWithheldNoticeShown = true;
      const notice = workspaceOmegaWithheldNotice(workspaceRoot);
      if (notice !== undefined && !json) writeBesideAnswer(io, `\n  ${notice}\n`);
    }
    try {
      if (personAtTerminal) for (const task of scheduledRuns.cutOff(scheduleStore(), nowMs, processIsGone)) writeOut(io, `\n  ${scheduleCutOffNotice(task)}\n`);
      await drainDueScheduledTaskStore({
        store: scheduleStore(), runs: scheduledRuns, now: nowMs,
        waits: (task) => {
          const isElsewhere = !wordsOfChats.admitsPlanned(ownField(task, "ranAt"));
          if (!isElsewhere && !waitsForItsWorkflow(task, (line, command) => resolvesToSavedWorkflow(slashRegistry, line, command))) return false;
          if (!json && !toldToWait.has(task.id)) { toldToWait.add(task.id); writeOut(io, `\n  ${isElsewhere ? scheduleWaitsNotice(task, model) : sanitizeExternalTerminalText(waitingWorkflowNotice(task))}\n`); }
          return true;
        },
        admit: (task) => {
          if (task.workflow !== undefined) return true;
          const refusal = scheduledLineRefusal(task.prompt);
          if (refusal === undefined) return true;
          // Coalesce refusal notices for the same task and prompt in this session.
          if (!json && reportedScheduleRefusals.get(task.id) !== task.prompt) {
            reportedScheduleRefusals.set(task.id, task.prompt);
            writeOut(io, `${refusal}\n`);
          }
          return false;
        },
        fire: async (task) => {
          if (task.workflow !== undefined) {
            const admitted = scheduledWorkflowLine(task.workflow, (line, command) => resolvesToSavedWorkflow(slashRegistry, line, command));
            if (admitted === undefined) {
              if (!json) writeOut(io, `\n  ⏰ scheduled task ${task.id} not run: its workflow is not a loaded saved workflow. Save it and schedule it again.\n`);
              return;
            }
            await dispatchLineCommand(admitted.line);
            return;
          }
          // A scheduled prompt is plain prompt text: a line this loop would read as a command is not enqueued.
          const refusal = scheduledPromptRefusal(task.prompt);
          if (refusal !== undefined) {
            if (!json) writeOut(io, `\n  ⏰ scheduled task ${task.id} not run: ${refusal}.\n`);
            return;
          }
          if (!json) {
            writeOut(io, `\n  ⏰ scheduled task firing: ${sanitizeExternalTerminalText(task.prompt)}\n`);
          }
          scheduledPrompts.push(task); notifyLine({ kind: "schedule-fired", taskId: task.id, prompt: task.prompt }); return "queued";
        }
      });
    } catch {
      // a broken schedule store must never break chat
    }
  };
  await tickLineModeSchedules();
  // Readline reads Ctrl-C as a key, so no signal follows it: send running work the one its handlers wait for. A
  // second Ctrl-C while that work is still stopping ends the input.
  let stopKeyQuestion = (): boolean => false; // Ctrl-C at the question about a key ends that alone
  const interruptRunningWork = (): boolean => {
    if (stopKeyQuestion()) return true;
    if (!ownsProcessSignals) return false;
    const turnRunning = turnSignalOwned && !turnInterruptSent;
    if (!turnRunning && ![...liveSlashCommands].some((command) => !command.signal.aborted)) return false;
    if (turnRunning) turnInterruptSent = true;
    activeTurnCommands.discardPastedInput();
    process.emit("SIGINT", "SIGINT");
    return true;
  };
  let lineToPutBack: string | undefined; const takeDraft = (): string | undefined => { if (lineToPutBack === undefined || rulesInUse.refusal(lineInnerProvider) !== undefined) return undefined; const draft = lineToPutBack; lineToPutBack = undefined; return draft; }; // a message that was not sent: while its model is refused the line stays free for /model
  let typing = (): ChatTyping => ({ begun: "" }); // at a terminal
  // The terminal line editor writes redraws directly to stdout; do not mount it on a protocol stream.
  inputCoordinator.setActiveIterator(lineSource(eventsOutput === undefined ? io : { ...io, isTty: false }, completionSource, {
    history: restoredInputHistory,
    multiline: false,
    onBufferedLine: activeTurnCommands.onBufferedLine,
    onInterrupt: interruptRunningWork,
    bufferedLineQueue,
    deferBufferedLines: true,
    onPhysicalSubmission: inputCoordinator.stampPhysicalSubmission,
    watchTyping: (read) => { typing = read; },
    takeDraft
  })[Symbol.asyncIterator](), () => bufferedLineQueue.dequeue());
  // A turn's loop pass ends when the loop asks for the next line; after a signal, no line is read.
  const operatorLines = (inputFormatFlag.format === "jsonl"
    ? inputCoordinator.activeLineIterable()
    : assembleMultilineInputLines(inputCoordinator.activeLineIterable()))[Symbol.asyncIterator]();
  // step 4: piped input (a script, a heredoc, `omega chat < steps.txt`) ends as soon as its last line
  // is read. A lane started by one of those lines is usually still waiting on its first model reply then,
  // and detaching at once aborted it there: `/task` last showed "in progress · 0 tool results" and a
  // `/continue-task` steer was lost. Let running lanes settle first, bounded so a lane whose provider
  // ignores its abort cannot hold exit open (the case-2f hang); a signal stops the wait at once.
  const settleLanesAfterInputEnded = async (): Promise<void> => {
    // A workflow that waits for a reply can wait for days, and goes on without this program.
    const atWork = (task: (typeof backgroundTasks)[number]): boolean => task.status === "running" && !waitsForReply(task);
    const running = backgroundTasks.filter(atWork).map((task) => task.id);
    if (running.length === 0) return;
    const waitSeconds = Math.round(CHAT_LANE_SETTLE_ON_INPUT_END_MS / 1000);
    const notice = `\n  input ended while ${running.join(", ")} ${running.length === 1 ? "is" : "are"} running — ` +
      `waiting up to ${waitSeconds} s for ${running.length === 1 ? "it" : "them"} to settle (Ctrl-C stops waiting)\n`;
    if (json) process.stderr.write(notice); else writeOut(io, notice);
    const deadline = Date.now() + CHAT_LANE_SETTLE_ON_INPUT_END_MS;
    while (!stopping && Date.now() < deadline && backgroundTasks.some(atWork)) {
      await waitForRunningBackgroundTasks(Math.min(250, Math.max(1, deadline - Date.now())));
    }
    const settled = backgroundTasks.filter((task) => running.includes(task.id))
      .map((task) => `${task.id} ${task.status === "running" ? "still running (detached; it restores as stale next session)" : task.status}`);
    const summary = `  lanes after input ended: ${settled.join(" · ")}\n`;
    if (json) process.stderr.write(summary); else writeOut(io, summary);
  };
  // set when the operator's input ends (end of piped stdin), not on /exit or a signal.
  const defaultModelWayOut = createDefaultModelWayOut(); let startsOnLine: string | undefined; // after the provider refused a model that nobody named (chat/refused-default.ts)
  let endedCredential: ProviderCredential | undefined; // the one that connect.json has noted as ended, until it answers
  let newerTakenFor: string | undefined; // the message that is sent again with a newer sign-in or key, until an answer comes
  const nextLines = [...saidAtTrust, ...setup.kept?.waiting ?? []], notSentYet = setup.kept?.refused ?? setup.kept?.back; setup.kept = undefined; setup.stands?.(); // what an answer to that question runs and sends
  let operatorInputEnded = false; startIsGood(); const sayUpdateLine = json || !isTty ? undefined : lineModeUpdates(io, workspaceRoot, () => { const chat = liveChatSessionRef(sessionStore); return turn > 0 && !hasNoRecord(sessionRecord.id) ? chat?.sessionId ?? sessionId : undefined; });
  /** Whether this chat is saved, said once when that changes: before the next message is read, so also after the last one. */
  const saySaves = (): void => {
    const news = takeChatSaveNews(liveChatSessionRef(sessionStore)?.recordId ?? sessionRecord.id, { person: !json && !oneShot && isInteractiveChatIo(io) });
    if (news === undefined) return;
    if (json) (io.stderr ?? process.stderr).write(`${news}\n`); else writeBesideAnswer(io, `  ${news}\n`);
  };
  const chatTurnLines = (async function* endTurnPasses(): AsyncGenerator<{
    rawLine: string; origin: "schedule" | "operator";
  }> {
    let lastWasScheduled = false;
    try {
      if (io.firstMessage !== undefined) {
        if (io.firstMessage !== SEND_AGAIN) writeOut(io, youSaid(io, withShortKeys(io.firstMessage), speaksToPerson(io, operatorState.verboseMode)));
        yield { rawLine: io.firstMessage, origin: "operator" };
      }
      while (!stopping) {
        // The question is over once the chat has another connection than the one that ended.
        if (accessQuestion !== undefined && connectionOf(lineInnerProvider) !== accessQuestion.connection) {
          const { lines, note } = sentAfterQuestion(accessQuestion);
          accessQuestion = undefined; nextLines.push(...lines); writeOut(io, note);
        } else if (accessQuestion?.goesOn === true && nextLines.length === 0) {
          accessQuestion = { ...accessQuestion, goesOn: false }; writeOut(io, NOT_CONNECTED);
        }
        const next = nextLines.shift();
        if (next !== undefined) {
          if (!next.startsWith("/")) writeOut(io, youSaid(io, withShortKeys(next), speaksToPerson(io, operatorState.verboseMode)));
          yield { rawLine: next, origin: "operator" }; turnInFlight = false; beside.ended(); // as behind every other message: what came beside this answer is said now
          continue;
        }
        // Give buffered operator input a slot between scheduled turns without waiting for new input.
        const scheduled = lastWasScheduled && bufferedLineQueue.size() > 0 ? undefined : scheduledPrompts.shift();
        if (scheduled !== undefined) {
          lastWasScheduled = true;
          yield { rawLine: scheduled.prompt, origin: "schedule" }; if (!stopping) settleScheduledRuns(({ id }) => scheduledPrompts.some((waiting) => waiting.id === id));
        } else {
          lastWasScheduled = false; saySaves(); await sayUpdateLine?.(); if (startsOnLine !== undefined) { writeOut(io, `  ${startsOnLine}\n\n`); startsOnLine = undefined; }
          const next = await operatorLines.next();
          if (next.done) {
            operatorInputEnded = true;
            return;
          }
          yield { rawLine: next.value, origin: "operator" };
        }
        turnInFlight = false; beside.ended(); if (!stopping) await tellClearedBrowserProfile(toolRuntime.browserProfile, io, json || oneShot, false);
      }
    } finally {
      if (!stopping) settleScheduledRuns(() => false); /* a signal leaves the marks for the next window */ turnInFlight = false; beside.ended(); if (!stopping) await tellClearedBrowserProfile(toolRuntime.browserProfile, io, json || oneShot, true);
      await operatorLines.return?.();
    }
  })();
  // With no model at all, a person's first message leads into setup and is sent afterwards, instead of being echoed. Not when setup cannot read the saved keys.
  const holdsKeylessMessage = keylessFallback && !await (await import("./chat-command/env-key-question.js")).noteClosedSavedKeys(io) && person && io.firstMessage === undefined && !hasFlag(args, "--no-onboarding");
  const isMessageLine = (line: string): boolean => !/^\s*(?:$|[/!])/u.test(line) && ![CHAT_COMMAND_QUIT_COMMANDS, CHAT_COMMAND_STOP_COMMANDS].some((words) => words.has(line.trim().toLowerCase()));
  const askAccess = async ({ vendor, sentence }: Pick<EndedAccess, "vendor" | "sentence">, choices: readonly AccessChoice[], refused?: string, wayOn?: string): Promise<void> => {
    accessQuestion = await lineAccessQuestion({ vendor, connection: connectionOf(lineInnerProvider), choices, refused }, () => {
      const queued = bufferedLineQueue.removeMatching(isMessageLine);
      queued.forEach(activeTurnCommands.noteLineDequeued);
      return { lines: [...nextLines.splice(0), ...queued], begun: typing().begun };
    });
    if (wayOn === undefined) { writeOut(io, lineAccessText(sentence, accessQuestion)); return; }
    const kept = [...(refused === undefined ? [] : [refused]), ...accessQuestion.waiting]; // there is nothing to choose
    writeOut(io, `\n  ${sentence} ${wayOn}${backWords(kept.length)}\n\n`);
    if (kept.length > 0) lineToPutBack = kept.join("\n");
    accessQuestion = undefined;
  };
  if (person && !oneShot && !keylessFallback && io.provider === undefined) {
    const sent = providerCredential(lineInnerProvider), ended = endedBefore(sent, io.env ?? process.env);
    if (sent !== undefined && ended !== undefined) { endedCredential = sent; await askAccess(ended, lineAccessChoices(ended, sent, io.env ?? process.env), notSentYet); }
    else lineToPutBack = notSentYet;
  }
  // A person at this terminal is asked about a key in a message, as in the full screen; a script never is.
  const lineKeys = person && !oneShot && eventStream === undefined ? new (await import("./chat/line-keys.js")).LineKeys() : undefined;
  stopKeyQuestion = () => lineKeys?.stop() === true;
  const signInWithKey: LineKeyOptions["signIn"] = async (vendor, key, rest) => {
    if (activeProviderId === "echo") { // no model yet: the chat stands aside for the sign-in, and goes on with it
      setup.signIn = { vendor, account: false, sessionId: liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, kept: { refused: undefined, waiting: [], ...(rest === "" ? {} : { back: rest }) }, key };
      return true;
    }
    const isUsedHere = await (await import("./chat/line-keys.js")).saveKeyInLine(io, vendor, key, { vendor: vendorInUse(), model });
    if (isUsedHere !== true) return isUsedHere !== undefined;
    const again = await rebindLineProvider({ vendor: askedBackend, model, typed: model, workspaceRoot, org: launchArgValue(args, "--org"), io });
    if (again.ok) goOnWith(again.provider, again.model);
    return true;
  };
  let jsonlLineNumber = 0, isSpeakerNamed = false;
  const emitHardBudgetStop = (budgetErr: { readonly message: string; readonly budgetUsd: number; readonly spentUsd: number }): void => {
    if (!person) hardBudgetExitCode = CHAT_HARD_BUDGET_EXIT_CODE; // a person's chat stays open: /budget raises the limit
    if (json) {
      const stopped = liveChatSessionRef(sessionStore) ?? { sessionId, recordId: sessionRecord.id };
      const { resume } = turn > 0 ? oneShotFailureContext(cfgArgs, model, stopped.sessionId, stopped.recordId) : {}; // nothing to reopen before the first turn, nor when nothing could be saved
      writeOut(io, `${JSON.stringify({
        ok: false,
        code: "OMEGA_CHAT_BUDGET_EXCEEDED",
        error: budgetErr.message,
        budgetUsd: budgetErr.budgetUsd,
        spentUsd: Number(budgetErr.spentUsd.toPrecision(12)), // sums of prices carry float noise (0.015490200000000003)
        turn, stopReason: "budget_limit", sessionId: stopped.sessionId,
        ...(resume !== undefined ? { resume } : {})
      })}\n`);
    } else {
      writeOut(io, `\n  ${budgetErr.message}\n`);
    }
  };
  const overlayVendor = (): string | undefined => overlaySessionVendor(vendorInUse() ?? chatProviderBackendId(valueAfter(cfgArgs, "--backend"))); const compactionMonitor = createAutoCompactionMonitor(() => canFoldDefaultHistory(history, compactionKeepRecentTurnsFor(model, overlayVendor())), () => autoCompactionThresholdsFor(model, overlayVendor()), () => canRetryAutoCompactHistory(history, compactionKeepRecentTurnsFor(model, overlayVendor()))); // thresholds and kept turns: the model registry overlay for this session's provider (line mode never changes it), else 70/90
  let pendingLaunchAttachments: readonly ChatAttachmentRef[] = launchAttachments;
  for await (const { rawLine, origin } of chatTurnLines) {
    // Buffered stdin may still yield lines while the interrupted terminal write is draining.
    if (stopping) break;
    if (!person && hardBudget.isExceeded()) {
      emitHardBudgetStop(hardBudget.exceededError()!);
      break;
    }
    let line = (typeof rawLine === "string" ? rawLine : String(rawLine)).replace(/\r?\n$/, "").trim();
    if (await instructionFileEvents.beginTurn(liveChatSessionRef(sessionStore)?.sessionId ?? sessionId) || instructionTrustChanged()) reloadProjectInstructions();
    const operatorInput = origin === "operator"; if (operatorInput && line !== "") heardOperator = true;
    if (operatorInput && lineNotifyTitlePending) {
      resetTerminalTitle(lineNotifyWrite);
      lineNotifyTitlePending = false;
    }
    let jsonlTypedMessage = io.messageOnly === true;
    if (operatorInput && inputFormatFlag.format === "jsonl") {
      jsonlLineNumber += 1;
      if (line.length === 0) continue;
      const parsedJsonl = parseJsonlChatLine(line, jsonlLineNumber);
      if (!parsedJsonl.ok) {
        structuredIoExitCode = 2;
        if (json) {
          writeOut(io, `${JSON.stringify({ ok: false, code: "OMEGA_INPUT_JSONL_INVALID", error: parsedJsonl.error })}\n`);
        } else {
          writeOut(io, `${parsedJsonl.error}\n`);
        }
        break;
      }
      line = parsedJsonl.text;
      if (parsedJsonl.speaker !== undefined && !isSpeakerNamed) { isSpeakerNamed = true; process.stderr.write(jsonlSpeakerLine(jsonlLineNumber, parsedJsonl.speaker)); }
      jsonlTypedMessage = true;
    }
    const sanitizedLine = operatorInput ? sanitizeUserMessageText(line) : undefined;
    if (sanitizedLine?.changed === true) {
      line = sanitizedLine.text;
      const notice = formatUserMessageSanitizationNotice(sanitizedLine);
      if (notice !== undefined) {
        if (json) process.stderr.write(`${notice}\n`);
        else writeBesideAnswer(io, `  ${notice}\n`);
      }
    }
    if (operatorInput && !jsonlTypedMessage) {
      activeTurnCommands.noteLineDequeued(line);
      if (CHAT_COMMAND_QUIT_COMMANDS.has(line.toLowerCase())) { explicitExit = true; break; }
    }
    await tickLineModeSchedules(); // W2-08 — tick only after checking for operator quit
    if (stopping) break;
    let slashTurnInput: string | undefined;
    let slashTurnReplacesLatestTurn = false;
    if (operatorInput && !jsonlTypedMessage) {
      if (line.length === 0) {
        // A bare Enter advances an in-flight /getstarted wizard instead of doing nothing.
        const wizardAdvance = emptyLineWizardCommand();
        if (wizardAdvance !== undefined) {
          slashCtx.pendingTurnInput = undefined;
          slashCtx.replaceLatestTurn = undefined;
          await dispatchHoldingReducedRunStop(() => dispatchLineCommand(wizardAdvance), reducedRunStop); if (endsOnReducedStop(wizardAdvance)) break;
        }
        continue;
      }
      if (CHAT_COMMAND_STOP_COMMANDS.has(line.toLowerCase())) {
        if (!json) {
          writeOut(io, "\n  stopped by operator. Transcript and project memory are preserved.\n");
        }
        break;
      }

      // At the question about the access a key alone is the answer to it; one beside words, or from before the question, is asked about.
      const keyAlone = keyAtQuestion(accessQuestion, line);
      if (keyAlone !== undefined && !keyAlone.fits) { writeOut(io, `\n${KEY_NOT_SENT}`); continue; }
      const pasted = accessQuestion !== undefined && typedAfterQuestion(accessQuestion, line, typing().sentAt) ? keyAlone : undefined;
      const aboutKey = pasted !== undefined ? "send" : await lineKeys?.ask(line, liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, { io: promptIo, signIn: signInWithKey });
      if (aboutKey === "kept" || aboutKey === "stopped") {
        if (setup.signIn !== undefined) break;
        if (aboutKey === "stopped") lineToPutBack = line;
        continue;
      }
      if (accessQuestion !== undefined && isMessageLine(line) && !typedAfterQuestion(accessQuestion, line, typing().sentAt)) {
        accessQuestion = { ...accessQuestion, waiting: [...accessQuestion.waiting, line], begun: "" };
        writeOut(io, BEGUN_BEFORE);
        continue;
      }
      const choice = pasted === undefined ? typedAccessChoice(accessQuestion, line) : accessQuestion?.choices.find((one) => one.kind === "sign-in" && !one.account);
      if (choice !== undefined && accessQuestion !== undefined) {
        const { vendor: endedVendor, refused, waiting } = accessQuestion;
        if (choice.kind === "go-on") {
          const [asked, goOnLine] = choosing(accessQuestion, choice);
          accessQuestion = asked; nextLines.push(goOnLine);
          continue;
        }
        accessQuestion = undefined;
        if (choice.kind === "again") {
          nextLines.push(...(refused === undefined ? [] : [SEND_AGAIN]), ...waiting);
          continue;
        }
        if (choice.kind === "sign-in") {
          setup.signIn = { vendor: endedVendor, account: choice.account, sessionId: liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, kept: { refused, waiting }, ...(pasted !== undefined ? { key: pasted.key } : {}) };
          break;
        }
        const kept = [...(refused === undefined ? [] : [refused]), ...waiting];
        if (kept.length > 0) lineToPutBack = kept.join("\n");
        continue;
      }

      // X4: a `!command` line is a quick-shell action — routed through the protection gate + sandbox,
      // rendered inline, but NOT a model turn (no token cost, not added to history). `!`/`!help` explains.
      if (line.startsWith("!")) {
        homeShortcutArmed = false;
        // Ctrl-C stops the command, as it stops a running slash command, instead of ending the chat.
        const quickShell = new AbortController();
        liveSlashCommands.add(quickShell);
        try {
          // Run under the command's signal so its risk confirmation is cancelled by Ctrl-C too.
          await slashSignals.run(quickShell.signal, () => handleQuickShell({
            command: line.slice(1),
            sandbox: mentionSandbox,
            folder: typedFolder ??= createTypedFolder(workspaceRoot),
            io,
            json,
            isTty,
            escalation: quickShellEscalation, ...(settledLanes === undefined ? {} : { onPrinted: (typed: string, printed: string, _ends?: unknown, cwd = ".") => settledLanes.typed(typed, printed, liveChatSessionRef(sessionStore)?.sessionId ?? sessionId, wordsOfChats.goesTo(), whatStaysHere(typed, workspaceRoot, cwd, printed)) }),
            confirm: (request) => requestChatConfirmation(promptIo, isTty && !json, request),
            signal: quickShell.signal
          }));
        } finally {
          liveSlashCommands.delete(quickShell);
        }
        continue;
      }

      const homeShortcutCommand = !json && isTty && homeShortcutArmed
        ? resolveChatHomeShortcut(line)
        : undefined;
      if (homeShortcutCommand !== undefined) {
        homeShortcutArmed = false;
        if (!usingReadline) {
          writeOut(io, youSaid(io, line, speaksToPerson(io, operatorState.verboseMode)));
        }
        writeOut(io, `\nshortcut ${line} -> ${homeShortcutCommand}\n`);
        slashCtx.pendingTurnInput = undefined;
        slashCtx.replaceLatestTurn = undefined;
        const handled = await dispatchHoldingReducedRunStop(() => dispatchLineCommand(homeShortcutCommand), reducedRunStop); if (endsOnReducedStop(line)) break;
        if (handled && slashCtx.pendingTurnInput === undefined) {
          continue;
        }
      }
      homeShortcutArmed = false;

      // Slash-command dispatch via the extensible registry (chat-slash-registry.ts). The registry holds
      // every in-session command — built-ins (registered first, so unshadowable) plus governed user/project
      // extensions from `.omega/slash-commands/`. A matched built-in runs its effect and the turn ends here
      // (`continue`), exactly as the original inline branches did. A matched EXTENSION command sets
      // `pendingTurnInput` (the only state a handler can't reach by closure): the loop then continues into
      // the normal turn machinery with that prompt, so a user command becomes a governed model turn. A line
      // that no command claims falls through to the correction/turn logic below — behavior-identical.
      const armsHomeShortcut = !json && isTty && isHomeControlCenterCommand(line);
      slashCtx.pendingTurnInput = undefined;
      slashCtx.replaceLatestTurn = undefined;
      // Direct commands can run a tree before beginTurn binds the model turn's plan sink.
      const restoreTaskTreePlan = memberToolBridge.bindTaskTreePlan({
        io, json: json || hasFlag(line.split(/\s+/u), "--json"),
      });
      let slashHandled: boolean;
      try {
        slashHandled = (await handleLineSwarmSlashCommand({ line, swarm, memberToolBridge, toolSurface, io, slashCtx, setPendingCoordinator: () => { pendingLineSwarmCoordinatorTurn = true; } })) || await dispatchHoldingReducedRunStop(() => dispatchLineCommand(line), reducedRunStop);
      } finally {
        restoreTaskTreePlan();
      }
      if (endsOnReducedStop(line) || pendingChatRelaunch() !== undefined) break; if (slashHandled) { // /cd ends this chat so it restarts in the new folder // a stop its nested run threw or caught ends chat here
        if (slashCtx.pendingTurnInput === undefined) {
          if (armsHomeShortcut) {
            homeShortcutArmed = true;
          }
          continue; // a built-in (or an extension that produced no turn) — fully handled, not a model turn.
        }
      } else if (line.startsWith("/") && !beginsWithFile(line) && detectCorrection(line) === undefined) {
        // `/correct` and `/learn` are handled by the correction special-case (not the slash registry), so
        // a BARE invocation with no text would otherwise render as a misleading "unknown-command". Give a
        // proper usage hint instead (matches the missing-arguments UX of registry commands like /ask).
        const bareCorrection = /^\/(correct|learn)\b\s*$/i.exec(line.trim());
        if (bareCorrection !== null) {
          const cmd = `/${(bareCorrection[1] ?? "correct").toLowerCase()}`;
          writeOut(io, json
            ? `${JSON.stringify({ commandUsage: { token: maskEchoedField(cmd), reason: "missing-arguments", usage: `${maskEchoedSpan(cmd)} <what the agent should remember>`, example: `${maskEchoedSpan(cmd)} always use tabs, not spaces` } })}\n`
            : `Usage: ${maskEchoedSpan(cmd)} <what the agent should remember>  (e.g. \`${maskEchoedSpan(cmd)} always use tabs, not spaces\`)\n`);
          continue;
        }
        writeOut(io, renderUnknownSlashCommand(line, slashRegistry.palette(), { json }));
        continue;
      }
      // For an extension command, the model sees the injected prompt; the rendered `you` line stays `line`.
      slashTurnInput = slashCtx.pendingTurnInput;
      slashTurnReplacesLatestTurn = slashCtx.replaceLatestTurn === true;
      slashCtx.replaceLatestTurn = undefined;
    }
    if (line.length === 0) continue;
    if (holdsKeylessMessage && operatorInput && activeProviderId === "echo") {
      setup.heldMessage = line;
      break;
    }
    const removed = await removedCredential(lineInnerProvider);
    if (removed !== undefined && person) {
      const again = await rebindLineProvider({ vendor: askedBackend, model, typed: model, workspaceRoot, org: launchArgValue(args, "--org"), io });
      if (!again.ok || !takesItsPlace(removed, providerCredential(again.provider))) {
        writeOut(io, signedOutStop(removed));
        continue;
      }
      goOnWith(again.provider, again.model);
    }

    // At the prompt a message the managed settings do not allow any more goes back on the input line. A script's turn fails instead.
    const ruleRefusal = operatorInput && usingReadline && !autoModelMode && slashTurnInput === undefined ? rulesInUse.refusal(lineInnerProvider) : undefined;
    if (ruleRefusal !== undefined) { writeOut(io, `\n  ${ruleRefusal} Then your message is on the input line again.\n\n`); lineToPutBack = [lineToPutBack, line].filter((kept) => kept !== undefined).join("\n"); continue; }
    if (operatorInput) lineToPutBack = undefined;
    if (accessQuestion !== undefined) { nextLines.push(...accessQuestion.waiting); accessQuestion = undefined; } // this message goes to a model
    // Phase 2B capture: detect a correction/convention signal on this turn. A `/correct`·`/learn`
    // command or a natural lead-in (`always …`/`from now on …`/`remember: …`) yields the convention
    // text; everything else is a normal turn (`undefined`). The model still sees the readable line
    // (`prompt` below) so it acknowledges the correction; only PROMOTION is gated by `learningEnabled`.
    const correction = operatorInput && io.messageOnly !== true && slashTurnInput === undefined ? detectCorrection(line) : undefined;
    // What the model actually receives this turn. An extension command injects its templated prompt
    // (`slashTurnInput`); for a `/correct …` command we strip the command token so the agent sees the
    // human-readable convention; otherwise the model sees the line verbatim.
    const prompt = slashTurnInput ?? correction?.prompt ?? line; const rowTag = origin === "schedule" ? "scheduled" : slashTurnInput === undefined ? undefined : tagOfSentAgain(history, prompt);
    // GATE-CT-018 · ask again — the operator's new message lifts the declines of earlier turns, so the
    // next attempt at those paths prompts again; inside a turn a decline still binds every tool.
    if (operatorInput) { liftDeclinedWritesForNewUserTurn(operatorState.declinedWritePaths); refusedTeamChanges.lift(); operatorState.approvedToolCalls.nextMessage(io.messageOnly === true ? "" : line); }
    const turnBackgroundMerge = mergeOfTurn = pendingBackgroundMerge;
    pendingBackgroundMerge = undefined;

    // X3: resolve `@file` mentions into governed file context (anti-leak enforced). The MODEL sees the
    // augmented input; the USER sees the original line + an "included" notice per file. `@selection`
    // is supplied by the editor bridge rather than the local file sandbox so remote IDE context works.
    const editorSelection = io.messageOnly === true ? undefined : await resolveEditorSelectionMention(prompt, workspaceRoot, io.env ?? process.env);
    const forPerson = personTypesLines(io) && !json ? { forPerson: true as const } : {}, mentionOptions = { ...(editorSelection !== undefined ? { editorSelection } : {}), ...forPerson };
    const mentionResult: ResolveFileMentionsResult = prompt.includes("@") && io.messageOnly !== true
      ? await resolveFileMentions(prompt, mentionSandbox, { ...mentionOptions, files: true })
      : { input: prompt, notices: [] };
    const launchAttachmentResult = pendingLaunchAttachments.length > 0
      ? await buildChatAttachmentInput(pendingLaunchAttachments, { workspaceRoot })
      : { parts: [] as readonly ContentPart[], notices: [] as readonly string[] };
    pendingLaunchAttachments = [];
    const contextResult = await applyPinnedContext(mentionResult.input, pinnedContexts, mentionSandbox, forPerson);
    if (stopping) break;
    const turnNotices = [...(plainStart ? [gitLeftAlone() ?? []].flat().map((line) => `  ${line}`) : []), ...mentionResult.notices, ...launchAttachmentResult.notices, ...contextResult.notices];
    // Two-lane steering (consume): if the PREVIOUS turn was interrupted, fold a barge-in frame so
    // the model treats this line as a course-correction over the preserved partial work. The frame
    // is applied to the MODEL's input only — the durable transcript stores the clean `prompt`/`line`
    // (same split the `@file` mention path uses). Consumed once, then cleared. Not when a command took that turn away.
    const modelInput = steerContext !== undefined && !slashTurnReplacesLatestTurn && endsWithInterruptedTurn(history, steerContext)
      ? foldSteeringInput(contextResult.input, steerContext)
      : contextResult.input;
    steerContext = undefined;
    const operatorModelInput = applyOperatorControlFrame(modelInput, operatorState);
    const namedParts = [...launchAttachmentResult.parts, ...(mentionResult.files ?? []).flatMap(({ part }) => part ?? [])];
    // What goes along of the named files. It is said under the question; a script reads on stderr what does not go.
    const personReads = isInteractiveChatIo(io) && !oneShot && !json, isBlind = async () => "forPerson" in forPerson && mentionResult.files !== undefined && await readsTextOnly(io.env ?? process.env, activeProviderId, model);
    const filesNow = (isBlindNow: boolean) => filesForModel(mentionResult.files ?? [], model, (kind) => activeProvider.supports.includes(kind) && !(isBlindNow && kind === "image"));
    const linesOfFiles = ({ sent, notSent }: ReturnType<typeof filesNow>): string =>
      [...sent, ...(personReads ? notSent : [])].map((line) => `\u21b3 ${line}\n  `).join("");
    const foreseenFileLines = autoModelMode ? "" : linesOfFiles(filesNow(await isBlind()));
    const turnRich = chatRichEnabled(rich, operatorState);
    const turnLiveTerminal = isTty && isChatOutputTty(io);
    const turnLiveStream = turnRich && turnLiveTerminal;

    turn += 1;
    // A trust decision recorded since the instructions were read (another process, `omega permissions
    // trust-directory`, or a trust log that stopped verifying) applies to this turn's prompt: read them again.
    // The approval mode may have changed as well, by `/mode` or a permission profile.
    if (operatorState.permissionMode !== composedMode && memberBaseAgentSpec.instructions === lastLineBaseInstructions) composeAgentAgain();
    if (toolRuntime.adoptLateMcpTools(tools)) { memberBaseAgentSpec = { ...memberBaseAgentSpec, tools: tools.map((tool) => tool.name) }; agent = composeChatAgent({ ...agent, tools, spec: memberBaseAgentSpec }); app.registerAgent(agent); refreshMemberToolBridge(); } // resources or prompts a server began to offer
    if (instructionTrustChanged()) reloadProjectInstructions(); await refreshLearnedSkills().catch(() => []); await refreshChatMemoryBlockSection(openingOf(history)); // this turn sends the blocks as stored at its start

    // W1-12: after a `/resume`/`/fork` switch, THIS turn belongs to the LIVE session — display,
    // memory scoping, and checkpoints all use the switched id (record writes are redirected by the
    // session-controls live-binding, so both stay consistent).
    const liveSessionId = liveChatSessionRef(sessionStore)?.sessionId ?? sessionId;
    liveSessionEntry?.update({ sessionId: liveSessionId, lastPrompt: line });
    activeToolSessionId = liveSessionId;
    activeElasticSessionId = liveSessionId;

    // S5 Glass Mind — PRE-TURN COGNITION HEADER (item 1): classify the turn's dual-process signal
    // from the user input BEFORE the model speaks. A minimal pre-turn signal is heuristically derived:
    // novelty is lifted from input length and presence of exploratory cues; risk starts at "low" since
    // the command (if any) is not yet known. classifyCognition is pure+deterministic (no I/O).
    // The classification is stored for gate-agreement use (item 4) and the additive --json field.
    // GATING: the header is printed ONLY on the rich/TTY path (liveStream) so captured/--json/non-TTY
    // output is byte-identical. The test path (isTty:false) never sees this output.
    const preTurnSignal = deriveCognitionSignal(line);
    lastCognitionClass = classifyCognition({ signal: preTurnSignal }); sayLeftOutLimit();

    if (!json) {
      // On the readline path the input already appears as `You  <line>`; skip the redundant `you` header.
      // Piped stdin is untrusted bytes — sanitize the echoed line so OSC/CSI/NUL sequences from the
      // pipe can't reprogram the terminal (the model/history still receive the raw `line`).
      if (!usingReadline && io.answerOnly !== true) {
        writeOut(io, youSaid(io, sanitizeExternalTerminalText(withShortKeys(line)), speaksToPerson(io, operatorState.verboseMode)));
      }
      for (const notice of turnNotices) {
        writeOut(io, `${laidOutLine(notice)}\n`);
      }
      if (foreseenFileLines !== "") writeOut(io, `  ${foreseenFileLines.trimEnd()}\n`);
      // S5: print cognition header on the live-streaming real-TTY path ONLY (never in tests/pipes, nor a one-shot's turn).
      if (turnLiveStream && io.oneShot !== true && operatorState.verboseMode) {
        const color = io.color ?? (isTty && process.env.NO_COLOR === undefined);
        writeOut(io, renderCognitionHeader(lastCognitionClass, { color }) + "\n");
      }
      if (turnLiveTerminal) {
        renderChatTurnStatusline({
          io,
          json,
          isTty,
          operatorState,
          sessionId: liveSessionId,
          projectId,
          model,
          providerId: activeProviderId,
          turn,
          historyMessages: history.length,
          pinnedContexts: pinnedContexts.length,
          cost: sessionCost,
          backgroundTasks,
          queueSnapshot: activeTurnCommands.snapshot(),
          toolCount: tools.length,
          agentId: agent.spec.id,
          learningEnabled,
          gitBranch: currentGitBranch(workspaceRoot),
          responseStatus: "queued"
        });
      }
      beside.begins(); writeOut(io, io.answerOnly === true ? "\n  " : speaksToPerson(io, operatorState.verboseMode) ? `\n${omegaRow(io)}\n  ` : `\nomega\n  `);
    }
    const interruptHint = io.oneShot === true ? "Ctrl-C to interrupt" : "Ctrl-C, /stop, or /cancel to interrupt"; // a one-shot reads no more input
    const activityMaxWidth = turnLiveTerminal ? chatOutputColumns(io) : undefined;
    const maxAttempts = maxRetries + 1;
    const activity = createChatActiveTurnActivity({
      io,
      enabled: !json && turnLiveTerminal,
      turn,
      model,
      maxAttempts,
      getQueueSnapshot: () => activeTurnCommands?.snapshot() ?? emptyChatActiveTurnQueueSnapshot(),
      interruptHint,
      ...(activityMaxWidth !== undefined ? { maxWidth: activityMaxWidth } : {}), ...(io.oneShot === true ? { oneShot: true } : {})
    });
    onPageLook = (page, seen, row) => { if (json) return; if (row !== undefined && person && !oneShot && (seen?.judged === true || (seen?.faults.length ?? 0) > 0)) { activity.stop(); writeOut(io, `\n  ${row}\n`); } activity.set(row !== undefined ? { phase: "thinking" } : { phase: "tool", toolName: "page", progress: `opening the page ${page}` }); }; const refreshThisTurnActivity = activity.refresh;
    const stopThisTurnActivity = activity.stop;
    refreshActiveTurnActivity = refreshThisTurnActivity;
    stopActiveTurnActivity = stopThisTurnActivity;
    activity.start();

    signedOutProviders.look([askedBackend]); if (autoModelMode) {
      const env = io.env ?? process.env;
      const storeCreds = await profileConnectStore(env).load().then((d) => d.credentials).catch(() => ({} as Record<string, { readonly authMode?: "oauth" | "apiKey" } | undefined>));
      const own = await personAutoChoice(env, typedBackend(startup.runtime.requestedBackend)), pin = automaticPin(startup.runtime.requestedBackend, own.refused), everyCandidate = buildLineModeAutoModelCandidates({
        storeCreds,
        env, own,
        activeVendor: vendorInUse() ?? activeProviderId,
        ...(pin !== undefined ? { pinnedVendor: pin } : {}),
        canChatOn: (vendor, credential) => canChatOn(vendor, credential, env),
        catalogModelsForVendor,
      }), left = signedOutProviders.among(everyCandidate.filter(({ configured }) => configured).map(({ vendor }) => vendor), askedBackend), lineCandidates = everyCandidate.map((candidate) => left.has(candidate.vendor) || localOnlyRefusesOption(candidate, env) ? { ...candidate, configured: false } : candidate);
      const permitted = rulesInUse.refusal(lineInnerProvider) === undefined ? permittedInUse(env, vendorInUse() ?? activeProviderId, lineInnerProvider) : undefined;
      const autoPick = selectAutoModelForTurn({
        refused: autoModelRefusals.all(), isAllowed: (vendor, newest) => isAllowed(vendor, newest, env),
        prompt: slashTurnInput === undefined ? prompt : line, ...(namedParts.some(({ type }) => type === "image") ? { readsPictures: await pictureReaders(env) } : {}),
        candidates: signInAllowedCandidates(lineCandidates, env, permitted),
        currentVendor: vendorInUse() ?? activeProviderId,
        currentModel: model, providerInUse: lineCandidates.some(({ vendor }) => vendor === askedBackend) ? askedBackend : activeProvider.route?.providerId,
        onlyStarted: autoStartProvider !== undefined && activeProvider === autoStartProvider,
        ...(pin !== undefined ? { pinnedVendor: pin } : {}),
      });
      const sayAutoLine = json || oneShot ? writeStderrNotice : (text: string): void => { writeOut(io, `  ${text}\n`); };
      if (autoPick.noneLeft === true) sayAutoLine(noModelLeftLine(autoPick.vendor));
      let finalLinePick = autoPick;
      if ((autoPick.switched || permitted === undefined || goesOnElsewhere(autoPick, lineInnerProvider)) && Object.hasOwn(VENDOR_PROFILES, autoPick.vendor) && io.provider === undefined) {
        await dropRefusedEnvKeys(env); const leavesVendor = autoPick.vendor !== (vendorInUse() ?? activeProviderId);
        const switched = permittedBackend(await resolveAutoModelBackend({
          vendor: autoPick.vendor as ConnectVendor,
          model: autoPick.model,
          ...(io.env !== undefined ? { env: io.env } : {}),
          totalTimeoutMs: clientModelTotalTimeoutMs(undefined, env), onKeyInsteadOfSignIn: (line) => { if (permitted === undefined || autoPick.vendor !== askedBackend) writeStderrNotice(line); },
        }, {
          before: autoPick.before,
          notice: sayAutoLine,
          refused: () => autoModelRefusals.add(autoPick.vendor, autoPick.model),
        }), env, autoPick.vendor, undefined, leavesVendor);
        if (switched.ok) {
          const admitted = (next: { readonly model: string; readonly provider: ModelProvider }): void => rulesInUse.admit(next.provider, backendRulesCheck(next, env, autoPick.vendor, undefined, leavesVendor));
          onPreviousDefault(switched.provider, (next) => { admitted(next); goOnWith(next.provider, next.model, autoPick.vendor); }); admitted(switched);
          goOnWith(switched.provider, switched.model, autoPick.vendor); askedBackend = autoPick.vendor;
        } else {
          finalLinePick = {
            ...autoPick,
            vendor: vendorInUse() ?? activeProviderId,
            model,
            switched: false,
            reason: `${autoPick.reason} (kept ${model}: ${switched.reason})`,
          };
        }
      }
      if (!json) {
        writeOut(io, `  ${formatAutoModelTurnReceipt(finalLinePick)}${signedOutProviders.leftOutNote(left, true)}\n`);
      }
    }
    wordsOfChats.turnBegins(oneShot || !stdinIsTerminal || slashTurnInput !== undefined ? undefined : prompt); await saveWhereItIsSaid(sessionStore, liveChatSessionRef(sessionStore)?.recordId ?? sessionRecord.id, lineRoute(), runningChatEnvironment(workspaceRoot, io), wordsOfChats.goesTo());
    const preTurnTrajectRecall = !oneShot && learningEnabled && trajectDbBridge.isRecallEnabled() && trajectDbBridge.getStatus().totalTrajectories > 0
      ? await trajectDbBridge.recallForPrompt(typeof operatorModelInput === "string" ? operatorModelInput : line, {
          workspace: workspaceRoot
        }).catch(() => ({ hits: [], hint: undefined }))
      : { hits: [], hint: undefined };
    const actionableTrajectHits = turnsNotIn(history, preTurnTrajectRecall.hits).filter((hit) =>
      hit.record.toolsUsed.length > 0
      || hit.record.filesChanged.length > 0
      || hit.record.lessons.length > 0
      || hit.record.status === "failed"
    );
    const preTurnTrajectHint = actionableTrajectHits.length > 0
      ? formatPriorTrajectoriesHint(actionableTrajectHits)
      : undefined;
    if (preTurnTrajectHint !== undefined) {
      livingMemoryCoordinator?.recordRecall(actionableTrajectHits.length);
    }
    if (removed !== undefined && !person && removed !== saidRemoved) {
      saidRemoved = removed;
      writeStderrNotice(signedOutGoesOn(removed, lineInnerProvider, askedBackend, io.env ?? process.env));
    }
    // Which model answers is certain only here: `--model auto`, or a sign-in that ended, may have chosen another above.
    const files = filesNow(await isBlind()), fileLines = linesOfFiles(files);
    if (!json && fileLines !== foreseenFileLines) writeOut(io, `${autoModelMode ? "  " : ""}${fileLines}`); // the choice stands on a line of its own
    if (!personReads) for (const line of files.notSent) (io.stderr ?? process.stderr).write(`omega: ${line}\n`);
    const turnParts = [...launchAttachmentResult.parts, ...files.parts], asWritten = `${operatorModelInput}${files.forModel}`;
    const filesOfChat = filesRead.messageBegins(history.length === 0);
    // Behind the message where the vendor caches, in front of it everywhere else; the instructions stay as they are.
    const keepsPrompt = !oneShot && io.oneShot !== true && toolSurface.mode !== "lean" && keepsOneSystemPrompt(lineInnerProvider, io.env ?? process.env), changedFiles = `${didBefore(history)}${keptForModel(workspaceRoot)}${filesOfChat.changedRow(workspaceRoot)}`;
    const front = keepsPrompt ? "" : changedFiles, askedText = `${front}${asWritten}`;
    const turnInput: RunInput["input"] = turnParts.length > 0 ? [{ type: "text", text: askedText }, ...turnParts] : askedText;
    const endedWork = operatorInput ? settledLanes?.forModel(liveSessionId, wordsOfChats.admitsHelper) : undefined; const recalledSwarm = operatorInput ? recalledSwarmEvidenceRow({ chat: liveSessionId, history, metadata: liveSessionId === sessionId ? sessionRecord.metadata : undefined, userPrompt: prompt, mayGo: (ranAt) => ranAt === undefined || wordsOfChats.admitsHelper({ ranAt }) }) : undefined; const workflowRun = buildChatWorkflowRunInput({
      // For a `/correct …`/`/learn …` command the model sees the stripped convention text; for
      // everything else `prompt === line`. `@file` mentions (X3) augment it with governed file context.
      input: turnInput, rowText: prompt, rowTag,
      routeText: slashTurnInput === undefined ? prompt : line,
      backgroundMerge: turnBackgroundMerge !== undefined,
      override: workflowRouteState.getMode(),
      societyRoutesViaTaskTree: true, personAtTerminal: person,
      organismAutoRoute: organismSignalAutoRouteEnabled(io.env ?? process.env) ||
        operatorRouteOptsIntoSignalRouting(workflowRouteState.getMode()),
      sessionId: liveSessionId,
      // Project scope: the fail-closed memory recall admits this project's workspace-scoped records
      // only when the query carries the matching workspaceId (memory.ts matchesScopedIdentity).
      workspaceId: projectId,
      ...(userId !== undefined ? { userId } : {}),
      // /retry --replace keeps the prompt row for durable history but must not send it twice to the model.
      history: [...(recalledSwarm !== undefined ? [recalledSwarm] : []), ...historyWithTurnWork(slashTurnReplacesLatestTurn && history.at(-1)?.role === "user" ? history.slice(0, -1) : history, roomFor(prompt, turnToGoOn(history)?.message === prompt, charsForSteps(history, model)), wordsOfChats.admitsHelper), ...(endedWork !== undefined ? [settledResultsRow(endedWork)] : []),
        ...(turnToGoOn(history) !== undefined && !history.some((row) => turnAtWorkElsewhere([row]) !== undefined) && chatAtWorkElsewhere(liveSessionId, io.env ?? process.env) !== undefined ? [GOES_ON_ELSEWHERE] : [])],
      workspaceRoot,
    });
    const runInput = {
      ...workflowRun.runInput,
      ...(front === "" ? {} : { recallText: turnRecallQuery(textToSearchWith(asWritten), history) }),
      // memory stores the typed line, not this turn's file bodies or frames: typedInputOption at the run below
    };

    // S5 Glass Mind — PER-RUN TRACE SINK (item 2): snapshot the shared trace event count BEFORE the
    // run. After the run completes, we slice from this index to produce a per-turn InMemoryTraceSink
    // holding only THAT TURN'S events. This lets /why attribute the correct turn, not the session.
    // Additive: no behavior change to the turn itself (the sharedTraceSink just accumulates).
    const preTurnTraceBuffer: TraceEvent[] = []; activeTurnTraceBuffer = preTurnTraceBuffer;
    let turnTraceEvents: TraceEvent[] = [];
    // DEFECT 2 — receipts are now captured at the tool boundary (below), so settlement-time persistence
    // keys on the registry having GROWN this turn, not on the settle-time append finding anything new.
    const preTurnTaskTreeReceiptCount = taskTreeReceipts.length;

    // A FRESH AbortController per turn (frontend-arch §94–100): never reused, so a cancelled turn
    // cannot poison the next. `signal` threads into `runtime.run` → model request → the core abort
    // seam, which rejects the in-flight model/tool call once aborted.
    const controller = new AbortController();
    swarm.messageBegan(operatorInput ? line : "", liveChatSessionRef(sessionStore)?.sessionId ?? sessionId);
    const memberToolTurn = memberToolBridge.beginTurn({
      controller,
      activity,
      io,
      json,
      verboseTools: operatorState.verboseMode,
    });
    const endOrchestrationChipTurn = orchestrationChipLine.beginTurn({ activity, io, json });
    // A prompt argument has no session to return to; both signals take the shutdown path. Only a chat that
    // owns the process's signals adds the per-turn SIGINT listener.
    turnSignalOwned = ownsProcessSignals && !oneShot && isInteractiveChatIo(io);
    turnInterruptSent = false;
    const stopSigint = turnSignalOwned ? installInterruptTrigger(io, () => { activeTurnCommands.discardPastedInput(); controller.abort(); }) : undefined;
    const stopActiveTurnLineSubscription = activeTurnCommands.attachTurnAbort(controller);
    // Hand the test (or SIGINT wiring) a trigger bound to THIS turn's controller.
    io.onTurnStart?.(turn, () => controller.abort());

    let lastCallContextTokens = 0;
    // The turn's own model calls, failed attempts and the verifier's check included; its price is the sum of theirs.
    const turnRequests: ChatTurnRequests = {};
    const turnLedgerCalls: ChatLedgerCall[] = [];
    const turnCalls = new ModelCallAccount(
      (call) => { countTurnRequest(turnRequests, "lead", call.usage); turnLedgerCalls.push({ call, source: "lead" }); },
      (call) => { turnLedgerCalls.push({ call }); },
    );
    let turnRuntime!: Awaited<ReturnType<typeof runChatCommandTurnRuntime>>; let unfinishedTurn: UnfinishedTurn | undefined; let workOfTurn: Parameters<UnfinishedTurn["note"]>[0] | undefined;
    const turnWorkTrace = createCommittedToolTrace((message) => message), turnWorkResults: ToolResult[] = []; // the steps as the model saw them, for a turn that is stopped
    // The working tree before the turn's first step that can change files, so the verify receipt counts only this turn's changes.
    const turnDiffBaseline = turnDiffBaselineOf(workspaceRoot, () => verifyTreeController.getMode() !== "off");
    const verification = oneShot ? chatVerificationInFolder({ args, config, env: io.env ?? process.env, workspaceRoot }) : undefined, verifyGateSetting = verification?.setting ?? "off";
    const deliveryChecks = oneShot ? await (await import("./chat/project-verification.js")).verificationFor(workspaceRoot,
      verifyGateSetting === "on" && (config.verifyGate === "on" || args.includes("--verify-gate") || args.includes("--verify-gate=on")),
      controller.signal) : undefined;
    const ownOutputLimit = outputLimit.tokens(outputLimitInUse());
    const oneShotPidController = oneShot
      ? new PidBudgetController(
          notingOwnNumber(resolvePidBudgetControllerOptionsFromEnv({ ...(io.env ?? process.env), ...(ownOutputLimit === undefined ? {} : { OMEGA_MAX_OUTPUT_TOKENS: String(ownOutputLimit) }) }, {
            headlessAutonomous: true,
            autonomousExecutionAdvisory: operatorState.permissionMode === "full-access",
            ...(verifyGateSetting === "off" ? { maxFinalVerificationChecks: 0 } : {})
          }))
        )
      : undefined;
    const phase1StartedAtMs = Date.now();
    let structuredOutputRepairs = 0;
    // The answer waits for the --output-schema check; a stop or the end of the process prints the first one at once.
    const held = outputSchemaFlag.schema === undefined ? undefined : holdAnswer(io); const settleHeld = (): void => held?.settle();
    if (held !== undefined) { controller.signal.addEventListener("abort", settleHeld, { once: true }); process.once("exit", settleHeld); }
    try {
      // Phase 3B recovery plus stream/tool rendering lives in chat-command/run-turn.ts so the
      // command loop only owns session policy, checkpoints, and post-run receipts.
      if (eventsOutput !== undefined) {
        if (stopping) break;
        eventStream ??= newTurnEventStream(); eventStream?.bindSession(liveSessionId); // the first record names the session to continue
        eventStreamProvisional = false;
      }
      signalTurnController = controller;
      turnInFlight = true; editReply = beginReply(turn, line); messageReplies.push(editReply);
      // Scoped to this single turn's retry attempts so completed turn tool payloads are released for GC.
      const turnToolJournal = new InMemoryOmegaDurableTaskJournalStore();
      const turnInquiryText = typeof runInput.input === "string" ? runInput.input.replace(front, "") : line;
      const interactiveTurn = !oneShot && io.oneShot !== true && toolSurface.mode !== "lean";
      const detailedAgentSpec =
        interactiveTurn &&
        isTuiCapabilityInquiry(turnInquiryText) &&
        memberBaseAgentSpec.instructions === lastLineBaseInstructions
          ? composeChatAgent(chatAgent(activeProviderId, tools, projectInstructionText, lineChatEnvironment("detailed"))).spec
          : undefined;
      const costFacts = personReads ? costFactsForQuestion(prompt, { cost: sessionCost, model, limitUsd: hardBudget.budgetUsd, ...(activeProvider.route !== undefined ? { route: activeProvider.route } : {}) }) : undefined;
      sayUnknownOutcomes(); toolClaims.beginTurn(); // a `/resume` may have opened another chat
      const lineCoordinatorActive = pendingLineSwarmCoordinatorTurn || swarm.coordinatorPolicy.enabled; pendingLineSwarmCoordinatorTurn = false; const turnNotes = [keepsPrompt && changedFiles !== "" ? changedFiles.trimEnd() : undefined, preTurnTrajectHint, costFacts, toolClaims.noteForModel(), lineCoordinatorActive ? (swarm.coordinatorDirective({ baseModel: model, overrides: memberToolBridge.delegateSociety.controls.getMemberRouteOverrides(), forceEnabled: true }) || undefined) : undefined].filter((note) => note !== undefined); // sent with this turn, not stored
      const turnPrompt = lineTurnPrompts.next({ // the same system prompt every turn where the vendor caches it
        chatBefore: interactiveTurn && person ? await chatBefore.lineFor(liveSessionId, history.length === 0, wordsOfChats, io.env ?? process.env, () => listChatSessionSummaries(sessionStore, projectId, liveSessionId, userId)) : undefined, spec: agent.spec, detailed: detailedAgentSpec, note: turnNotes.length > 0 ? turnNotes.join("\n\n") : undefined, historyLength: history.length,
        keep: keepsPrompt
      });
      let turnAgentSpec = applyLineCoordinatorTools(withRoomForThePerson(turnPrompt.spec, turnInquiryText), swarm, lineCoordinatorActive);
      if (oneShot) turnAgentSpec = { ...turnAgentSpec, instructions: turnAgentSpec.instructions + "\n\n" + HEADLESS_ENGINEERING_GUIDANCE };
      if (outputSchemaFlag.schema !== undefined) {
        const outputMetadata = typeof outputSchemaFlag.schema === "object"
          ? {
              schema: outputSchemaFlag.schema as JsonObject,
              description: "The answer returned by omega chat --output-schema."
            }
          : undefined;
        const priorOmega = turnAgentSpec.metadata?.omega;
        const omega = priorOmega !== null && typeof priorOmega === "object" && !Array.isArray(priorOmega)
          ? priorOmega as JsonObject
          : {};
        const framework = omega.framework !== null && typeof omega.framework === "object" && !Array.isArray(omega.framework)
          ? omega.framework as JsonObject
          : {};
        turnAgentSpec = {
          ...turnAgentSpec,
          instructions: `${turnAgentSpec.instructions}\n\n${formatOutputSchemaPromptInstruction(outputSchemaFlag.schema)}`,
          ...(outputMetadata !== undefined
            ? { metadata: { ...(turnAgentSpec.metadata ?? {}), omega: { ...omega, framework: { ...framework, output: outputMetadata } } } }
            : {}), [Symbol.for("omega.agent.jsonAnswer")]: true // core's cut-answer.ts: a cut reply is part of one JSON value
        };
      }
      atifRecorder?.beginTurn(line);
      if (json && eventsOutput === undefined) legacyTurnAwaitingRecord = { turn, line, sessionId: liveSessionId };
      // Core runs a contract verifier only when no other completion gate is set, so the claimed-file
      // check below steps aside for a one-shot run that opted into the verifier.
      const headlessContractVerifier: ReturnType<typeof chatHeadlessContractVerifierOption> = oneShot ? chatHeadlessContractVerifierOption({ oneShot, setting: resolveChatContractVerifierSetting(args, effectiveEnv), explicitlyOff: isChatContractVerifierExplicitlyOff(args, effectiveEnv), verifyGateSetting, verifyMode: verifyTreeController.getMode(), env: effectiveEnv, provider: activeProvider, workspaceRoot }) : {};
      const asked = [...history, ...questionRow({ history, userContent: line, rowTag, reuseExistingUser: slashTurnReplacesLatestTurn, ...(userId !== undefined ? { userId } : {}) })]; unfinishedTurn = createUnfinishedTurn((row) => persistTranscript(sessionStore, sessionRecord.id, [...asked, row]), () => stepsFolder(sessionStore, liveSessionId), () => void (io.stderr ?? process.stderr).write(`${STEPS_NOT_KEPT}\n`));
      const goOn = oneShot && (io.stderr ?? process.stderr as { readonly isTTY?: boolean }).isTTY === true ? oneShotFailureContext(cfgArgs, model, liveSessionId, sessionRecord.id) : undefined, waitHint = goOn?.resume === undefined ? undefined : ` Ctrl+C ends Omega. To go on with this chat: ${goOn.resume}${onNextLine(goOn.resumeNote)}`; unfinishedTurn.asked(() => persistTranscript(sessionStore, sessionRecord.id, asked), BEFORE_REQUEST_MS);
      turnRuntime = await runChatCommandTurnRuntime({
        run: async (hooks) => {
          let currentRunInput = runInput, folded = false; const earlierAttempts: RunOutput[] = []; // a repair attempt adds to the turn's spend
          const keepFirst = (first: RunOutput, later: readonly RunOutput[]): RunOutput => { hooks.keepFirst(); held?.settle(); return withEarlierAttemptUsage(first, later); };
          const namedRetries = resolveExplicitMaxRetries(cfgArgs, io.env ?? process.env); let retriesLeft: number | undefined; // a number the person gave counts the second try too
          for (;;) {
            const rejected = earlierAttempts[0], beforeCheck = createAnswerBeforeCheck(), place = new TurnPlace(), isRead = !json && eventsOutput === undefined && held === undefined; let output: RunOutput;
            const askFrom = (askedInput: RunInput, goesOn: boolean): Promise<RunOutput> => { lineRunInput = askedInput;
              const gate = chatHeadlessVerifyGateOption({ oneShot, setting: verifyGateSetting, workspaceRoot, refusal: verification?.refusal });
              if (gate.verifyGate) deliveryChecks?.useGate(gate.verifyGate.compareRegressions);
              return withResendLimit(retriesLeft, () => turnCalls.run(() => turnActivityTrace.run((event) => {
              atifRecorder?.observeTrace(event);
              hooks.onTraceEvent(event); beforeCheck.trace(event);
            }, () => app.runtime.run(turnAgentSpec, askedInput, {
          // One stable run id per turn: when the turn is re-run after a transient model failure, the
          // journal replays every tool that already succeeded instead of firing it a second time.
          journal: { store: turnToolJournal, runId: durableTurnRunId({ sessionId: liveSessionId, turn }) },
          ...chatPromptCacheOptions(liveSessionId), ...turnPrompt.run,
          rawStringToolResults: true, ...typedInputOption(currentRunInput.input, prompt),
          // Core performs the deterministic claimed-file check in every posture, including --lean.
          // No declared outputs are needed: the contract inspects files the final answer names.
          ...(headlessContractVerifier.contractVerifier === undefined
            ? { completionContract: { checkClaimedFiles: true, maxContinuations: 0 } }
            : {}),
          ...gate,
          ...(workspaceTransactions !== undefined ? { workspaceTransactions } : {}),
          ...(oneShot
            ? {
                ...(verifyGateSetting === "off" ? { preFinishCheck: false } : {}),
                completionAudit: true,
                epistemicLedger: new EpistemicLedger(),
                ...(oneShotPidController !== undefined ? { pidBudgetController: oneShotPidController } : {}),
                ...(launchEffort?.wire !== undefined ? { modelSettings: { reasoningEffort: launchEffort.wire } } : {}),
                ...headlessContractVerifier
              }
            : (ownOutputLimit !== undefined || launchEffort?.wire !== undefined
                ? {
                    modelSettings: {
                      ...(ownOutputLimit !== undefined ? { maxOutputTokens: ownOutputLimit } : {}),
                      ...(launchEffort?.wire !== undefined ? { reasoningEffort: launchEffort.wire } : {})
                    }
                  }
                : {})), // a one-shot run's verify gate (chat/headless-verify-gate.ts) + completion audit + CLTH harness organs
          signal: rejected && outputSchemaFlag.schema === undefined ? AbortSignal.any([hooks.signal, AbortSignal.timeout(60_000)]) : hooks.signal, ...(!rejected && !goesOn && slashTurnInput === undefined && io.messageOnly !== true && runInput.input === prompt ? { inputAuthoredByOwner: true } : {}), // the model input is the line the owner typed (no extension prompt, file context or frame added)
          runContext: json || io.oneShot === true || !isInteractiveChatIo(io) ? {} : { explorationBudget: createChatExplorationBudget(turnInquiryText) }, // a script reads as often as it asks to, as in 1.9.0
          // A multi-call run's total usage is spend, not the size of one context window.
          onModelResponse: (response) => {
            lastCallContextTokens = contextTokensAfter(response); beforeCheck.heard(response);
          },
          onModelStreamEvent: (event, context) => { if (event.kind === "model.stream.delta" && context?.provisional !== true) place.heard(contentToText(event.content)); else if (event.kind === "model.stream.retracted") place.takenBack(); hooks.onModelStreamEvent(event, context); }, ...(refusedAnswers !== undefined && !json && eventsOutput === undefined ? { ...SHOWN_BEFORE_CHECK, ...refusedAnswers.goOnAfterCut } : {}),
          onToolExecutionStarted: async (call) => { place.toolBegan(); await toolClaims.begin(call, turn); if (!agent.tools.some((tool) => tool.name === call.name && countsAsReadOnlyTool(tool))) { await turnDiffBaseline.before(); if (workOfTurn !== undefined) await unfinishedTurn?.begins(workOfTurn); } }, // it stands on the disk before it runs
          onToolExecutionSettled: (result, { call }) => { place.toolEnded(); toolClaims.settle(call); return instructionFileEvents.record(liveSessionId, result, call); },
          onTurnCommitted: ({ messages }) => { place.stepDone(messages); turnWorkTrace.update(messages, turnWorkResults); beforeCheck.committed(messages); },
          onToolResult: (result, { call }) => {
            hooks.onToolResult(result); turnWorkResults.push(result); beforeCheck.saw(result); if (result.name === "forget" && result.ok !== false) dropTurnWork(history);
            const noCommand = result.ok === false ? noCommandRunsNoticeOnce(io, result.error) : undefined;
            if (noCommand !== undefined && isInteractiveChatIo(io)) writeOut(io, `\n  ${noCommand.replaceAll("\n", "\n  ")}\n`);
            else if (noCommand !== undefined) (io.stderr ?? process.stderr).write(`omega chat: ${noCommand}\n`);
            // DEFECT 2 — capture task-tree dispatch receipts AT THE TOOL BOUNDARY (the TUI's
            // recoverTaskTreeReceipts posture, live-controller.ts). Settlement-time-only capture left
            // mid-turn drive_task_tree / inspect_task_tree / task_tree_receipts calls reading an EMPTY
            // registry, so an engaged elastic/society run could not assemble from its completed lanes.
            // The `${name}:${id}` runId matches the settle-time append below, so the two dedupe.
            appendTaskTreeReceiptsFromToolResults(taskTreeReceipts, [result], {
              turn,
              runId: `${result.name}:${result.id}`,
            });
          },
            })))); };
            // --retry-window: when the provider goes away in the middle of the turn, the run waits where it stands and goes on from there. Before anything has come, run-turn.ts asks again.
            try { output = await runParkedThroughOutage({
              windowMs: maxRetries > 0 ? retryWindowMs : 0, signal: hooks.signal, sleep: (ms, stopSignal) => sleepOrStop(sleep, ms, stopSignal),
              mayPark: (error) => place.isTraced() && place.mayPark(error, toolClaims), hasMoved: () => place.hasMoved(),
              onPark: (wait) => { const parked = parkedLine(wait); activity.stop(); if (personReads && isRead) writeOut(io, `\n  ↻ ${parked}\n  `); else (io.stderr ?? process.stderr).write(`omega chat: ${parked}\n`); activity.set({ phase: "retrying", attempt: wait.probe, detail: parked }); },
              onProbe: () => { toolClaims.resume(); if (eventsOutput !== undefined && rejected === undefined) hooks.askAgain(); activity.set({ phase: "waiting", attempt: 1 }); }, // the event stream takes back what was cut off, and follows the run that goes on
              attempt: (probe) => { if (probe === 0) return askFrom(currentRunInput, false); return askFrom(place.goOn(currentRunInput, isRead), true); }
            }); output = place.whole(output); } catch (error) {
              if (rejected === undefined) {
                // The answer was finished, and only the extra check after it could not run: the turn has its answer.
                const isStop = controller.signal.aborted || reducedRunStop.stopped !== undefined || error instanceof HostRejectedAnswerError || findChatHardBudgetExceededError(error) !== undefined;
                const kept = isStop ? undefined : beforeCheck.output({ agentId: turnAgentSpec.id, sessionId: liveSessionId });
                if (kept === undefined) { const refusal = error instanceof Error ? error.message : String(error); const mayFold = namedRetries !== 0 && !isOneKeyFailoverForbidden(error) && mayFoldAndAskAgain({ message: refusal, folded, begun: turnWorkResults.length > 0, stopped: controller.signal.aborted }); const shorter = mayFold ? foldedHistory(currentRunInput.history ?? [], refusal) : undefined; if (shorter === undefined) throw error; folded = true; activity.stop(); writeBesideAnswer(io, `  ${FOLDED_CHAT_NOTICE}\n`); currentRunInput = { ...currentRunInput, history: shorter }; continue; }
                const cause = turnFailureHeadline(decorateTurnError(error instanceof Error ? error.message : String(error)));
                (io.stderr ?? process.stderr).write(`omega chat: the answer is finished; the extra check after it could not run${cause.length > 0 ? `: ${cause}` : "."}\n`);
                return kept;
              }
              const first = keepFirst(rejected, []); // the second request failed or was stopped: the first answer is the turn's
              if (controller.signal.aborted) throw error;
              const cause = turnFailureHeadline(decorateTurnError(error instanceof Error ? error.message : String(error)));
              process.stderr.write(`omega chat: the second request, for an answer that fits --output-schema, failed${cause.length > 0 ? `: ${cause}` : "."}\n`);
              return first;
            }
            if (output.decline !== undefined) return withEarlierAttemptUsage(output, earlierAttempts);
            const circle = output.handoff === undefined && contentToText(output.content).trim() === "" ? notFinished(output) : undefined; if (circle !== undefined) throw new HostRejectedAnswerError(circle, false, `${circle} ${GO_ON}`); // no last answer: nobody may take the nothing for one
            if (outputSchemaFlag.schema === undefined) {
              if (!rejected && !output.noProgress && !output.handoff && (namedRetries === undefined || namedRetries > hooks.resent()) &&
                  await deliveryChecks?.repair(output.decline !== undefined || Boolean(reducedRunStop.refusals?.length))) {
                earlierAttempts.push(output);
                hooks.askAgain();
                retriesLeft = 0;
                currentRunInput = {
                  ...currentRunInput,
                  input: "A host check confirmed a new failure against the starting commit. Inspect the failing tests and repair the regression. Do not weaken tests.",
                  history: output.messages[0]?.role === "system" ? output.messages.slice(1) : [...output.messages],
                };
                continue;
              }
              return withEarlierAttemptUsage(output, earlierAttempts);
            }
            const check = validateJsonAgainstOutputSchema(contentToText(output.content), outputSchemaFlag.schema);
            if (check.ok) { held?.accept(); return withEarlierAttemptUsage(output, earlierAttempts); }
            if (rejected !== undefined) return keepFirst(rejected, [output]); if (output.noProgress !== undefined) return output; // its last answer says that it is not finished: asked again, it would circle again, or fill the form with guesses
            if (namedRetries !== undefined) { retriesLeft = namedRetries - hooks.resent() - 1; if (retriesLeft < 0) return output; }
            earlierAttempts.push(output); structuredOutputRepairs += 1; held?.askAgain(); hooks.askAgain();
            const priorOmega = currentRunInput.metadata?.omega;
            const omega = priorOmega !== null && typeof priorOmega === "object" && !Array.isArray(priorOmega)
              ? priorOmega as JsonObject
              : {};
            currentRunInput = {
              ...currentRunInput,
              input: [
                `Your last reply was rejected: Output failed --output-schema validation: ${check.errors.join("; ")}`,
                "Reply again with only the corrected JSON that matches the JSON Schema in your instructions. Do not wrap it in Markdown."
              ].join("\n"),
              history: output.messages[0]?.role === "system" ? output.messages.slice(1) : [...output.messages],
              metadata: {
                ...(currentRunInput.metadata ?? {}),
                omega: { ...omega, structuredOutputRepair: structuredOutputRepairs }
              }
            };
          }
        },
        controller,
        activity,
        io: held?.io ?? io, ...(held !== undefined ? { held } : {}),
        json,
        recordToolArguments,
        ...(eventStream !== undefined ? { eventStream } : {}),
        turnRich, ...(refusedAnswers !== undefined ? { refusedAnswers } : {}),
        turnLiveStream, saysWaits: !activityIndicatorEnabled, ...(waitHint === undefined ? {} : { waitHint }),
        verboseTools: operatorState.verboseMode, wasAsked: (callId) => askedEdits.take(callId),
        maxRetries, resends: turnResends,
        retryWindowMs,
        sleep,
        onWork: (calls, results) => { workOfTurn = () => ({ calls: [...calls], results: [...results], committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo() }); unfinishedTurn?.note(workOfTurn); },
      });
    } finally {
      await unfinishedTurn?.end(); await instructionFileEvents.endTurn(); // the save at the end of the turn comes after them
      toolClaims.endTurn(turn, { processEnds: stopping, personRead: person && !oneShot });
      sayLeftOutLimit(); if (held !== undefined) { settleHeld(); controller.signal.removeEventListener("abort", settleHeld); process.removeListener("exit", settleHeld); }
      if (refreshActiveTurnActivity === refreshThisTurnActivity) {
        refreshActiveTurnActivity = undefined;
      }
      if (stopActiveTurnActivity === stopThisTurnActivity) {
        stopActiveTurnActivity = undefined;
      }
      memberToolTurn.stop();
      endOrchestrationChipTurn();
      activity.stop();
      stopActiveTurnLineSubscription?.();
      stopSigint?.();
      signalTurnController = undefined;
      turnSignalOwned = false;
    }
    let { output, attempt, events, toolCalls, toolResults, streamed, completedContent } = turnRuntime; let runError = reducedRunStop.stopped ?? turnRuntime.runError; const progress: FailedTurnProgress = { toolCalls, toolResults: [...toolResults, ...memberToolTurn.additionalToolResults], partialContent: streamed.length > 0 ? streamed : completedContent, retries: turnRuntime.retries }; if (legacyTurnAwaitingRecord !== undefined) legacyTurnAwaitingRecord = { ...legacyTurnAwaitingRecord, progress }; // a stop a nested run caught still ends the turn
    const phase1ElapsedMs = Math.max(0, Date.now() - phase1StartedAtMs);
    let clthFusionTelemetry: ClthFusionTelemetry | undefined;
    if (
      oneShot &&
      !controller.signal.aborted &&
      reducedDirectoryRunStop(runError) === undefined &&
      ((io.env ?? process.env).OMEGA_FUSION_MODEL?.trim() ?? "").length > 0
    ) {
      const phase1SummaryText =
        output !== undefined
          ? chooseAssistantContent(contentToText(output.content), completedContent)
          : streamed;
      try {
        const fusionPhase2 = output?.decline !== undefined ? undefined : await turnCalls.run(() => executeClthFusionPhase2({
          oneShot,
          meterProvider: (second) => sendsNothingWhenRefused(modelCalls.wrapProvider(second), remoteChatRouteBlockReason({ env: io.env ?? process.env, address: resolveClthFusionConfigFromEnv(io.env ?? process.env)?.baseUrl })),
          env: io.env ?? process.env,
          sessionId: liveSessionId,
          workspaceRoot,
          originalTask: line,
          primaryProviderId: activeProviderId,
          agentSpec: agent.spec,
          tools,
          sandboxFactory,
          approveTool: approveToolGoverned,
          trace: teeWithDefaultTraceEgress(capturingTraceSink),
          fullAccess: runtimePermissionMode() === "full-access",
          ...(output !== undefined ? { phase1Output: output } : {}),
          phase1Content: phase1SummaryText,
          ...(runError !== undefined ? { phase1Error: runError } : {}),
          phase1ElapsedMs,
          ...(oneShotPidController !== undefined ? { phase1PidSnapshot: oneShotPidController.snapshot() } : {}),
          ...(io.fetch !== undefined ? { fetch: io.fetch } : {})
        }));
        if (fusionPhase2 !== undefined) {
          clthFusionTelemetry = fusionPhase2.telemetry;
          if (fusionPhase2.output !== undefined) {
            output = fusionPhase2.output;
            if (fusionPhase2.content !== undefined && fusionPhase2.content.length > 0) {
              completedContent = fusionPhase2.content;
              streamed = "";
            }
            runError = undefined;
          }
        }
      } catch (fusionUnexpectedError) {
        // Fail-safe: an unexpected Phase-2 setup error must never discard Phase 1's output or crash the CLI.
        const fusionModelName = (io.env ?? process.env).OMEGA_FUSION_MODEL?.trim() ?? "unknown";
        clthFusionTelemetry = {
          fusionTriggered: true,
          fusionReason: runError !== undefined ? "primary_error" : "mode_skeptic_audit",
          fusionModel: fusionModelName,
          fusionMode: "skeptic",
          fusionTurns: 0,
          fusionModifiedFiles: [],
          fusionDurationMs: 0,
          fusionSucceeded: false,
          fusionError: fusionUnexpectedError instanceof Error ? fusionUnexpectedError.message : String(fusionUnexpectedError)
        };
      }
    }

    // S5 Glass Mind — PER-TURN TRACE SINK (item 2): slice this turn's trace events from the shared
    // sink and expose them as a fresh InMemoryTraceSink so /why attributes only THIS turn's trace,
    // not the session's full history. The slice always runs (even on interrupt/error) so /why on the
    // NEXT turn can at least see the previous good turn's events. Additive: no output change.
    {
      activeTurnTraceBuffer = undefined; const turnEvents = preTurnTraceBuffer;
      turnTraceEvents = turnEvents;
      const perTurnSink = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
      for (const ev of turnEvents) {
        perTurnSink.record(ev);
      }
      lastTraceSink = perTurnSink;
      sessionCost.requests = requestLedgerFromCalls(turnLedgerCalls);
      // Keep the shared session trace bounded across long multi-hundred-turn sessions once this turn is sliced.
      if (sharedTraceSink.events.length > CHAT_TRACE_SINK_MAX_EVENTS) {
        sharedTraceSink.events.splice(0, sharedTraceSink.events.length - CHAT_TRACE_SINK_MAX_EVENTS);
      }
      // lastRunOutput is updated below on success; on interrupt/error the old value is preserved
      // (a previous good run stays attributable, consistent with /why's "last run" semantics).
    }

    // A turn that failed or was interrupted is billed for the calls it made, and has no settlement below.
    if (controller.signal.aborted || runError !== undefined) addUnsettledTurn(sessionSpend, turnCalls);

    // An interrupt is detected by OUR controller being aborted (not by parsing the error string):
    // the chat loop owns the controller, so a barge-in is unambiguous regardless of which core
    // abort message surfaced. A non-aborted error is a genuine turn failure.
    if (controller.signal.aborted) {
      const stoppedTurn = stoppedTurnSummary(toolCalls, toolResults, [...turnWorkTrace.messages.filter((message) => message.role === "assistant").map((message) => contentToText(message.content)), streamed]); atifRecorder?.endTurn({ status: "interrupted", assistantText: streamed });
      // Partial content streamed before the abort is preserved (transcript not corrupted); the
      // session returns to the prompt resumable. Carry the partial assistant text into history so
      // the next turn sees a faithful (if truncated) transcript.
      if (eventStream !== undefined) {
        takeReducedRunRefusals(reducedRunStop); // Already reported at the tool boundary.
        eventStream.finish("interrupted", streamed);
        eventStream = undefined;
      } else if (json) {
        const record: ChatTurnRecord = {
          turn,
          input: line,
          ...(initiator !== undefined ? { initiator } : {}),
          events,
          content: streamed,
          sessionId: liveSessionId, runId: output?.id ?? "",
          traceId: output?.traceId ?? "",
          toolCalls,
          toolResults: (output?.toolResults ?? toolResults).map(toToolResultRecord),
          settlement: { status: "deadline" }, serviceLeases: output?.serviceLeases ?? [],
          interrupted: true, stopReason: "interrupted", stoppedTurn: { by: timedOut ? "timeout" : finishLegacySignalTurn !== undefined ? "signal" : "user", ...stoppedTurn }, ...takeReducedRunRefusals(reducedRunStop) // a refusal before the interrupt is in this turn's record
        };
        const recordLine = `${JSON.stringify(record)}\n`;
        if (finishLegacySignalTurn !== undefined && (io.stdout ?? process.stdout) === process.stdout) {
          await new Promise<void>((resolve) => { process.stdout.write(recordLine, () => resolve()); });
        } else {
          writeOut(legacyRecordIo, recordLine);
        }
        legacyTurnAwaitingRecord = undefined;
      } else {
        writeOut(io, `\n${steerableInterruptNotice()}\n`); if (timedOut || finishLegacySignalTurn !== undefined) renderStoppedTurn(io, stoppedTurn); const keptAfterStop = keptLine(); if (keptAfterStop !== undefined) writeOut(io, `  ${keptAfterStop}\n`); reportReducedRunRefusals({ io, json, turn, line, latch: reducedRunStop });
      }
      // Two-lane steering (arm): mark that the NEXT turn's input is a deliberate barge-in
      // course-correction. The partial work below is preserved in history (lane 1); the user's
      // next line will be folded as a redirect over it (lane 2), not a cold restart. Armed below the checkpoint,
      // which puts the rows of this turn in the history.
      // Phase 3A: checkpoint the (partial) transcript so a kill after a barge-in still resumes — the
      // interrupted turn's user line + partial assistant text are durable for the next process.
      await checkpointInterruptedTurn({ rowTag, shownBefore: refusedAnswers?.takeRows(),
        history,
        sessionStore,
        sessionRecordId: sessionRecord.id,
        userContent: line,
        assistantContent: streamed, toolCalls, toolResults: output?.toolResults ?? toolResults, committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo(),
        reuseExistingUser: slashTurnReplacesLatestTurn,
        ...(userId !== undefined ? { userId } : {})
      }); steerContext = armSteer({ interruptedTurn: turn, partialChars: streamed.length }, history, line);
      renderChatTurnStatusline({
        io,
        json,
        isTty,
        operatorState,
        sessionId: liveSessionId,
        projectId,
        model,
        providerId: activeProviderId,
        turn,
        historyMessages: history.length,
        pinnedContexts: pinnedContexts.length,
        cost: sessionCost,
        backgroundTasks,
        queueSnapshot: activeTurnCommands.snapshot(),
        toolCount: tools.length,
        agentId: agent.spec.id,
        learningEnabled,
        gitBranch: currentGitBranch(workspaceRoot),
        responseStatus: "blocked",
        responseDetail: "interrupted",
        readiness: "blocked"
      });
      if (finishLegacySignalTurn !== undefined) break;
      await activeTurnCommands.drain();
      if (exitAfterActiveTurnCommand) {
        break;
      }
      continue;
    }

    if (runError !== undefined) {
      const hardBudgetHit = findChatHardBudgetExceededError(runError);
      if (hardBudgetHit !== undefined) {
        notifyLine({
          kind: "turn-failed",
          elapsedMs: phase1ElapsedMs,
          toolCalls: toolCalls.length,
          headline: turnFailureHeadline(hardBudgetHit.message)
        });
        atifRecorder?.endTurn({ status: "failed", error: hardBudgetHit.message }); // also for a script, which ends here
        // The calls before the limit were paid for: the record of the turn holds what they brought.
        if (eventStream !== undefined) {
          eventStream.finish("failed", streamed || undefined, hardBudgetHit.message);
          eventStream = undefined;
        } else if (json) {
          writeOut(legacyRecordIo, `${JSON.stringify({
            turn, input: line, sessionId: liveSessionId, ...(initiator !== undefined ? { initiator } : {}),
            settlement: { status: "failed" }, serviceLeases: [], error: hardBudgetHit.message, stopReason: "budget_limit", ...failedTurnProgressRecord(progress), ...takeReducedRunRefusals(reducedRunStop)
          })}\n`);
        }
        legacyTurnAwaitingRecord = undefined; await checkpointFailedTurn({ rowTag, shownBefore: refusedAnswers?.takeRows(), history, sessionStore, sessionRecordId: sessionRecord.id, userContent: prompt, reuseExistingUser: slashTurnReplacesLatestTurn, assistantContent: streamed.length > 0 ? streamed : completedContent, error: hardBudgetHit, cause: hardBudgetHit.message, toolCalls, toolResults, committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo(), ...(userId !== undefined ? { userId } : {}) });
        emitHardBudgetStop(hardBudgetHit);
        if (!person) break;
        lastTurnFailed = true;
        await activeTurnCommands.drain();
        if (exitAfterActiveTurnCommand) break;
        continue;
      }
      const message = runError instanceof Error ? runError.message : String(runError);
      atifRecorder?.endTurn({ status: "failed", error: message });
      const reducedStop = reducedDirectoryRunStop(runError);
      const refusedDelivery = isModelRefusalError(runError)
        ? { receipts: [], settlement: { status: "refused" as const }, serviceLeases: [] }
        : undefined;
      if (eventStream !== undefined) {
        takeReducedRunRefusals(reducedRunStop);
        eventStream.finish("failed", undefined, reducedStop?.message ?? message, undefined, undefined, refusedDelivery);
        eventStream = undefined;
      } else {
        reportReducedRunRefusals({ io: legacyRecordIo, json, turn, line, latch: reducedRunStop });
        const runErrorHttpStatus = telemetryHttpStatus(runError);
        chatTelemetry.capture("tui_provider_error", {
          ...(vendorInUse() ? { provider: vendorInUse() } : {}),
          ...(model ? { model } : {}),
          error_class: classifyTelemetryErrorClass(runError),
          ...(runErrorHttpStatus !== undefined ? { http_status: runErrorHttpStatus } : {}),
          surface: chatTelemetrySurface
        });
        turnApprovalsAsked = 0;
        turnApprovalsGranted = 0;
        turnApprovalsDenied = 0;
        const asked = askedModel(activeProvider, { model, provider: askedBackend }, io.env ?? process.env, lineInnerProvider), sent = providerCredential(lineInnerProvider), ended = person && !oneShot && reducedStop === undefined ? endedAccess(runError, sent, asked) : undefined;
        const unanswered = person && !oneShot ? renewalUnanswered(runError, sent) : undefined, refusedDefault = person && !oneShot && reducedStop === undefined && ended === undefined && !autoModelMode ? await defaultModelWayOut.refused(runError, lineInnerProvider, asked) : undefined;
        const typed = /^\/(?:retry|again|rerun|regenerate)\b/u.test(line) ? prompt : line, refused = operatorInput && streamed.length === 0 && toolCalls.length === 0 ? typed : undefined;
        /** The service did not answer. The full screen says the same, and has a box for the message. */
        const gone = person && !oneShot && !json && streamed.trim().length === 0 && localServerNotRunning(runError) === undefined
          ? noAnswerFrom(runError, vendorInUse() ?? askedBackend, ownServerName(vendorInUse() ?? askedBackend, lineInnerProvider, io.env ?? process.env)) : undefined;
        if (reducedStop !== undefined) renderReducedRunStop({ io: legacyRecordIo, json, turn, line, sessionId: liveSessionId, stop: reducedStop });
        else if (refusedDefault !== undefined) await askAccess(refusedDefault, refusedDefault.choices, refused);
        else if (ended !== undefined && sent !== undefined) {
          if (newerTakenFor !== typed && await sent.hasNewer?.().catch(() => false) === true) { // signed in again meanwhile, in another window say
            writeOut(io, `\n  ${newerAccessText(sent, refused !== undefined)}\n`);
            if (refused !== undefined) { newerTakenFor = refused; nextLines.unshift(SEND_AGAIN); }
          } else {
            if (ended.mark !== undefined && sent.markEnded !== undefined) { endedCredential = sent; await sent.markEnded(ended.mark).catch(() => false); }
            const choices = lineAccessChoices(ended, sent, io.env ?? process.env);
            await askAccess(ended, choices, refused, onlyWayOn(ended, sent, choices, io.env ?? process.env));
          }
        } else if (unanswered !== undefined) writeOut(io, `\n  ${unanswered}\n\n`); else if (!json && !oneShot && isInteractiveChatIo(io) && runError instanceof HostRejectedAnswerError && runError.stopCard !== undefined) writeOut(io, `\n  ${runError.stopCard}\n\n`);
        else if (gone !== undefined) writeOut(io, plainTroubleText(gone.sentence, toolResults.length > 0, chatOutputColumns(io) ?? 80));
        else renderFailedTurnOutput({ io: legacyRecordIo, json, verbose: operatorState.verboseMode, next: nextWithFewerSteps(history, toolResults.length > 0, message, 'write "go on"'), turn, line, sessionId: liveSessionId, error: runError, message: json || !isInteractiveChatIo(io) ? message : failedTurnMessage(runError), notRunning: localServerNotRunning(runError)?.what, untrustedCertificate: isTlsCertificateVerificationError(runError), askedWaitMs: namedWaitMs(runError), ...(streamed.trim().length > 0 && isAnswerCutError(runError) ? { answerCut: true } : {}), ...(initiator !== undefined ? { initiator } : {}), attempt, maxAttempts, asked, progress, endpoint: ownEndpointInUse(vendorInUse() ?? askedBackend, lineInnerProvider, io.env ?? process.env), ...(oneShot ? { oneShot: oneShotFailureContext(cfgArgs, model, liveSessionId, sessionRecord.id) } : {}) });
        legacyTurnAwaitingRecord = undefined;
      }
      if (autoModelMode && rulesRefusedErrorIn(runError) === undefined && namesModelRefusal(message)) autoModelRefusals.add(askedBackend, model);
      notifyLine({
        kind: "turn-failed",
        elapsedMs: phase1ElapsedMs,
        toolCalls: toolCalls.length,
        headline: turnFailureHeadline(message)
      });
      if (json) {
        // A headless run's stderr says the turn failed in plain words; the details stay in the JSON record.
        const cause = rulesRefusedErrorIn(runError)?.advice.what ?? refusedModelInOneLine(message, askedModel(activeProvider, { model, provider: askedBackend }, io.env ?? process.env, lineInnerProvider)) ?? turnFailureHeadline(decorateTurnError(message));
        process.stderr.write(`omega chat: turn ${turn} failed${cause.length > 0 ? `: ${cause}` : "."} The JSON record's "error" field has the details.\n`);
      }
      await checkpointFailedTurn({ rowTag, shownBefore: refusedAnswers?.takeRows(),
        history,
        sessionStore,
        sessionRecordId: sessionRecord.id,
        userContent: prompt,
        reuseExistingUser: slashTurnReplacesLatestTurn,
        assistantContent: streamed.length > 0 ? streamed : completedContent,
        error: runError, model,
        cause: reducedStop?.message ?? message, committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo(),
        toolCalls,
        toolResults,
        ...(userId !== undefined ? { userId } : {})
      });
      if (!echoBackendOnly) {
        await trajectDbBridge.recordTurn({
          workspace: workspaceRoot,
          goal: line,
          model: activeProviderId,
          toolsUsed: toolCalls.map((c) => c.name),
          filesChanged: [],
          verifyVerdict: "skipped",
          status: "failed",
          lessons: [message.slice(0, 200)],
          durationMs: phase1ElapsedMs,
          sessionId: liveSessionId
        }).catch(() => undefined);
      }
      renderChatTurnStatusline({
        io,
        json: json || oneShot,
        isTty,
        operatorState,
        sessionId: liveSessionId,
        projectId,
        model,
        providerId: activeProviderId,
        turn,
        historyMessages: history.length,
        pinnedContexts: pinnedContexts.length,
        cost: sessionCost,
        backgroundTasks,
        queueSnapshot: activeTurnCommands.snapshot(),
        toolCount: tools.length,
        agentId: agent.spec.id,
        learningEnabled,
        gitBranch: currentGitBranch(workspaceRoot),
        responseStatus: "blocked",
        responseDetail: "failed",
        readiness: "blocked"
      });
      lastTurnFailed = true;
      await emitLineModeNotification("turn-failed", reducedStop?.message ?? message);
      oneShotFailed = oneShot || reducedStop !== undefined;
      if (!stdinIsTerminal) failedPipedTurns.push(turn);
      // A prompt given as an argument is one turn, and a reduced-directory stop ends the run: chat ends here and exits 1. A failed turn of piped input lets later lines run.
      await activeTurnCommands.drain();
      if (exitAfterActiveTurnCommand || oneShotFailed) {
        break;
      }
      continue;
    }

    const run = runOutputWithAdditionalToolResults(output as RunOutput, memberToolTurn.additionalToolResults);
    const recalledPlaybookIds = [...new Set((run.memoriesRecalled ?? [])
      .filter((record) => extractPlaybookFromRecord(record)?.status !== "archived")
      .filter((record) => extractPlaybookFromRecord(record) !== undefined)
      .map((record) => record.id))];
    if (recalledPlaybookIds.length > 0) {
      livingMemoryCoordinator?.recordRecall(recalledPlaybookIds.length, recalledPlaybookIds);
    }
    const workflowReceipt = buildChatWorkflowTurnReceipt({
      choice: workflowRun.choice,
      route: workflowRun.route,
      ...(workflowRun.routeControl !== undefined ? { routeControl: workflowRun.routeControl } : {}),
      run,
    });
    // DEFECT 2 — fail-closed final answer (live audit 2026-08-05, case 2e): an elastic/society-route
    // task-tree turn that ends with the tree still OPEN must never present the model's mid-deliberation
    // reasoning as the answer — close with an honest could-not-assemble receipt instead.
    const withFirstSummary = (answer: string): string => oneShot && outputSchemaFlag.schema === undefined ? answerWithFirstSummary(answer, run.messages) : answer; const content = guardTaskTreeTurnFinalAnswer(
      withFirstSummary(eventStream !== undefined ? contentToText(run.content) : chooseAssistantContent(contentToText(run.content), completedContent)),
      {
        expected: workflowReceipt.execution.taskTree.expected,
        engaged: workflowReceipt.execution.taskTree.toolCalled,
        ...(workflowReceipt.execution.taskTree.driveComplete !== undefined
          ? { driveComplete: workflowReceipt.execution.taskTree.driveComplete }
          : {}),
      },
    );
    if (content.length > 0) {
      lastAssistantMessage = content;
      liveSessionEntry?.update({ lastReply: content });
    }
    if (operatorState.permissionMode === "plan" && content.length > 0 && isTypedAtTerminal(io)) { // a script reads the answer itself
      const planUser = { userId: resolveChatUserId(args), sessionStorePath: resolveSessionStorePath(args, workspaceRoot, io.env ?? process.env) };
      const planFile = await saveChatPlanProposal(content, line, liveSessionId, workspaceRoot, planUser);
      if (planFile !== undefined) ensureChatPlanContext(history, liveSessionId, workspaceRoot, planUser);
    }

    // S5 Glass Mind — update lastRunOutput for /why (item 2+3). Updated only on success so /why
    // always attributes the most recent COMPLETED run, not an interrupted or errored one.
    if (operatorInput) settledLanes?.delivered(liveSessionId); lastTurnFailed = false; turnsAnswered += 1; newerTakenFor = undefined; startsOnLine = defaultModelWayOut.answered(askedModel(activeProvider, { model, provider: askedBackend }, io.env ?? process.env)); if (endedCredential !== undefined && endedCredential === providerCredential(lineInnerProvider)) { await endedCredential.markEnded?.(undefined).catch(() => false); endedCredential = undefined; }
    lastRunOutput = run;

    // Phase 2B capture→promote→store: if this turn carried a correction AND learning is enabled,
    // promote the convention through the governed gate and persist it as a durable project-scoped
    // record. Done BEFORE the json record is built so a promoted convention is reflected in `learned`.
    // With learning OFF (the control), `correction` is still detected but `learnConvention` is never
    // called, so nothing is stored and later sessions recall nothing.
    let learned: ChatLearnedRecord | undefined;
    let learningMemoryWarning: string | undefined;
    if (correction !== undefined && learningEnabled) {
      learned = await learnConvention({
        memory,
        agentId: agent.spec.id,
        projectId,
        ...(userId !== undefined ? { userId } : {}),
        sessionId: liveSessionId,
        runId: run.id,
        correction,
        onRefusal: (message) => { learningMemoryWarning = message; }
      });
    }

    // GATE-CMP-018 — both surfaces use priceChatTurn with the provider, route and original usage.
    // The accumulator has already priced the side calls; settlement adds the lead's cost once.
    // Keep an unpriced-call notice even when other calls contributed known dollars.
    // SOC-S2 — the turn's whole usage: the lead's run plus every society, task-tree and background-lane call
    // added since the last turn (already in `sessionCost`); the sentinel and the cost card read this.
    turnCalls.close();
    const settledTurn = sessionSpend.settleTurn(turnCalls.usage(), turnRequests, priceModelCalls(turnCalls.calls));
    sessionCost.requests = requestLedgerFromCalls(turnLedgerCalls);
    const turnCostUsd = settledTurn.costUsd;
    atifRecorder?.endTurn({
      ...(settledTurn.usage !== undefined ? { usage: settledTurn.usage } : {}),
      ...(turnCostUsd !== undefined && settledTurn.unpricedReason === undefined ? { costUsd: turnCostUsd } : {}), // a partial sum is not a total
      assistantText: content
    });
    const turnTokens = usageTokenCount(settledTurn.usage);
    const sentinelStatus = sentinel.observe({
      turn,
      actionSignature: turnActionSignature(toolCalls, run.toolResults),
      progressed: turnMadeProgress(run, content),
      ...(turnTokens !== undefined ? { tokens: turnTokens } : {}),
      ...(turnCostUsd !== undefined ? { costUsd: turnCostUsd } : {}),
      ...(settledTurn.unpricedReason !== undefined ? { costUnpricedReason: settledTurn.unpricedReason } : {})
    });
    const sentinelRecord = shouldEmitSentinel(sentinelStatus) ? toChatSentinelRecord(sentinelStatus) : undefined;
    lastWorkflowReceipt = workflowReceipt;
    await persistWorkflowReceipt(sessionStore, sessionRecord.id, workflowReceipt);
    // Checkpointed before the turn is shown, so its masked-write line counts the project note this stores.
    const checkpoint = await checkpointCompletedTurn({ rowTag, shownBefore: refusedAnswers?.takeRows(), steps: { calls: toolCalls, results: run.toolResults, committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo() }, onlyReads: onlyReadsOf(app.runtime.tools),
      history,
      sessionStore,
      sessionRecordId: sessionRecord.id,
      memory,
      agentId: agent.spec.id,
      projectId,
      sessionId: liveSessionId,
      ...(userId !== undefined ? { userId } : {}),
      runId: run.id,
      transcriptUserContent: prompt,
      userInputForMemory: line,
      assistantContent: content,
      reuseExistingUser: slashTurnReplacesLatestTurn,
      skipQuestionOnlyWorkspaceMemory: true, // a question stays in the transcript, not in project memory
      ...(correction !== undefined ? { correction } : {})
    });
    const turnFilesChanged = extractChangedFilesFromToolResults(run.toolResults, workspaceRoot);
    const completionFileReceipt = chatCompletionFileCheck(run, workspaceRoot, writtenFilesFromToolResults(run.toolResults, workspaceRoot, phase1StartedAtMs));
    const verifyTreeReceipt = verifyTreeController.getMode() !== "off" && !hardBudget.isExceeded()
      ? await verifyTreeController.evaluateTurn({
          workspaceRoot,
          goal: line,
          assistantText: content,
          filesChanged: turnFilesChanged,
          toolResults: run.toolResults,
          projectChecks: projectChecks.takeOutcomes(run.id),
          ...(await turnDiffBaseline.taken().then((diffBaseline) => (diffBaseline !== undefined ? { diffBaseline } : {})))
        }).catch(() => undefined)
      : undefined;
    const trajectDroppedBefore = trajectDbBridge.getStatus().droppedRemoteRecords;
    const recordedTrajectory = echoBackendOnly
      ? undefined
      : await trajectDbBridge.recordTurn({
      workspace: workspaceRoot,
      goal: line,
      model: activeProviderId,
      toolsUsed: [...new Set([...toolCalls.map((c) => c.name), ...run.toolResults.map((r) => r.name)])],
      filesChanged: turnFilesChanged,
      verifyVerdict: verifyTreeReceipt?.verdict ?? "unverified",
      status: "completed",
      lessons: verifyTreeReceipt !== undefined && verifyTreeReceipt.findings.length > 0
        ? filterUserFacingLessons(verifyTreeReceipt.findings.map((f) => `${f.code}: ${f.message}`)).slice(0, 3)
        : [],
      tokens: {
        input: settledTurn.usage?.inputTokens ?? 0,
        output: settledTurn.usage?.outputTokens ?? 0
      },
      costUsd: turnCostUsd ?? 0,
      durationMs: phase1ElapsedMs,
      sessionId: liveSessionId
    }).catch(() => undefined);
    const capturedEpisode: CaptureTaskEpisodeResult = learningEnabled && livingMemoryCoordinator !== undefined
      ? await livingMemoryCoordinator.captureTaskEpisode({
          goal: line,
          status: "completed",
          verifyVerdict: verifyTreeReceipt?.verdict ?? "unverified",
          toolsUsed: [...new Set([...toolCalls.map((c) => c.name), ...run.toolResults.map((r) => r.name)])],
          filesChanged: turnFilesChanged,
          lessons: verifyTreeReceipt !== undefined && verifyTreeReceipt.findings.length > 0
            ? filterUserFacingLessons(verifyTreeReceipt.findings.map((f) => f.message)).slice(0, 2)
            : [],
          ...(recalledPlaybookIds.length > 0 ? { recalledPlaybookIds } : {}),
          ...(recordedTrajectory !== undefined ? { trajectoryId: recordedTrajectory.id } : {}),
          sessionId: liveSessionId,
          runId: run.id
        }).catch((): CaptureTaskEpisodeResult => ({ captured: false }))
      : { captured: false };
    if (learningEnabled && (toolCalls.length > 0 || run.toolResults.length > 0)) {
      const { deriveClosedLoopOutcome, recordClosedLoopActionEpisode } = await import("./living-memory-hook.js");
      await recordClosedLoopActionEpisode({
        memory,
        tenant: { ...chatLivingTenant({ workspaceId: projectId, agentId: agent.spec.id, userId }), sessionId: liveSessionId },
        enabled: true,
        task: line,
        agentId: agent.spec.id,
        sessionId: liveSessionId,
        outcome: deriveClosedLoopOutcome(run.toolResults, lastTraceSink?.events, content),
        summary: content,
        traceEvents: lastTraceSink?.events,
        toolResults: run.toolResults
      });
    }
    let outputSchemaFailed = false; if (run.noProgress !== undefined) eventStream?.notFinished(run.noProgress);
    if (outputSchemaFlag.schema !== undefined) {
      const check = validateJsonAgainstOutputSchema(content, outputSchemaFlag.schema);
      if (!check.ok) {
        outputSchemaFailed = true;
        structuredIoExitCode = 2;
        const schemaMsg = `Output failed --output-schema validation: ${check.errors.join("; ")}`;
        if (eventStream !== undefined) {
          eventStream.finish("failed", undefined, schemaMsg, undefined, {
            mode: typeof outputSchemaFlag.schema === "object" ? "native" : "prompt",
            repairs: structuredOutputRepairs
          });
          eventStream = undefined;
        } else if (json) {
          writeOut(io, `${JSON.stringify({
            ok: false,
            code: "OMEGA_OUTPUT_SCHEMA_MISMATCH",
            error: schemaMsg,
            schemaErrors: check.errors,
            turn,
            output: content,
            structuredOutput: {
              mode: typeof outputSchemaFlag.schema === "object" ? "native" : "prompt",
              repairs: structuredOutputRepairs
            }, ...(run.noProgress !== undefined ? { noProgress: run.noProgress } : {})
          })}\n`);
        } else {
          writeOut(io, `\n  ${schemaMsg}\n`); // where 1.9.0 prints it; a script also gets it on stderr
          if (oneShot || !isInteractiveChatIo(io)) (io.stderr ?? process.stderr).write(`omega chat: ${schemaMsg}\n`); const circle = notFinished(run); if (circle !== undefined) writeBesideAnswer(io, `  ${circle}\n`);
        }
        legacyTurnAwaitingRecord = undefined;
      }
    }
    if (outputSchemaFailed) {
      break;
    }
    let mergeArtifact: Awaited<ReturnType<typeof backgroundRuntime.recordMergeReceipt>>;
    const settleMerge = async (): Promise<void> => {
      const merge = turnBackgroundMerge ?? pendingBackgroundMerge;
      pendingBackgroundMerge = mergeOfTurn = undefined;
      if (merge !== undefined) mergeArtifact = await backgroundRuntime.recordMergeReceipt({ taskId: merge.taskId, artifactId: merge.artifactId, turn, deltas: mergedEdits(editUndoStack, merge.editStackStart) });
    };
    if (json) await settleMerge(); // before its record, which says when the merge is not complete
    const delivery = deliveryChecks && {
      ...await deliveryChecks.finish({
        text: content, declined: run.decline !== undefined, toolCalls: run.toolResults.length,
        changed: turnFilesChanged.length > 0 || Boolean(run.verifyGate?.overridden),
      }),
      serviceLeases: run.serviceLeases ?? [],
    };
    if (eventStream !== undefined) takeReducedRunRefusals(reducedRunStop);
    else renderSuccessfulTurnOutput({
      ...(delivery ? { delivery } : {}),
      io: legacyRecordIo,
      json,
      verbose: operatorState.verboseMode,
      isTty,
      turnRich,
      turnLiveStream,
      streamed,
      turn,
      line, sessionId: liveSessionId,
      events,
      run,
      content, refusedAnswer: refusedAnswers?.onScreen(), isPrinted: refusedAnswers?.isPrinted(content) === true,
      ...(completionFileReceipt !== undefined ? { completionFileCheck: completionFileReceipt } : {}),
      toolCalls,
      ...(initiator !== undefined ? { initiator } : {}),
      ...(learned !== undefined ? { learned } : {}),
      ...(checkpoint.record !== undefined ? { chatMemoryWrites: [checkpoint.record] } : {}),
      ...([checkpoint.memoryWarning, learningMemoryWarning].filter((warning): warning is string => warning !== undefined).length > 0
        ? { memoryWarning: [checkpoint.memoryWarning, learningMemoryWarning].filter((warning): warning is string => warning !== undefined).join("; ") }
        : {}),
      ...(checkpoint.sessionWarning !== undefined ? { sessionWarning: checkpoint.sessionWarning } : {}), mergeNotComplete: mergeNotCompleteRecord(mergeArtifact),
      ...(sentinelRecord !== undefined ? { sentinelRecord } : {}),
      workflowReceipt,
      attempt,
      ...(turnCostUsd !== undefined ? { turnCostUsd } : {}),
      ...(settledTurn.usage !== undefined ? { turnUsage: settledTurn.usage } : {}),
      ...(settledTurn.societyStops !== undefined ? { societyStops: settledTurn.societyStops } : {}),
      sessionCost, ...takeReducedRunRefusals(reducedRunStop), traceEvents: turnTraceEvents,
      ...(clthFusionTelemetry !== undefined ? { fusion: clthFusionTelemetry } : {}),
      ...(!echoBackendOnly && trajectDbBridge.getStatus().droppedRemoteRecords > trajectDroppedBefore
        ? { trajectDbWarning: `TrajectDB turn span dropped (${trajectDbBridge.getStatus().lastRemoteError ?? "ingest failed"})` }
        : {})
    });
    const changedRow = eventStream !== undefined || json || oneShot || !isTty || !isTypedAtTerminal(io) ? undefined : changedFilesRow({ undoStack: editUndoStack, redoStack: editRedoStack, reply: () => editReply }, workspaceRoot, turnFilesChanged); if (changedRow !== undefined) writeOut(io, `  ${changedRow}\n`); if (verification?.isWithheld === true && turnFilesChanged.length > 0) (io.stderr ?? process.stderr).write(VERIFICATION_WITHHELD);
    await emitLineModeNotification("turn-complete", content); const sharedNotice = json || oneShot ? undefined : takeSharedSessionNotice(sessionStore, liveChatSessionRef(sessionStore)?.recordId ?? sessionRecord.id); if (sharedNotice !== undefined) writeOut(io, `  ${sharedNotice}\n`);
    legacyTurnAwaitingRecord = undefined;
    {
      const inTok = settledTurn.usage?.inputTokens ?? 0;
      const outTok = settledTurn.usage?.outputTokens ?? 0;
      sessionTelemetryInputTokens += inTok;
      sessionTelemetryOutputTokens += outTok;
      sessionTelemetryCostUsd += turnCostUsd ?? 0;
      const turnToolNames = [...new Set([...toolCalls.map((c) => c.name), ...run.toolResults.map((r) => r.name)])].slice(0, 20);
      chatTelemetry.capture("tui_turn_completed", {
        ...(vendorInUse() ? { provider: vendorInUse() } : {}),
        ...(model ? { model } : {}),
        endpoint_kind: classifyEndpointKind(chatEnv["OMEGA_BASE_URL"] ?? chatEnv["AGENTCC_BASE_URL"]),
        duration_ms: phase1ElapsedMs,
        duration_bucket: bucketDurationMs(phase1ElapsedMs), ...firstPieces.take(run.traceId),
        input_tokens: inTok,
        output_tokens: outTok,
        ...(turnCostUsd !== undefined ? { cost_usd: turnCostUsd } : {}),
        tool_call_count: toolCalls.length + run.toolResults.length,
        tool_names: turnToolNames,
        approvals_asked: turnApprovalsAsked,
        approvals_granted: turnApprovalsGranted,
        approvals_denied: turnApprovalsDenied,
        stop_reason: run.stopReason ?? "end_turn",
        interrupted: false,
        permission_mode: operatorState.permissionMode,
        is_streamed: streamed.length > 0,
        surface: chatTelemetrySurface
      });
      turnApprovalsAsked = 0;
      turnApprovalsGranted = 0;
      turnApprovalsDenied = 0;
    }
    // The same one-line caveat the TUI shows beside an answer the interactive verifier delivered
    // but could not confirm (interactive-verification.ts). Kept out of the stored transcript.
    for (const line of json ? [] : unseenPages) if (oneShot || !person) process.stderr.write(`${line}\n`); else writeOut(io, `${line}\n`);
    unseenPages.clear(); const verificationCaveat = json ? undefined : formatVerificationCaveat(run, asksForALook(line) ? "asked" : undefined);
    if (verificationCaveat !== undefined) {
      writeOut(io, `${verificationCaveat}\n`);
    }
    const keptFiles = json || oneShot ? undefined : keptLine(run.id); if (keptFiles !== undefined) writeOut(io, `${keptFiles}\n`);
    if (!json && !oneShot && verifyTreeReceipt !== undefined && verifyTreeReceipt.verdict !== "skipped" && !(onlyATestFailed(verifyTreeReceipt) && failedTestOfTurn(line, run.toolResults) !== undefined)) {
      const verifyLine = verifyTreeReceiptLineForChat(verifyTreeReceipt, showDebugReceiptLines()); if (verifyLine !== undefined) writeOut(io, `  ${verifyLine}\n`); const checksLine = formatProjectChecks(verifyTreeReceipt.projectChecks); if (checksLine !== undefined) writeOut(io, `  ${printableName(checksLine)}\n`);
    }
    if (!json && !oneShot && capturedEpisode.dreamNotice !== undefined && !speaksToPerson(io, operatorState.verboseMode)) { // /memory shows it
      writeOut(io, `  ${capturedEpisode.dreamNotice}\n`);
    }

    const ofAgents = json ? undefined : swarm.afterAnswer(content, false); // below the answer; a script finds it on the error channel
    if (ofAgents !== undefined) { if (person) writeOut(io, `  ${ofAgents}\n`); else (io.stderr ?? process.stderr).write(`omega chat: ${ofAgents}\n`); }
    if (!json) await settleMerge();
    const mergeNotice = formatChatBackgroundMergeReceiptNotice(mergeArtifact);
    if (!json && mergeNotice !== undefined) writeOut(io, `  ${mergeNotice.replaceAll("\n", "\n  ")}\n`);
    if (json && mergeArtifact?.mergeReceipts?.at(-1)?.notComplete !== undefined) process.stderr.write(`omega chat: ${mergeNotice}\n`);
    // The exit status of a script: a later merge of the same task can have brought the rest.
    if (mergeNotCompleteRecord(mergeArtifact) !== undefined) mergesNotComplete.add(mergeArtifact!.taskId);
    else if (mergeArtifact !== undefined && mergeArtifact.mergeReceipts?.at(-1)?.notComplete === undefined) mergesNotComplete.delete(mergeArtifact.taskId); // compared, and nothing is left
    // Settle-time capture under the SAME per-result identity the tool-boundary capture used, so
    // callback-time and settlement-time appends dedupe instead of double-recording the dispatch.
    const newTaskTreeReceipts = run.toolResults.flatMap((result) =>
      appendTaskTreeReceiptsFromToolResults(taskTreeReceipts, [result], {
        turn,
        runId: `${result.name}:${result.id}`,
      })
    );
    if (newTaskTreeReceipts.length > 0 || taskTreeReceipts.length > preTurnTaskTreeReceiptCount) {
      await persistTaskTreeReceipts(sessionStore, sessionRecord.id, taskTreeReceipts);
    }

    if (hardBudget.isExceeded()) {
      if (!person && eventStream !== undefined) { // this answer came whole, and no other turn starts
        eventStream.turn(settledTurn.usage, turnCostUsd); eventStream.finish("completed", content, undefined, undefined, undefined, delivery);
        eventStream = undefined;
      }
      emitHardBudgetStop(hardBudget.exceededError()!);
      if (!person) break;
    } else if (person) {
      const near = hardBudget.nearLimit();
      if (near !== undefined) writeOut(io, `\n  ${near}\n`);
    }
    if (rsiEnabled) {
      try {
        // RSI persists its improved spec. Keep directory-owned text out of that snapshot.
        const clean = refreshInstructionSpec(memberBaseAgentSpec, projectInstructionText, undefined, renderProjectPrompt);
        const rsi = await applyGovernedChatRsiTurn({
          agent: { ...agent, spec: clean },
          memberBaseAgentSpec: clean,
          traceEvents: turnTraceEvents,
          store: sessionStore,
          recordId: sessionRecord.id, availableTools: chatRsiAvailableTools(agent.tools, learnedSkills.tools.length === 0, preactionDeny)
        });
        if (rsi.applied) {
          memberBaseAgentSpec = refreshInstructionSpec(rsi.memberBaseAgentSpec, undefined, projectInstructionText, renderProjectPrompt);
          agent = composeChatAgent({ ...rsi.improvedAgent, spec: memberBaseAgentSpec });
          app.registerAgent(agent);
          refreshMemberToolBridge();
        }
        if (!json) {
          writeOut(io, `  ${rsi.summary}\n`);
        }
      } catch (error) {
        if (!json) {
          writeOut(io, "  [RSI] improved: none (self-improvement failed)\n");
        }
      }
    }

    renderChatTurnStatusline({
      io,
      json,
      isTty,
      operatorState,
      sessionId: liveSessionId,
      projectId,
      model,
      providerId: activeProviderId,
      turn,
      historyMessages: history.length,
      pinnedContexts: pinnedContexts.length,
      cost: sessionCost,
      backgroundTasks,
      queueSnapshot: activeTurnCommands.snapshot(),
      toolCount: tools.length,
      agentId: agent.spec.id,
      learningEnabled,
      sentinelStatus,
      gitBranch: currentGitBranch(workspaceRoot),
      responseStatus: "ready"
    });
    const answeredBy = chatVendor ?? startup.runtime.requestedBackend; // an added endpoint is no vendor of Omega's own
    if (answeredBy !== undefined && switchedVendor === undefined && activeProviderId === startup.runtime.activeProviderId && startup.runtime.reopened !== true) await rememberChatVendor(io.env ?? process.env, answeredBy); // it answered
    if (person && !autoModelMode && io.provider === undefined) { // one that the host brings is no choice of the person
      await saveSessionRoute(sessionStore, liveChatSessionRef(sessionStore)?.recordId ?? sessionRecord.id, lineRoute(), runningChatEnvironment(workspaceRoot, io), wordsOfChats.goesTo());
      if (startup.runtime.reopened !== true || switchedVendor !== undefined) await rememberPayer(runningChatEnvironment(workspaceRoot, io), lineRoute());
    }
    if (person && !keylessFallback && activeProviderId === "echo") writeOut(io, `  ${DEMO_ANSWER_LINE}\n`);
    renderPostTurnActions(io, { json, isTty, verbose: operatorState.verboseMode });
    if (eventStream !== undefined) {
      eventStream.turn(settledTurn.usage, turnCostUsd);
      eventStream.finish("completed", content, undefined, undefined, outputSchemaFlag.schema === undefined ? undefined : {
        mode: typeof outputSchemaFlag.schema === "object" ? "native" : "prompt",
        repairs: structuredOutputRepairs
      }, delivery);
      eventStream = undefined;
    }
    notifyLine({
      kind: "turn-complete",
      elapsedMs: phase1ElapsedMs,
      toolCalls: toolCalls.length + run.toolResults.length,
      replyPreview: content
    });
    const settledHead = history[0];
    const settledTail = history.at(-1);
    const settledModel = model;
    await activeTurnCommands.drain();
    if (exitAfterActiveTurnCommand) {
      break;
    }
    // A queued /resume, /model, /clear or manual fold invalidates the pressure of the old turn.
    // An opt-out (--no-auto-compact or a saved /compact --auto off) prints nothing here: no forecast,
    // no consent prompt and no {"autoCompaction"} line, so line-mode output matches chat without automatic folds.
    if (!stopping && !oneShot && io.oneShot !== true && model === settledModel && history[0] === settledHead && history.at(-1) === settledTail &&
        liveSessionId === (liveChatSessionRef(sessionStore)?.sessionId ?? sessionId) && chatAutoCompactEnabled(args, io.env ?? process.env)) {
      const estimated = estimateContextTokens(history) + estimatePromptOverheadTokens({ instructions: agent.spec.instructions, tools: toolsCountedInWindow(toolSurface, tools, activeProvider) });
      const action = compactionMonitor.evaluate({ used: Math.max(lastCallContextTokens, estimated), max: contextWindowForModel(model, activeProvider, overlayVendor()) },
        () => true);
      if (action !== undefined) {
        const plainForecast = action.kind === "forecast" && !json && speaksToPerson(io, operatorState.verboseMode); const notice = action.kind === "forecast" ? (plainForecast ? formatAutoCompactForecastLine : formatAutoCompactForecastIntro)(action.pct)
          : action.kind === "auto-run" ? formatAutoCompactAutoRunIntro(action.pct, { savedOptIn: autoCompactSavedOptIn(autoCompactOptInFilePath(io.env ?? process.env)) }) : formatAutoCompactConsentPrompt(action.pct, { disabledForInvocation: args.includes("--no-auto-compact"), foldPct: autoCompactionThresholdsFor(model, overlayVendor()).consentPct });
        writeOut(io, json ? `${JSON.stringify({ autoCompaction: action })}\n` : `${notice}\n`);
        if (action.kind !== "consent" && !plainForecast) {
          const command = action.kind === "forecast" ? "/compact --dry-run" : "/compact";
          const foldController = new AbortController();
          const releaseInterrupt = installInterruptTrigger(io, () => foldController.abort());
          turnSignalOwned = isInteractiveChatIo(io);
          turnInterruptSent = false;
          try {
            await dispatchHoldingReducedRunStop(() => slashRegistry.dispatch(command, { ...slashCtx, autoCompactionSignal: foldController.signal }), reducedRunStop);
            if (endsOnReducedStop(command)) break;
          } catch {
            const message = action.kind === "forecast" ? "Compaction forecast unavailable." : formatAutoCompactFailedNote();
            writeOut(io, json ? `${JSON.stringify({ autoCompaction: { error: message } })}\n` : `${message}\n`);
          } finally {
            releaseInterrupt();
            turnSignalOwned = false;
          }
        }
      }
    }
  }

  if (operatorInputEnded && !stopping) {
    const failure = inputCoordinator.inputError();
    if (failure !== undefined) {
      structuredIoExitCode ??= 2;
      reportUnreadableInput(io, json, failure);
    }
    await settleLanesAfterInputEnded(); if (failure === undefined && !heardOperator && !json && io.stdin === undefined && process.stdin.isTTY !== true && process.stderr.isTTY === true) process.stderr.write(`${NO_MESSAGE}\n`);
  }

  // A lane whose last answer is in saves it first: it is paid for. The others are aborted. Make that
  // consequence visible: their durable records remain resumable, but a person should not have to
  // discover that only after a stale row.
  if (!stopping) {
    backgroundRuntime.detachForExit();
    await backgroundRuntime.settleAnsweredForExit(3_000);
  }
  const backgroundExitNotice = formatBackgroundExitNotice(backgroundTasks, json);
  if (backgroundExitNotice.length > 0) {
    if (json) process.stderr.write(backgroundExitNotice); else writeBesideAnswer(io, backgroundExitNotice);
  }
  const failedTurnsLine = json || oneShot ? undefined : failedPipedTurnsLine(failedPipedTurns, turn); if (failedTurnsLine !== undefined) process.stderr.write(failedTurnsLine); if (!oneShot) await saveTranscriptsOnClose(sessionStore);
  if (!json && !oneShotFailed && setup.heldMessage === undefined && io.answerOnly === true) {
    const chatNow = liveChatSessionRef(sessionStore), answered = chatNow?.sessionId ?? sessionId, answeredIn = chatNow?.recordId ?? sessionRecord.id, refused = reducedRunStop.refusals ?? [];
    if (refused.length > 0) writeOut(io, `\n  Not done, because nobody was there to say yes: ${refusedToolNames(refused)}\n`);
    if (turn > 0) {
      const goesOn = goesOnHere(answered, anotherChatNotice(workspaceRoot, { env: io.env ?? process.env, ownSession: answered }) !== undefined), line = notSavedLine(answeredIn, goesOn) ?? (hasNoRecord(answeredIn) ? "" : `Saved. ${goesOn}\n`);
      if (line !== "") writeOut(io, `\n${line}`);
    }
  } else if (!json && !oneShotFailed && setup.heldMessage === undefined) {
    // W1-12: the exit line names the LIVE session (post-/resume·/fork switch), with a paste-ready
    // resume command. The hint is only printed when a durable record actually holds turns — never
    // for a command-only or ephemeral (store-failed) session, so the copy can't lie.
    const finalSessionId = liveChatSessionRef(sessionStore)?.sessionId ?? sessionId;
    const sessionRefusals = reducedRunStop.refusals ?? [];
    writeOut(io, `\nsession ${finalSessionId} ended (${turn} ${turn === 1 ? "turn" : "turns"}` +
      `${sessionRefusals.length > 0 ? `; refused, and did not run: ${refusedToolNames(sessionRefusals)}` : ""}).\n`);
    if (turn > 0) {
      const finalRecordId = liveChatSessionRef(sessionStore)?.recordId ?? sessionRecord.id;
      // A one-shot names its own --backend and --model: a bare --continue reopens on the configured default backend.
      const oneShotResume = io.oneShot === true ? oneShotFailureContext(cfgArgs, model, finalSessionId, finalRecordId) : undefined;
      if (isInteractiveChatIo(io) && oneShotResume?.resume === undefined) {
        const goesOn = goesOnHere(finalSessionId, anotherChatNotice(workspaceRoot, { env: io.env ?? process.env, ownSession: finalSessionId }) !== undefined);
        writeOut(io, notSavedLine(finalRecordId, goesOn) ?? (hasNoRecord(finalRecordId) ? "" : `Saved. ${goesOn}\n`));
      } else {
        const resume = oneShotResume?.resume !== undefined ? `continue it: ${oneShotResume.resume}${onNextLine(oneShotResume.resumeNote)}` : resumeWords(finalSessionId);
        const notSaved = notSavedExitLine(finalRecordId, resume);
        // It was told on stderr what is missing and why. Its stdout keeps the line of 1.x when there is a session to resume.
        if (!hasNoRecord(finalRecordId) && notSaved?.startsWith("session not saved") !== true) {
          writeOut(io, `session saved — ${resume}\n`);
          if (notSaved !== undefined) (io.stderr ?? process.stderr).write(notSaved);
        }
      }
      const olderWindow = oneShot ? "" : olderWindowExitNote(finalSessionId, io.env ?? process.env); if (olderWindow.length > 0) { if (isInteractiveChatIo(io)) writeOut(io, olderWindow); else (io.stderr ?? process.stderr).write(olderWindow); } // a script reads the last line of stdout
    }
  }
  } catch (error) {
    // A post-run checkpoint can still fail after the runtime has stopped tracing.
    // After a signal the interrupted record is the terminal one; a throwing finish keeps the original error.
    // A provisional stream belongs to no model turn: a slash command's error writes no run for it.
    if (!stopping && !eventStreamProvisional) {
      try { eventStream?.finish("failed", undefined, error instanceof Error ? error.message : String(error)); } catch { /* keep the original error */ }
    }
    // A legacy JSON turn whose error escaped the loop has no record: it gets the failure record a failed run writes.
    const pending = legacyTurnAwaitingRecord;
    legacyTurnAwaitingRecord = undefined;
    if (pending !== undefined) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        renderFailedTurnOutput({ io: legacyRecordIo, json: true, turn: pending.turn, line: pending.line, sessionId: pending.sessionId, message, error, progress: pending.progress, ...(initiator !== undefined ? { initiator } : {}), ...(oneShot ? { oneShot: oneShotFailureContext(cfgArgs, model, pending.sessionId, sessionRecord.id) } : {}) });
      } catch { /* keep the original error */ }
    }
    throw error;
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    inputCoordinator.close(); stopFolderLevel(); if (liveSessionTimer !== undefined) clearInterval(liveSessionTimer); liveSessionEntry?.close();
    finishLegacySignalTurn?.();
    // Society hang-on-exit (2026-08-05 live audit case 2f): background society lanes outlive the
    // settled turn, and this line-mode exit never closed the runtime — an in-flight lane request
    // held the event loop open 5.5+ minutes until the process was killed. Detach aborts each lane's
    // transport so exit is prompt; records stay "running" and restore as resumable "stale" next session.
    backgroundRuntime.detachForExit();
    await backgroundRuntime.reportKeptWork().catch(() => undefined);
    // Stop the stdio MCP children (and the browser) this session opened; their pipes otherwise hold
    // the event loop open and the process never exits after `/exit` or Ctrl-D. In a `finally`, so an
    // error a slash command lets out of the loop still stops them before it reaches the caller.
    // After a signal, wait on its own exit (bounded by the shutdown deadline) with the signal listeners
    // in place, so a second signal still exits with its code and a return here cannot race that exit.
    if (signalShutdown !== undefined) await signalShutdown;
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    const sessionDurationMs = Math.max(0, Date.now() - chatSessionStartedAt);
    chatTelemetry.capture("tui_session_ended", {
      duration_ms: sessionDurationMs,
      duration_bucket: bucketDurationMs(sessionDurationMs),
      turn_count: turn,
      total_input_tokens: sessionTelemetryInputTokens,
      total_output_tokens: sessionTelemetryOutputTokens,
      total_cost_usd: sessionTelemetryCostUsd,
      exit_reason: stopping ? "signal" : oneShotFailed ? "error" : "normal",
      surface: chatTelemetrySurface
    });
    await chatTelemetry.flushDetached().catch(() => undefined);
    atifRecorder?.flush();
    atifRecorder?.dispose();
    await closeScriptApprovals();
    workspaceTransactions?.dispose();
    await toolRuntime.dispose({ leaving: ownsProcessSignals && !oneShot }).catch(() => undefined);
  }
  if (timedOut) return CHAT_TIMEOUT_EXIT_CODE;
  if (hardBudgetExitCode !== undefined) return hardBudgetExitCode;
  if (structuredIoExitCode !== undefined) return structuredIoExitCode;
  const headlessTurnFailed = !isTty && lastTurnFailed && (json || !explicitExit);
  return oneShotFailed || pipedCommandFailed || (mergesNotComplete.size > 0 && (oneShot || !stdinIsTerminal)) || headlessTurnFailed || pipedTurnsFailTheCommand({ failed: failedPipedTurns.length, answered: turnsAnswered, json }) ? 1 : 0;
}

/**
 * W1-12 — resolve `omega chat --continue[=title]` to a concrete `--session <id>` argument.
 * Bare `--continue` opens this project's most recently active session with a saved turn; a title resolves
 * against persisted `/title` values (exact first, then substring). Nothing saved yet falls through
 * to a fresh session with a one-line notice; an unresolvable title prints the candidates and exits.
 */
async function resolveContinueSessionArgs(
  args: readonly string[],
  io: ChatCommandIo
): Promise<{ readonly args: readonly string[]; readonly exitCode?: number }> {
  const flag = parseChatContinueFlag(args);
  if (!flag.requested || valueAfter(args, "--session") !== undefined) {
    return { args };
  }
  const json = hasFlag(args, "--json");
  let summaries: ReturnType<typeof chatSessionSummaries> = [];
  try {
    summaries = await continueSessionSummaries(args, io);
  } catch {
    summaries = [];
  }
  if (flag.title !== undefined && args.includes(`--continue=${flag.title}`) && summaries.some((row) => row.id === flag.title)) { firstScreen()?.opens({}); return { args: [...args, "--session", flag.title] }; }
  const resolution = resolveContinueTarget(summaries, flag.title);
  if (resolution.kind === "resolved") { firstScreen()?.opens(resolution);
    return { args: [...args, "--session", resolution.sessionId] };
  }
  if (resolution.kind === "none") { firstScreen()?.opens(undefined);
    if (!json) {
      writeOut(io, summaries.some((row) => row.title !== undefined) ? "no session in this project has a saved turn yet — starting a new session (--continue=\"<title>\" reopens a titled one).\n" : "no saved sessions in this project yet — starting a new session.\n");
    }
    return { args };
  }
  if (args.some((arg) => arg.startsWith("--continue="))) { stopStartupProgress(); firstScreen()?.opens(undefined); // only the full screen gets here with it: 1.9 started there without the title
    (io.stderr ?? process.stderr).write(`omega chat: ${resolution.kind === "ambiguous" ? "several saved chats of this project have" : "no saved chat of this project has"} that title or id. /sessions lists them.\n`);
    return resolveContinueSessionArgs(args.filter((arg) => !arg.startsWith("--continue=")), io);
  } writeOut(io, formatContinueResolutionFailure(resolution, json));
  return { args, exitCode: 1 };
}

/** The saved sessions `--continue` chooses from: this project's and this user's. Throws when the store cannot be read. */
async function continueSessionSummaries(args: readonly string[], io: ChatCommandIo, onUnreadable?: () => void): Promise<ReturnType<typeof chatSessionSummaries>> {
  const workspaceRoot = path.resolve(io.workspace ?? valueAfter(args, "--workspace") ?? process.cwd());
  const records = io.sessionStore !== undefined ? await io.sessionStore.list() : await peekChatSessions(args, workspaceRoot, io.env ?? process.env, onUnreadable);
  return chatSessionSummaries(records, resolveProjectId(args, workspaceRoot), "", resolveChatUserId(args));
}

/**
 * The word after a bare `--continue`. With a prompt beside it (`--continue "<title>" "<prompt>"`) it is a title, as it
 * always was: one match gets the prompt, and no match exits 1. On its own it still reopens the session whose title it
 * matches. Both say which session was chosen. Where nothing matches, a word typed at a terminal is a prompt; without a
 * terminal, with `--json` and in CI it is refused, as before, so a script whose session was renamed never pays for a turn
 * in another one. There a word after a second `--continue` is left out, as before.
 */
async function resolveContinueWord(
  typed: readonly string[],
  io: ChatCommandIo,
  promptText: readonly string[] // what followed `--`: a prompt beside the word
): Promise<{ readonly args: readonly string[]; readonly exitCode?: number }> {
  const json = hasFlag(typed, "--json"), ci = ciEnvironment(io.env ?? process.env), script = json || ci || !isTypedAtTerminal(io);
  const args = script ? withoutLaterContinueWords(typed) : typed;
  if (args.length < typed.length) (io.stderr ?? process.stderr).write("omega chat: the word after the second --continue was left out.\n");
  const at = chatContinueWordIndex(args);
  const word = chatContinueWordIndex(typed) === typed.indexOf("--continue") + 1 || !script ? chatContinueWord(args) : undefined; // only the first one names a chat there
  if (word === undefined || parseChatContinueFlag(args).title !== undefined) return { args };
  const titled = [...args.slice(0, at - 1), `--continue=${word}`, ...args.slice(at + 1)];
  if (valueAfter(args, "--session") !== undefined) return { args: titled }; // the id wins and the title is ignored, as before
  const prompt = chatPromptArgument([...titled, ...promptText])?.text;
  const words = prompt === undefined ? undefined : word.startsWith("-") ? `${word} ${prompt}` : chatPromptArgument([...args, ...promptText])?.text;
  let summaries: ReturnType<typeof chatSessionSummaries> | undefined; let unreadable = 0;
  try {
    summaries = await continueSessionSummaries(args, io, () => { unreadable += 1; });
  } catch { /* reported below: whether the word is a title is not known */ }
  const atTerminal = io.resumeNamed !== true && !script;
  const choice = resolveContinueWordAsTitle(summaries, word, { words, unreadable, atTerminal });
  if (choice.kind === "prompt") return { args };
  if (choice.kind === "refused") {
    const asBefore = json || (isInteractiveChatIo(io) && !ci) || summaries === undefined ? undefined : resolveContinueTarget(summaries, word);
    if (asBefore?.kind === "no-match" || asBefore?.kind === "ambiguous") {
      // A script reads the refusal as 1.9.0 wrote it; what to do instead goes beside it.
      writeOut(io, formatContinueResolutionFailure(asBefore, false, "--continue "));
      (io.stderr ?? process.stderr).write(formatContinueWordRefusal(choice, false));
    } else writeOut(io, formatContinueWordRefusal(choice, json));
    return { args, exitCode: 1 };
  }
  // A JSON launch keeps stdout for its records.
  if (json) process.stderr.write(choice.notice);
  else writeBesideAnswer(io, choice.notice);
  return { args: titled };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { chatContinueWord, chatContinueWordIndex, formatContinueWordRefusal, resolveContinueWordAsTitle, withoutLaterContinueWords } from "./chat/session-switch.js";
import { maskEchoedSpan, maskEchoedField } from "./environment-variable-name.js";
import { changedFilesRow } from "./chat/undo-plan.js"; import { typedInputOption } from "./chat/typed-input.js"; import { FilesReadInWindow } from "./chat/files-read.js"; import { didBefore } from "./chat/finished-steps.js"; import { textToSearchWith } from "./chat/recalled-facts.js"; import { turnRecallQuery } from "./chat/turn-recall-query.js"; import { PassedMessages } from "./chat/passed-messages.js"; import { beginReply, undoKeepsDeletedFile } from "./chat/edit-history-recorder.js"; import { mergedEdits } from "./chat/background-merge-receipt.js";
// (S4): the project's memory blocks in each turn's prompt (fenced, capped; --no-memory-blocks turns it off). Appended so no line above moves.
import { withChatMemoryBlockSection } from "./chat/memory-block-send.js"; import { standingSectionReader } from "./chat/standing-section.js"; import { putFactsPlace, withPutFacts } from "./chat/put-facts.js"; import { fewFacts, openingOf, withoutFactsInBlock } from "./chat/few-facts.js"; import { chatRules } from "./chat/rules.js";  import { resolveChatMemoryBlockSend } from "./chat/memory-block-flag.js";
import { openEditHistory } from "./chat/saved-edit-history.js"; import { VERIFICATION_WITHHELD, answerWithFirstSummary, chatHeadlessVerifyGateOption, chatVerificationInFolder, chatVerifyGateLaunchError } from "./chat/headless-verify-gate.js"; // appended so no line above moves

// Appended so no line above moves.
import { EpistemicLedger, PidBudgetController, WorkspaceTransactionManager, createWorkspaceSnapshotTool, isModelRefusalError, resolvePidBudgetControllerOptionsFromEnv, type ClthFusionTelemetry, type ToolDefinition } from "@omega/core";
import { failedPipedTurnsLine, pipedTurnsFailTheCommand } from "./chat-command/piped-turn-status.js"; import { chatPromptCacheOptions, FOLDED_CHAT_NOTICE, foldedHistory, mayFoldAndAskAgain } from "./chat/prompt-cache-options.js";
import { countsAsReadOnlyTool } from "./chat/approval-tool-source.js";
import { CHAT_CONTRACT_VERIFIER_ENV, chatHeadlessContractVerifierOption, isChatContractVerifierExplicitlyOff, parseContractVerifierLaunchArgs, resolveChatContractVerifierSetting } from "./chat/headless-contract-verifier.js";
import { executeClthFusionPhase2 } from "./chat/clth-fusion-runner.js";
import { withChatUserBrain, withChatUserMemory } from "./chat/chat-user-memory.js"; import { withRankedRecall } from "./chat/ranked-recall.js"; import { withOwnWordsOnly } from "./chat/own-words-memory.js"; import { brainWithoutDeletedChats, memoryWorkBegins, pastTurnsWithoutDeletedChats, withoutDeletedChats } from "./chat/deleted-chat-memory.js"; import { projectHadUsers } from "./chat/plan-user.js";
import { chatLivingTenant, createLivingMemoryCoordinator, type CaptureTaskEpisodeResult, type LivingMemoryCoordinator } from "./chat/living-memory-bridge.js";
import { createTrajectDbBridge, formatPriorTrajectoriesHint } from "./chat/trajectdb-bridge.js"; import { filterUserFacingLessons } from "./chat/memory-recall-clean.js"; import { turnsNotIn } from "./chat/said-in.js";
import { CHAT_TRACE_SINK_MAX_EVENTS } from "./chat/turn-trace-sink.js";
import { requestLedgerFromCalls, type ChatLedgerCall } from "./chat/request-ledger.js";
import { ModelCallAccount, type ModelCallRecord } from "./chat/model-call-account.js";
import { priceModelCalls } from "./chat/model-call-cost.js";
import { createModelCallMeter } from "./chat/model-call-meter.js";
import { SwarmOfChat } from "./chat/swarm-of-chat.js"; import { currentHelper } from "./society/member-watch.js";
import { LaneReports, tellPlan } from "./chat/tui/team-lanes.js";
import { ownField } from "./own-fields.js";
import { normalizeChatEffortMode } from "./chat/operator-effort.js";
import {
  CHAT_VERIFY_TREE_ENV,
  turnDiffBaseline as turnDiffBaselineOf,
  createVerifyTreeController,
  extractChangedFilesFromToolResults,
  parseVerifyTreeLaunchArgs,
  resolveVerifyTreeMode
} from "./chat/verify-tree.js";

function createSafeWorkspaceTransactions(workspaceRoot: string): WorkspaceTransactionManager | undefined {
  try {
    return new WorkspaceTransactionManager({ workspaceRoot });
  } catch {
    return undefined;
  }
}

function chatRsiAvailableTools(
  tools: readonly ToolDefinition[],
  withholdLoadSkill: boolean,
  preactionDeny: boolean
): readonly ToolDefinition[] {
  if (!withholdLoadSkill && !preactionDeny) return tools;
  return tools.filter(
    (tool) =>
      (!withholdLoadSkill || tool.name !== LOAD_SKILL_TOOL_NAME) &&
      (!preactionDeny || countsAsReadOnlyTool(tool))
  );
}

function createCapturingTraceSink(
  sharedTraceSink: InMemoryTraceSink,
  getBuffer: () => TraceEvent[] | undefined
): Pick<InMemoryTraceSink, "list" | "record"> {
  return {
    list: () => sharedTraceSink.list(),
    record(event: TraceEvent): void {
      sharedTraceSink.record(event);
      getBuffer()?.push(event);
    }
  };
}

// (appended so no line above moves): `omega chat --worktree <name>`, the live session view and the `/cd` relaunch.
import { recordEarlierMcpServersAtStart } from "./chat/mcp-earlier-servers.js";
import { chatSendRefusal } from "./chat/chat-send-refusal.js"; import { chatSessionStoreV2Root } from "./chat/session-store-root.js"; import { forgetWaitingWork } from "./chat/waiting-work.js"; import { anotherChatNotice, chatAtWorkElsewhere, liveSessionMessagingEnabled, olderWindowExitNote, processIsGone, registerLiveSession, sessionOpenElsewhereNote } from "./chat/live-sessions.js"; import { scheduleCutOffNotice, scheduleNotSavedNotice } from "./chat/schedule-surface.js";
import { createRefusedAnswers } from "./chat/refused-answer.js";
import { renderRefusedAnswer } from "./chat/turn-output.js";
import { DEMO_ANSWER_LINE, dropRefusedEnvKeys, personAtTerminal, personAutoChoice, rememberChatVendor, rememberPayer } from "./chat/unnamed-model.js"; import { startWithoutQuestion } from "./chat/trust-answer-kept.js"; import { startSafetyLine, withheldSentence } from "./chat/start-safety-line.js"; import { chattedBefore } from "./earlier-work.js";
import { pendingChatRelaunch, relaunchCommand, runChatRelaunch, takeChatRelaunch } from "./chat/chat-relaunch.js"; import { automaticPin, isChosenStart, typedBackend } from "./chat/kept-backend.js"; import { envBeforeTaking } from "./chat/taken-env-keys.js";
import { chatWorktreeOptions, formatChatWorktreeNotice, prepareChatWorktree, withoutWorktreeAndWorkspaceArgs } from "./chat/chat-worktree.js";
import { browserProfileClearedNotice, chatBrowserControls } from "./chat/browser-surface.js";

/** Line mode, with a person at the terminal: say once when another chat can change the same files. `--shared` hides it. */
function showAnotherChatNotice(args: readonly string[], io: ChatCommandIo, workspaceRoot: string, sessionId: string): void {
  if (hasFlag(args, "--shared") || process.stdin.isTTY !== true || !isInteractiveChatIo(io)) return;
  const notice = anotherChatNotice(workspaceRoot, { env: io.env ?? process.env, ownSession: sessionId });
  if (notice !== undefined) writeOut(io, `\n  ${notice}\n`);
}

/**
 * After a chat ended for `/cd`: when this process owns the terminal (the bin, no injected io), run the chat again in
 * the new folder and return its exit code; an in-process caller is told the command instead, and nothing is spawned.
 */
async function finishChatRelaunch(io: ChatCommandIo, exitCode: number): Promise<number> {
  const relaunch = takeChatRelaunch();
  if (relaunch === undefined) return exitCode;
  if (!(commandOwnsProcess() && io.stdin === undefined && io.stdout === undefined)) {
    writeOut(io, `Continue in ${relaunch.cwd} with: ${relaunchCommand(relaunch.args)}\n`);
    return exitCode;
  }
  return runChatRelaunch(relaunch, { env: withDroppedProfileName(envBeforeTaking(io.env ?? process.env)) });
}

/** `--worktree <name>`: make or reopen the worktree, then launch as `--workspace <worktree>`. Help passes through untouched. */
async function applyChatWorktreeLaunch(
  args: readonly string[],
  io: ChatCommandIo
): Promise<{ readonly args: readonly string[]; readonly io: ChatCommandIo; readonly exitCode?: number }> {
  const options = chatWorktreeOptions(args);
  if (chatHelpRequested(args)) return { args, io };
  const json = hasFlag(args, "--json");
  const fail = (message: string): { readonly args: readonly string[]; readonly io: ChatCommandIo; readonly exitCode: number } => {
    if (json) writeOut(io, `${JSON.stringify({ ok: false, error: message })}\n`);
    else process.stderr.write(`omega chat did not start: ${message}\n`);
    return { args, io, exitCode: 2 };
  };
  const base = path.resolve(io.workspace ?? valueAfter(args, "--workspace") ?? process.cwd());
  if (!options.worktree.present) {
    if (options.from.present) return fail("--from requires --worktree, for example omega chat --worktree fix-login --from origin/main");
    if (options.branch.present) return fail("--branch requires --worktree, for example omega chat --worktree fix-login --branch feature/login");
    return { args, io };
  }
  if (options.worktree.value === undefined) return fail("--worktree needs a name, for example omega chat --worktree fix-login");
  if (options.from.present && options.from.value === undefined) return fail("--from needs a ref, for example --from origin/main");
  if (options.branch.present && options.branch.value === undefined) return fail("--branch needs a name, for example --branch feature/login");
  const location = loadChatConfigWithDiagnostics(base, io.env ?? process.env, { migrate: false }).config.worktree;
  const prepared = await prepareChatWorktree({
    workspaceRoot: base,
    name: options.worktree.value,
    ...(location !== undefined ? { location } : {}),
    ...(options.from.value !== undefined ? { from: options.from.value } : {}),
    ...(options.branch.value !== undefined ? { branch: options.branch.value } : {})
  });
  if (!prepared.ok) return fail(prepared.reason);
  if (!json) writeOut(io, formatChatWorktreeNotice(prepared));
  return {
    args: [...withoutWorktreeAndWorkspaceArgs(args), "--workspace", prepared.path],
    io: { ...io, workspace: prepared.path }
  };
}

/** A turn's spend is every attempt's usage: a schema-repair re-run adds to the first run, never replaces it. */
function withEarlierAttemptUsage(output: RunOutput, earlier: readonly RunOutput[]): RunOutput {
  if (!earlier.length) return output;
  const serviceLeases = [...earlier, output].flatMap(attempt => attempt.serviceLeases ?? []);
  if (serviceLeases.length) output = { ...output, serviceLeases };
  if ([output, ...earlier].every(attempt => !attempt.usage)) return output;
  const usage: Record<string, unknown> = { ...output.usage };
  for (const attempt of earlier) {
    for (const [key, value] of Object.entries(attempt.usage ?? {})) {
      if (typeof value === "number") usage[key] = (typeof usage[key] === "number" ? (usage[key] as number) : 0) + value;
    }
  }
  return { ...output, usage: usage as NonNullable<RunOutput["usage"]> };
}
import { GO_ON, notFinished } from "./chat/last-answer.js"; import { HostRejectedAnswerError } from "./chat/tui/turn-failure-disposition.js";
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isInsideSociety, societyCallProvider } from "./society/society-model-retry.js"; import { resolveSocietyDepth, DEFAULT_MAX_DEPTH } from "./society/run-society.js"; import { withChatProviderPace } from "./society/provider-pace.js"; import { sayLongPause } from "./chat/inner-waits.js"; import { teamIsClosed } from "./chat/why-nobody-starts.js"; import { companyToolRules } from "./chat/tool-rules-in-force.js"; import { isPatientLocalProvider } from "./connect/local-server-patience.js";
import { createTurnResends, sendOnceAfterText, withLineModelRetry, withResendLimit } from "./chat/chat-model-retry.js";
import { isAnswerCutError } from "./chat/cut-answer.js"; import { createAnswerBeforeCheck } from "./chat/answer-before-check.js";

/** Between turns and at the end of a line chat. Standard output carries only answers for scripts, so there it goes to stderr. */
async function tellClearedBrowserProfile(
  profile: Parameters<typeof browserProfileClearedNotice>[0],
  io: ChatCommandIo,
  toStderr: boolean,
  ending: boolean
): Promise<void> {
  const notice = await browserProfileClearedNotice(profile, ending);
  if (notice !== undefined) (toStderr ? io.stderr ?? process.stderr : io.stdout ?? process.stdout).write(`\n  ${notice}\n\n`);
}
import { failedTurnMessage, localServerNotRunning } from "./model-network-error.js"; import { openChatWorkspace } from "./chat/workspace-root.js";
import { holdAnswer } from "./chat/held-answer.js";
import { stopStartupProgress } from "./startup-progress.js";

/** One stderr line for each `--flag=value` this launch passes over; help says nothing. */
function notePassedOverFlags(typedFlags: readonly string[], launch: { readonly args: readonly string[]; readonly io: ChatCommandIo }): void {
  if (chatHelpRequested(launch.args)) return;
  const lines = passedOverLines(typedFlags, chatWorkspaceRoot(launch.args, launch.io));
  if (lines.length > 0) stopStartupProgress();
  for (const line of lines) (launch.io.stderr ?? process.stderr).write(line);
}

/** Whether a person starts the full screen with `args`, and gave no prompt with them. */
function fullScreenOpens(args: readonly string[], io: ChatCommandIo, promptText: readonly string[]): boolean {
  const atTerminal = (io.stdinIsTty ?? process.stdin.isTTY === true) && (io.isTty ?? process.stdout.isTTY === true);
  return atTerminal && shouldRouteToChatTui(args, io) && chatPromptArgument([...args, ...promptText]) === undefined;
}

/** `args`, where `--continue=<title>` stays only when a person starts the full screen without a prompt. */
function flagsWithJoinedTitle(args: readonly string[], io: ChatCommandIo, promptText: readonly string[]): readonly string[] {
  if (!args.some((arg) => arg.startsWith("--continue="))) return args;
  const opens = fullScreenOpens(args, io, promptText);
  if (!opens) stopStartupProgress();
  if (!opens) (io.stderr ?? process.stderr).write("omega chat: --continue=<title> was left out: only the full screen reads this form. Write --continue \"<title>\".\n");
  return withoutScriptTitle(args, opens);
}

/** Creates the folder `--workspace` names when it does not exist. That, or why the folder cannot be used, goes to stderr. */
function noteChatWorkspace(args: readonly string[], io: ChatCommandIo): void {
  const note = openChatWorkspace(args, io.workspace);
  if (note === undefined) return;
  stopStartupProgress(); // or the note lands on the end of its line
  (io.stderr ?? process.stderr).write(note);
}
import { withDroppedProfileName } from "./profile-name.js"; // appended so no line above moves
import { ciEnvironment } from "./cli-headless-exit.js";
import { askedModel, refusedModelInOneLine } from "./chat/refused-model-advice.js";
import { plainNamesNotice, withPlainNames } from "./chat-command/plain-names.js";
import { removedCredential, signedOutGoesOn, signedOutStop } from "./chat/line-signed-out.js";
import { rebindLineProvider } from "./chat/line-model-target.js";
import { takesItsPlace } from "./chat/tui/signed-out.js";
import { providerCredential, type ProviderCredential } from "./connect/provider-credential.js";
import { launchArgValue } from "./chat/managed-launch-policy.js";
import { writeStderrNotice } from "./chat/backend-resolution.js";
import { backendRulesCheck, permittedBackend } from "./model-policy.js"; import { RulesInUse, rulesRefusedErrorIn } from "./chat/rules-in-use.js";
import { permittedInUse, signInAllowedCandidates, withTypedOrg } from "./sign-in-policy.js";
import { signInElsewhereLine } from "./chat/saved-payer.js";
import { keyHomes } from "./chat/key-homes.js";
import { savedKeyPlaces, SignedOutProviders } from "./chat/tui/signed-out-providers.js";
import { namedWaitMs } from "./chat/asked-wait.js";
import { dropWhatWasDeleted, goOnFromSavedChat, saveTranscriptsOnClose, turnsRemovedNote, unreadMessagesNote } from "./chat/session-controls.js"; import { takeSharedSessionNotice } from "./chat/shared-session.js";
import { toolsCountedInWindow } from "./chat/tool-surface.js";
import { hasInteractiveApprovalInput } from "./chat/approval-gate.js"; import { whatStaysHere } from "./chat/own-line-passwords.js"; // last, so no line above moves
import { type AccessChoice, backWords, onlyWayOn, endedAccess, type EndedAccess, endedBefore, newerAccessText, renewalUnanswered, SEND_AGAIN } from "./chat/ended-access.js";
import { BEGUN_BEFORE, choosing, connectionOf, insteadOfDefaultIn, KEY_NOT_SENT, keyAtQuestion, NOT_CONNECTED, type KeptMessages, lineAccessChoices, type LineAccessQuestion, lineAccessQuestion, lineAccessText, sentAfterQuestion, signInAgain, type SignInAgain, typedAccessChoice, typedAfterQuestion } from "./chat/line-access-ended.js";
import { lookForFilesIn } from "./chat/tui/answer-files.js"; import { editorChosenIn } from "./chat/tui/editor-links.js"; import { questionRow, charsForSteps, nextWithFewerSteps } from "./chat/turn-checkpoint.js"; import { createUnfinishedTurn, type UnfinishedTurn, BEFORE_REQUEST_MS, STEPS_NOT_KEPT } from "./chat/unfinished-turn.js"; import { stepsFolder } from "./chat/session-controls.js";
import { createDefaultModelWayOut } from "./chat/refused-default.js";
import { noteAnswerCheck, SHOWN_BEFORE_CHECK } from "./chat/answer-check-wait.js";
import { SettledLaneResults, settledResultsRow } from "./chat/settled-lane-results.js"; import { readOnlyMcpDisclosure } from "./chat/approval-tool-source.js"; import { recalledSwarmEvidenceRow } from "./chat/swarm-results.js";
import { goesOnHere, resumeWords } from "./chat/chat-to-copy.js"; import { withShortKeys } from "./chat/typed-keys.js"; import type { LineKeyOptions } from "./chat/line-keys.js"; import type { OnPageLook } from "./chat/made-pages.js";
import { andThen, goOnCommand, onNextLine, rememberLaunch } from "./chat/go-on-command.js";

/** A command that is told to stop has 1.5 s to clean up. After this time the end of the chat says what it waits for. */
const STOPPING_SAID_AFTER_MS = 400;
/** So that nobody presses Ctrl+C again in doubt. Core's sandbox keeps what it is stopping under this key (service-process-groups.ts). */
function sayIfStillStopping(io: ChatCommandIo): void {
  setTimeout(() => {
    const held = (process as unknown as Record<symbol, { readonly ends?: ReadonlySet<unknown> } | undefined>)[Symbol.for("@omega/core/sandbox-service-process-groups")];
    if ((held?.ends?.size ?? 0) === 0) return;
    pauseChatActivity(io); // the moving row would write into the line; the chat ends behind it
    (io.stderr ?? process.stderr).write("Stopping the command ...\n");
  }, STOPPING_SAID_AFTER_MS).unref();
}
import { pauseChatActivity } from "./chat/activity-indicator.js";
import { AT_A_PROVIDER } from "./chat/places-of-words.js"; import { brainWithPlace, createWordsOfChats, forgetEpisodes, helpersForModel, pastTurnsWithPlace, placeOfModel } from "./chat/words-of-chats.js";
import { scheduleWaitsNotice } from "./chat/schedule-surface.js";
import { earlierChats } from "./chat/earlier-chats.js";
import { chatSessionRoute, mayOpenAt, sameSessionRoute, saveSessionRoute, saveWhereItIsSaid, sessionRouteLost, sessionRouteName, sessionRouteStays, type ChatSessionRoute, type SavedSessionRoute } from "./chat/session-route.js"; import { barredRoute, environmentNamesRoute } from "./chat/reopened-session-route.js"; import { runningChatEnvironment } from "./chat/startup-runtime.js"; import { dropTurnWork, GOES_ON_ELSEWHERE, historyWithTurnWork, roomFor, turnAtWorkElsewhere } from "./chat/turn-work.js"; import { onlyReadsOf } from "./chat/finished-steps.js"; import { createCommittedToolTrace } from "./chat/tui/committed-tool-trace.js"; import { firstScreen } from "./chat/first-screen.js"; import { keepBeforeChat } from "./chat/before-chat.js";
import { openKeptAnswers } from "./chat/session-tool-approvals.js";
import { localServerStartLine } from "./chat/local-server-start-line.js"; import { AskedEdits } from "./chat/edit-row.js"; import { createFirstPieces } from "./chat/first-piece.js"; import { createRefusedPictures } from "./chat/refused-pictures.js"; import { createTypedFolder, type TypedFolder } from "./chat/typed-folder.js";
import { readGivenPricesWith } from "./chat/turn-cost.js";
import { loadModelRegistry } from "./connect/model-registry-overlay.js";
readGivenPricesWith(loadModelRegistry);
import { SAVED_UNASKED } from "./chat/rule-tool.js"; // last, so that the cited lines above keep their numbers
import { lastExchangeOn } from "./chat/compaction-fork.js";
import { hasNoRecord, notSavedExitLine, notSavedLine, takeChatSaveNews } from "./chat/session-saves.js";
import { noAnswerFrom, ownServerName } from "./chat/own-server.js"; import { plainTroubleText, renderStoppedTurn, stoppedTurnSummary } from "./chat/turn-output.js"; import { isOneKeyFailoverForbidden } from "@omega/core";
import { ownEndpointInUse } from "./chat/own-endpoint-failure.js"; import { failedTurnProgressRecord, type FailedTurnProgress } from "./chat/failed-turn-progress.js";
import { waitsForReply } from "./chat/child-status.js";
import { heldFromFolderLine, isMemoryHeldNotice } from "./chat/project-instructions.js"; // last, so no line above moves
import { mergeReadDirs } from "./chat/background-merge-checkout.js";
import { createProjectCheckMiddleware, formatProjectChecks, type VerifyTreeController } from "./chat/verify-tree.js"; import { runsUnasked } from "./chat/operator-state.js";
import { insideBackgroundLane } from "./chat/reduced-run-stop.js";
import { printableName } from "./consent-text.js";
import { resolveClthFusionConfigFromEnv } from "@omega/core"; import { detectAllProviderOptions } from "./chat/custom-providers/options.js";
import { describeCall } from "./chat/durable-turn.js";
import { parkedLine, runParkedThroughOutage } from "./chat/tui/turn-retry.js";


// R6 P1-1 line-mode Swarm helpers (placed at EOF so all cited lines above preserve 0-line-delta).
import type { ProviderRegistry } from "@omega/core";
import type { ChatToolSurface } from "./chat/tool-surface.js";

async function handleLineSwarmSlashCommand(p: { readonly line: string; readonly swarm: SwarmOfChat; readonly memberToolBridge: ReturnType<typeof createChatCommandMemberToolBridge>; readonly toolSurface: ChatToolSurface; readonly io: ChatCommandIo; readonly slashCtx: { pendingTurnInput?: string | undefined }; readonly setPendingCoordinator: () => void }): Promise<boolean> {
  if (!/^\/swarms?(?:\s|$)/iu.test(p.line.trim())) return false;
  const { handleLineSwarmSlashCommandImpl } = await import("./chat/swarm-worker-provider.js");
  return handleLineSwarmSlashCommandImpl({ line: p.line, swarm: p.swarm, controls: p.memberToolBridge.delegateSociety.controls, ...(p.memberToolBridge.delegateSociety.setCoordinatorPolicy !== undefined ? { setCoordinatorPolicy: (pol) => p.memberToolBridge.delegateSociety.setCoordinatorPolicy?.(pol) } : {}), toolSurface: p.toolSurface, write: (t) => writeOut(p.io, t), setPendingTurn: (t) => { p.slashCtx.pendingTurnInput = t; }, setPendingCoordinator: p.setPendingCoordinator });
}

function applyLineCoordinatorTools(spec: AgentSpec, swarm: SwarmOfChat, active: boolean): AgentSpec {
  return !active || spec.tools === undefined ? spec : { ...spec, tools: swarm.filterMainThreadTools(spec.tools.map((name) => ({ name })), { forceEnabled: true }).map((e) => e.name) };
}

async function ensureLineSwarmWorkerModelProvider(p: { readonly desiredModel: string; readonly providers: ProviderRegistry; readonly fallbackVendor: string | undefined; readonly injectedProvider: ModelProvider | undefined; readonly overrides: Readonly<Record<string, unknown>>; readonly workspaceRoot: string; readonly args: readonly string[]; readonly io: ChatCommandIo }): Promise<boolean> {
  const { ensureSwarmWorkerWithRebind } = await import("./chat/swarm-worker-provider.js");
  return ensureSwarmWorkerWithRebind({ desiredModel: p.desiredModel, hasProvider: (id) => p.providers.has(id), registerProvider: (prov) => registerChatWorkflowRuntimeProvider(p.providers, prov), fallbackVendor: p.fallbackVendor, injectedProvider: p.injectedProvider, overrides: p.overrides, forwardLimits: chatAutoCompactEnabled(p.args, p.io.env ?? process.env), rebind: async ({ vendor, model }) => { const a = await rebindLineProvider({ vendor, model, typed: model, workspaceRoot: p.workspaceRoot, org: launchArgValue(p.args, "--org"), io: p.io }); return a.ok ? { provider: a.provider, model: a.model ?? model } : undefined; } });
}
