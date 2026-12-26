import { bindLiveTaskTreeTodoSource, createLiveTaskTreeTodoReader } from "./todo-feed.js"; import { createLevelFacts } from "./level-facts.js"; import { contextNow, levelChanged, levelWords } from "./bottom-rows.js"; import { JobsForModel } from "./jobs-for-model.js";
import { haveOwnTemporaryFolder } from "../refused-anyway.js";
import {
  autoModelCanEscalate,
  classifyAutoModelOutcome,
  createAutoModelOutcomeTracker,
  formatAutoModelTurnReceipt,
  noModelLeftLine,
  selectAutoModelForTurn,
  type AutoModelTurnSelection,
} from "../auto-model-selector.js";
import { catalogModelsForVendor, rememberModelsOfAccount } from "./model-catalog.js";
import {
  recordEgressHostSource,
  snapshotEgressHostEntries,
  type EgressHostSource
} from "../status-formatters.js";
import { hasHiddenApprovalText } from "../terminal-text-sanitizer.js"; import { onlyATestFailed, stripDebugReceiptLinesUnless, verifyTreeReceiptMessage } from "../debug-receipt-lines.js";
import { withOutputTruncationNotice } from "../../output-truncation.js";
import {
  compactGovernedProcessBaseline,
  isAfterCompactedGovernedProcessBaseline,
  type CompactedGovernedProcessBaseline,
} from "./governed-process-baseline.js";
import {
  formatUserMessageSanitizationNotice,
  InMemoryTraceSink,
  sanitizeUserMessageText,
  computedResultFidelityGate,
  computedResultFidelityGateReceipt,
  computedResultFidelityRevisionInstruction,
  computedResultFidelityUnresolvedReceipt,
  createComputedResultFidelityLedger,
  createEvidenceLedger,
  createToolRepetitionTracker,
  createNonCanonicalOmegaExecutionCompositionAttestation,
  createProvenanceStampingMemoryStore,
  createRetryingModelProvider,
  resolveModelTransportRetryPolicy,
  failureMemoryFromToolResult,
  recordOperationalLesson,
  retractAutomaticConversationMemoryRecord,
  sourceDiversityGate,
  sourceDiversityGateReceipt,
  sourceDiversityRevisionInstruction,
  sourceDiversityUnresolvedReceipt,
  structuredRowEvidenceGate,
  structuredRowEvidenceGateReceipt,
  structuredRowEvidenceRevisionInstruction,
  structuredRowEvidenceUnresolvedReceipt,
  structuredRowDeadlineAuditInstruction,
  structuredRowMappingAuditReceipt,
  structuredRowMappingRevisionInstruction,
  structuredRowMappingUnresolvedReceipt,
  structuredRowRetrievalProgress,
  type AgentSpec,
  type DurableRunStore,
  type MemoryStore,
  type MemoryRecord,
  type Message,
  type ModelProvider, type ModelRequest,
  type ModelResponse,
  type ModelToolChoice,
  type ModelTransportRetryPolicy,
  type McpElicitationOptions,
  type ModelStreamEvent,
  type OmegaExecutionCompositionAttestation,
  type OmegaAgent,
  type RunInput,
  type RunOutput,
  type RuntimeToolCallBudget,
  createRunShellJobs,
  type RunShellJobs, type ToolApprovalRequest,
  type ToolDefinition,
  type ToolCall,
  type ToolResult,
  type ToolRepetitionNotice,
  type TraceEvent,
  createSocietyTreeControl,
  type SocietyTreeControl,
  type SocietyTreeStreamEvent,
  withModelProviderOperationDeadline
} from "@omega/core";
import { chatModelRetryOptions } from "../chat-model-retry.js";
import { chatRequestedModel, resolveChatStartupRuntime, runningChatEnvironment, withProjectProfile, type ChatRequestedModel } from "../startup-runtime.js";
import {
  createChatToolRuntime,
  filterBenchmarkIsolationTools,
  type HardIsolationPreflight,
} from "../tool-runtime.js"; import { countsAsReadOnlyTool } from "../approval-tool-source.js";
import { hasFlag, numericValueAfter, valueAfter } from "../utils.js"; import { safeTuiDetailText } from "./error-safety.js";
import { createIdentifierSuffix } from "../../identifiers.js";
import { isHostedBackendUnavailableToken, renderUnknownSlashCommand } from "../command-palette.js";
import type { RewindCheckpointStore, RewindRestoreResult } from "../rewind-checkpoints.js";
import type { ChatSessionCost, ChatTurnRequests, TurnUsageTokens } from "../turn-cost.js"; import { costFactsForQuestion } from "../cost-question.js";
import { endEdits, endStandingYes, standingYeses } from "../take-back-yes.js"; import { addModelCallsCost, addUnsettledTurn, chatCacheStatus, chatModelPrice, countTurnRequest, modelCallChild, priceChatTurn, recordChatCacheUsage, type ModelCallsCost } from "../turn-cost.js";
import { previewInputCost as estimateInputPreview } from "../input-cost-preview.js";
import { createChatSessionSpend, formatSocietyBudgetStops, mergeTurnUsage, type ChatSessionSpend } from "../turn-cost.js";
import { ModelCallAccount, type ModelCallRecord } from "../model-call-account.js";
import { priceModelCalls } from "../model-call-cost.js";
import { createModelCallMeter, type ModelCallMeterOptions } from "../model-call-meter.js";
import { routeBilling } from "../../providers/resolve-selection.js";
import { createChatOmegaRuntime, type ChatRuntimeCapabilityManifest } from "../omega-runtime.js";
import { chatPromptCacheOptions } from "../prompt-cache-options.js";
import { updateMcpToolDeferral, type ChatToolSurface } from "../tool-surface.js";
import { chatOrganAwarenessFromManifest } from "../organ-awareness.js";
import {
  inspectTuiSelfAwarenessHooks,
  isTuiCapabilityInquiry,
  type OmegaTuiSelfAwarenessInput,
  type OmegaTuiSelfAwarenessMcpServer,
} from "../tui-self-awareness.js";
import { TUI_NATIVE_COMMANDS, tuiNativeHelpCommands } from "./slash.js";
import { chatApprovalPosture, chatReducedTrustNotice, makeChatApproveTool, looksUnclassifiedDestructive, looksOpaqueOrEgressCapable, quickShellEscalation, withOrchestrationScriptGateRecording } from "../approval-gate.js"; import { createChatOutputLimit } from "../left-out-output-limit.js";
import { helpersRequested, taskTreeOrchestrationRequested, turnAsksForOrchestration } from "../approval-orchestration.js";
import { createRefusedTeamChanges, enforceDeclinedWrites, liftDeclinedWritesForNewUserTurn } from "../declined-write-gate.js";
import { ApprovalRulesOfOtherFolderError, loadApprovalRules, matchApprovalRule, savedApprovalRuleLine, saveApprovalRule } from "../approval-rules.js";
import { letYesCoverWhatCameLater, directoryTrustAllowsRelaxations, directoryTrustAutoApprovalGate, directoryTrustWithheldFiles, directoryTrustUsedLine, directoryTrustWithheldLine, isGuardMissing, levelInFolder, shouldRunDirectoryTrustCeremony } from "../directory-trust.js";
import { cancelElicitation, createTuiElicitationController, openElicitationQueue, type TuiElicitationController } from "../elicitation.js";
import { handleQuickShell, resolveFileMentions, shellCommandTypedInChatNotice } from "../input-workflow.js";
import { resolveEditorSelectionMention } from "../../ide-command.js";
import { cliVersion } from "../../cli-version.js";
import { applyPinnedContext } from "../context-files.js";
import { recordDiagnosticEvent, redactSensitiveText } from "../local-diagnostics.js";
import {
  attachmentHistoryText,
  type AttachmentRef,
  detectAttachmentRefs, hasImageRefs,
  type ChatContentPart,
} from "../image-input.js";
import { attachedFiles, filesForModel, localFilesOf, namesOfSentFiles } from "../mentioned-files.js"; import { type FarFiles, farFilesOf } from "../far-files.js"; import { saysGitLeftAlone } from "../git-left-alone.js";
import { listMentionPathEntries } from "../input-completion.js"; import { chatProjectFiles } from "../project-files.js";
import {
  LocalSandbox,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxFactory,
  type SandboxRunCommand,
} from "@omega/core";
import {
  chatAgent,
  chatMemberBaseAgentSpec,
  createChatViewImageTool,
  resolveMemoryStorePath,
  resolveChatMemoryProfile,
  resolveChatUserId,
  resolveProjectId,
  CHAT_AGENT_ID,
  type ChatOperatingEnvironment,
} from "../agent-runtime.js";
import { localeReplyInstruction, resolveOmegaLocale, resolveOmegaReplyLocale, type OmegaLocale } from "../locale.js";
import { isTrivialChatPrompt } from "../trivial-turn.js";
import { createChatExplorationBudget } from "../exploration-budget.js";
import { CHAT_SESSION_USER_METADATA_KEY } from "../chat-user-id.js";
import {
  CHAT_DENIED_COMMANDS,
  CHAT_FORBIDDEN_PATHS,
  chatOwnShell, chatSandboxNetworkHost, chatSessionSandboxStartLine,
  resolveChatShellConfinement, unknownShellConfinementNotice,
} from "../sandbox-policy.js"; import { guardCompileCacheFrom } from "../compile-cache-guard.js";
import { assembleTuiTurnSurface } from "./tui-surface-binding.js";
import {
  asksForAnswerWhenFull, computeCoverageAdvisoryPolicy,
  isRetrievalDeadlineEnforced,
  resolveMaxToolCallsPerTurn,
  resolveToolRepetitionGuardMode,
  shouldDeliverToolRepetitionNotice,
  sourceDiversityContinuationPolicy,
  toolCallCapStopReceipt,
  toolRepetitionGuardResponse,
  toolRepetitionVisibleReceipt,
} from "./tool-repetition-guard.js";
import { createDelegateSocietyWiring } from "../delegate-society-wiring.js";
import { elasticStreamEvents } from "../../society/elastic-stream-events.js";
import { delegatedToolCallBudget } from "../delegated-tool-call-budget.js"; import { createNoProgressWatch, noProgressQuestion, noProgressReceipt, noProgressStop } from "../no-progress.js";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "../society-lane-tree.js";
import {
  createTurnToolCallBudget,
  type TurnToolCallBudget,
} from "../turn-tool-call-budget.js";
import { loadTuiSimFixtureTools } from "../tui-sim-fixture-tools.js";
import { createChatMemoryTools } from "../memory-tools.js";
import { createChatMemoryStore, withChatMemoryWritePolicy } from "../chat-memory-policy.js";
import { withKnownCredentialMemoryWrites } from "../known-credential-memory.js";
import { clearRestoredToolFailureLessons, recallWithOperationalLessons } from "./operational-lesson-recall.js";
import {
  forgetUserFactsReport, NOTHING_ERASED,
  forgetVerifiedUserFacts,
  planForgetTargets,
  restoreForgottenRecords,
  formatTuiMemoryBoard,
  formatTuiMemorySearch,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  searchProjectMemoryRecords,
  userFactContents
} from "../memory-operator.js";
import { createMemoryStatusTool } from "../memory-status-tool.js";
import { createToolingStatusTool } from "../tooling-status-tool.js";
import { createSocietyStatusTool } from "../society-status-tool.js";
import { createWorkflowStatusTool } from "../workflow-status-tool.js";
import { createFrameworkStatusTool } from "../framework-status-tool.js";
import { createHarnessStatusTool } from "../harness-status-tool.js";
import { createChatRunActivityLedger } from "../run-activity-ledger.js";
import { createOrganismStatusTool } from "../organism-status-tool.js";
import { createComponentStatusTool } from "../component-status-tool.js";
import { createRealtimeStatusTool } from "../realtime-status-tool.js";
import { createSafetyStatusTool } from "../safety-status-tool.js";
import { aggregateProcesses, type ProcessSnapshot, type RunningProcess, type SnapshotMcpServer, type SnapshotShellJob } from "../process-registry.js";
import { COMMAND_OF_A_STEP } from "../process-registry.js"; import { commandRow } from "./commands-beside.js"; import type { GovernedCommandRow } from "./governed-process-groups.js";
import { formatEndedLeftBehind, governedShellCommandHint, killGovernedShellTree, readProcessTable, type PsProcessRow, withKilledProcesses } from "../kill-tree.js";
import {
  createQuickShellCancelRegistry,
  formatQuickShellCancelNote,
  formatQuickShellCancelUnstopped,
  verifyQuickShellCancel,
  type QuickShellNoResult } from "./quick-shell-cancel.js";
import {
  createSlashDispatchRegistry,
  formatSlashCancelNote,
  formatSlashLateResult,
  settleSlashCancel,
  type SlashDispatchTicket,
} from "./slash-cancel.js";
import { createCommandScopes, newCommandScope } from "./command-scope.js";
import { awaitUnlessStopped } from "./turn-await.js";
import { detectAllProviderOptions } from "../custom-providers.js";
import { loadCustomProviders } from "../custom-providers/load.js";
import {
  chooseLocalServerModel,
  isLocalServerVendor,
  probeLocalServer,
  withProbedLocalServers,
  type LocalServerProbeResult,
  type LocalServerVendor,
} from "../../connect/local-server-probe.js";
import { probeLocalModelMemory } from "../../connect/local-model-memory.js";
import { persistOnboardingProviderChoice } from "../onboarding-persistence.js";
import { apiKeyRefusalNotice, importAgentsScanText, incompleteApiKeyNotice, importedProviderKeysNote, reuseExistingLogin, modelsOfKey, modelsOfSignIn, savedKeyNotInUseLine, storeProviderApiKey } from "../auth-actions.js";
import { emptyTurnOutcomes } from "../turn-outcomes.js";
import { CLASSIFIED_TURN_FAILURE_HEADLINES, isAuthError, providerUsageStatusFromError, type ProviderUsageStatus } from "../auth-error-hint.js"; import { withoutStreamCounts } from "../stream-counts.js";
import { readAzureCliCredential } from "../../connect/azure-cli.js";
import { CONNECT_OAUTH_PROVIDERS } from "../../connect/providers.js";
import { defaultModelForVendor } from "../../connect/backend.js";
import { OmegaConnectStore, isTosAcknowledgedForVendor, type ConnectVendor } from "../../connect/store.js";
import { hasOnlyQuarantinedAnthropicCredential } from "../../auth-claude-routes.js";
import { ANTHROPIC_CONSOLE_API_KEYS_URL, defaultOpenBrowser, loginViaOAuth } from "../../auth-command.js";
import { TERMS_DECLINED_LINE, createOAuthLoginGate, createTuiOAuthLoginIo } from "./oauth-login-relay.js";
import { listConnectors, connectorById, addConnectorWithPrompt } from "../connectors.js";
import { addMcpServer, configuredServerNames, configuredServers, nameLoginClient, scopeFile, setMcpServerEnabled as writeMcpServerEnabled, type McpServerEntry } from "../../mcp-command.js";
import { formatMcpDisabledNote, formatMcpEnabledNote, rebuildToolSearchIndex, unloadMcpServerTools } from "./mcp-toggle.js";
import { clearMcpScopeChallenge, isToolOfMcpServer, loadChatMcpTools, mcpBridgeToolOutages, mcpSignInScopes, setMcpReauthListener, setMcpRuntimeFailureSink, setMcpServerStateReader, setMcpSurfaceChangeListener, setMcpWarningSink, type ChatMcpBridgeDiagnostic, type ChatMcpBridgeResult, type ChatMcpConnectingServer } from "../mcp-bridge.js";
import { recordEarlierMcpServersAtStart } from "../mcp-earlier-servers.js";
import { formatMcpSurfaceChange, resetMcpSurface as resetPinnedMcpSurface, trustMcpSurface as trustPinnedMcpSurface } from "../mcp-surface.js";
import { isSensitiveSecretFieldName, markMcpCredentialAdmissionError, isRetryingModelProvider, modelStreamStallStatusOf, namedModelRetries, rateAskedLine } from "@omega/core"; import { chatShellConfined } from "../shell-confinement-posture.js";
import { knownSecretValues, registerHeldSecretValues } from "../../connect/known-secret-values.js";
import {
  checkLiveCredentialBeforeTurn as checkCredentialBeforeTurn,
  isCredentialCheckedVendor,
  resolveLiveCredentialSnapshot as readLiveCredential,
  type LiveCredentialSnapshot
} from "./live-credential-guard.js";
import * as heldValueRegistry from "../../connect/known-secret-values.js";
import { formatMcpReauthNote, loginMcpServer, resolveMcpOAuthProvider } from "../mcp-oauth.js";
import { McpProcessSupervisor, ingestMcpBridgeOutcomes } from "../mcp-supervisor.js";
import { formatMcpAddProbeNote, probeMcpServer, type McpAddProbeOutcome } from "../mcp-probe.js";
import { buildMcpToolChecklist, type McpToolSelectionConfig } from "../mcp-tool-selection.js";
import { computeReviewDiff, parseReviewScope } from "../git-diff.js";
import { formatReviewDiffFailure } from "../git-diff-failure.js";
import { spawn } from "../../own-programs.js";
import { createHash, randomUUID } from "node:crypto";
import { createSleepInhibitor } from "./sleep-inhibitor.js";
import { writeTuiAgentParityEvidenceResult } from "./agent-parity-evidence.js";
import {
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseRecorder,
  type AgentTaskResult,
  type AlphaParityReleaseRecorder,
  type SurfaceSandboxRestrictions,
} from "@omega/agent-harness/agent";
import {
  canonicalTuiReleaseRuntimeJson,
  createTuiReleaseRuntimeConfigWitness,
} from "./release-runtime-evidence.js";
import {
  TuiReleaseRuntimeObservationLedger,
  instrumentTuiReleaseProviderOperations,
} from "./release-runtime-observation.js";
import {
  TERMINAL_BENCH_LLM_TIMEOUT_ENV,
  TERMINAL_BENCH_RELEASE_GATE_ENV,
  resolveTerminalBenchReleasePolicy
} from "../../terminal-bench-release-policy.js";
import { createImplementationProgressGuard } from "./turn-progress-guard.js";
import { formatRedGreenCompletionReceipt } from "./red-green-evidence.js";
import {
  chatBenchmarkAssembly,
  resolveChatCompletionAudit,
  type ChatCompletionAudit,
} from "../completion-audit-posture.js";
import { answerChecksFor } from "../answer-checks.js";
import { APPROVAL_CHOSE_DENY_MARK } from "../approval-decline-copy.js";
import { createBrowserCompletionGuard } from "./browser-completion-guard.js";
import {
  createSubmittedTurnPostAnswerAuditBudget,
  resolveSubmittedTurnPostAnswerAuditMaxModelCalls,
  submittedTurnPostAnswerAuditBudgetExhaustedReceipt,
} from "./automatic-continuation-budget.js";
import {
  NORMAL_TURN_CONTINUATION_MAX_PASSES,
  assessNormalTurnContinuation,
  formatNormalTurnContinuationStart,
  formatNormalTurnContinuationHint,
  normalTurnContinuationEnabled,
  normalTurnContinuationInstruction,
  settleNormalTurnContinuation,
} from "./normal-turn-continuation.js";
import {
  createBrowserGroundingLedger,
  groundingGate,
  groundingGateReceipt,
  groundingRevisionInstruction,
  groundingUnresolvedReceipt,
} from "./browser-grounding.js";
import {
  responseScopeFidelityGate,
  responseScopeFidelityGateReceipt,
  responseScopeFidelityRevisionInstruction,
} from "../response-scope-fidelity.js";
import { withHostMemoryWrites, withMaskedMemoryWrites } from "../memory-masked-notice.js"; import { takeToolSecretNotice } from "../tool-secret-notice.js";
import { personWrote } from "../undo-once.js"; import { howFilesAreLeft } from "../undo-plan.js"; import { beginReply, undoKeeps } from "../edit-history-recorder.js"; import { describeEditStep, named, stepEditHistory } from "../edit-history-step.js"; import { UNDO_PLAN_CHANGED, isSameUndoPlan, notesOnCommands, onOneLine, planUndo, type UndoPlan } from "../undo-plan.js"; import { takeHelperNotice } from "../helper-notice.js"; import { leftOutOfFacts, leftOutOfTurn, savedLine, savedInTurn } from "./left-out-of-memory.js";
import { SchedulerService, nextFireOf, scheduledLineRefusal, scheduledPromptRefusal, scheduledWorkflowLine, waitingWorkflowNotice, waitsForItsWorkflow, type ScheduledTask, type ScheduledWorkflowTarget, type ScheduleTrigger } from "../scheduler.js";
import { resolvesToSavedWorkflow } from "../saved-workflow-lane.js";
import { setMcpSecret } from "../mcp-secrets.js";
import { resolveSavedWorkflowTarget } from "../saved-workflows.js";
import { savedWorkflowTokenReserved } from "../slash-command-runtime.js";
import { createScheduleTaskTool } from "../schedule-tool.js";
import { admitScheduleTrigger, checkMonitorTick, ScheduleRefusedError, type MonitorOrigin } from "../schedule-monitor-admission.js"; import { toolRulesForSchedule } from "../tool-rule-commands.js";
import { createChatAutonomyTools } from "../chat-autonomy-tools.js";
import { chatOrchestrationScriptsRequested, createChatOrchestrationScriptStudioRecorder, ORCHESTRATION_SCRIPT_TOOL_NAME } from "../orchestration-script-tool.js";
import { watchOrchestrationToolRows } from "../orchestration-script-chip.js";
import { chatOutputColumns } from "../terminal-io.js";
import {
  decideOrganismWorkflowChoice,
  operatorRouteOptsIntoSignalRouting,
  organismSignalAutoRouteEnabled,
} from "../organism-workflow-choice.js";
import {
  resolveChatWorkflowRouteMode,
  type ChatWorkflowRouteOverride,
} from "../workflow-route-override.js";
import {
  createChatWorkflowRouteState,
  type ChatWorkflowRouteStateChange,
} from "../workflow-route-state.js";
import {
  resolveChatWorkflowTurnRoute,
  type ChatWorkflowTaskTreeRoute,
  type ChatWorkflowTurnRoute,
} from "../workflow-turn-route.js";
import { registerChatWorkflowRuntimeProvider } from "../workflow-runtime-provider.js";
import {
  societyWorkflowStatus,
  workflowStatusForRoute,
} from "../workflow-route-status.js";
import {
  buildChatWorkflowSocietyTurnReceipt,
  buildChatWorkflowTurnReceipt,
  type ChatWorkflowTurnReceipt,
} from "../workflow-turn-receipt.js";
import { detectImportSources, mapProviderCredentials, readEnv, importEnvPath } from "../import-config.js";
import { asksOwnServer, loadChatConfig, persistDefaultUserChatBackend, type ChatMcpServerConfig } from "../config.js"; import { createConfigWarningPrinter } from "./config-warning-notice.js";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  claudeCodeBinaryPresent,
  probeClaudeCodeAuthStatus,
  type ClaudeCodeAuthStatus
} from "../claude-code-backend.js";
import {
  applyWorldImport,
  formatWorldImportApply,
  formatWorldImportPreview,
  formatWorldImportUndo,
  listWorldImportReceipts,
  previewWorldImport,
  undoWorldImport,
  type WorldImportInstructionSink,
  type WorldImportIo,
  type WorldImportServerSink,
  type WorldImportSessionSink
} from "../world-import.js";
import type { ImportToolId, WorldImportServer } from "../world-import-adapters.js";
import {
  scanLocalAgents,
  collectLocalAgentImportables,
  buildImportPlan,
  applyImportPlan,
  formatImportApplyResult,
  importedServerNotes,
  mcpSettingsEntry,
  type ImportApplySinks,
  type ImportedMcpServer,
} from "../../import/index.js";
import { workspaceOmegaStoresTrusted, workspaceOmegaWithheldNotice, workspaceScheduledTaskStore } from "../scheduler-store.js"; import { scheduleCutOffNotice, scheduleNotSavedNotice, scheduleStoppedNotice } from "../schedule-surface.js"; import { processIsGone, isOpenElsewhere } from "../live-sessions.js";
import { watchSchedules } from "../schedule-watch.js"; import { upgradeChatMemoryFile } from "../../user-data-migration.js"; import { memoryFileProblem } from "../../memory-file-problem.js"; import { answeredMemoryProblem } from "../memory-command-problem.js";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { resetTerminalTitle } from "./notify.js";
import { backgroundTaskAttention } from "../background-tasks.js";
import { summarizeLaneAttention, type LaneAttentionSummary } from "../lane-attention.js";
import { turnFailureHeadline } from "./notify-policy.js";
import { chatSessionFirstMessage } from "../session-first-message.js";
import { createBesideChat, idOf, notRunningLine, readBeside, withStoppedLines } from "./beside-chat.js";
import { dispatchBackendSlashCommand, offlineSlashRefusal } from "./backend-bridge.js";
import { terminalClipboardCopyText } from "../clipboard-delivery.js";
import { formatTuiStartupException } from "./turn-error-copy.js"; import { noCommandRunsNoticeOnce } from "../sandbox-policy.js";
import { chatSkepticJudgedRun, foregroundTurnReview, failedTestLine, formatVerificationCaveat, reconcileTurnVerdict, saysStillOpen, turnCheckCaveat, onlyLooks } from "../interactive-verification.js";
import { chatCompletionFileCheck } from "../completion-contract-surface.js";
import { createRefusedAnswers, createTakenBack, refusedAnswerLine } from "../refused-answer.js"; import { asksForALook, hasFilesSince, waitsForAYes } from "../look-verdict.js";
import { changedNothing, writtenFilesFromToolResults } from "../written-files.js";
import { readWorkspaceBaseRevision, readWorkspaceDiff, workspaceDiffReviewable } from "./workspace-diff.js";
import {
  exactAnswerWithheldError, formatTuiTurnFailure,
  HostRejectedAnswerError, noteScriptDeclined,
  TURN_FAILED_CUT_OFF_MARKER,
  turnFailureDisposition,
} from "./turn-failure-disposition.js";
import {
  createProvisionalStreamDraft,
  createReplaceableStreamDraft,
  SCHEMA_FAILURE_REASON,
  STREAM_CUT_AFTER_OUTPUT_REASON,
  streamRetractionReason,
  type ProvisionalStreamWithdrawal,
} from "./live-controller-stream-draft.js";
import { hostOriginatedTurnFailureCard } from "./live-controller-host-failure.js";
import { strictTaskToolCapWitnessTarget, writeStrictTaskToolCapWitness, createTuiRuntimeRouteWitnessState, tuiRuntimeRouteWitnessRouteKey, writeTuiRuntimeRouteWitness, type TuiOpenAiAuthRoute, type TuiParityProviderSource } from "./run-witnesses.js";
export { TUI_RUNTIME_ROUTE_WITNESS_ENV, TUI_RUNTIME_ROUTE_WITNESS_KIND, TUI_RUNTIME_ROUTE_WITNESS_KIND_V2, TUI_STRICT_TASK_TOOL_CAP_WITNESS_ENV, TUI_STRICT_TASK_TOOL_CAP_WITNESS_PROTOCOL } from "./run-witnesses.js";
import {
  formatQuickShellSilentReceipt,
  formatSlashCommandFailure,
  formatSlashCommandSilentReceipt,
} from "./slash-failure-copy.js";
import { slashSilentReceiptFor, type ChatSlashResultChannel } from "./slash-result-channel.js";
import { createSlashQuestionChannel, isSlashQuestionCancelled } from "../slash-question-channel.js";
import { readUnconfinedAnswer, type AskPluginUnconfined } from "../plugin-confinement.js";
import { createControlPromptSerializer, createWithControlPrompt, type WithControlPrompt } from "../terminal-io.js";
import { createNotifyRouter, fileNotifySettingsStore, notifySettingsFilePath } from "../notify-sinks.js";
import { runWorkspaceLifecycleHooks } from "../lifecycle-hooks.js"; import { createFolderWarner, leftOutInChat } from "../folder-review.js";
import {
  applyTuiProviderRebind,
  resolveTuiProviderRebind as resolveProviderRebind,
  type TuiResolvedProviderRebind,
} from "./provider-rebind.js";
import { goesOnElsewhere, onPreviousDefault, type AutoModelChoice } from "../previous-default-model.js"; import { createAutoModelRefusals, pictureReaders } from "../auto-model-newest.js"; import { namesModelRefusal } from "../model-refusals.js"; import { isAllowed } from "../start-default-model.js"; import { holdUnsavedSignIn, showUnsavedSignIn } from "../../connect/renewed-sign-in.js";
import {
  resolveTuiWorkflowRouteControl,
  resolveTuiWorkflowStatusControl,
  resolveTuiWorkflowTaskTreeEntry,
} from "./workflow-task-tree-entry.js";
import { memberObjectiveDetail } from "./tool-format.js"; import { callWord } from "./call-word.js"; import { hearToolWriting } from "./tool-writing.js";
import { countTranscriptTurns, openAgainLine, resumedTranscriptMessages, resumedTranscriptTail, resumedTurnCount as countResumedTurns, type TranscriptTurnCount, newestMessageOf } from "../transcript-turns.js";
import { startSafetyLine, withheldSentence } from "../start-safety-line.js"; import { aboutOwnReceipt } from "./plain-screen.js"; import { summarizeToolResult } from "./tool-result-summary.js"; import { placeWithoutProject } from "../trust-answer-kept.js";
import { answerEvidence } from "./answer-evidence.js";
import { deriveToolResultState } from "./tool-result-status.js";
import { reasoningStatusPhrase } from "./reasoning-status.js";
import { contextSwitchNeedsCompaction, contextWindowForModel, createContextLedger, estimateTokensFromChars, statedContextWindow } from "./context-ledger.js"; import { overlaySessionVendor } from "../../connect/model-registry-overlay.js";
// W2-01 — auto-compaction policy (70% forecast · 90% consent/auto-run) on the W1-01 ledger.
import {
  COMPACT_SUMMARY_HEADER, autoCompactOptInFilePath, autoCompactSavedOptIn, autoCompactionThresholdsFor, compactionKeepRecentTurnsFor,
  createAutoCompactionMonitor,
  formatAutoCompactAutoRunIntro,
  formatAutoCompactConsentPrompt,
  formatAutoCompactFailedNote,
  formatAutoCompactForecastIntro,
  formatAutoCompactHeldInputNote,
  formatAutoCompactLandedAfterReleaseNote,
  formatAutoCompactReleasedNote,
  formatAutoCompactStoppedNote,
  chatAutoCompactEnabled,
  type AutoCompactionAction,
} from "../auto-compaction.js";
import { canFoldDefaultHistory } from "../compact-surface.js";
// Settle lane — the settle frame first, then contained post-turn work (./post-turn-settle.ts).
import {
  AUTO_COMPACT_BUSY_LABEL,
  createPostTurnFoldTracker,
  createSaveRecord,
  createSerialLane,
  runPostTurnSteps,
  type BusyPeriodOwnerOutcome,
  type PostTurnFoldTicket,
  type PostTurnStep,
} from "./post-turn-settle.js";
import { splitStreamForRender } from "./stream-format.js";
import { currentGitBranch, currentGitBranchAsync } from "../git-branch.js";
import { type ChatOperatorState, createChatOperatorState, operatorSnapshot, applyOperatorControlFrame, launchRequestsFullAccess, CHAT_PERMISSION_CYCLE, type ChatPermissionMode } from "../operator-state.js"; import { modeForPerson } from "../plain-mode-words.js";
import { beginTaskPermissionMode, endTaskPermissionMode, type TaskPermissionModeScope } from "./task-permission-mode.js";
import { evaluateChatManagedLaunchPolicy, launchModelRefusal, type ManagedLaunchEvaluationInput } from "../managed-launch-policy.js";
import { pluginDirectoriesFromChatArgs } from "../../chat-command/launch-args.js";
import { bucketDurationMs, classifyEndpointKind, classifyTelemetryErrorClass, getTelemetryClient, telemetryHttpStatus } from "../../telemetry/index.js";
import { checkManagedModePolicy, checkManagedModelPolicy, loadManagedSettings, managedModelRefusal, matchesPolicyPattern, namedModelRefusal } from "../managed-settings.js";
import { mayKeepFetchedPage } from "../fetched-page-save-consent.js";
import { resolvePermissionProfile, type PermissionProfile } from "../permission-profiles.js";
import { applyExplicitEffortPosture, writeEffortPosture } from "../operator-effort-posture.js";
import { formatChatEmptyStateReceipt } from "../empty-state-next-steps.js";
import { createChatReasoningEffortProvider } from "../reasoning-effort-provider.js";
import { checkHardBudgetRoutePricing, createChatHardBudgetController, goOnWithNewLimit, parseMaxBudgetUsdFlag, type ChatHardBudgetController } from "../hard-budget.js";
import {
  chatEffortRouteFor,
  chatEffortStartNotice,
  chatEffortSwitchNotice,
  chatFastTierOn,
  chatModelEffortProfile,
  chatRequestSpeed,
  fitEffortToProfile,
  effortMemoryKey,
  openAiAuthModeFromProvider,
  resolveChatEffort,
  type ChatEffortRoute,
} from "../model-effort-profile.js";
import {
  createChatSessionRuntime,
  persistChatExecutionCompositionAttestation,
} from "../session-runtime.js";
import { applyGovernedChatRsiTurn } from "../rsi-session.js";
import { classifyChatTaskEffort, type ChatTaskEffortPlan } from "../task-effort-routing.js";
import { formatInterruptSalvageNote } from "../background-abort.js";
import {
  asSaidMeanwhile, askedInTurn, createSteerRegistry, type PendingSteer,
  formatSteerRegisteredReceipt,
  formatSteerIdleNotice,
  type SteerTarget,
  typedWords, type SteerDelivery as SteerDeliveryRecord,
  type TuiSteerAck,
  type TuiSteerController,
} from "../steer-delivery.js";
import { createChatBackgroundRuntime, permissionModeForChatRun } from "../background-runtime.js";
import { createChatHealthRuntime } from "../health-runtime.js";
import { createChatSlashComposition } from "../slash-command-composition.js"; import { carriedSettings } from "../carried-settings.js";
import { ensureChatPlanContext, saveChatPlanProposal } from "../plan-file.js";
// `/review --independent` has no fresh-context reviewer in this build (see createChatSlashComposition below).
import { loadGatewayAuth } from "../../gateway-auth-store.js";
import { createHistoryCharCount } from "./history-char-count.js";
import { liveHistoryContext, OLDEST_STAY_BEHIND, roomForHistory, rowsLeftBehind } from "./history-window.js";
import { refreshInstructionSpec, restoreInstructionSpec, trackMemberInstructionFiles } from "../instruction-prompt-refresh.js";
import { InstructionFileEvents, instructionFileCwd } from "../instruction-file-events.js";
import { collectProjectInstructionSnapshot, collectProjectInstructions, projectInstructionSystemText } from "../project-instructions.js";
import { runSocietyChatTurn } from "../../society/society-turn.js";
import { runElasticSocietyChatTurn, type ElasticMemberRunnerInput } from "../../society/elastic-turn.js";
import {
  createToolCapableElasticMemberRunner,
  createToolCapableSocietyMemberRunner,
  memberSafeTools,
  type ElasticMemberToolCallEvent,
  type ElasticMemberToolEvent,
  type SocietyMemberToolCallEvent,
  type SocietyMemberToolEvent,
} from "../../society/tool-member-runner.js";
import type { SocietyTree, SocietyEvent } from "../../society/contract.js";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { SocietyTreeFold } from "../../society/fold-tree.js";
import {
  createSocietyNarrator,
  createSocietyRunObserver,
  formatSocietyRunTruthLine,
  planHeadline,
  type SocietyNarratorOptions,
} from "./society-narration.js";
import { createSocietyTreeThrottle } from "./society-tree-throttle.js";
import type { TuiSocietyControl } from "./society-control.js";
import { summarizeSocietyRun } from "../../society/fold-tree.js";
import { societyFanOutPlan } from "../../society/engagement-gate.js";
import { guardTaskTreeTurnFinalAnswer, presentSocietyFinalAnswer } from "../../society/final-answer.js";
import { createExecutionVerifier, societyVerifyUnconfinedNotice } from "../../society/execution-verifier.js";
import { parseForgedTools, forgedToolsAsDefinitions, type ForgedTool } from "../forged-tools.js";
import { forgedToolRefusalFeedback, forgedToolsNotAttachedNotice, forgedToolsRefusedNotice, forgedToolsSavedNotice, type ForgedToolTestApproval } from "../forged-tool-tests.js";
import { forgedToolTestApproval } from "../forged-tool-test-approval.js";
import { ForgedToolStore, resolveForgedToolStorePath } from "../forged-tools-store.js"; import { LOAD_SKILL_TOOL_NAME, emptyLearnedSkillSet, fixedLiveLearnedSkillSet, learnedSkillRows, loadLiveLearnedSkillSet, skillsNotUsed, type LearnedSkillSet } from "../learned-skills-loader.js";
import { sanitizeSkillToken } from "../skills-registry.js";
import { DEFAULT_MAX_DEPTH, resolveSocietyDepth, resolveSocietyBudgetFromArgs } from "../../society/run-society.js"; import { chatSocietyMemberCopyTools, resolveSocietyMemberCopiesFromArgs } from "../society-member-copies.js";
import { openSocietyBrain } from "../../society/brain-store.js";
import type { SocietyBrain } from "../../society/brain.js";
import { createTuiTurnQueue, createTuiTurnQueuePersistence, formatTuiTurnQueueAddRefusal, runNextTuiQueueItem, type TuiTurnQueue } from "./turn-queue.js"; import { dropWaitingCommands, holdSlashCommand, nameHeldWork } from "./startup-hold.js"; import { createStartupPermissions } from "./startup-permissions.js";
import { createGoalLoop, parseGoalLoopCommand, type GoalLoop, type GoalLoopCommand } from "../goal-loop.js";
import {
  formatGoalLoopIteration,
  formatGoalLoopNothingToResume, formatGoalLoopNotRunning,
  formatGoalLoopStart,
  formatGoalLoopStartError,
  formatGoalLoopStatus,
  formatGoalLoopStop
} from "../goal-loop-format.js";
import { resolveLearningEnabled } from "../learning-workflow.js";
import { DEFAULT_CHAT_MAX_RETRIES, RATE_LIMIT_BACKOFF, isTransientChatError, rateLimitBackoff, isTransientChatErrorForRetryWindow, resolveExplicitMaxRetries, resolveMaxRetries, resolveRetryWindowMs } from "../retry-policy.js";
import {
  canContinueFromSettledToolCheckpoint,
  canRecoverModelProviderOperationDeadline,
  formatTurnRetryStatus,
  isModelProviderOperationDeadlineError,
  isPostToolProviderContinuationError,
  runTurnWithRetry,
} from "./turn-retry.js";
import { createTransportRetryHud, pausesOf } from "./transport-retry-hud.js"; import { hearInnerWaits } from "../inner-waits.js"; import { createTypedRetryCount } from "./typed-retry-count.js";
// W3-08 — durable turns: vendor-brownout provider failover (live) + resume-from-checkpoint scaffold.
import {
  ALLOW_METERED_FAILOVER_FLAG,
  costsMore, crossesPlanToMeteredFailover,
  decideTurnRecovery,
  failoverChainEntryKey,
  failoverContextWindow,
  formatFailoverReceipt,
  formatFailoverRollbackReceipt,
  isModelFamilyFailure,
  isVendorBrownout,
  meteredFailoverPermission, modelSwitchCommand, paidRouteCardDetail,
  OMEGA_BENCH_FAILOVER_ENV,
  parseProviderFailoverChain,
  pickFailoverChainCandidate,
  pickFailoverProvider,
  usableUnasked,
  remoteFailoverAllowed,
  remoteChatRouteBlockReason, vendorTroubleOf, localOnlyChatEnabled,
} from "../durable-turn.js";
import {
  shouldRunVerifiedRetry,
  verifiedRetryEnabled,
  verifiedRetryInstruction,
  verifiedRetryReceipt,
} from "../verified-retry.js";
import {
  candidateVerifyEnabled,
  candidateVerifyInstruction,
  candidateVerifyReceipt,
  candidateVerifyResearchTurn,
  candidateVerifyResolvedReceipt,
  parseCandidateVerifyResponse,
  selectVerifiedCandidate,
  shouldRunCandidateVerification,
} from "../candidate-verify.js";
import {
  executionResultReconciliationGate,
  executionResultReconciliationInstruction,
  executionResultReconciliationReceipt,
  executionResultReconciliationUnresolvedReceipt,
} from "../execution-result-reconcile.js";
import {
  answerContractAuditGate,
  answerContractAuditInstruction,
  answerContractAuditReceipt,
  answerContractTaskGuidance,
  answerContractTaskShape,
  type AnswerContractTaskShape,
} from "../answer-contract-audit.js";
import {
  SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
  societyCandidateReconciliationInstruction,
  societyCandidateReconciliationVisibleReceipt,
  type SocietyCandidateReconciliationReceipt,
  type SocietyCandidateResolutionReceipt,
} from "../../society/candidate-reconciliation.js";
import {
  SOCIETY_CANDIDATE_RESOLUTION_MARKER,
  candidateResolutionEvidenceReadiness,
  candidateResolutionEvidenceCatalog,
  candidateResolutionBlockers,
  candidateResolutionInstruction,
  candidateResolutionMandatoryAxisCoverage,
  candidateResolutionMatchesPresentedAnswer,
  candidateResolutionVisibleReceipt,
  parseCandidateResolutionOutput,
  validateCandidateResolution,
  candidateResolutionValidatorReasonClasses,
  type CandidateResolutionEvidenceReadiness,
  type CandidateResolutionToolCall,
} from "../candidate-resolution.js";
import {
  CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
  CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES,
  CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES,
  UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME,
  appendHiddenCandidateResolutionMarker,
  createCandidateResolutionSubmissionTools,
  type CandidateResolutionSubmissionSink,
} from "../candidate-resolution-submission-tool.js";
import { formatWorkedSeparator } from "./turn-summary.js"; import { orchestrationScriptInspectPointer, orchestrationScriptRunIdOf } from "../orchestration-script-outcome.js";
import { ChatSentinel, sentinelBudgetExceeded } from "../../chat-sentinel.js";
import {
  renderSentinelCard,
  toChatSentinelRecord,
  toToolCallRecord,
  turnActionSignature,
  turnMadeProgress,
  usageTokenCount,
} from "../stream-records.js";
import { charsForSteps, createFailedTurnRecord, endedTurnRow, failedTurnMessage, nextWithFewerSteps, stepRows, withNext, withTurnSteps, type EndedTurnSteps } from "../turn-checkpoint.js"; import { onlyReadsOf } from "../finished-steps.js"; import { TURN_AT_LIMIT, TURN_LOST, TURN_STOPPED, withoutWorkList, cutText } from "../turn-work-done.js"; import { createUnfinishedTurn, STEPS_NOT_KEPT } from "../unfinished-turn.js"; import { keepsInterruptedTurn, lastTurnRows, turnToGoOn } from "../../chat-steering.js"; import { answerRow, dropAnsweredTurnWork, dropTurnWork, GOES_ON, hasSteps, historyWithTurnWork, roomFor, withoutTurnWork, turnWorkOf } from "../turn-work.js";
import { assertChatSpendCapsUnset } from "../spend-cap-guard.js";
import { CHAT_SUBAGENTS } from "../subagents.js";
import {
  countTurns,
  createForkedSession,
  findChatSessionRecord,
  chatSessionSummaries,
  listChatSessionSummaries,
  peekChatSessions,
  persistPinnedContexts,
  persistTaskTreeReceiptsForOrigin,
  persistTaskTreeReceipts,
  persistTranscriptToRecord,
  persistTuiTurnQueue,
  persistWorkflowReceipt,
  resolveSessionStorePath,
  restorePinnedContexts,
  restoreRealtimeAttachment,
  restoreTaskTreeReceipts,
  restoreWorkflowReceipt,
  restoreTranscript, stepsFolder, withKeptSteps,
  zeroChatUsageAccounting,
  type ChatSessionSummary,
  type ChatUsageAccounting
} from "../session-controls.js";
import { createSessionSearchTool } from "../session-search.js"; import { formatTuiRecallSourcesLine, sessionSearchRecall } from "../session-search-recall-line.js";
import { liveChatSessionRef, parseChatContinueFlag, resolveLiveChatSessionRecordId, switchLiveChatSession } from "../session-switch.js";
import { chatSessionStoreV2Root } from "../session-store-v2.js"; import { maskChatAhead } from "../mask-ahead.js";
import { CHAT_TRACE_SINK_MAX_EVENTS, perTurnTraceSink } from "../turn-trace-sink.js";
import { requestLedgerFromCalls, type ChatLedgerCall } from "../request-ledger.js";
import { formatContextRecoveryNotices, ownStopWords } from "./context-recovery-notice.js";
import {
  formatChatBackgroundMergeReceiptNotice,
  mergedEdits, recordChatBackgroundMergeReceipt,
  type ChatPendingBackgroundMerge
} from "../background-merge-receipt.js";
import {
  appendTaskTreeReceiptsFromToolResults,
  type ChatTaskTreeReceiptOrigin,
  type ChatTaskTreeReceiptRecord
} from "../task-tree-receipts-tool.js";
import {
  elasticMemberToolEventToToolResult,
  elasticMemberToolEventId,
  societyMemberToolEventToToolResult,
  societyMemberToolEventId,
} from "../elastic-member-tool-events.js";
import type { ChatPinnedContext } from "../context-files.js";
import type { ChatCommandIo, ChatConfirmDeclineCause, ChatConfirmRequest, ChatEditDelta, ChatEditReply } from "../types.js";
import type { ChatBackgroundRuntime } from "../background-runtime.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalDenyCause,
  TuiDisplayPreferences,
  TuiEventHandlers,
  TuiModelOption,
  TuiModelSwitchResult,
  TuiMessage,
  TuiOnboardingCompletion,
  TuiShutdownResult,
  TuiStatus,
  TuiTool,
  TuiTranscriptEditResult
} from "./types.js";
import { safeTuiError, safeTuiErrorDetail, safeTuiHandlers, safeTuiText } from "./error-safety.js";
import { applyTuiDisplayPreferences } from "./display-preferences.js";
import { previewToolResult, replacedChangeNotice } from "./tool-output-preview.js";
import {
  persistToolOutputArtifact, saveWaitingToolOutputs,
  outputsNotListed, outputsWithoutCard, restoredToolOutputMessages, toolOutputSessionDirectory as outputsOf,
  openToolOutputFile, type WrittenToolOutput, writeToolOutputFile,
  type StoredToolOutputArtifact,
} from "./tool-output-artifacts.js";
import { approvalFromLocalGate } from "./components/approval-default-tier.js";
// Parts of this file that need nothing of the controller. What was exported here still is.
import {
  type GovernedProcessLifetimeRow, type GovernedProcessGroupOwnership, tuiAgentTerminalContainmentMode, governedProcessObservationAvailable,
  reconcileOwnedGovernedProcessGroups, governedSnapshotObservedController, governedCommandSurvivorEvidence, signalRevalidatedOwnedGovernedProcessGroup,
  GOVERNED_PROCESS_PROVENANCE_ENV, GOVERNED_PROCESS_SIGTERM_GRACE_MS, GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS, GOVERNED_PROCESS_SURVIVOR_OBSERVATION_GROWTH,
  GOVERNED_PROCESS_SURVIVOR_OBSERVATION_MAX_MS, GOVERNED_PROCESS_UNOBSERVABLE_COMPACTION_OBSERVATIONS, DEFAULT_GOVERNED_COMMAND_SHUTDOWN_DEADLINE_MS,
  SANDBOX_SPAWN_OBSERVER, type SandboxSpawn, COMMAND_STOP_GRACE_MS, COMMAND_STOP_EXIT_LIMIT_MS, type SandboxSpawnObserver, STOPPED_COMMAND_LOOKS,
  governedProcessSnapshot, governedProcessSnapshotAsync,
} from "./governed-process-groups.js";
import {
  describeSocietyRoutingMode, societyRouteFromDecision, plainWorkingLabelForRoute, societyLiveProgressLabel, deterministicSynthesisCapacityRequired,
  societyFinalizationToolReserve, candidateResolutionFinalizationToolReserve, candidateResolutionRemediationPlan, strictEvidenceSocietyMaxMembers,
  societyLaneToolAdmissionLimit, DETERMINISTIC_SYNTHESIS_CONTINUATION_INSTRUCTION, DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES,
  candidateResolutionEvidenceToolNames, intersectToolNameAllowlists, dispatchToolNamesForPass, pendingCandidateResolutionReceipt,
} from "./society-turn-plan.js";
import {
  textOf, handoffControlOutput, AUTOMATIC_CONTINUATION_PROGRESS_LABEL, mergeAutomaticContinuationOutput, mergeCandidateResolutionAttemptAccounting,
  candidateResolutionReadinessAuditProjection, computedResultFidelityCorrectionFailure, settledRecoveryHistory, errorSummary, boundedRecoveryMessage,
  buildAutomaticContinuationContext, toolTraceFailureContinuationPrompt, runOutputWithRecoveredToolTrace, providerRecoveryFailureText,
  providerRecoveryFailureRunOutput,
} from "./continued-turn-output.js";
import {
  withoutAutomaticConversationWrites, dispatchMemoryForTurn, isSkippableAcceptedMemoryWriteError, persistAcceptedConversationMemory,
} from "./accepted-turn-memory.js";
import {
  cleanSlashOutput, safeHandoffAgentId, normalizedRuntimeControlText, countFinalAnswerLabels, textContainsReservedRuntimeArgumentKey, previewToolArgs,
  wholeToolCall, browserToolResultDetail, memoryResultContent, type TurnRecalledPlaybook, memoryResultIsUserFact,
} from "./tool-call-preview.js";
export {
  type GovernedProcessLifetimeRow, type GovernedProcessGroupOwnership, type GovernedProcessContainmentMode, type TuiAgentTerminalContainmentMode,
  governedProcessContainmentMode, tuiAgentTerminalContainmentMode, reconcileOwnedGovernedProcessGroups, governedSnapshotObservedController,
  type GovernedCommandSurvivorEvidence, governedCommandSurvivorEvidence, signalRevalidatedOwnedGovernedProcessGroup, lifetimeFromLinuxStat,
} from "./governed-process-groups.js";
export {
  deterministicSynthesisCapacityRequired, societyFinalizationToolReserve, candidateResolutionFinalizationToolReserve,
  type CandidateResolutionRemediationPlanInput, candidateResolutionRemediationPlan, strictEvidenceSocietyMaxMembers, societyLaneToolAdmissionLimit,
  candidateResolutionEvidenceToolNames, dispatchToolNamesForPass,
} from "./society-turn-plan.js";
export {
  AUTOMATIC_CONTINUATION_PROGRESS_LABEL, mergeAutomaticContinuationOutput, mergeCandidateResolutionAttemptAccounting, computedResultFidelityCorrectionFailure,
  summarizeToolTraceResults, buildAutomaticContinuationContext, mergeRecoveredToolResults,
} from "./continued-turn-output.js";
export { persistAcceptedConversationMemory } from "./accepted-turn-memory.js";
export { countFinalAnswerLabels, safeTuiToolCallPreview } from "./tool-call-preview.js";

/** Merge callback-time and settlement-time task-tree results under one stable dispatch identity. */
export function appendTaskTreeReceiptsByResultIdentity(
  target: ChatTaskTreeReceiptRecord[],
  results: readonly ToolResult[],
  turn: number,
  origin?: ChatTaskTreeReceiptOrigin,
): ChatTaskTreeReceiptRecord[] {
  return results.flatMap((result) => appendTaskTreeReceiptsFromToolResults(target, [result], {
    turn,
    runId: origin?.controllerRunId ?? `${result.name}:${result.id}`,
    ...(origin !== undefined ? { origin } : {}),
  }));
}

/** How long a turn waits on best-effort memory recall before asking the model without it. */
const TUI_MEMORY_RECALL_TIMEOUT_MS = 4_000;
export const TUI_TERMINAL_BENCH_RELEASE_GATE_ENV = TERMINAL_BENCH_RELEASE_GATE_ENV;
export const TUI_TERMINAL_BENCH_LLM_TIMEOUT_ENV = TERMINAL_BENCH_LLM_TIMEOUT_ENV;
export const TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV = "TUI_SIM_RELEASE_RUNTIME_LIMITS_WITNESS_PATH" as const;
/** The fixed, value-free rejection of `/forget` when the memory cannot be read (no error text, path or query). */
const FORGET_READ_FAILED_NOTE = "could not read memory; nothing was forgotten";
export const TUI_STRICT_TASK_DETACHED_TOOL_NAMES = Object.freeze([
  "start_background_task",
  "continue_background_task",
  "dispatch_task_tree",
  "run_task_tree",
  "drive_task_tree",
  "continue_task_tree",
  "advance_task_tree",
] as const);
const TUI_STRICT_TASK_DETACHED_TOOL_NAME_SET = new Set<string>(TUI_STRICT_TASK_DETACHED_TOOL_NAMES);
export const TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAMES = Object.freeze([
  "forge_tool",
  "improve_tool",
] as const);
const TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAME_SET = new Set<string>(TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAMES);

export function strictTaskToolCapAllowsAutonomyTool(toolName: string): boolean {
  return !TUI_STRICT_TASK_DETACHED_TOOL_NAME_SET.has(toolName);
}

function strictTaskToolCapRuntimeArgs(args: readonly string[]): readonly string[] {
  return [...args.filter((arg) => arg !== "--forge-tools"), "--no-forge-tools"];
}
const TUI_TERMINAL_BENCH_RELEASE_MODEL = "gpt-5.6-terra" as const;
const TUI_TERMINAL_BENCH_RELEASE_EFFORT = "xhigh" as const;
const CANONICAL_TYPED_UNRESOLVED_ANSWER = "FINAL ANSWER: unresolved" as const;

export interface TuiProviderOperationDeadlinePolicy {
  /** Undefined means the release gate deliberately installs no TUI-side provider deadline wrapper. */
  readonly providerOperationDeadlineMs: number | undefined;
  /** Secret-free runtime receipt field. Only `none` is valid for a release attestation. */
  readonly providerOperationDeadline: "none" | "300000ms";
}

/**
 * Terminal-Bench may disable the TUI's normal provider deadline only under the exact child-process
 * contract installed by the release gate. A partial or malformed contract fails before a provider is built.
 */
export function resolveTuiProviderOperationDeadlinePolicy(
  env: NodeJS.ProcessEnv = process.env
): TuiProviderOperationDeadlinePolicy {
  const policy = resolveTerminalBenchReleasePolicy(env);
  return {
    providerOperationDeadlineMs: policy.providerOperationDeadlineMs,
    providerOperationDeadline: policy.providerOperationDeadline
  };
}

function sameProcessEnvironment(left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * The release harness validates this file independently of its environment. Emit it after the
 * provider, runtime loop, and terminal toolkit are constructed, but before any provider attempt.
 * Post-run observations belong exclusively in the separate runtime-evidence artifact.
 */
function writeTuiTerminalBenchRuntimeLimitsWitness(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly runtimeUnboundedTurns: boolean;
  readonly providerOperationDeadline: "none" | "300000ms";
  readonly terminalToolTimeoutMs: number;
  readonly authRoute: TuiOpenAiAuthRoute;
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly hardIsolationProven: boolean;
}): void {
  const releasePolicy = resolveTerminalBenchReleasePolicy(options.env);
  if (!releasePolicy.releaseGate) return;
  const target = options.env[TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV]?.trim();
  if (target === undefined || target.length === 0 || !path.isAbsolute(target)) {
    throw new Error(`${TUI_TERMINAL_BENCH_RUNTIME_LIMITS_WITNESS_ENV} must be an absolute release-owned path.`);
  }
  if (
    options.runtimeUnboundedTurns !== true ||
    options.providerOperationDeadline !== "none" ||
    options.terminalToolTimeoutMs !== 0 ||
    options.backend !== "openai" ||
    options.provider !== "openai" ||
    options.providerId !== TUI_TERMINAL_BENCH_RELEASE_MODEL ||
    options.model !== TUI_TERMINAL_BENCH_RELEASE_MODEL ||
    options.reasoningEffort !== TUI_TERMINAL_BENCH_RELEASE_EFFORT ||
    options.hardIsolationProven !== true ||
    options.authRoute.authMode !== "oauth" ||
    options.authRoute.oauthAccountBinding === undefined
  ) {
    throw new Error("Terminal-Bench release mode refused to attest a runtime whose active route or limits are not exact.");
  }
  if (existsSync(target)) {
    throw new Error("Terminal-Bench release mode refuses to replace an existing runtime limits witness.");
  }
  const witness = createTuiReleaseRuntimeConfigWitness({
    runtime: {
      releaseGate: true,
      turns: { unbounded: true, maxTurns: null },
      controller: { progressWatchdog: "none", continuationCap: "none" },
      provider: {
        backend: options.backend,
        provider: options.provider,
        providerId: options.providerId,
        model: options.model,
        reasoningEffort: options.reasoningEffort,
        authMode: options.authRoute.authMode,
        oauthAccountBinding: options.authRoute.oauthAccountBinding,
      },
      terminalTools: { defaultTimeoutMs: 0, unbounded: true, hardIsolationProven: true },
    },
  });
  writeFileSync(target, `${canonicalTuiReleaseRuntimeJson(witness)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
}

/**
 * The REAL TUI controller. It builds the actual Omega chat runtime ONCE (startup → tools → app → agent →
 * the full slash composition) and runs on a single persistent session. So:
 *  - turns run through `app.controller.run` → REAL tool execution + the REAL approval gate (routed to the
 *    TUI approval overlay), genuine streaming, conversation history;
 *  - backend `/…` commands dispatch through the REAL `slashRegistry` against the SAME app/memory/history/
 *    operator state — so stateful commands (`/correct`, `/add`, `/model`, …) mutate the LIVE session.
 * No split-brain: one set of state powers both turns and slash commands.
 */

interface DefaultSocietyRouting {
  readonly societyModeOn: boolean;
  readonly societyAutoMode: boolean;
  readonly societyElasticMode: boolean;
}

/**
 * Bench-mode society lane: when a harness-driven session sets OMEGA_BENCH_SOCIETY=1, the
 * launch routing defaults to the society AUTO triple (gate-decided engagement, elastic-capable
 * fork-join; `/route auto` no longer selects it — that is the shipped direct default). Research turns then fan out to parallel
 * members and merge their answers instead of always running solo. Explicit operator controls
 * (`--society-auto`, `--no-society-auto`, OMEGA_SOCIETY_AUTO) still win over this default.
 */
export const OMEGA_BENCH_SOCIETY_ENV = "OMEGA_BENCH_SOCIETY" as const;

function resolveDefaultSocietyRouting(args: readonly string[], env: NodeJS.ProcessEnv): DefaultSocietyRouting {
  if (args.includes("--society-auto")) {
    return { societyModeOn: false, societyAutoMode: true, societyElasticMode: false };
  }
  if (args.includes("--no-society-auto")) {
    return { societyModeOn: false, societyAutoMode: false, societyElasticMode: false };
  }
  const raw = env.OMEGA_SOCIETY_AUTO;
  if (raw === "1" || raw === "true" || raw === "yes") {
    return { societyModeOn: false, societyAutoMode: true, societyElasticMode: false };
  }
  if (raw === "0" || raw === "false" || raw === "no") {
    return { societyModeOn: false, societyAutoMode: false, societyElasticMode: false };
  }
  const benchSociety = env[OMEGA_BENCH_SOCIETY_ENV];
  if (benchSociety === "1" || benchSociety === "true" || benchSociety === "yes") {
    // The bench auto-route triple (society auto + elastic): the engagement gate stays the fan-out
    // authority, and engaged turns route elastic. It is a harness opt-in, NOT what `/workflow auto`
    // selects — that route is the shipped default below (no society lane).
    return { societyModeOn: false, societyAutoMode: true, societyElasticMode: true };
  }
  // DEFAULT = direct assistant (2026-07-05, owner steer): a simple request must get a simple answer, not
  // fork a multi-agent society. Auto-routing to the elastic society is now OPT-IN — enable it with
  // `--society-auto`, `OMEGA_SOCIETY_AUTO=1`, or the `/society` · `/workflow` commands in-session.
  return { societyModeOn: false, societyAutoMode: false, societyElasticMode: false };
}

export function shouldUseTuiRetryWindow(input: {
  readonly error: unknown;
  readonly retryWindowMs: number;
  readonly failoverProviderPresent: boolean;
  readonly attemptLeftNoTrace: boolean;
}): boolean {
  return input.retryWindowMs > 0
    && !input.failoverProviderPresent
    && input.attemptLeftNoTrace
    && isTransientChatErrorForRetryWindow(input.error);
}

export interface LiveControllerOptions {
  readonly io: ChatCommandIo;
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  /** Optional observability for a single local controller instance. Never rendered by the TUI. */
  readonly onLifecycleEvent?: (event: LiveControllerLifecycleEvent) => void;
  /** Receives each sealed pre-dispatch composition attestation from the normal local controller path. */
  readonly onExecutionCompositionAttestation?: (
    attestation: OmegaExecutionCompositionAttestation
  ) => void;
  /** Deterministic test seam; production always performs the Docker/image security preflight. */
  readonly hardIsolationPreflight?: HardIsolationPreflight;
  /**
   * `full` forces the full completion audit on every coding turn (completion-audit-posture.ts): for
   * a surface nobody watches, where a one-pass skeptic's caveat line would reach no one — the
   * gateway's DM runner keeps only the streamed answer text.
   */
  readonly completionAudit?: ChatCompletionAudit;
  /** Nobody can answer an approval card (the gateway's DM runner): a team-written tool's tests, which would ask, are refused instead. */
  readonly headless?: boolean;
  /** Opt-in automatic per-turn model selection mode. */
  readonly autoModel?: boolean;
  /** Overall startup deadline; production callers can also set OMEGA_TUI_STARTUP_TIMEOUT_MS. */
  readonly startupTimeoutMs?: number;
  /** How long startup waits for slow MCP servers before the chat opens without them (default {@link TUI_MCP_STARTUP_WAIT_MS}). */
  readonly mcpStartupWaitMs?: number;
  /** A person reads this chat: every answer of the offline echo they chose is followed by a line that says it is a demo. */
  readonly labelsDemo?: boolean; /** A person reads this chat: it shows when a renewed sign-in could not be saved. Else stderr gets that line. */ readonly showsUnsavedSignIn?: boolean;
  /** The saved provider this chat runs on because nothing named one; its first line says which (`unnamed-model.ts`). */
  readonly storedChoice?: StoredChatChoice; /** Said once, at the very first start (bring-over-line.ts). */ readonly bringOver?: string; /** Who pays, when `--model` names another maker over a saved sign-in: `args` hold the settings already. */ readonly payerLine?: string; /** The saved provider that a typed `--model` may have left. */ readonly leftProvider?: string | undefined; /** The command line as the person typed it: `args` have the provider of new chats in them, which is not the one of a chat that is opened again. */ readonly typedArgs?: readonly string[];
}

/**
 * The canonical local-TUI dispatch surface. `tui-surface-binding.ts`'s `TUI_SURFACE_DESCRIPTOR`
 * carries the same three strings for the binding; `tui-surface-binding.test.ts` pins them equal so
 * the two cannot drift into two surfaces.
 */
export const LOCAL_TUI_EXECUTION_COMPOSITION_SURFACE = Object.freeze({
  surfaceName: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "local-controller/v1"
} as const);

export const LOCAL_TUI_DIRECT_RUNTIME_EXECUTION_COMPOSITION_SURFACE = Object.freeze({
  surfaceName: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "direct-runtime/v1"
} as const);

export interface LiveControllerLifecycleEvent {
  readonly atMs: number;
  readonly stage: string;
  readonly detail?: string;
}

function redactedOAuthAccountBinding(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return `sha256:${createHash("sha256").update(value.trim()).digest("hex")}`;
}

async function resolveBoundOpenAiAuthRoute(options: {
  readonly provider: string;
  readonly source: TuiParityProviderSource;
  readonly env: NodeJS.ProcessEnv; readonly keyHome?: string;
}): Promise<TuiOpenAiAuthRoute> {
  if (options.provider !== "openai" || options.source !== "connect") {
    return { authMode: "unknown" };
  }
  try {
    const config = await new OmegaConnectStore(options.keyHome !== undefined ? { dir: options.keyHome } : { env: options.env }).load();
    const credential = config.credentials.openai;
    if (credential?.authMode === "oauth") {
      const oauthAccountBinding = redactedOAuthAccountBinding(credential.meta?.chatgptAccountId);
      return oauthAccountBinding === undefined
        ? { authMode: "oauth" }
        : { authMode: "oauth", oauthAccountBinding };
    }
    return credential?.authMode === "apiKey" ? { authMode: "apiKey" } : { authMode: "unknown" };
  } catch {
    // Do not emit an attestation or default to apiKey when the auth route cannot be established.
    return { authMode: "unknown" };
  }
}

function assertTuiTerminalBenchReleaseRequest(
  args: readonly string[],
  injectedProvider: ModelProvider | undefined,
): void {
  if (injectedProvider !== undefined) {
    throw new Error("Terminal-Bench release mode prohibits injected providers; the OpenAI OAuth route must be resolved from the audited Connect store.");
  }
  if (!hasExactlyOneFlagValue(args, "--backend", "openai")) {
    throw new Error("Terminal-Bench release mode requires the explicit OpenAI backend.");
  }
  if (!hasExactlyOneFlagValue(args, "--model", TUI_TERMINAL_BENCH_RELEASE_MODEL)) {
    throw new Error(`Terminal-Bench release mode requires explicit --model ${TUI_TERMINAL_BENCH_RELEASE_MODEL}.`);
  }
  const identityChangingFlags = ["--lean", "--forge-tools", "--preaction-deny", "--max-retries", "--retry-window"];
  if (identityChangingFlags.some((flag) => args.includes(flag))) {
    throw new Error("Terminal-Bench release mode prohibits flags that change the canonical alpha runtime identity.");
  }
}

function hasExactlyOneFlagValue(args: readonly string[], flag: string, expected: string): boolean {
  const indices = args.reduce<number[]>((values, value, index) => {
    if (value === flag) values.push(index);
    return values;
  }, []);
  return indices.length === 1 && args[indices[0]! + 1] === expected;
}

function assertTuiTerminalBenchReleaseRoute(options: {
  readonly backend: string;
  readonly provider: string;
  readonly providerId: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly authRoute: TuiOpenAiAuthRoute;
  readonly hardIsolationProven?: boolean;
}): void {
  if (
    options.backend !== "openai" ||
    options.provider !== "openai" ||
    options.providerId !== TUI_TERMINAL_BENCH_RELEASE_MODEL ||
    options.model !== TUI_TERMINAL_BENCH_RELEASE_MODEL ||
    (options.reasoningEffort !== undefined && options.reasoningEffort !== TUI_TERMINAL_BENCH_RELEASE_EFFORT) ||
    (options.hardIsolationProven !== undefined && options.hardIsolationProven !== true) ||
    options.authRoute.authMode !== "oauth" ||
    options.authRoute.oauthAccountBinding === undefined
  ) {
    throw new Error(
      `Terminal-Bench release mode requires active OpenAI OAuth ${TUI_TERMINAL_BENCH_RELEASE_MODEL}/${TUI_TERMINAL_BENCH_RELEASE_EFFORT} with proven Docker isolation.`
    );
  }
}

export { formatSlashCommandFailure } from "./slash-failure-copy.js";

/**
 * Protected lifecycle observers need enough detail to diagnose a failed turn without receiving
 * raw provider errors. Reuse the terminal redactor and cap the result so credentials, account
 * paths, and oversized response bodies cannot cross the diagnostic boundary.
 */
export function safeTuiLifecycleErrorDetail(error: unknown): string {
  return safeTuiErrorDetail(error, 512, "masked");
}

/** How many redacted session failures `/debug` can replay. Bounded so a failing loop cannot grow memory. */
export const TUI_RECENT_FAILURE_LIMIT = 20;

/** One already-redacted controller failure, retained for this session only. */
export interface TuiRecentFailure {
  readonly atMs: number;
  /** The lifecycle stage that failed, e.g. `turn.error` or `startup.error`. */
  readonly stage: string;
  /** Redacted `name: message` cause. Never a raw provider body. */
  readonly detail: string;
}

/**
 * X-7 — the short startup-failure card: the cause, then the runnable fixes, and nothing else.
 *
 * Kept module-level and pure so it renders identically wherever a dead session has to explain itself:
 * once when startup fails, again on every message the operator sends afterwards. Repetition is the
 * point — the operator who types a second message is the operator who did not see the first card.
 */
function formatStartupFailureCard(failure: StartupFailureCard): string {
  return [
    `✗ ${failure.summary}`,
    ...failure.fixes.map((fix) => `   ${fix}`),
    ...(failure.code !== undefined ? [`   [${failure.code}]`] : []),
  ].join("\n");
}

/** Stable support code of a REFUSED startup (backend/model/credential); same code the long copy used. */
const TUI_STARTUP_REFUSED_CODE = "TUI-STARTUP-001";
/** A start that is not ready after this time says what it waits for. */
const LONG_START_MS = 4_500;
const FIRST_START_STAGE = "resolving the provider and session configuration", MCP_START_STAGE = "loading chat tools and MCP servers";
/** The same for a person, by the step of the start. */
const START_WAITS_FOR: Readonly<Record<string, string>> = {
  [FIRST_START_STAGE]: "the service of your model",
  "resolving the OpenAI auth route": "your OpenAI sign-in",
  "resolving the active provider auth route": "your OpenAI sign-in",
  "loading learned skills": "your skills",
  [MCP_START_STAGE]: "your tools and MCP servers",
  "opening the chat session": "the saved chat",
  "starting background task support": "the work in the background",
};
/** Stable support code for a startup that exceeded its overall deadline. */
const TUI_STARTUP_TIMEOUT_CODE = "TUI-STARTUP-003";
/** A startup must either reach the ready frame or explain why it did not. */
export const TUI_STARTUP_TIMEOUT_MS = 30_000;
/** The chat opens after this long without the MCP servers that have not answered; they join it when they do. */
export const TUI_MCP_STARTUP_WAIT_MS = 5_000;

function resolveTuiStartupTimeoutMs(
  env: NodeJS.ProcessEnv,
  override: number | undefined,
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.trunc(override);
  }
  const configured = Number(env.OMEGA_TUI_STARTUP_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured)
    : TUI_STARTUP_TIMEOUT_MS;
}

function formatTuiStartupTimeout(ms: number): string {
  return ms >= 1_000 ? `${Math.ceil(ms / 1_000)}s` : `${ms}ms`;
}

/** The latched startup failure: one line of cause, the next action, and the stable support code. */
interface StartupFailureCard {
  readonly summary: string;
  readonly fixes: readonly string[];
  readonly code?: string; /** The model that was asked for is what stands in the way: it is not asked for again. */ readonly needsOtherModel?: true;
}

/** X-8 — how many restored messages a resumed start paints before it starts naming the rest instead. */
const RESUMED_TRANSCRIPT_PAINT_LIMIT = 20;

export function createLiveTuiController(options: LiveControllerOptions): ChatTuiController {
  // GATE-CMP-018 — backstop for the surfaces that build a controller WITHOUT passing through
  // `chatCommand`'s launch validation: the gateway's `createChatTurnRunner` (gateway/chat-turn.ts)
  // hands this function the gateway command's own argv, and embedding callers construct it
  // directly. Those paths would otherwise keep the exact defect just closed on `omega chat` — a
  // hard ceiling accepted and never read. Fail closed here rather than run uncapped.
  assertChatSpendCapsUnset(options.args); letYesCoverWhatCameLater(options.headless === true);
  // Every `*.error` lifecycle stage is retained here, in memory, for THIS session. `onLifecycleEvent`
  // is an optional embedding hook (a PTY simulation or the release gate supplies one), so a normal
  // launch used to keep no record at all: a failed turn left only a stable code on screen and nothing
  // an operator could inspect afterwards. This ring is the always-on record `/debug` reads. Details
  // are already redacted by `safeTuiLifecycleErrorDetail`, and the ring never leaves the process.
  const recentFailures: TuiRecentFailure[] = [];
  let lastProviderUsageStatus: ProviderUsageStatus | undefined;
  // Keep turn timing controller-owned. Tests and embedding surfaces can subscribe without relying on
  // process-global logging, and an observer must never affect the live session.
  const emitLifecycle = (stage: string, detail?: string): void => {
    if (stage.endsWith(".error")) {
      recentFailures.push({ atMs: Date.now(), stage, detail: detail ?? "no cause reported" });
      if (recentFailures.length > TUI_RECENT_FAILURE_LIMIT) recentFailures.shift();
    }
    try {
      options.onLifecycleEvent?.({ atMs: Date.now(), stage, ...(detail !== undefined ? { detail } : {}) });
    } catch { /* observability is best-effort */ }
  };
  // Release authority is host-owned. An embedding caller may configure a normal TUI through
  // `io.env`, but it cannot remove deadlines or substitute transport/isolation dependencies.
  const providerDeadlinePolicy = resolveTuiProviderOperationDeadlinePolicy(process.env);
  // The exact release gate removes deadlines only for benchmark execution. It must also refuse
  // host-local agent command admission: process-group provenance is cleanup observation, not an
  // OS-enforced descendant boundary.
  const releaseRequiresHardIsolatedAgentCommands = providerDeadlinePolicy.providerOperationDeadline === "none";
  if (releaseRequiresHardIsolatedAgentCommands) {
    if (
      (options.io.env !== undefined && !sameProcessEnvironment(options.io.env, process.env)) ||
      options.io.provider !== undefined ||
      options.io.fetch !== undefined ||
      options.hardIsolationPreflight !== undefined
    ) {
      throw new Error("Terminal-Bench release TUI rejects caller-injected environment, provider, transport, or isolation authority.");
    }
  }
  const releaseAttempt = releaseRequiresHardIsolatedAgentCommands
    ? createAlphaParityReleaseAttempt("terminal-bench-v2")
    : undefined;
  let hardIsolatedAgentCommands = false;
  let handlers: TuiEventHandlers | undefined; let pageLook = ""; const unseenPages = new Set<string>();
  let activeManagedAllowedProviders: readonly string[] | undefined;
  // The working-row label this controller last painted (the reducer keeps a label until a frame
  // replaces it), so a transport backoff's line can be taken back down to it.
  let lastHudLabel: string | undefined;
  let ready = false;
  let model = "echo"; let requestedModel: ChatRequestedModel | undefined, modelChosenHere = false; // the name typed for `model`; whether /model has chosen one since the start
  let activeProviderId = "echo";
  let activeBackend = "echo";
  // The launch-requested backend name (`--backend codex` stays "codex" even though the catalog
  // resolves it to the openai vendor). The benchmark runtime route witness attests THIS name —
  // the campaign declares the requested route; the resolved provider identity rides along in the
  // witness's provider/providerId/providerSource/authMode fields. Falls back to the resolved
  // `activeBackend` when no backend was explicitly named (keyless fallback, injected provider).
  let routeWitnessBackend = "echo";
  let activeProvider = "echo"; const outputLimit = createChatOutputLimit(options.args, options.io.env ?? process.env); const outputLimitInUse = () => ({ provider: liveProvider, vendor: overlaySessionVendor(activeProvider, activeBackend), model });
  let activeCredentialVendor = "echo"; let activeModelRoute: ChatModelRoute | undefined; // what `--model <provider>/<model>` named, while that route is in use
  let activeProviderSource: TuiParityProviderSource = "other";
  let activeOpenAiAuthRoute: TuiOpenAiAuthRoute = { authMode: "unknown" };
  const sessionUsesInjectedProvider = options.io.provider !== undefined;
  let activeCredentialSnapshot: LiveCredentialSnapshot | undefined;
  let activeCredentialInvalidatedReason: string | undefined;
  // True only for the IMPLICIT keyless echo fallback (nothing requested a backend) — the HUD's
  // "offline echo — /login" case. An explicit `--backend echo` run keeps this false ("echo" shows as-is).
  // Set at start(); any successful provider rebind (login/model switch/onboarding) clears it.
  let keylessFallback = false;
  // Tasks typed while no model was connected (`keylessFallback === true`): held unsent (never routed to Echo)
  // and sent once `/login`, `/getstarted`, or `/model` connects a real provider.
  const heldKeylessTasks: string[] = [];
  // The question after a sign-in, key or plan ended, and the message the provider refused. Only where a person can answer.
  /** The provider that this chat asks. A route with an endpoint in it (`openai/api/<model>`) leaves the name at "echo". */
  const vendorInUse = (): string => activeProvider === "echo" && !isLocalServerVendor(activeCredentialVendor) ? activeCredentialVendor : activeProvider;
  /** Who may take over from whom by itself in this chat ("whenever this happens in this chat"): a yes counts for these two and this chat only. */
  const agreedOthers = new Set<string>();
  const agreement = (to: string, from = vendorInUse(), server = staysHere()?.server ?? ""): string => JSON.stringify([currentSessionId(), from, server, to]);
  /**
   * Set while no other provider may take the message unasked: on the person's own server (`server`: its name), and where a
   * person can say who reads the message and who is paid. Not when a setting, `--model auto` or a plan's own question decides that.
   */
  const staysHere = (): { readonly server?: string } | undefined => {
    const env = options.io.env ?? process.env;
    if (sessionUsesInjectedProvider || remoteFailoverAllowed(env)) return undefined;
    const server = ownServerName(vendorInUse(), liveInnerProvider, env);
    if (server !== undefined) return { server };
    const isAsked = canAskAccess() && !autoModelMode && benchFailoverChain.length === 0 && !(isLocalServerVendor(vendorInUse()) && localOnlyChatEnabled(env)) && routeBilling(liveProvider?.route) !== "plan";
    return isAsked ? {} : undefined;
  };
  /** Not the turn of a goal, a schedule or a workflow: nobody has to be at the chat then, so it waits for its own provider. */
  const isPersonsTurn = (): boolean => activeTurnOrigin === "operator" && activeTurnInput !== undefined && goalLoop.workflowRouteTextFor(activeTurnInput) === undefined;
  /** The providers that the question offers when this one does not answer. */
  const goesOnWith = (): readonly string[] =>
    accessChoices({ vendor: vendorInUse(), why: "no answer", sentence: "", short: "" }, providerCredential(liveInnerProvider), modelOptions(), options.io.env ?? process.env).flatMap((choice) => choice.kind === "go-on" ? [choice.vendor] : []);
  const canAskAccess = (): boolean => handlers?.onAccessQuestion !== undefined && options.headless !== true && !sessionUsesInjectedProvider;
  let accessQuestion: { readonly refused: string | undefined; readonly forNow: boolean } | undefined;
  /** A provider that only stands in while another one does not answer: the next chat does not start on it. */
  let standIn: string | undefined;
  /** The message for which the person waits: no other provider is offered until this one was asked for the whole time. */
  let patientPrompt: string | undefined;
  const defaultModelWayOut = createDefaultModelWayOut();
  /** The question after this provider refused its default model. With `--model auto` Omega chooses the next one. */
  const refusedDefaultOf = async (error: unknown, asked = askedModel(liveInnerProvider, { model, provider: activeProvider }, options.io.env ?? process.env)): Promise<RefusedDefault | undefined> =>
    canAskAccess() && !autoModelMode ? await defaultModelWayOut.refused(error, liveInnerProvider, asked) : undefined;
  const askAccess = ({ vendor, ...asked }: EndedAccess | RefusedDefault, refused?: string): void => {
    accessQuestion = { refused, forNow: "why" in asked && asked.why === "no answer" };
    const ways = "choices" in asked ? asked.choices : accessChoices({ vendor, ...asked }, providerCredential(liveInnerProvider), modelOptions(), options.io.env ?? process.env);
    const again = patientPrompt === refused ? {} : { byItself: true as const };
    // With `--max-retries 0` no request is left with which another one could take over by itself.
    const isOpen = (choice: AccessChoice): boolean => (choice.kind !== "again" || refused !== undefined) && !(choice.kind === "go-on" && choice.always === true && providerRetryMaxRetries === 0);
    const choices = ways.filter(isOpen).map((choice) => (choice.kind === "again" ? { ...choice, ...again } : choice)); // a message that was begun is not sent again
    handlers?.onAccessQuestion?.({ vendor, choices, waits: (refused === undefined ? 0 : 1) + ownWaiting().length });
  };
  /** What the person typed while the refused message was under way. Not a command, nor what a schedule or a goal put there. */
  const ownWaiting = () => turnQueue.waiting().filter(({ id, input }) => turnQueue.commandOf(id) === undefined && !scheduledTurnInputs.has(input.trim()) && goalLoop.workflowRouteTextFor(input) === undefined);
  /** The credential that connect.json has noted as ended, until it answers. */
  let endedCredential: ProviderCredential | undefined;
  let newerTakenFor: string | undefined; // the message that is sent again with a newer sign-in or key, until an answer comes
  const noteAccessEnded = (sent: ProviderCredential | undefined, mark: EndedMark | undefined): void => {
    if (mark === undefined || sent?.markEnded === undefined) return;
    endedCredential = sent;
    void sent.markEnded(mark).catch(() => false);
  };
  /** The chat has another connection: the refused message goes there, once, in the place of the refused try. */
  const goOnAfterAccessEnded = (refused: string | undefined): void => {
    accessQuestion = undefined;
    handlers?.onAccessQuestion?.(undefined);
    setImmediate(async () => {
      if (refused !== undefined) await runSlashCaptured(SEND_AGAIN).catch(() => undefined);
      if (stopped) return;
      const waiting = heldKeylessTasks.splice(0), first = refused ?? waiting.shift();
      if (first === undefined) { runQueuedNow(); return; }
      if (refused !== undefined) { replacingTurnPrompt = sentAgainPrompt = refused; sentByCommand = undefined; }
      controller.submit(first);
      for (const text of waiting) turnQueue.add(text, text, { echoOnDrain: false });
    });
  };
  const sendHeldKeylessTasks = (wasKeyless: boolean): void => {
    // The chat has changed over: for now, or because the person chose the provider.
    standIn = accessQuestion?.forNow === true ? activeProvider : undefined;
    if (accessQuestion !== undefined) { goOnAfterAccessEnded(accessQuestion.refused); return; }
    if (!wasKeyless || heldKeylessTasks.length === 0) return;
    // After the caller's own status frame: the first held message runs now, the others follow in the turn queue.
    setImmediate(() => {
      if (stopped || keylessFallback) return;
      const rest = heldKeylessTasks.splice(1);
      if (controller.resumeInterrupted?.() !== true) return;
      for (const text of rest) turnQueue.add(text, text, { echoOnDrain: false });
    });
  };
  // Every completed live provider binding change advances this revision. Automatic failover uses
  // it as an ownership token so an older turn can never roll back a newer manual/onboarding route.
  let providerBindingRevision = 0; let rebindBeforeReady: { readonly rebind: TuiResolvedProviderRebind; readonly authRoute: TuiOpenAiAuthRoute } | undefined; // a provider chosen while the session was still starting: bound again once it is up
  // Benchmark route-witness state (witness v2): the ordered history of routes that served a
  // dispatch, plus the failover-attested route keys. The witness writer consumes one attestation
  // per appended history entry; any other route change at the dispatch boundary still throws.
  const routeWitnessState = createTuiRuntimeRouteWitnessState();
  // The failover path calls this right after binding (or re-binding on rollback) a new live
  // route, BEFORE the retried pass dispatches on it — the witness then records that route as an
  // attested failover entry instead of failing the turn as a post-dispatch route change.
  const attestCurrentRouteForFailoverWitness = (): void => {
    routeWitnessState.attestedFailoverRoutes.add(tuiRuntimeRouteWitnessRouteKey({
      backend: routeWitnessBackend,
      provider: activeProvider,
      providerId: activeProviderId,
      model,
      reasoningEffort: effortFn(),
      providerSource: activeProviderSource,
      authMode: activeOpenAiAuthRoute.authMode,
      ...(activeOpenAiAuthRoute.oauthAccountBinding === undefined
        ? {}
        : { oauthAccountBinding: activeOpenAiAuthRoute.oauthAccountBinding }),
    }));
  };
  let agent: OmegaAgent | undefined;
  let confirmMeteredFailover: ChatCommandIo["confirm"] | undefined; let askAboutFarFiles: ((files: FarFiles, refs: readonly AttachmentRef[], signal: AbortSignal) => ReturnType<FarFiles["ask"]>) | undefined;
  // MCP.4 hot-reconnect — assigned inside init() where the live `tools`/app/agent are in scope. Re-bridges a
  // configured-but-not-yet-loaded MCP server's tools INTO the running session (no restart) and re-registers the agent.
  let attachConnectingMcpServers: () => void = () => {};
  let applyMcpReconnect: ((target: string | undefined) => Promise<{ readonly ok: boolean; readonly note: string; readonly added?: number }>) | undefined;
  let applyMcpReauth: ((target: string) => Promise<{ readonly ok: boolean; readonly note: string }>) | undefined;
  // W1-08 — `/mcp enable|disable <name>` live toggle, assigned beside applyMcpReconnect (same live scope):
  // flips `enabled` in the kept config, then disable UNLOADS the server's tools from this session
  // (live array + tool_search index + agent spec) while enable re-loads through the hot reconnect.
  let applyMcpSetEnabled: ((serverName: string, enabled: boolean) => Promise<{ readonly ok: boolean; readonly note: string }>) | undefined;
  let applyMcpTrust: ((serverName: string) => Promise<{ readonly ok: boolean; readonly note: string }>) | undefined;
  const outcomes = emptyTurnOutcomes();
  let stallRetries = 0;
  let turn = 0;
  let lastAssistantMessage = "";
  let lastRunOutput: RunOutput | undefined;
  let lastTraceSink: InMemoryTraceSink | undefined;
  let liveSessionCost: ChatSessionCost | undefined;
  let liveRuntimeTrace: InMemoryTraceSink | undefined; let onlyReads: (tool: string) => boolean = () => false; const warnLifecycleHookConfig = createFolderWarner({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }, (text) => { handlers?.onMessage({ id: `hooks-config-${createIdentifierSuffix()}`, role: "system", text }); }); // skipped .omega/hooks.json entries, once per error set
  let realtimeAttachment: ReturnType<typeof restoreRealtimeAttachment>;
  let runTurn: ((
    input: RunInput,
    signal: AbortSignal,
    ownerId: number,
    receiptTurn: number,
    recoveryReadOnly?: boolean,
    receiptOrigin?: ChatTaskTreeReceiptOrigin,
    allowedToolNames?: ReadonlySet<string>,
    initialToolChoice?: ModelToolChoice,
    toolCallBudgetOverride?: RuntimeToolCallBudget,
    suppressAutomaticConversationWrites?: boolean,
    initialReasoningEffort?: string,
  ) => Promise<RunOutput | void>) | undefined;
  let bindExecutedVerifierEligibilityGoal = <T extends RunInput>(input: T, _originalTask: string): T => input;
  let finalizeReleaseRuntimeWitness: (() => void) | undefined;
  // W1-02 — auto-retry state for the direct turn path: the same `--max-retries` budget line mode
  // honors (rebound from cfgArgs in start()), plus a per-turn tool-call counter — a retry re-runs
  // the WHOLE turn, so it is only safe while the failed attempt left no trace (no streamed text, no started tools).
  let turnMaxRetries: number = DEFAULT_CHAT_MAX_RETRIES;
  let turnRetryWindowMs = resolveRetryWindowMs(options.args, options.io.env ?? process.env);
  let turnToolCalls = 0; let turnScriptRunId: string | undefined;
  let implementationProgressGuard = createImplementationProgressGuard("");
  // Bound when the runtime is assembled (start): `proportional` for an interactive assembly,
  // `full` for a benchmark one or under OMEGA_CHAT_COMPLETION_AUDIT=always. `full` until then.
  let completionAudit: ChatCompletionAudit = "full";
  // Normal turns get one bounded goal-oriented continuation when the candidate explicitly leaves
  // requested work open. The setting is read from the effective chat config at startup.
  let normalTurnContinuationOn = true;
  // Read at startup for answer-checks.ts: the chat config's `answerChecks`, and whether this chat is a benchmark.
  let configuredAnswerChecks: boolean | undefined;
  let benchmarkChat = false;
  // The RunInput objects the CURRENT submitted turn handed the runtime (runTurn). The skeptic's turn
  // review (the turn's reproducer, red→green and diff) answers only for these: a delegated member or
  // elastic lane shares the turn's abort signal, never its RunInput. Replaced with the guard at each
  // submission, so a stale turn's runs never match.
  let foregroundTurnRunInputs = new WeakSet<RunInput>();
  // Whether the skeptic's turn review for the CURRENT turn carried a real workspace diff. False when
  // git could not produce one (no work tree, a failed or timed-out diff): then red→green must not
  // waive the fresh-context critic, because the skeptic judged from transcript excerpts alone.
  let turnDiffReviewed = false;
  // An answer that the second model refused stays on the screen while the agent works on (refused-answer.ts).
  const firstPieces = createFirstPieces(); const refusedAnswers = createRefusedAnswers(({ answer, flaw }) => {
    handlers?.onMessage({ id: `refused-answer-${createIdentifierSuffix()}`, role: "assistant", text: answer });
    handlers?.onMessage({ id: `refused-answer-why-${createIdentifierSuffix()}`, role: "system", text: refusedAnswerLine(flaw) });
  });
  // What became of the critic this turn owed for a change the second model did not judge; undefined: none was owed.
  let turnRepairsCode = false; let typedInTurn: PendingSteer[] = []; // what the person typed into the current turn, as it was delivered
  // The commit HEAD named when the current turn was submitted (tui/workspace-diff.ts), read once per
  // submission and awaited before the turn's first run, so the skeptic's diff is anchored to where
  // the turn began even if the agent commits, amends or resets during it.
  let turnBaseRevision: Promise<string | undefined> = Promise.resolve(undefined), turnBeganAt = 0;
  let browserCompletionGuard = createBrowserCompletionGuard("");
  let browserGroundingLedger = createBrowserGroundingLedger();
  let evidenceLedger = createEvidenceLedger();
  const controllerEnv = options.io.env ?? process.env;
  const strictTaskToolCap = String(controllerEnv.TUI_SIM_STRICT_TASK_TOOL_CAP ?? "").trim() === "1";
  // OMEGA_BENCH_FAILOVER — the operator's ordered provider:model failover chain. Parsed STRICTLY
  // at startup: a malformed chain fails fast here instead of silently degrading mid-turn.
  const benchFailoverChainParse = parseProviderFailoverChain(controllerEnv[OMEGA_BENCH_FAILOVER_ENV]);
  if (!benchFailoverChainParse.ok) {
    throw new Error(benchFailoverChainParse.reason);
  }
  const benchFailoverChain = benchFailoverChainParse.entries;
  const allowMeteredFailover = hasFlag(options.args, ALLOW_METERED_FAILOVER_FLAG);
  // Where nobody looks at the running rows (a gateway, the strict benchmark cap) a message keeps its 32 calls.
  const toolRepetitionGuard = controllerEnv.OMEGA_TOOL_REPETITION_GUARD || (options.headless === true || strictTaskToolCap ? "enforce" : undefined);
  const toolRepetitionGuardMode = resolveToolRepetitionGuardMode(toolRepetitionGuard);
  const maxToolCallsPerTurn = resolveMaxToolCallsPerTurn(
    toolRepetitionGuard,
    controllerEnv.OMEGA_MAX_TOOL_CALLS_PER_TURN,
  );
  // Complexity signals alone never escalate a turn to the governed task tree unless the operator
  // opted in; explicit orchestration asks and `/workflow organism` still do.
  const organismSignalAutoRoute = organismSignalAutoRouteEnabled(controllerEnv);
  const strictTaskToolCapWitnessPath = strictTaskToolCapWitnessTarget({
    enabled: strictTaskToolCap,
    env: controllerEnv,
    workspaceRoot: options.workspaceRoot,
  });
  // One ledger owns root calls plus every member/background runtime spawned by the turn. It is
  // replaced only at user-turn admission. Without a number that somebody set it only counts.
  let activeTurnToolCallBudget: TurnToolCallBudget | undefined;
  let turnToolBudgetStartAdmitted = 0;
  // `/mode full-access --task` (an operator keypress, never a model or tool request) lifts approvals
  // for the current or next task only, so a long computer-use run does not stall on per-action cards.
  // The original session mode is restored at every terminal boundary (success, failure, interrupt,
  // and stop). Managed settings and directory trust are checked at the moment of elevation.
  let taskPermissionModeScope: TaskPermissionModeScope | undefined;
  let managedModeSettings: Parameters<typeof checkManagedModePolicy>[0] | undefined; let confinementNotice: string | undefined;
  const beginOperatorTaskPermissionMode = (): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    const current = permissionModeFn();
    if (current === "plan") return { ok: false, reason: "plan mode stays read-only — leave it with /mode default first, then /mode full-access --task." };
    if (taskPermissionModeScope !== undefined || current === "full-access") return { ok: false, reason: `Omega ${levelWords(current)} already.` };
    if (managedModeSettings === undefined || !ready) return { ok: false, reason: "the session is still starting — try again in a moment." };
    const policy = checkManagedModePolicy(managedModeSettings, "full-access");
    if (!policy.allowed) return { ok: false, reason: policy.reason };
    if (!directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })) {
      return { ok: false, reason: "this directory is not trusted, so approvals stay on — trust it with /trust first." };
    }
    const scope = beginTaskPermissionMode(current);
    if (scope === undefined) return { ok: false, reason: `Omega ${levelWords(current)} already.` };
    taskPermissionModeScope = scope;
    setPermissionModeImpl(scope.mode);
    handlers?.onStatus({ mode: scope.mode, temporaryPermissionMode: { mode: scope.mode, restoreTo: scope.restoreTo } });
    handlers?.onMessage({ id: `task-permission-start-${createIdentifierSuffix()}`, role: "system", text: `For this task only: ${levelChanged(scope.mode)} After it: ${levelWords(scope.restoreTo)}.` });
    return { ok: true };
  };
  /** An explicit /mode change ends a task-only scope without restoring over the operator's choice. */
  const dropTaskPermissionScope = (): void => {
    if (taskPermissionModeScope === undefined) return;
    taskPermissionModeScope = undefined;
    handlers?.onStatus({ temporaryPermissionMode: undefined });
  };
  const restoreTaskPermissionMode = (): void => {
    const restoreTo = endTaskPermissionMode(taskPermissionModeScope);
    if (restoreTo !== undefined) {
      taskPermissionModeScope = undefined;
      setPermissionModeImpl(restoreTo);
      handlers?.onStatus({ mode: restoreTo, temporaryPermissionMode: undefined });
      handlers?.onMessage({ id: `task-permission-restore-${createIdentifierSuffix()}`, role: "system", text: `The task is done. ${levelChanged(restoreTo)}` });
    }
  };
  let strictTaskToolCapWitnessWritten = false;
  const persistStrictTaskToolCapWitness = (assertConsumersQuiescent: () => void): void => {
    if (!strictTaskToolCap) return;
    if (strictTaskToolCapWitnessWritten) return;
    if (strictTaskToolCapWitnessPath === undefined) {
      throw new Error("The strict task tool-cap witness path is unavailable.");
    }
    assertConsumersQuiescent();
    const snapshot = activeTurnToolCallBudget?.snapshot();
    if (snapshot === undefined) {
      throw new Error("The strict task tool-cap witness has no active admission ledger.");
    }
    // No detached-work starter is exposed in strict mode, so after this second check no new
    // shared-budget consumer can appear between the immutable snapshot and the exclusive write.
    assertConsumersQuiescent();
    writeStrictTaskToolCapWitness({
      target: strictTaskToolCapWitnessPath,
      ...snapshot,
    });
    strictTaskToolCapWitnessWritten = true;
  };
  let toolRepetitionTracker = createToolRepetitionTracker(); let noProgress = createNoProgressWatch();
  let computedResultFidelityLedger = createComputedResultFidelityLedger();
  let resumingInterruptedTurn = false;
  let turnBrowserToolResults = 0;
  let turnComposeNowIssued = false;
  let turnRetrievalDeadlineReached = false;
  let turnMaterialComputeObserved = false;
  let turnComputeCoverageAdvisoryIssued = false;
  let turnStructuredRowZeroProgressAdvisoryIssued = false;
  // W1-04 — turn-completion notifications (task-loop G9): the settle/fail hook below pings the
  // terminal through the pure policy (notify-policy.ts). A notification TITLE ("✶ Omega — done")
  // is only meaningful while you're away, so the next user input resets it — the window title is
  // a lifecycle, not a stuck flag (kills the stale "● action required" bug). The flag guards the
  // reset so Omega never clobbers a title it didn't set.
  let notifiedTitlePending = false;
  const resetNotifiedTitle = (): void => {
    if (!notifiedTitlePending) { return; }
    notifiedTitlePending = false;
    resetTerminalTitle();
  };
  // W2-15 — notification ROUTING: every notify-worthy event (turn settle/fail, approval,
  // lane-settled, schedule-fired, merge-pending) flows through one router — the pure policy gated
  // by the durable per-event toggles (`/notifications on|off <event>`), fanned out to the terminal,
  // the operator's notifyCommand argv hook (JSON payload), and the optional Telegram sink.
  // Settings are re-read per event, so a toggle flipped mid-session applies immediately.
  const notifySettingsStore = fileNotifySettingsStore(notifySettingsFilePath(options.io.env ?? process.env));
  const notifyRouter = createNotifyRouter({
    loadSettings: () => notifySettingsStore.load(),
    env: options.io.env ?? process.env,
    ...(options.io.fetch !== undefined ? { fetchImpl: options.io.fetch } : {}),
    onNotify: (payload) => {
      void runWorkspaceLifecycleHooks({
        workspaceRoot: options.workspaceRoot,
        env: options.io.env ?? process.env,
        event: "Notification",
        reason: payload.kind,
        message: payload.message
      }).catch(() => undefined);
    }
  });
  let backgroundRuntime: ChatBackgroundRuntime | undefined;
  // `stop()` must stay synchronous for Ink/terminal event handlers, while `shutdown()` lets normal
  // process exit await the runtime's bounded cancellation/checkpoint path. The startup deferred
  // covers a signal arriving while the asynchronous controller setup is still constructing the background runtime.
  let stopped = false;
  // One browser OAuth login at a time (see loginOAuth).
  /** A key that may only be too new is asked about again and again until this stops it. */
  let newKeyWait: AbortController | undefined;
  /** The key that is being checked for a company. What the person does there later counts: another key, a sign-in or a sign-out ends the check. */
  const keyChecks = new Map<string, AbortController>();
  const dropKeyCheck = (vendor: string): void => {
    const id = vendor.trim().toLowerCase();
    keyChecks.get(id)?.abort(KEY_CHECK_REPLACED);
    keyChecks.delete(id);
  };
  const oauthLoginGate = createOAuthLoginGate();
  let startupSettled: Promise<void> | undefined;
  let shutdownPromise: Promise<TuiShutdownResult> | undefined;
  const tuiTelemetryStartedAt = Date.now();
  let tuiTelemetryTurns = 0;
  let tuiTelemetryInputTokens = 0;
  let tuiTelemetryOutputTokens = 0;
  let tuiTelemetryCostUsd = 0;
  let tuiTurnApprovalsAsked = 0;
  let tuiTurnApprovalsGranted = 0;
  let tuiTurnApprovalsDenied = 0;
  let tuiSessionEndedEmitted = false;
  let initialGovernedChildSweep: Promise<void> | undefined;
  interface GovernedCommandLifecycle {
    readonly id: number;
    readonly expectedCommand: string;
    readonly provenance: string;
    /** What stops the command: the turn's signal, or that of a background job. */
    readonly signal: AbortSignal | undefined;
    /** The command's own program is over. From then on, what it left running is there on purpose. */
    ended: boolean; /** The process group it leads, and `over` while it is being stopped. */ group?: number; stopOver?: Promise<void> | undefined;
    baselineProcessLifetimes: ReadonlyMap<number, string>;
    compactedBaseline: CompactedGovernedProcessBaseline | undefined;
    /** Descendants seen carrying this provenance, by pid and launch lifetime; pruned as they exit. */
    readonly knownDescendants: Map<number, string>;
    observationImmediate: ReturnType<typeof setImmediate> | undefined;
    /** The command itself has settled; only its descendants can keep this lifecycle. */
    settled: boolean;
    unobservableObservations: number;
  }
  const ownedGovernedChildGroups = new Map<number, GovernedProcessGroupOwnership>();
  const ambiguousGovernedGroups = new Set<number>();
  const activeGovernedCommandLifecycles = new Map<number, GovernedCommandLifecycle>();
  /** Connectors that the person turned off in this chat, by name in small letters. */
  const turnedOffMcpServers = new Set<string>();
  // ONE observation for every settled command (see GOVERNED_PROCESS_SURVIVOR_OBSERVATION_GROWTH).
  let settledGovernedCommandObservation: ReturnType<typeof setTimeout> | undefined;
  let settledGovernedCommandObservationDueAt = 0;
  let settledGovernedCommandObservationGapMs = GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS;
  const governedCommandSettlements = new Set<Promise<void>>();
  const quickShellSettlements = new Set<Promise<void>>();
  const governedSandboxWrappers = { "agent-terminal": new WeakMap<object, Sandbox>(), "operator-terminal": new WeakMap<object, Sandbox>() }; // per role: chat's one session sandbox serves both
  const governedCommandShutdown = new AbortController();
  let governedCommandLifecycleSequence = 0;
  let governedCommandShutdownFinalized = false;
  const governedCommandShutdownDeadlineMs = (() => {
    const parsed = Number((options.io.env ?? process.env).OMEGA_TUI_CLEANUP_DEADLINE_MS);
    return Number.isFinite(parsed) && parsed >= 25 && parsed <= 30_000
      ? Math.trunc(parsed)
      : DEFAULT_GOVERNED_COMMAND_SHUTDOWN_DEADLINE_MS;
  })();
  // DEFECT C — a VISIBLE browser with no teardown is worse than an invisible one: the window would
  // outlive the session with no way to close it. The tool runtime now exposes `dispose()`; this is where the TUI calls it.
  const BROWSER_CLOSE_DEADLINE_MS = 4_000;
  let disposeToolRuntime: (() => Promise<void>) | undefined; let clearedBrowserNotice: ((ending?: boolean) => Promise<string | undefined>) | undefined; let browserUploadAttachments: ChatUploadAttachmentStore | undefined;
  const closeBrowser = (): Promise<void> => {
    const dispose = disposeToolRuntime;
    disposeToolRuntime = undefined;
    if (dispose === undefined) { return Promise.resolve(); }
    // BOUNDED: teardown must never be able to hang on a wedged browser. A Chromium that will not close
    // is leaked to the OS rather than holding the TUI's exit path open — the same discipline the society
    // now applies to a worker that will not cancel (DEFECT B).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BROWSER_CLOSE_DEADLINE_MS);
      timer.unref?.();
    });
    try {
      return Promise.race([dispose().catch(() => undefined), capped]).finally(() => {
        if (timer !== undefined) { clearTimeout(timer); }
      });
    } catch {
      if (timer !== undefined) { clearTimeout(timer); }
      return Promise.resolve();
    }
  };
  const stopBackgroundRuntime = (): Promise<void> => {
    const runtime = backgroundRuntime;
    if (runtime === undefined) {
      return Promise.resolve();
    }
    try {
      return runtime.shutdown().catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  };
  const controllerAncestorPids = (rows: readonly PsProcessRow[]): ReadonlySet<number> => {
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const ancestors = new Set<number>();
    let currentPid = process.pid;
    while (!ancestors.has(currentPid)) {
      ancestors.add(currentPid);
      const current = byPid.get(currentPid);
      if (current === undefined || current.ppid <= 0) {
        break;
      }
      currentPid = current.ppid;
    }
    return ancestors;
  };
  const clearObservedEmptyAmbiguities = (rows: readonly GovernedProcessLifetimeRow[]): void => {
    if (!governedSnapshotObservedController(rows)) {
      // A failed or partial table is not an observed empty group.
      return;
    }
    const liveGroups = new Set(rows.map((row) => row.pgid));
    for (const pgid of ambiguousGovernedGroups) {
      if (!liveGroups.has(pgid)) {
        ambiguousGovernedGroups.delete(pgid);
      }
    }
  };
  const couldBeBaselineProcess = (
    lifecycle: GovernedCommandLifecycle,
    row: GovernedProcessLifetimeRow
  ): boolean => {
    if (lifecycle.compactedBaseline === undefined) {
      return lifecycle.baselineProcessLifetimes.get(row.pid) === row.lifetime;
    }
    // A previously observed non-baseline descendant keeps its exact identity even when its birth
    // shares the baseline's clock tick. Newly discovered descendants must be born after the ceiling.
    if (row.lifetime !== undefined && lifecycle.knownDescendants.get(row.pid) === row.lifetime) {
      return false;
    }
    return !isAfterCompactedGovernedProcessBaseline(lifecycle.compactedBaseline, row.lifetime);
  };
  const rememberGovernedCommandDescendants = (
    lifecycle: GovernedCommandLifecycle,
    rows: readonly GovernedProcessLifetimeRow[],
    ancestors: ReadonlySet<number>
  ): void => {
    if (lifecycle.knownDescendants.size > 0 && governedSnapshotObservedController(rows)) {
      // Forget a descendant only on positive evidence: its pid is absent from a table that observed
      // this controller, or the pid now has a different, readable launch lifetime.
      const lifetimes = new Map(rows.map((row) => [row.pid, row.lifetime]));
      for (const [pid, lifetime] of lifecycle.knownDescendants) {
        const current = lifetimes.get(pid);
        if (!lifetimes.has(pid) || (current !== undefined && current !== lifetime)) {
          lifecycle.knownDescendants.delete(pid);
        }
      }
    }
    for (const row of rows) {
      if (
        Object.hasOwn(lifecycle, "provenance") && row.provenance === lifecycle.provenance &&
        row.lifetime !== undefined &&
        !ancestors.has(row.pid) &&
        !couldBeBaselineProcess(lifecycle, row)
      ) {
        lifecycle.knownDescendants.set(row.pid, row.lifetime);
      }
    }
  };
  const captureGovernedCommandOwnership = (
    lifecycle: GovernedCommandLifecycle,
    rows: readonly GovernedProcessLifetimeRow[] = governedProcessSnapshot()
  ): void => {
    clearObservedEmptyAmbiguities(rows);
    const ancestors = controllerAncestorPids(rows);
    rememberGovernedCommandDescendants(lifecycle, rows, ancestors);
    const candidateGroups = new Set(rows
      .filter((row) => row.provenance === lifecycle.provenance)
      .map((row) => row.pgid));
    for (const pgid of candidateGroups) {
      if (ambiguousGovernedGroups.has(pgid)) {
        continue;
      }
      const members = rows.filter((row) => row.pgid === pgid);
      if (
        members.length === 0 ||
        members.some((member) => (
          member.lifetime === undefined ||
          member.provenance !== lifecycle.provenance ||
          ancestors.has(member.pid) ||
          couldBeBaselineProcess(lifecycle, member)
        ))
      ) {
        continue;
      }

      const leader = members.find((row) => row.pid === pgid);
      const existing = ownedGovernedChildGroups.get(pgid);
      const reusedMember = existing !== undefined && members.some((member) => {
        const priorLifetime = existing.memberLifetimes.get(member.pid);
        return priorLifetime !== undefined && priorLifetime !== member.lifetime;
      });
      if (existing !== undefined && (
        existing.lifecycleId !== lifecycle.id ||
        existing.provenance !== lifecycle.provenance ||
        reusedMember ||
        (leader !== undefined && (
          existing.leaderLifetime === undefined ||
          existing.leaderLifetime !== leader.lifetime
        ))
      )) {
        // The numeric group was reused or changed generation without an observed empty snapshot.
        ambiguousGovernedGroups.add(pgid);
        ownedGovernedChildGroups.delete(pgid);
        continue;
      }

      const ownership = existing ?? {
        lifecycleId: lifecycle.id,
        command: leader?.command ?? lifecycle.expectedCommand,
        leaderLifetime: leader?.lifetime,
        provenance: lifecycle.provenance,
        memberLifetimes: new Map<number, string>(),
      };
      for (const member of members) {
        ownership.memberLifetimes.set(member.pid, member.lifetime!);
      }
      ownedGovernedChildGroups.set(pgid, ownership);
    }
  };
  const captureGovernedCommandOwnershipAsync = async (lifecycle: GovernedCommandLifecycle): Promise<void> => {
    if (governedCommandShutdownFinalized) {
      return;
    }
    const snapshot = await governedProcessSnapshotAsync();
    if (!governedCommandShutdownFinalized) {
      captureGovernedCommandOwnership(lifecycle, snapshot);
    }
  };
  const beginGovernedCommandLifecycle = (command: SandboxRunCommand): GovernedCommandLifecycle => {
    const lifecycle: GovernedCommandLifecycle = {
      id: ++governedCommandLifecycleSequence,
      expectedCommand: [command.command, ...(command.args ?? [])].join(" "),
      provenance: `${process.pid}:${governedCommandLifecycleSequence}:${randomUUID()}`,
      signal: command.signal,
      ended: false,
      // Provenance is unique per admission, so a pre-admission process cannot match. Avoid taking a
      // blocking baseline snapshot before launching the command; the first async observation supplies
      // the process lifetime and ownership evidence.
      baselineProcessLifetimes: new Map(),
      compactedBaseline: undefined,
      knownDescendants: new Map(),
      observationImmediate: undefined,
      settled: false,
      unobservableObservations: 0,
    };
    activeGovernedCommandLifecycles.set(lifecycle.id, lifecycle);
    return lifecycle;
  };
  const clearGovernedCommandObservation = (lifecycle: GovernedCommandLifecycle): void => {
    if (lifecycle.observationImmediate === undefined) {
      return;
    }
    clearImmediate(lifecycle.observationImmediate);
    lifecycle.observationImmediate = undefined;
  };
  const clearSettledGovernedCommandObservation = (): void => {
    if (settledGovernedCommandObservation === undefined) {
      return;
    }
    clearTimeout(settledGovernedCommandObservation);
    settledGovernedCommandObservation = undefined;
  };
  // Pull the shared observation earlier when needed, never later: commands settling faster than the
  // gap cannot starve it. The unref'd timeout cannot keep the TUI alive; finalization clears it.
  const scheduleSettledGovernedCommandObservation = (gapMs: number): void => {
    if (governedCommandShutdownFinalized) {
      return;
    }
    const dueAt = Date.now() + gapMs;
    if (settledGovernedCommandObservation !== undefined) {
      if (settledGovernedCommandObservationDueAt <= dueAt) {
        return;
      }
      clearSettledGovernedCommandObservation();
    }
    settledGovernedCommandObservationDueAt = dueAt;
    settledGovernedCommandObservation = setTimeout(() => {
      void observeSettledGovernedCommands().catch(() => undefined);
    }, gapMs);
    settledGovernedCommandObservation.unref?.();
  };
  // A descendant can fork and call setsid after its command settled, so a settled command keeps its
  // provenance discoverable while any descendant may live, and is retired only on positive evidence
  // that all of them exited. The process-table read is async so a survivor sweep never freezes Ink.
  async function observeSettledGovernedCommands(): Promise<void> {
    settledGovernedCommandObservation = undefined;
    if (governedCommandShutdownFinalized) {
      return;
    }
    const settled = [...activeGovernedCommandLifecycles.values()].filter((lifecycle) => lifecycle.settled);
    if (settled.length === 0) {
      return;
    }
    if (!governedProcessObservationAvailable()) {
      // No snapshot can ever observe a descendant on this platform.
      for (const lifecycle of settled) {
        activeGovernedCommandLifecycles.delete(lifecycle.id);
      }
      return;
    }
    const rows = await governedProcessSnapshotAsync();
    if (governedCommandShutdownFinalized) {
      return;
    }
    const observed = governedSnapshotObservedController(rows);
    if (observed) {
      for (const lifecycle of settled) {
        captureGovernedCommandOwnership(lifecycle, rows);
      }
    }
    for (const lifecycle of settled) {
      const evidence = governedCommandSurvivorEvidence({
        rows,
        controllerPid: process.pid,
        lifecycleId: lifecycle.id,
        provenance: lifecycle.provenance,
        ownedGroups: ownedGovernedChildGroups,
        knownDescendants: lifecycle.knownDescendants,
      });
      if (evidence === "unobservable") {
        if (lifecycle.compactedBaseline === undefined) {
          lifecycle.unobservableObservations += 1;
          if (lifecycle.unobservableObservations >= GOVERNED_PROCESS_UNOBSERVABLE_COMPACTION_OBSERVATIONS) {
            lifecycle.compactedBaseline = compactGovernedProcessBaseline(lifecycle.baselineProcessLifetimes);
            lifecycle.baselineProcessLifetimes = new Map();
          }
        }
        continue;
      }
      lifecycle.unobservableObservations = 0;
      if (evidence === "exited") {
        activeGovernedCommandLifecycles.delete(lifecycle.id);
      }
    }
    if (observed) {
      // Forget exited groups against this SAME snapshot, but keep unreadable group identities
      // as discovery evidence. Dropping them would make the next tick retire a live new member.
      reconcileOwnedGovernedProcessGroups(
        rows.filter((row) => ownedGovernedChildGroups.has(row.pgid)),
        ownedGovernedChildGroups,
        controllerAncestorPids(rows),
        { retainUnobservable: true },
      );
    }
    if (settled.some((lifecycle) => activeGovernedCommandLifecycles.has(lifecycle.id))) {
      settledGovernedCommandObservationGapMs = Math.min(
        GOVERNED_PROCESS_SURVIVOR_OBSERVATION_MAX_MS,
        Math.ceil(settledGovernedCommandObservationGapMs * GOVERNED_PROCESS_SURVIVOR_OBSERVATION_GROWTH)
      );
      scheduleSettledGovernedCommandObservation(settledGovernedCommandObservationGapMs);
    }
  }
  const scheduleGovernedCommandObservation = (lifecycle: GovernedCommandLifecycle): void => {
    clearGovernedCommandObservation(lifecycle);
    lifecycle.observationImmediate = setImmediate(() => {
      lifecycle.observationImmediate = undefined;
      void captureGovernedCommandOwnershipAsync(lifecycle).catch(() => undefined);
    });
    lifecycle.observationImmediate.unref?.();
  };
  const finishGovernedCommandLifecycle = async (lifecycle: GovernedCommandLifecycle): Promise<void> => {
    clearGovernedCommandObservation(lifecycle);
    if (!governedCommandShutdownFinalized) {
      await captureGovernedCommandOwnershipAsync(lifecycle);
      // spawn(2) can return just before a newly exec'd child is visible with its final environment.
      // Keep settlement tracking off the result promise, then take one final bounded async snapshot.
      await new Promise<void>((resolve) => {
        lifecycle.observationImmediate = setImmediate(() => {
          lifecycle.observationImmediate = undefined;
          void captureGovernedCommandOwnershipAsync(lifecycle).then(resolve, resolve);
        });
      });
    }
    // A descendant can fork and call setsid after its command has settled. The shared settled-command
    // observation keeps this provenance discoverable while descendants survive.
    if (!governedCommandShutdownFinalized) {
      lifecycle.settled = true;
      settledGovernedCommandObservationGapMs = GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS;
      scheduleSettledGovernedCommandObservation(GOVERNED_PROCESS_POST_EXIT_OBSERVATION_MS);
    }
  };
  const finalizeGovernedCommandObservation = (): void => {
    const rows = governedProcessSnapshot();
    for (const lifecycle of activeGovernedCommandLifecycles.values()) {
      captureGovernedCommandOwnership(lifecycle, rows);
    }
    governedCommandShutdownFinalized = true;
    clearSettledGovernedCommandObservation();
    for (const lifecycle of activeGovernedCommandLifecycles.values()) {
      clearGovernedCommandObservation(lifecycle);
    }
    activeGovernedCommandLifecycles.clear();
  };
  const reconcileOwnedGovernedChildren = (
    snapshot: readonly GovernedProcessLifetimeRow[]
  ): GovernedCommandRow[] => {
    if (activeGovernedCommandLifecycles.size === 0 && ownedGovernedChildGroups.size === 0) {
      clearObservedEmptyAmbiguities(snapshot);
      return [];
    }
    for (const lifecycle of activeGovernedCommandLifecycles.values()) {
      captureGovernedCommandOwnership(lifecycle, snapshot);
    }
    clearObservedEmptyAmbiguities(snapshot);
    const ancestors = controllerAncestorPids(snapshot);
    return reconcileOwnedGovernedProcessGroups(
      snapshot.filter((row) => ownedGovernedChildGroups.has(row.pgid)),
      ownedGovernedChildGroups,
      ancestors,
      { retainUnobservable: true },
    ).filter((row) => !ambiguousGovernedGroups.has(row.pgid));
  };
  const ownedGovernedChildren = (rows: readonly PsProcessRow[]): GovernedCommandRow[] => (
    reconcileOwnedGovernedChildren(governedProcessSnapshot(rows))
  );
  const ownedGovernedChildrenAsync = async (): Promise<GovernedCommandRow[]> => (
    reconcileOwnedGovernedChildren(await governedProcessSnapshotAsync())
  );
  const cancelledSandboxResult = (): SandboxCommandResult => ({
    exitCode: 130,
    stdout: "",
    stderr: "Command cancelled during controller shutdown.",
    timedOut: false,
    cancelled: true,
  });
  type GovernedSandboxRole = "agent-terminal" | "operator-terminal";
  const unsupportedHostLocalAgentCommand = (): SandboxCommandResult => ({
    exitCode: 126,
    stdout: "",
    stderr: "Host-local agent terminal execution is unsupported for Terminal-Bench release mode; configure the Docker hard-isolation sandbox.",
    timedOut: false,
  });
  const runGovernedSandboxCommand = (
    sandbox: Sandbox,
    command: SandboxRunCommand,
    role: GovernedSandboxRole,
  ): Promise<SandboxCommandResult> => {
    if (stopped || governedCommandShutdown.signal.aborted) {
      return Promise.resolve(cancelledSandboxResult());
    }
    if (role === "agent-terminal" && releaseRequiresHardIsolatedAgentCommands && !hardIsolatedAgentCommands) {
      // Do not launch a command that could unset provenance, double-fork, or call setsid after
      // its parent exits. The local observer remains available for normal-mode cleanup only.
      return Promise.resolve(unsupportedHostLocalAgentCommand());
    }
    const lifecycle = beginGovernedCommandLifecycle(command);
    const signals = [command.signal, governedCommandShutdown.signal]
      .filter((signal): signal is AbortSignal => signal !== undefined);
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
    let operation: Promise<SandboxCommandResult>;
    // The result comes later than the end of the program: Omega first looks at the protected folders, which can take seconds.
    const { [SANDBOX_SPAWN_OBSERVER]: observer } = command as SandboxRunCommand & { readonly [SANDBOX_SPAWN_OBSERVER]?: SandboxSpawnObserver };
    const watched = {
      [SANDBOX_SPAWN_OBSERVER]: (spawn: SandboxSpawn): void => {
        if (spawn.exited === true) lifecycle.ended = true; if (spawn.pid !== undefined) lifecycle.group = spawn.pid; if (spawn.stopping !== undefined) { lifecycle.stopOver = spawn.stopping.over; void lifecycle.stopOver.then(() => { lifecycle.stopOver = undefined; }); }
        observer?.(spawn);
      },
    } as Partial<SandboxRunCommand>;
    try {
      operation = Promise.resolve(sandbox.run({
        ...command,
        ...watched,
        env: {
          ...command.env,
          [GOVERNED_PROCESS_PROVENANCE_ENV]: lifecycle.provenance,
        },
        signal,
      }));
    } catch (error) {
      operation = Promise.reject(error);
    }
    // Admission and settlement observations run after yielding to the event loop. The command result
    // must reach the model before any process-table cleanup work starts.
    scheduleGovernedCommandObservation(lifecycle);
    const finish = (): void => {
      lifecycle.ended = true;
      setImmediate(() => { void finishGovernedCommandLifecycle(lifecycle).catch(() => undefined); }).unref?.();
    };
    const tracked = operation.then(
      (result) => { finish(); return result; },
      (error: unknown) => { finish(); throw error; },
    );
    let settlement: Promise<void>;
    settlement = tracked.then(
      () => undefined,
      () => undefined
    ).finally(() => governedCommandSettlements.delete(settlement));
    governedCommandSettlements.add(settlement);
    return tracked;
  };
  const wrapGovernedSandbox = <T extends Sandbox>(
    sandbox: T,
    role: GovernedSandboxRole = "agent-terminal",
  ): T => {
    const prior = governedSandboxWrappers[role].get(sandbox as object);
    if (prior !== undefined) {
      return prior as T;
    }
    const wrapped = new Proxy(sandbox, {
      get(target, property) {
        if (property === "run") {
          return (command: SandboxRunCommand) => runGovernedSandboxCommand(target, command, role);
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    governedSandboxWrappers[role].set(sandbox as object, wrapped);
    return wrapped;
  };
  const wrapGovernedSandboxFactory = <T extends Sandbox>(
    factory: (...args: Parameters<SandboxFactory>) => T | Promise<T>,
    role: GovernedSandboxRole = "agent-terminal",
  ): ((...args: Parameters<SandboxFactory>) => Promise<T>) => async (...args) => (
      wrapGovernedSandbox(await factory(...args), role)
    );
  const awaitTrackedSettlements = async (settlements: ReadonlySet<Promise<void>>): Promise<void> => {
    while (settlements.size > 0) {
      await Promise.all([...settlements]);
    }
  };
  const awaitGovernedCommandShutdown = async (): Promise<boolean> => {
    const settled = Promise.all([
      awaitTrackedSettlements(quickShellSettlements),
      awaitTrackedSettlements(governedCommandSettlements),
    ]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        settled.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), governedCommandShutdownDeadlineMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }; /** For commands being stopped, which have had SIGTERM and keep their time to clean up: resolves when that is over. Undefined when there are none. */ const stopsOver = (among: (one: GovernedCommandLifecycle) => boolean = () => true): Promise<unknown> | undefined => { const open = [...activeGovernedCommandLifecycles.values()].filter((one) => one.stopOver !== undefined && among(one)); return open.length === 0 ? undefined : Promise.all(open.map((one) => one.stopOver)); };
  const killOwnedGovernedProcessGroups = async (
    requestedPgids?: ReadonlySet<number>
  ): Promise<{ targetedGroups: number; killedProcesses: number; escalatedGroups: number }> => {
    if (!governedProcessObservationAvailable()) {
      return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
    }
    await stopsOver((one) => requestedPgids === undefined || (one.group !== undefined && requestedPgids.has(one.group))); const initialSnapshot = await governedProcessSnapshotAsync();
    const initialTargets = reconcileOwnedGovernedChildren(initialSnapshot)
      .filter((target) => requestedPgids === undefined || requestedPgids.has(target.pgid));
    const targetPgids = new Set(initialTargets.map((target) => target.pgid));
    if (targetPgids.size === 0) {
      return { targetedGroups: 0, killedProcesses: 0, escalatedGroups: 0 };
    }
    const initialMembers = new Set(initialSnapshot
      .filter((row) => targetPgids.has(row.pgid))
      .map((row) => row.pid));
    for (const pgid of targetPgids) {
      signalRevalidatedOwnedGovernedProcessGroup({
        pgid,
        signal: "SIGTERM",
        ownedGroups: ownedGovernedChildGroups,
        readSnapshot: governedProcessSnapshot,
        controllerAncestorPids,
        sendSignal: process.kill,
      });
    }

    await new Promise<void>((resolve) => setTimeout(resolve, GOVERNED_PROCESS_SIGTERM_GRACE_MS));

    // Never escalate from the pre-SIGTERM rows. A group can disappear and its numeric PGID can be
    // reused during the grace period; only the same provenance and process lifetimes authorize KILL.
    let escalatedGroups = 0;
    for (const pgid of targetPgids) {
      const target = signalRevalidatedOwnedGovernedProcessGroup({
        pgid,
        signal: "SIGKILL",
        ownedGroups: ownedGovernedChildGroups,
        readSnapshot: governedProcessSnapshot,
        controllerAncestorPids,
        sendSignal: process.kill,
      });
      if (target !== undefined) {
        escalatedGroups += 1;
      }
    }
    return {
      targetedGroups: targetPgids.size,
      killedProcesses: initialMembers.size,
      escalatedGroups,
    };
  };
  /** Does `stop`, and says which commands that stopped. One that had ended before is not among them. */
  const stopping = <T>(stop: () => T): { readonly result: T; readonly commands: readonly GovernedCommandLifecycle[] } => {
    const running = [...activeGovernedCommandLifecycles.values()].filter((one) => !one.ended && one.signal?.aborted === false);
    return { result: stop(), commands: running.filter((one) => one.signal?.aborted === true) };
  };
  /**
   * Ends what commands that were just stopped have left behind, and says so. The sweep at the stop follows parents and children in one
   * look at the process table: it cannot see a program that became a daemon, whose parent is gone, and a very busy machine can answer
   * it too late. This one goes by the mark that a command hands on to everything it starts.
   */
  const endLeftBehind = async (commands: readonly GovernedCommandLifecycle[]): Promise<void> => {
    if (commands.length === 0 || !governedProcessObservationAvailable()) return;
    const ids = new Set(commands.map((one) => one.id));
    for (let look = 0; look < STOPPED_COMMAND_LOOKS && !governedCommandShutdownFinalized; look += 1) {
      const rows = await governedProcessSnapshotAsync();
      if (!governedSnapshotObservedController(rows)) continue;
      for (const one of commands) captureGovernedCommandOwnership(one, rows);
      const groups = new Set([...ownedGovernedChildGroups].filter(([, owner]) => ids.has(owner.lifecycleId)).map(([pgid]) => pgid));
      // The command's own shell is no news; it can still be on its way out.
      const programs = [...groups].flatMap((pgid) => {
        const members = rows.filter((row) => row.pgid === pgid);
        const first = members.find((row) => row.pid === pgid) ?? members[0];
        return first === undefined || first.ppid === process.pid ? [] : [first.command];
      });
      const { killedProcesses } = await killOwnedGovernedProcessGroups(groups);
      if (killedProcesses > 0 && programs.length > 0 && !stopped) {
        handlers?.onMessage({ id: `interrupt-left-${createIdentifierSuffix()}`, role: "system", text: formatEndedLeftBehind(programs) });
      }
      return;
    }
  };
  const killGovernedChildren = async (): Promise<void> => {
    try {
      await killOwnedGovernedProcessGroups();
    } catch {
      // Terminal teardown is fail-soft; the final shutdown pass retries a failed initial sweep.
    }
  };
  const startGovernedChildShutdown = (): Promise<void> => {
    // `stop()` runs on Ink/signal paths. Queue the potentially synchronous process snapshot so terminal
    // restoration is never held up by ps or /proc reads; `shutdown()` still awaits the same single sweep.
    initialGovernedChildSweep ??= Promise.resolve().then(killGovernedChildren);
    return initialGovernedChildSweep;
  };
  // Cumulative real token usage across the session (B4) — emitted to the status bar after each turn.
  // What the chat has used up to this moment, for the running rows: the totals below move only when a message ends.
  let usedTokens = 0; let usedUsd: number | undefined = 0;
  const noteUsed = (call: ModelCallRecord): void => {
    usedTokens += (call.usage.inputTokens ?? 0) + (call.usage.outputTokens ?? 0);
    const usd = priceModelCalls([call]).usd; usedUsd = usedUsd === undefined || usd === undefined ? undefined : usedUsd + usd;
    handlers?.onStatus({ usedTokens, usedUsd });
  };
  /** A chat that is opened again goes on from its own sum, and a new one begins without any. */
  const goOnFromUsed = ({ inputTokens, outputTokens, usd, unpricedTurns }: ChatUsageAccounting): void => {
    usedTokens = inputTokens + outputTokens; usedUsd = unpricedTurns > 0 ? undefined : usd; // as /cost has them
    handlers?.onStatus({ usedTokens, usedUsd: usedTokens === 0 && usedUsd === 0 ? undefined : usedUsd });
  };
  let sessionInputTokens = 0;
  let sessionOutputTokens = 0;
  // Prompt-cache freshness is UI metadata only: the route declares its write lifetime, while this
  // controller records the last request for the current session/model route so the HUD can warn after expiry.
  let lastRequestAtMs: number | undefined;
  let lastRequestRouteKey: string | undefined;
  let lastRequestSessionId: string | undefined;
  const cacheRouteKey = (): string => `${activeProviderId}\u0000${model}`;
  // The prompt a `/retry --replace` turn re-asks: the command removed the answer and kept the prompt
  // row, so that turn must not add the row again (the model would get the prompt twice).
  const savedWithUnsentFiles = new Map<string, string>(); // what the history holds of a message whose files did not all go along, by its typed text
  let replacingTurnPrompt: string | undefined; let sentAgainPrompt: string | undefined; let sentByCommand: { readonly line: string; readonly prompt: string } | undefined; // by a command: its row keeps the mark it had
  // W1-01 — the context ledger (pure; ./context-ledger.ts): per-segment chars/4 estimates
  // reconciled to provider-reported usage, feeding contextUsed/contextMax (the HUD pressure bar)
  // + the live background-lane count on every status frame, and owning the one-shot 80%/95%
  // pressure warning lines. `contextHudFields` binds in start() (it needs the live tools, pinned
  // contexts, and lane roster); pre-start it contributes nothing.
  const contextLedger = createContextLedger();
  let contextHudFields: () => Partial<TuiStatus> = () => ({}); let charsBesideHistory = 0; // instructions, pinned files and tools, as counted there last
  // W2-01 — auto-compaction on the W1-01 ledger (../auto-compaction.ts): one-shot re-arming 70/90
  // crossings evaluated at each turn settle. 70% prints the REAL `/compact --dry-run` plan card
  // (forecast — nothing folded); 90% folds through the real `/compact` slash path unless
  // disabled by preference or invocation. The receipt lands in the transcript. When folding
  // is manual, a notice names `/compact` without capturing the next
  // submitted message: an ordinary reply ("yes" to the ASSISTANT's question) reaches the model.
  //
  // Settle lane — the stage no longer runs BEFORE the turn's settle frame (a failed fold used to
  // reject the turn's `finally` and strand busy:true forever). `decideAutoCompaction` is
  // synchronous, so the turn decides inside its settle block; `runAutoCompactionNotice` and
  // `startAutoCompactionFold` act AFTER the frame. Forecast and consent never hold the HUD. The auto-run fold does, because it
  // rewrites the shared history in place: the turn claims its slot before its own frame, Esc
  // releases the HUD from it and cancels its summary call (interrupt()), input arriving while a
  // released fold is still landing is held (submit()), and it always closes its busy period with
  // its own settle frame — landed, failed or stopped.
  const overlayVendor = (): string | undefined => overlaySessionVendor(activeProvider, activeBackend); const autoCompaction = createAutoCompactionMonitor(() => canFoldDefaultHistory(history, compactionKeepRecentTurnsFor(model, overlayVendor())), () => autoCompactionThresholdsFor(model, overlayVendor())); // the model registry overlay's thresholds for the live provider (read at each evaluation, so a /model switch or edit applies), else 70/90
  const postTurnFold = createPostTurnFoldTracker();
  // Post-turn bookkeeping (merge receipt, transcript checkpoint, governed RSI) runs after the
  // settle frame; this lane keeps each turn's writes landing in order, behind the previous turn's,
  // and lets the fold wait for them so its own folded transcript write is the last word.
  const postTurnWork = createSerialLane();
  // Whether the newest transcript write landed: the exit text may say "session saved" only when it did.
  const transcriptSave = createSaveRecord();
  const saveTranscript: typeof persistTranscriptToRecord = (...write) => transcriptSave.watch(() => persistTranscriptToRecord(...write).then((result) => { const shared = stopped ? undefined : takeSharedSessionNotice(write[0], write[1]); if (shared !== undefined) handlers?.onMessage({ id: `sys-shared-session-${createIdentifierSuffix()}`, role: "system", text: shared }); return result; }));
  let exitSave: { readonly now: boolean; readonly done: Promise<boolean> } | undefined; const lookForDeletion = async (asked?: Message): Promise<void> => { const store = sessionStore, id = sessionRecordId; if (store === undefined || id === undefined) return; await dropWhatWasDeleted(store, id, asked); const text = takeSharedSessionNotice(store, resolveLiveChatSessionRecordId(store, id)); if (text !== undefined) handlers?.onMessage({ id: `sys-shared-session-${createIdentifierSuffix()}`, role: "system", text }); };
  /** Save the conversation as it is now, behind any checkpoint an earlier turn still has in flight. */
  const queueTranscriptSave = (): Promise<unknown> => {
    if (sessionStore === undefined || sessionRecordId === undefined) return Promise.resolve();
    // Snapshot and target record are taken now; shutdown() waits for the lane.
    const store = sessionStore;
    const recordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId);
    const messages = [...history];
    const usage = currentUsageAccountingFn();
    return postTurnWork.run(() => saveTranscript(store, recordId, messages, usage));
  };
  /** The running turn, for a process that ends before it does: written in the same lane, so the save at its end comes after it. */
  const unfinishedTurn = createUnfinishedTurn((row) => {
    if (sessionStore === undefined || sessionRecordId === undefined || !modelTurnActive) return Promise.resolve();
    const store = sessionStore, recordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId), messages = [...history, row], usage = currentUsageAccountingFn();
    return postTurnWork.run(() => saveTranscript(store, recordId, messages, usage));
  }, () => stepsFolder(sessionStore, currentSessionId()), () => handlers?.onMessage({ id: `steps-not-kept-${createIdentifierSuffix()}`, role: "system", text: STEPS_NOT_KEPT }));
  /** The steps of the running turn, as they are now. */
  const stepsOfTurn = (): EndedTurnSteps => ({
    calls: turnToolTraceMessages.flatMap((message) => message.toolCalls ?? []),
    results: [...turnToolTraceResults],
    committed: [...turnWorkTrace.messages], ranAt: wordsOfChats.goesTo(),
  });
  const notBegunCalls = (): ReadonlySet<string> => new Set([...outstandingForegroundToolCalls].filter(([, call]) => !call.physicallyStarted).map(([id]) => id));
  const noteUnfinishedTurn = (): void => unfinishedTurn.note(stepsOfTurn); /** What waited for the end of the turn, because each write takes the whole chat. */ const keepWhatWaited = (): void => { const store = sessionStore; void postTurnWork.run(() => instructionFileEvents.endTurn()); if (store !== undefined) void postTurnWork.run(() => saveWaitingToolOutputs(store)); };
  // The post-turn stage's own `/compact` runs (the 70% forecast's dry-run, the 90% fold) go through
  // the same cancellable dispatch a typed command gets: their own output scope, and a ticket that
  // interrupt() and stop() abort, so Esc reaches the fold's summary call. They never hold the busy
  // period themselves (`holdsHud: false`): the fold's slot does, and the forecast never holds it.
  // A rejection is the caller's to report.
  const runSlashCaptured = async (line: string): Promise<string | undefined> => {
    const impl = dispatchSlashImpl;
    if (impl === undefined) { return undefined; }
    const ticket = slashDispatches.begin(line, { holdsHud: false }); if (!modelTurnActive) editReply = beginReply(turn + 1, line, true);
    const scope = newCommandScope(ticket.signal);
    const settlement = commandScopes.run(scope, () => impl(line, ticket.signal));
    slashDispatches.attach(ticket, settlement);
    try {
      await settlement;
      const out = commandScopes.settle(scope);
      return out.length > 0 ? out : undefined;
    } finally {
      commandScopes.settle(scope); // closes the scope on a rejection too (idempotent)
      slashDispatches.end(ticket);
    }
  };
  // The fold's settlement while one runs. shutdown() awaits it: the fold's own folded-transcript
  // write lands inside it, and exit must not cut that write off halfway through a session.
  let activeFoldSettlement: Promise<void> | undefined;
  const decideAutoCompaction = (): AutoCompactionAction | undefined => {
    // Deferred, never dropped, while a fold or a command (a manual `/compact`, `/plan`, …) is
    // still running: the monitor only consumes a crossing when it is evaluated, so the next
    // settle re-judges the same pressure. Two folds must never race on the shared history.
    if (dispatchSlashImpl === undefined || postTurnFold.inFlight() || busyPeriodCommands() > 0) { return undefined; }
    contextHudFields(); // refresh the ledger's char counts (history just changed) before judging
    return autoCompaction.evaluate(contextLedger.snapshot(), () => chatAutoCompactEnabled(options.args, controllerEnv));
  };
  /**
   * Act on a decided forecast or consent stage AFTER the turn's frame. Neither holds the HUD.
   * (The auto-run fold is claimed BEFORE the frame — see `startAutoCompactionFold`.)
   */
  const runAutoCompactionNotice = (h: TuiEventHandlers, action: AutoCompactionAction): void => {
    if (action.kind === "consent") {
      h.onMessage({ id: `autocompact-ask-${createIdentifierSuffix()}`, role: "system", text: formatAutoCompactConsentPrompt(action.pct, { disabledForInvocation: options.args.includes("--no-auto-compact"), foldPct: autoCompactionThresholdsFor(model, overlayVendor()).consentPct }) });
      return;
    }
    if (action.kind === "forecast") {
      h.onMessage({ id: `autocompact-forecast-${createIdentifierSuffix()}`, role: "system", text: formatAutoCompactForecastIntro(action.pct) });
      void runPostTurnSteps([{
        name: "compact-forecast",
        run: async () => {
          const card = await runSlashCaptured("/compact --dry-run");
          if (card !== undefined && !stopped) { h.onMessage({ id: `autocompact-plan-${createIdentifierSuffix()}`, role: "system", text: card }); }
        },
      }], () => undefined); // a forecast that cannot render is only a missing preview
    }
  };
  /**
   * Run the 90% auto-fold whose slot (`ticket`) the turn claimed before its frame — so the turn's
   * frame already said "compacting context" instead of a settle that the fold would have had to
   * take back in the same tick (which relied on the App batching both frames into one render).
   * The fold always closes its busy period: landed, failed, or stopped by Esc. `afterFold` runs
   * on every end (sleep hold, notification); `afterOwnedFold` only when the fold still held the
   * HUD (the `/goal` loop's next iteration must not start after the user pressed Esc).
   */
  const startAutoCompactionFold = (
    h: TuiEventHandlers,
    ticket: PostTurnFoldTicket,
    pct: number,
    afterFold: () => void,
    afterOwnedFold: () => void,
  ): void => {
    h.onMessage({ id: `autocompact-start-${createIdentifierSuffix()}`, role: "system", text: formatAutoCompactAutoRunIntro(pct, { savedOptIn: autoCompactSavedOptIn(autoCompactOptInFilePath(controllerEnv)) }) });
    const settlement = (async () => {
      let receipt: string | undefined;
      let failure: { readonly error: unknown } | undefined;
      let headBefore: Message | undefined;
      let ran = false;
      try {
        await postTurnWork.idle();
        // Esc while the fold still waited behind the checkpoint: stopped before it began.
        if (postTurnFold.holdsHud() && !stopped) {
          ran = true;
          headBefore = history[0];
          receipt = await runSlashCaptured("/compact");
        }
      } catch (error) {
        failure = { error };
      }
      const ended = postTurnFold.end(ticket);
      if (stopped || ended === undefined) { return; }
      if (ended.disowned) {
        // Esc cancelled the summary call. Say what that left: nothing folded — unless the fold had
        // already landed (it was saving the folded transcript), which opens the history with the
        // summary it wrote.
        const opening = history[0];
        const landed = ran && opening !== headBefore && typeof opening?.content === "string"
          && opening.content.startsWith(COMPACT_SUMMARY_HEADER);
        h.onMessage({
          id: `autocompact-stopped-${createIdentifierSuffix()}`,
          role: "system",
          text: landed ? `${formatAutoCompactLandedAfterReleaseNote()}${receipt !== undefined ? `\n${receipt}` : ""}` : formatAutoCompactStoppedNote(),
        });
      } else if (failure !== undefined) {
        h.onMessage({ id: `autocompact-failed-${createIdentifierSuffix()}`, role: "system", text: `${formatAutoCompactFailedNote()}\n${formatSlashCommandFailure("/compact", failure.error, activeLocale())}` });
      } else if (receipt !== undefined) {
        h.onMessage({ id: `autocompact-receipt-${createIdentifierSuffix()}`, role: "system", text: receipt });
      }
      // Close the busy period the fold opened — or, after Esc released it, drain what submit()
      // held meanwhile. A model turn in flight owns the HUD (its own settle drains the queue), and
      // a command still running beside the fold ends the period itself when it finishes.
      const outcome = emitOwnerFinished(h);
      afterFold();
      if (!ended.disowned) {
        // A `/status` typed during the fold may still be running: advance beside it, never.
        if (outcome === "ended") { afterOwnedFold(); } else { goalAdvanceAtPeriodEnd = afterOwnedFold; }
      }
    })().catch((error: unknown) => {
      // Nothing above should throw (every step is caught); if the copy or a handler did, the fold
      // must still not become an unhandled rejection or strand the slot.
      emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(error));
    }).finally(() => {
      if (activeFoldSettlement === settlement) { activeFoldSettlement = undefined; }
    });
    activeFoldSettlement = settlement;
  };
  // The bottom-bar approval/patch mode (B1). Re-derived from the live operator state once start() runs.
  let modeFn: () => string = () => "on-request"; let answersFn = (): ChatOperatorState | undefined => undefined; const levelFacts = createLevelFacts(() => isGuardMissing({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }));
  // Phase Y — named permission mode get/set, bound to the live operator state in start(); until then, what the user chose.
  const startupPermissions = createStartupPermissions(options.args, { workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env, getLastWorkflowReceipt: () => lastWorkflowReceipt }, () => turnQueue, (text) => { handlers?.onMessage({ id: `mode-${createIdentifierSuffix()}`, role: "system", text }); }, () => handlers?.onTextReturned); let permissionModeFn: () => ChatPermissionMode = startupPermissions.mode;
  let setPermissionModeImpl: (mode: ChatPermissionMode) => void = () => {}; let endEditAnswersFn: () => void = () => {};
  // Browser autonomy uses the same live operator state as approval posture. It remains auto unless
  // explicitly changed through `/browser` or `--browser-approve`.
  let browserAutonomyFn: () => "auto" | "approve" = startupPermissions.browser;
  let setBrowserAutonomyImpl: (mode: "auto" | "approve") => void = () => {};
  let runtimeCapabilityManifest: ChatRuntimeCapabilityManifest | undefined;
  // The tool surface the runtime sends (bound at startup), so every rebuilt agent prompt agrees with it.
  let liveToolSurface: ChatToolSurface | undefined;
  // the chat's `--user`, resolved once at startup beside `workspaceId`; absent names no user.
  let userId: string | undefined;
  let liveRegisteredSlashCommandsFn: () => readonly string[] = () =>
    TUI_NATIVE_COMMANDS.map((command) => command.name);
  let liveSelfAwarenessMcpFn: () => {
    readonly servers: readonly OmegaTuiSelfAwarenessMcpServer[];
    readonly toolCount: number;
  } = () => ({ servers: [], toolCount: 0 });
  let liveSelfAwarenessForgedFn: () => readonly string[] = () => [];
  let liveSelfAwarenessInstructionFilesFn: () => {
    readonly loaded: readonly string[];
    readonly withheldCount: number;
  } = () => ({ loaded: [], withheldCount: 0 });
  let liveSelfAwarenessSandboxFn: () => {
    readonly mode: string;
    readonly isolated: boolean;
  } = () => ({ mode: "local workspace", isolated: false });
  let liveSelfAwarenessLearningFn: () => boolean = () => true;
  const factScope = () => ({ projectId: workspaceId, sessionId: currentSessionId(), agentId: CHAT_AGENT_ID, ...(userId !== undefined ? { userId } : {}) });
  let liveVerifyTree: VerifyTreeController | undefined;
  let liveTrajectDb: TrajectDbBridge | undefined;
  let liveTurnPriorTrajectoriesHint: string | undefined; let liveTurnCostFacts: string | undefined; const liveTurnPrompts = new ChatTurnPrompts(), chatBefore = new ChatBefore(); let liveChatBefore: string | undefined; let liveTurnFront = "", liveTurnSearchFront = ""; // what was put before the message of this turn out of memory
  let liveLivingMemory: LivingMemoryCoordinator | undefined;
  let liveMcpSmartRoutingFn: () => McpSmartRoutingPlan | undefined = () => undefined;
  let refreshLiveSelfAwareness: (() => void) | undefined;
  let adoptLateLiveMcpTools: (() => void) | undefined;
  let lastLiveSelfAwarenessKey = "";
  const liveSelfAwarenessSnapshot = (modelId = model || activeProviderId): OmegaTuiSelfAwarenessInput => {
    const mcp = liveSelfAwarenessMcpFn();
    const smartRouting = liveMcpSmartRoutingFn();
    const vtStats = liveVerifyTree?.getStats();
    const tdbStatus = liveTrajectDb?.getStatus();
    const lmTelemetry = liveLivingMemory?.telemetry();
    return {
      surface: "tui",
      registeredSlashCommands: liveRegisteredSlashCommandsFn(),
      model: modelId,
      workspacePath: options.workspaceRoot,
      permissionMode: permissionModeFn(),
      mcpServers: mcp.servers,
      mcpToolCount: mcp.toolCount,
      ...(smartRouting !== undefined ? {
        mcpSmartRouting: {
          active: smartRouting.active,
          deferredCount: smartRouting.deferredCount,
          totalMcpTools: smartRouting.totalMcpTools,
          savedTokens: smartRouting.savedTokens,
          savingsPct: smartRouting.savingsPct
        }
      } : {}),
      loadedSkills: liveLearnedSkills?.entries.map((entry) => entry.name) ?? [],
      forgedTools: liveSelfAwarenessForgedFn(),
      hooks: inspectTuiSelfAwarenessHooks(options.workspaceRoot, options.io.env ?? process.env),
      memory: {
        enabled: true,
        learningEnabled: liveSelfAwarenessLearningFn(),
        scopes: userId !== undefined && userId.length > 0 ? ["session", "user", "workspace"] : ["session", "workspace"],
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
      ...(vtStats !== undefined ? {
        verifyTree: {
          mode: vtStats.mode,
          ...(vtStats.lastReceipt !== undefined ? { lastVerdict: vtStats.lastReceipt.verdict } : {}),
          totalRuns: vtStats.totalRuns,
          totalRollbacks: vtStats.totalRollbacks
        }
      } : {}),
      ...(tdbStatus !== undefined ? (() => {
        const tdbUrl = ownField(tdbStatus, "url");
        return {
          trajectDb: {
            connected: tdbStatus.connected,
            ...(tdbUrl !== undefined ? { url: tdbUrl } : {}),
            storePath: tdbStatus.storePath,
            totalTrajectories: tdbStatus.totalTrajectories,
            recallEnabled: tdbStatus.recallEnabled
          }
        };
      })() : {}),
      instructionFiles: liveSelfAwarenessInstructionFilesFn(),
      sandbox: liveSelfAwarenessSandboxFn(),
      browser: {
        available: liveTools.some((tool) => tool.name === "browser_open"),
        autonomy: browserAutonomyFn(),
      },
      deployCliAvailable: true,
    };
  };
  // The session's language preference (`/language`, terminalPreferences.locale) wins over the
  // environment; startup binds this to the operator state and every turn and failure reads it anew.
  let localePreferenceFn: () => string | undefined = () => undefined;
  const activeLocale = (): OmegaLocale => resolveOmegaLocale(options.io.env ?? process.env, localePreferenceFn());
  const liveChatEnvironment = (
    modelId = model || activeProviderId,
    tuiSelfAwarenessDetail?: "compact" | "detailed",
  ): ChatOperatingEnvironment => {
    const replyLanguageInstruction = localeReplyInstruction(
      resolveOmegaReplyLocale(options.io.env ?? process.env, localePreferenceFn()),
    );
    return {
    cwd: options.workspaceRoot,
    date: new Date().toISOString().slice(0, 10),
    model: modelId,
    permissionMode: permissionModeFn(),
    ...(replyLanguageInstruction !== undefined ? { replyLanguageInstruction } : {}),
    ...(mentionSandbox !== undefined && (hasOwnTemporaryFolder ??= haveOwnTemporaryFolder(mentionSandbox)) ? { ownTemporaryFolder: true } : {}),
    browserAutonomy: browserAutonomyFn(),
    ...chatOrganAwarenessFromManifest(runtimeCapabilityManifest),
    ...(liveToolSurface !== undefined ? { toolSurface: liveToolSurface } : {}),
    ...(userId !== undefined ? { userId } : {}),
    tuiSelfAwareness: liveSelfAwarenessSnapshot(modelId),
    ...(tuiSelfAwarenessDetail !== undefined ? { tuiSelfAwarenessDetail } : {}),
    };
  };
  // The bottom-bar reasoning effort (M4): effective effort from operator state (fastMode wins).
  // A conservative quick-turn hint temporarily lowers only the active turn; it never mutates the
  // operator's persisted `/effort` posture and is cleared when that turn settles.
  let activeAutomaticTurnEffort: "low" | undefined;
  let effortFn: () => string = () => "balanced";
  // Model-aware effort (hoisted like effortFn; startup binds them to the operator state):
  //   effortStatusFn  the HUD fields — the level in use, the levels THIS model takes, its fast tier;
  //   effortChosenFn  whether a level has been picked (a model that runs on its own default gets one only then);
  //   speedFn         the request speed tier for the route (`ModelRequest.speed`), undefined = provider default.
  let effortStatusFn: () => Partial<TuiStatus> = () => ({ effort: effortFn() });
  let effortChosenFn: () => boolean = () => false;
  let speedFn: () => "fast" | "standard" | undefined = () => undefined;
  // The route the current model is served on, for the effort profile: the vendor, the OpenAI auth route
  // (the ChatGPT-account backend differs from the API), and whether the environment points the vendor elsewhere.
  // The provider in use says how OpenAI is reached (its route identity is the route the requests take), which
  // the Connect store alone cannot (a key from the environment is never stored); the store answers otherwise.
  let liveInnerProvider: ModelProvider | undefined;
  const liveEffortRoute = (): ChatEffortRoute => chatEffortRouteFor({
    model,
    providerId: activeProviderId,
    vendor: activeProvider,
    authMode: openAiAuthModeFromProvider(liveInnerProvider) ?? activeOpenAiAuthRoute.authMode,
    env: options.io.env ?? process.env,
  });
  // Whether the bottom status line is shown. Hoisted like modeFn/effortFn because `/statusline`
  // mutates the operator state from a different lexical scope; the HUD is on until startup binds it.
  let statuslineFn: () => boolean = () => true;
  // F30 — the display settings the App owns (theme / vim / verbose / raw). The App syncs them at mount,
  // which is BEFORE start() has built the operator state, so the latest value is held here and applied
  // the moment the operator state exists; after that each sync writes straight through.
  let displayPreferences: TuiDisplayPreferences | undefined;
  let applyDisplayPreferencesFn: () => void = () => {};
  // `/add-dir` / `/sandbox-add-read-dir` write `operatorState.extraReadDirs` and promise "active for
  // read/list operations in this process". The tool runtime is built BEFORE `operatorState`, so it
  // reads the dirs through this hoisted accessor (empty until startup binds it) — line mode passes
  // the same getter; the TUI passed none, so the receipt was false and reads there were still denied.
  let extraReadDirsFn: () => readonly string[] = () => [];
  let extraWritableDirsFn: () => readonly string[] = () => [];
  // D3 — hoisted accessor: runTurn lives in a different lexical scope than `operatorState`, so (mirroring
  // modeFn/effortFn) startup binds this to apply the operator control plane; identity until then.
  let applyOperatorFrameFn: (input: string) => string = (input) => input;
  // GATE-CT-018 · ask again — hoisted accessor: `submit` lifts the previous turns' write declines, but
  // the session's `operatorState` lives in startup's scope, so startup binds this; a no-op until bound.
  let liftDeclinedWritesFn: (message: string) => void = () => {};
  // D1 — hoisted accessor: runTurn can't see the session-scoped `refreshSessionCost` const directly, so
  // startup binds this to it; a no-op until bound (the same pattern as modeFn/effortFn).
  let refreshSessionCostFn: (usage?: TurnUsageTokens, cost?: ModelCallsCost) => void = () => {};
  let checkpointUsageFn: () => void = () => {};
  let currentUsageAccountingFn: () => ChatUsageAccounting | undefined = () => undefined;
  let cacheStatusFn: () => ReturnType<typeof chatCacheStatus> = () => undefined;
  // SOC-S2 — hoisted accessor to the session-scoped spend accumulator (task-tree and background lanes add to it;
  // a society checks its budgets before each member call); undefined until startup binds it.
  let sessionSpendFn: () => ChatSessionSpend | undefined = () => undefined;
  // The session's `/title` (or its resumed title) for the terminal title; startup binds it, undefined until then.
  let sessionTitleFn: () => string | undefined = () => undefined;
  // GATE-CMP-008 — hoisted accessor: `runTurn` must feed the SPEND sentinel the settled turn so
  // `--token-budget` / `--cost-budget-usd` actually engage on this (the default) surface. Startup
  // binds this to the session-scoped sentinel; a no-op until bound (same pattern as the accessors
  // above). Returns the budget-breach card to post to the transcript (with SOC-S2's line naming the
  // societies a budget stopped), or undefined when there is neither — the caller owns the emission.
  let observeSentinelTurnFn: (input: {
    readonly turn: number;
    readonly usage: { readonly inputTokens?: number; readonly outputTokens?: number; readonly totalTokens?: number } | undefined;
    /** The price of the turn's own calls; without it the usage is priced on the active route. */
    readonly cost?: ModelCallsCost;
    readonly actionSignature: string;
    readonly progressed: boolean;
  }) => string | undefined = () => undefined;
  const releaseRuntimeObservation = releaseRequiresHardIsolatedAgentCommands
    ? new TuiReleaseRuntimeObservationLedger({
        testOnly: false,
        mainAgentId: CHAT_AGENT_ID,
        releaseAttempt: releaseAttempt!,
        route: () => {
          const reasoningEffort = effortFn();
          assertTuiTerminalBenchReleaseRoute({
            backend: activeBackend,
            provider: activeProvider,
            providerId: activeProviderId,
            model,
            reasoningEffort,
            authRoute: activeOpenAiAuthRoute,
            hardIsolationProven: hardIsolatedAgentCommands,
          });
          return {
            backend: activeBackend,
            provider: activeProvider,
            providerId: activeProviderId,
            model,
            reasoningEffort,
            authMode: activeOpenAiAuthRoute.authMode,
            ...(activeOpenAiAuthRoute.oauthAccountBinding !== undefined
              ? { oauthAccountBinding: activeOpenAiAuthRoute.oauthAccountBinding }
              : {}),
          };
        },
      })
    : undefined;
  // A Terminal-Bench task is one benchmark trial even when its live TUI controller makes
  // multiple runtime runs. Transport retries remain attempts under their original operation,
  // and follow-up turns must not be mistaken for a second trial.
  let releaseBenchmarkTrialStarted = false;
  // Session summaries for the resume picker (SE1). Bound to the live session store once start() runs.
  let listSessionsFn: () => Promise<readonly ChatSessionSummary[]> = async () => {
    try {
      const records = options.io.sessionStore !== undefined
        ? await options.io.sessionStore.list()
        : await peekChatSessions(options.args, options.workspaceRoot);
      const projectId = resolveProjectId(options.args, options.workspaceRoot);
      const uid = resolveChatUserId(options.args);
      return chatSessionSummaries(records, projectId, "", uid);
    } catch {
      return [];
    }
  };
  // A session's persisted transcript as TUI messages (SE1b). Bound once start() runs.
  let loadTranscriptFn: (id: string) => Promise<readonly TuiMessage[]> = async () => [];
  // Per-tool-call args preview captured at call time, so the settled card can show command + output (ST2b).
  const toolArgs = new Map<string, string>();
  // Per-tool-call start time (UI-G6): set when a call goes "running" → an `elapsedMs` duration on completion,
  // so both the live lane AND the persisted card show "(1.2s)" (a codex/opencode-grade timing micro-interaction).
  const toolStart = new Map<string, number>();
  // Physical settlement can precede ordered onToolResult application when sibling reads fan out.
  // Preserve that instant so a fast Read/List card can become terminal while a slow Find sibling is
  // still running, without changing the runtime's ordered transcript-application boundary.
  const toolSettledAt = new Map<string, number>();
  // Approval-wait intervals (UI-G6 follow-up): a tool that parks on the approval overlay is NOT working —
  // the wait is the operator's, and counting it made a pending write read "(162s)". The interval is
  // subtracted from the tool's elapsed on settle (bounded: trimmed when nothing is running).
  const approvalWaits: { openedAt: number; closedAt: number }[] = [];
  // Recovery keeps only bounded, settled tool evidence. A continuation starts a fresh provider
  // operation and receives receipts, never the failed operation or a replayable journal.
  const turnToolTraceMessages: Message[] = [];
  const turnCommittedToolTrace = createCommittedToolTrace(boundedRecoveryMessage), turnWorkTrace = createCommittedToolTrace((message) => message);
  const turnToolTraceResults: ToolResult[] = [];
  // X-6 (b) — the per-run tool accumulator, kept so it can be OFFERED TO THE MODEL. The core
  // runtime's own `toolResults` array (runtime.ts) fed the screen and the evals and stopped there,
  // which is why "i asked status, it canno reply" was literally true. This ledger mirrors the same
  // events the tool cards are drawn from and is read by `harness_status.thisRun` — so the model can
  // answer "what are you doing / what failed" about its own run, mid-turn and on the next turn.
  const runActivityLedger = createChatRunActivityLedger();
  // W2-05 — the ACTIVE turn's in-flight governed shell command lines by tool-call id. interrupt()
  // turns these into kill-tree targets (command hints), so Esc kills the OS processes THIS turn
  // started — a background lane's identical spawn shape survives because its command line differs.
  const inFlightShellCommands = new Map<string, string>();
  // A provider can stream a tool call and then fail before the core runtime reaches execution (or
  // before it can return a ToolResult). The UI has already drawn that call as queued at that point.
  // Keep an independent presentation ledger so every such card gets one terminal failure instead
  // of spinning forever. This ledger is observational only: settling it never invokes a tool body.
  const outstandingForegroundToolCalls = new Map<string, {
    readonly name: string;
    readonly detail?: string;
    physicallyStarted: boolean;
    physicallySettled: boolean;
  }>();
  const settleOutstandingForegroundToolCalls = (output: string): void => {
    const settledAt = Date.now();
    for (const [id, call] of outstandingForegroundToolCalls) {
      const startedAt = toolStart.get(id);
      const elapsedMs = startedAt === undefined ? undefined : Math.max(0, settledAt - startedAt);
      if (call.physicallySettled) {
        // The terminal card and activity receipt were already published at the physical boundary.
        // Ordered apply may be waiting on a sibling, but an interrupt must not repaint completed work
        // as failed or include it in the discarded count.
        toolStart.delete(id);
        toolSettledAt.delete(id);
        inFlightShellCommands.delete(id);
        continue;
      }
      if (call.physicallyStarted) {
        runActivityLedger.recordToolResult({
          id,
          name: call.name,
          ok: false,
          error: output,
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        });
      }
      const printed = takeHeard(id);
      handlers?.onTool(saveLongToolOutput({
        id,
        name: call.name,
        state: "failed",
        ...(call.detail !== undefined ? { detail: call.detail } : {}),
        output,
        ...(printed !== undefined ? { printed } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      }, output));
      toolStart.delete(id);
      toolSettledAt.delete(id);
      inFlightShellCommands.delete(id);
    }
    outstandingForegroundToolCalls.clear();
  };
  const registerOutstandingForegroundToolCall = (
    call: ToolCall,
    id: string,
    detail: string,
  ): void => {
    if (detail.length > 0) { toolArgs.set(id, detail); }
    if (outstandingForegroundToolCalls.has(id)) return;
    outstandingForegroundToolCalls.set(id, {
      name: call.name,
      ...(detail.length > 0 ? { detail } : {}),
      physicallyStarted: false,
      physicallySettled: false,
    });
    turnToolTraceMessages.push({ role: "assistant", content: "", toolCalls: [call] });
    noteUnfinishedTurn();
    handlers?.onTool({
      id,
      name: call.name,
      state: "queued",
      ...(detail.length > 0 ? { detail } : {}),
    });
  };
  // T5 — the cancellable-lane registry for an OPERATOR `!cmd` quick shell, which runs OUTSIDE a
  // model turn and so was previously unreachable by interrupt() (Esc was a hard no-op while the HUD
  // said "working… Esc or Ctrl-C to interrupt"). Owns one AbortSignal per run — the sandbox kills
  // the spawned process group on abort — plus the epoch that disowns a cancelled run's late settle.
  const quickShellCancel = createQuickShellCancelRegistry();
  /**
   * f0000 — `/processes` shell rows. The governed process table lists only children whose env
   * provenance it can read, and on macOS `ps -E` hides the environment of platform binaries (`sh`,
   * `sleep`, …): `!sleep 6` read "0 active · nothing running right now" while the HUD said
   * "shell: sleep". The controller itself knows when two kinds of shell work are live — `!` quick
   * shells (their cancel registry) and this turn's shell tool calls that physically started — so they
   * are listed from there. A pid row (the only kind `k` may signal directly) wins when the table does
   * claim the same command (its words appear in order in the row's command line, the program possibly
   * path-qualified), so nothing is listed twice.
   */
  const liveShellJobs = (governed: readonly GovernedCommandRow[]): SnapshotShellJob[] => {
    const words = (text: string): string[] => text.replace(/["']/g, "").split(/\s+/).filter((word) => word.length > 0);
    const governedWords = governed.map((row) => words(row.command));
    const covers = (line: readonly string[], command: string): boolean => {
      const wanted = words(command);
      if (wanted.length === 0) return false;
      for (let start = 0; start + wanted.length <= line.length; start += 1) {
        const program = line[start]!;
        if ((program === wanted[0] || program.endsWith(`/${wanted[0]}`))
          && wanted.every((word, offset) => offset === 0 || line[start + offset] === word)) {
          return true;
        }
      }
      return false;
    };
    const coveredByPidRow = (command: string): boolean => governedWords.some((line) => covers(line, command));
    const isOwnLine = (index: number): boolean => quickShellCancel.liveRuns().some((run) => covers(governedWords[index]!, run.command));
    const quickShells = [...quickShellCancel.liveRuns(), ...quickShellCancel.withoutResult()]
      .filter((run) => run.noResult !== undefined || !coveredByPidRow(run.command))
      .map((run): SnapshotShellJob => ({
        id: `qs-${run.id}`,
        command: run.command,
        startedAt: new Date(run.startedAt).toISOString(),
        detail: "! shell", ...(run.noResult !== undefined ? { state: "failed", noResult: run.noResult, detail: `! shell · ${run.noResult}` } : {}),
      }));
    const toolShells = [...inFlightShellCommands]
      .filter(([id, command]) => {
        const call = outstandingForegroundToolCalls.get(id);
        return call !== undefined && call.physicallyStarted && !call.physicallySettled && !coveredByPidRow(command);
      })
      .map(([id, command]): SnapshotShellJob => {
        const started = toolStart.get(id);
        return {
          id: `tool-${id}`,
          command,
          ...(started !== undefined ? { startedAt: new Date(started).toISOString() } : {}),
          detail: COMMAND_OF_A_STEP,
        };
      });
    return [
      ...governed.map((row, index): SnapshotShellJob => ({
        id: `pid-${row.pid}`,
        ...commandRow(row, activeGovernedCommandLifecycles.get(ownedGovernedChildGroups.get(row.pgid)?.lifecycleId ?? -1)),
        ...(isOwnLine(index) ? { detail: "! shell" } : {}),
      })),
      ...quickShells,
      ...toolShells,
    ];
  };
  // A timer that never keeps the process alive — the cancel VERIFICATION waits on it, and a pending
  // verification must not be the reason `omega chat` refuses to exit.
  const waitUnref = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") { timer.unref(); }
  });
  // T8 — messages, slash commands and `!shell` runs submitted before the session finished starting wait
  // in the ONE turn queue, in the order they were sent. Held, never dropped: the App has already echoed
  // them, so discarding here would leave a visible line that never ran.
  // What must not wait its turn is in startup-hold.ts: a command that restricts, stops or cancels runs
  // before every waiting message, `/queue clear` and `/queue remove` act at once on what waits, and a
  // permission mode chosen now is in force before the first turn. If it cannot be, nothing is sent and
  // the messages go back into the message box.
  // X-7 — STARTUP FAILED AND THE PROMPT KEPT PROMISING. When `resolveChatStartupRuntime` refuses (or
  // start() throws), `ready` stays false forever — but `submit()`'s only false-`ready` branch is T8's
  // "still starting up — holding your message; it runs as soon as the session is ready", and
  // `dispatchSlash`'s is "still starting up — try again in a moment". Measured against the built CLI in
  // a PTY (`omega chat --backend vertex`): every message typed after a failed start got the T8 line, on
  // every turn, forever, while the status line already read `no backend`. The session had ALREADY given
  // up; the prompt said it hadn't. That is the dead prompt, and it is a lie, not just a silence.
  //
  // This holds the failure so both entry points can tell the truth and repeat the fix. It is set on BOTH
  // failure paths (refusal and thrown exception) because a person at the prompt cannot tell them apart.
  let startupFailure: StartupFailureCard | undefined;
  /** Settles when the memory is open, the start failed or the chat closed: a memory command sent before that waits for it. */
  let memorySettled: () => void = () => {};
  const memoryOpened = new Promise<void>((resolve) => { memorySettled = resolve; });
  let retryInFlight = false; const printConfigWarnings = createConfigWarningPrinter();
  let activeBootArgs: readonly string[] = options.args;
  /** This chat was opened again and runs on what it used before, which is no choice for new chats. */
  let onItsOwnRoute = false;
  /** Undefined for a provider that the host brings: it is no choice of the person, so nothing of it is kept. */
  const liveRoute = (): ChatSessionRoute | undefined => liveInnerProvider === undefined || options.io.provider !== undefined ? undefined : chatSessionRoute(activeProvider, model, liveInnerProvider);
  /** For a command that opens this chat again on what it runs on now. */
  const routeNow = (): { readonly backend: string; readonly model: string } | undefined => {
    const now = liveRoute();
    return now === undefined ? undefined : { backend: now.provider, model: now.model };
  };
  const offlineBridgeControllers = new Set<AbortController>();
  /**
   * X-8 — A RESUMED SESSION MUST LOOK RESUMED.
   *
   * `omega chat --session <id>` restores the record: `createChatSessionRuntime` returns the prior turns
   * and they go straight into the complete shared `history`; each model request may use a bounded view. The TUI painted none of
   * it. Measured against the built CLI in a PTY: a session whose `/history` printed
   * `1. user (turn 1): what is 17 plus 25?` / `2. assistant (turn 1): 42` came back to a transcript that
   * was visually EMPTY — welcome banner, blank chat, idle composer. The operator has no way to tell a
   * successful resume from a silently-fresh session except by running a command, and the natural reading
   * of a blank screen is "my conversation is gone".
   *
   * Captured at session bind (where the record is in scope) and painted once the session is ready.
   */
  let resumedTranscript: readonly TuiMessage[] = []; let resumedTurnCount: TranscriptTurnCount = { live: 0, summarized: 0, summaries: 0, uncountedSummaries: 0 }; // its turns, for the notice
  /** X-8b — the id the operator explicitly asked to resume, if any. Undefined for a normal fresh start. */
  const requestedSessionId = valueAfter(options.args, "--session");
  /**
   * Latch the failure, show the short card, and settle every message that was already held.
   *
   * The held messages matter: T8 holds a pre-ready submit BECAUSE the App has already echoed the user's
   * bubble, and a bubble that never runs is the one outcome T8 exists to prevent. When startup fails,
   * T8's drain (at `ready = true`) is never reached, so those bubbles sat in the transcript forever with
   * no reply and no explanation. They cannot run — so they get told so, by name.
   */
  const recordStartupFailure = (
    h: TuiEventHandlers,
    failure: StartupFailureCard,
    announce = true
  ): void => {
    startupFailure = failure;
    h.onStatus({ start: "ended" });
    memorySettled();
    // Printed ONCE at startup. A caller that already showed its own classified copy passes
    // `announce: false`; the card still backs every later "Not sent" reply.
    if (announce) {
      h.onMessage({ id: `sys-start-fix-${createIdentifierSuffix()}`, role: "system", text: formatStartupFailureCard(failure) });
    }
    // Held work is messages AND commands alike — all were echoed, none can run now. That includes
    // what the App queued itself while the HUD said "starting" (busy): those items would otherwise
    // sit in the ⏳ panel of a session that can never run them, with no word about it.
    // Messages go back into the message box. Commands are named: joined to a message, they would be text.
    // Prompts held from an earlier session were not sent now, so they stay in the queue and in its record.
    const work = turnQueue.takeWaiting();
    const returned = h.onTextReturned === undefined ? [] : work.filter((item) => item.run === undefined);
    const named = work.filter((item) => !returned.includes(item));
    const say = (text: string): void => { h.onMessage({ id: `sys-start-drop-${createIdentifierSuffix()}`, role: "system", text }); };
    if (named.length > 0) {
      say(`${named.length === 1 ? "The message or command" : `The ${named.length} messages/commands`} you sent while this was starting did NOT run and will not: ${nameHeldWork(named)}. Fix the problem above, restart, and send again — nothing was lost from your side.`);
      // Only their first words are named, and there is no message box here to give them back to.
      for (const item of named) { if (item.run === undefined) { say(`Your message in full:\n${item.input}`); } }
    }
    if (returned.length > 0) {
      say(returned.length === 1
        ? "The message you sent while this was starting did NOT run. It is back in the message box: fix the problem above, then send it again."
        : `The ${returned.length} messages you sent while this was starting did NOT run. They are back in the message box, in order: fix the problem above, then send them again.`);
      for (const item of returned) { h.onTextReturned?.(item.input); }
    }
  };
  // ── Per-command output + cancel scope (command-scope.ts) ─────────────────────────────────
  //
  // Backend slash commands, `!cmd` quick shells and the auto-compaction fold all write through ONE
  // capture io; each runs inside its own async scope, so its writes, its cancel signal (handed to it
  // by the composition's `getSignal`) and the model turn it asks for are its own, and a finished
  // command's scope is closed.
  const commandScopes = createCommandScopes({ clean: (raw) => stripDebugReceiptLinesUnless(cleanSlashOutput(raw), { verbose: displayPreferences?.verbose === true, env: options.io.env ?? process.env }) });
  // Unscoped callers get a throwaway buffer: nothing reads it, so nothing may accumulate in it.
  const currentCommandOutput = (): string[] => commandScopes.current()?.output ?? [];
  const writeCommandOutput = (value: string): void => { commandScopes.write(value); };
  // Post what a running command has printed so far (the plan card before its first step gate, the
  // diff before a write approval). The settle posts only the remainder.
  const flushCommandOutputBeforeQuestion = (h: TuiEventHandlers): void => {
    const text = commandScopes.takeBeforeQuestion();
    if (text === undefined) { return; }
    h.onMessage({ id: `cmd-progress-${createIdentifierSuffix()}`, role: "system", text });
  };
  // In-flight backend slash dispatches: one AbortController each, so interrupt() can stop them. With
  // the `!cmd` registry (quickShellCancel) it is also the record of which commands hold the busy
  // period — see busyPeriodCommands().
  const slashDispatches = createSlashDispatchRegistry();
  // Stopped dispatches that did not settle inside the cancel grace ("stopped waiting for /x"): when
  // one later resolves, its output is posted as a background result rather than dropped.
  const detachedSlashTickets = new Set<number>();
  // A long command's latest printed line becomes its HUD label ("running /compact · Compacting 14
  // earlier message(s)…"), so the working row shows progress instead of a bare verb for minutes.
  // Only a command still running after SLASH_PROGRESS_DELAY_MS gets one (a quick `/cost` never
  // flickers the HUD), and a command streaming output is throttled to one frame per interval.
  const SLASH_PROGRESS_DELAY_MS = 700;
  const SLASH_PROGRESS_MIN_INTERVAL_MS = 400;
  const SLASH_PROGRESS_MAX_CHARS = 64;
  const slashProgressReporter = (h: TuiEventHandlers, ticket: SlashDispatchTicket) => {
    const startedAt = Date.now();
    let latest: string | undefined;
    let shownLabel = "";
    let shownAt = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const emit = (): void => {
      pending = undefined;
      const running = slashDispatches.live().some((live) => live.id === ticket.id);
      if (stopped || modelTurnActive || !running || latest === undefined) { return; }
      const label = `running ${ticket.command} · ${latest}`;
      if (label === shownLabel) { return; }
      shownLabel = label;
      shownAt = Date.now();
      h.onStatus({ statusLabel: label });
    };
    return (chunk: string): void => {
      const lines = cleanSlashOutput(chunk).split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
      const last = lines[lines.length - 1];
      if (last === undefined) { return; }
      latest = last.length > SLASH_PROGRESS_MAX_CHARS ? `${last.slice(0, SLASH_PROGRESS_MAX_CHARS - 1)}…` : last;
      const now = Date.now();
      const due = Math.max(startedAt + SLASH_PROGRESS_DELAY_MS, shownAt + SLASH_PROGRESS_MIN_INTERVAL_MS);
      if (now >= due) {
        emit();
        return;
      }
      if (pending === undefined) {
        pending = setTimeout(emit, due - now);
        if (typeof pending.unref === "function") { pending.unref(); }
      }
    };
  };
  // Settle lane — who holds the busy period besides a model turn: backend commands the user
  // dispatched and `!cmd` runs (not serialised: a quick `/status` typed during a slow `/plan` runs
  // beside it), and the post-turn fold. "This command finished" is not "the busy period ended":
  // only the LAST owner to finish may emit the settle frame that drains the queue. The first to
  // finish used to emit it while the slow one still ran, draining a queued message into a model
  // turn that raced `/plan` or `/compact` on the same history.
  //
  // The cancel registries ARE the record: a command is an owner while its ticket is live, and a
  // cancel drops every ticket at once. So a command Esc stopped stops counting the moment
  // interrupt() releases the HUD — not when its process exits or its disowned promise settles
  // (a `!cmd` can take seconds to die) — and its late settle, disowned, emits nothing.
  const busyPeriodCommands = (): number =>
    slashDispatches.live().filter((ticket) => ticket.holdsHud).length + quickShellCancel.liveCommands().length;
  const quickShellHudLabel = (cmd: string): string => `shell: ${cmd.split(/\s+/)[0]}`;
  // A `/goal` loop iteration whose turn settled while a command (or the fold) still held the busy
  // period: its next iteration is submitted when the period really ends, never beside that owner.
  let goalAdvanceAtPeriodEnd: (() => void) | undefined;
  /** The label of whoever holds the busy period now that no model turn does, if anyone. */
  const busyPeriodHolderLabel = (): string | undefined => {
    if (postTurnFold.holdsHud()) { return AUTO_COMPACT_BUSY_LABEL; }
    const commands = slashDispatches.live().filter((ticket) => ticket.holdsHud);
    const command = commands[commands.length - 1]; // the most recent one
    if (command !== undefined) { return `running ${command.command}`; }
    const shells = quickShellCancel.liveCommands();
    const shell = shells[shells.length - 1];
    return shell === undefined ? undefined : quickShellHudLabel(shell);
  };
  /**
   * The HUD after Esc/Ctrl-C stopped what it could. Esc cancels every command and releases the
   * fold first, so this is `interrupted`; an owner still holding the period would keep its label so
   * input queues for it instead of racing it on the shared history. Never `settledTurn` — Esc holds
   * the queue (finding 29).
   */
  const interruptedFrame = (): Partial<TuiStatus> => {
    const stillRunning = busyPeriodHolderLabel();
    return stillRunning !== undefined
      ? { busy: true, statusLabel: stillRunning }
      : { busy: false, statusLabel: "interrupted" };
  };
  /** Esc: release the HUD from an owned fold (posting why). True when there was one to release. */
  const releaseFoldHud = (): boolean => {
    if (stopped || !postTurnFold.disown()) { return false; }
    handlers?.onMessage({ id: `autocompact-released-${createIdentifierSuffix()}`, role: "system", text: formatAutoCompactReleasedNote() });
    return true;
  };
  /**
   * One owner of the busy period (a command, a `!cmd`, the fold) just finished: emit the ONE frame
   * the HUD needs now. The rule, in order:
   *   - a model turn is live → only the operator refresh; the turn owns the HUD and drains itself;
   *   - another command or the fold still holds the period → hand the HUD back to ITS label (a quick
   *     `/status` during the fold used to leave "running /status" up until the fold ended);
   *   - a fold Esc released is still landing → `ready` WITHOUT a drain: submit() holds input for
   *     that fold, so draining now would only re-hold the item (behind the rest of the queue); the
   *     fold's own closing frame drains;
   *   - otherwise → the settle frame (`busy:false` + `settledTurn`) that ends the period.
   */
  const emitOwnerFinished = (h: TuiEventHandlers, extra: Partial<TuiStatus> = {}): BusyPeriodOwnerOutcome => {
    if (stopped) { return "stopped"; }
    const operator = { mode: modeFn(), ...effortStatusFn(), statusline: statuslineFn() };
    if (modelTurnActive) {
      h.onStatus(operator);
      return "turn";
    }
    const holder = busyPeriodHolderLabel();
    if (holder !== undefined) {
      h.onStatus({ busy: true, statusLabel: holder, ...operator });
      return "held";
    }
    if (postTurnFold.inFlight()) {
      h.onStatus({ busy: false, statusLabel: "ready", ...operator, ...extra });
      return "fold-landing";
    }
    h.onStatus({ busy: false, statusLabel: "ready", settledTurn: true, ...operator, ...contextHudFields(), ...extra });
    const advance = goalAdvanceAtPeriodEnd;
    goalAdvanceAtPeriodEnd = undefined;
    try {
      advance?.();
    } catch (error) {
      emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(error));
    }
    return "ended";
  };
  // OMEGA-QA-015 — a command may DECLARE that its result lands on another surface (`resultChannel`).
  // Bound when the composition is built; read at the dispatch site so a command that correctly writes
  // nothing to the command io is not reported as having "produced no output".
  let resolveSlashResultChannel: ((line: string) => ChatSlashResultChannel | undefined) | undefined;
  let answersSlashImpl: ((token: string) => boolean) | undefined;
  // Text questions and addressed approvals share one slot. The channel below is only a transport
  // for the question of the admitted owner, not a second source of prompt admission.
  const controlPrompts = createControlPromptSerializer();
  let connectorSetup: AbortController | undefined;
  let connectorSettingPrompt: string | undefined;
  const slashQuestions = createSlashQuestionChannel({
    readPrompt: () => {
      if (connectorSettingPrompt !== undefined) {
        const prompt = connectorSettingPrompt;
        connectorSettingPrompt = undefined;
        return prompt;
      }
      const output = currentCommandOutput();
      const prompt = cleanSlashOutput(output.join(""));
      output.length = 0;
      return prompt;
    }
  });
  const withTuiTextPrompt = createWithControlPrompt(controlPrompts, async (render, signal) => {
    if (signal.aborted) return undefined;
    render();
    if (signal.aborted) return undefined;
    const cancelQuestion = () => { slashQuestions.cancel(); };
    signal.addEventListener("abort", cancelQuestion, { once: true });
    try {
      return await slashQuestions.ask();
    } catch (error) {
      if (isSlashQuestionCancelled(error)) return undefined;
      throw error;
    } finally {
      signal.removeEventListener("abort", cancelQuestion);
    }
  });
  const withTuiQuestionSession: WithControlPrompt = (prompt, run) => withTuiTextPrompt(prompt, (session) => {
    slashQuestions.reset();
    return run(session);
  });
  const withSlashQuestionSession: WithControlPrompt = (prompt, run) => {
    const scope = commandScopes.current();
    return scope === undefined || options.headless === true ? Promise.resolve(undefined)
      : withTuiQuestionSession({ ...prompt, signal: scope.signal }, run);
  };
  // Before a plugin's server runs without limits: one typed question in place of the composer; Esc leaves it unanswered.
  const askPluginUnconfined: AskPluginUnconfined = (question) => withTuiQuestionSession({}, (session) =>
    readUnconfinedAnswer(question, (text) => session.readLine(() => { connectorSettingPrompt = text; })));
  let dispatchSlashImpl: ((line: string, autoCompactionSignal?: AbortSignal) => Promise<string | undefined>) | undefined;
  // T5 — the quick shell takes the cancelling signal: `sandbox.run` SIGTERMs (then SIGKILLs) the
  // spawned child's process group when it aborts, which is what makes Esc a real cancel here.
  let runShellImpl: ((cmd: string, signal?: AbortSignal, onNoResult?: (how: QuickShellNoResult) => void) => Promise<void>) | undefined;
  // Ruling 116: asked once before a team member's tool has its tests run (set in start(), where the approval gate is built).
  let approveForgedToolTestsImpl: ((tool: ForgedTool, tests: number) => Promise<ForgedToolTestApproval>) | undefined;
  let mentionSandbox: LocalSandbox | undefined, hasOwnTemporaryFolder: boolean | undefined; const chatSecrets = new Map<string, string>(); // `/secret` values of this chat, for the shell of each start
  let pinnedContexts: ChatPinnedContext[] = [];
  let abort: AbortController | undefined;
  // The input of the running turn, and of the last one that was stopped (Esc, a limit): `/continue` goes on with that one,
  // from its steps in the conversation (turn-work.ts). A new message, and `/continue` itself, clear it.
  let activeTurnInput: string | undefined;
  let lastInterruptedInput: string | undefined; let interruptedRows: readonly Message[] = []; // that turn in `history`: `/continue` runs it only while the chat still has it
  /** What `/continue` goes on with. In a chat that was opened again, or after an error, its last rows say it. A message that waits for a key goes first: it is sent without being asked for. */
  const resumableInput = (): string | undefined => lastInterruptedInput !== undefined && keepsInterruptedTurn(history, interruptedRows)
    ? lastInterruptedInput : !keylessFallback && heldKeylessTasks.length > 0 ? undefined : turnToGoOn(history)?.message;
  // Coordination events emitted by a scheduled turn must not wake another scheduled turn: that is
  // self-triggered churn, not progress. Keep the origin only for the live turn; interruption and
  // settlement clear it before the next operator input can arrive.
  let activeTurnOrigin: "scheduled" | "operator" | undefined;
  let scheduledTurnCycleNoticeShown = false;
  // A background lane outlives the scheduled turn that launched it. Remember that causal edge
  // until settlement so its later background:* event cannot restart the same coordination cycle.
  const scheduledBackgroundTaskIds = new Set<string>(); const settledLanes = new SettledLaneResults(); // results for the person's next message
  const suppressScheduledCoordinationEvent = (scheduler: SchedulerService, event: string, causedByScheduledWork = false): boolean => {
    if ((!causedByScheduledWork && activeTurnOrigin !== "scheduled") || !scheduler.list().some((task) => (
      task.status === "waiting" && task.trigger.kind === "event" && task.trigger.event === event
    ))) return false;
    if (!scheduledTurnCycleNoticeShown) {
      scheduledTurnCycleNoticeShown = true;
      handlers?.onMessage({
        id: `scheduled-cycle-${createIdentifierSuffix()}`,
        role: "system",
        text: "Coordination cycle paused: scheduled work emitted its own event without advancing the task."
      });
    }
    return true;
  };
  // TURN OWNERSHIP (adversarial findings 1/3/9/11/13/21/29/30) — one root cause, one mechanism: the
  // shared mutable turn state above (abort/turnAcc/turnToolCalls/…) belongs to exactly ONE submitted
  // turn at a time. Every submit takes the next epoch; every async completion path (the submit
  // catch/finally, interrupt) may only settle shared state / end the stream / flip the HUD while it
  // still OWNS the current epoch. interrupt() disowns the in-flight turn, so a late-settling aborted
  // run can never finalize a successor's stream, post its abort error, or re-trigger the queue drain.
  let turnEpoch = 0;
  // True only while a MODEL turn is in flight (distinct from command-busy: a backend slash or !shell
  // running mid-turn must never emit the busy:false "ready" frame that drains the queue — finding 1/9).
  let modelTurnActive = false; let turnBegan = 0;
  // W4-09 — OS sleep inhibitor: hold the machine awake while a model turn OR a background lane is in
  // flight, release the instant nothing is. Pure policy + platform command table live in
  // sleep-inhibitor.ts; here we inject the real `spawn` (stdio ignored, watching our own pid so a
  // crash can't leak a caffeinate) and a single status-line note when the inhibitor binary is missing.
  const sleepInhibitor = createSleepInhibitor({
    spawn: (command, args) => spawn(command, args, { stdio: "ignore", windowsHide: true }),
    platform: process.platform,
    watchPid: process.pid,
    reason: "Omega is running a long turn",
    // Only a real interactive terminal session (a human waiting on a long task) should hold the
    // machine awake — non-TTY runs (the gateway turn-server, tests, headless boxes that don't idle-
    // sleep) never spawn an inhibitor. Opt out with OMEGA_NO_SLEEP_INHIBITOR=1 or --no-sleep-inhibitor.
    enabled: process.stdout.isTTY === true
      && (options.io.env ?? process.env)["OMEGA_NO_SLEEP_INHIBITOR"] !== "1"
      && !options.args.includes("--no-sleep-inhibitor"),
    // Shown once in the status line, never as a chat line: the transcript holds only the conversation
    //. The next HUD update replaces it.
    onUnavailable: (text) => { handlers?.onStatus({ statusLabel: text }); },
  });
  // Reconcile the hold against LIVE work: a turn in flight, or any running background lane. Called at
  // turn start, on the settle frame, on interrupt, on lane settle, and on teardown — sync() is
  // idempotent so the extra calls never double-spawn, and it releases the moment both are zero.
  const refreshSleepInhibitor = (): void => {
    sleepInhibitor.sync({
      // The post-turn 90% fold is a model call rewriting the history: the machine stays awake for
      // it exactly as for the turn (its end refreshes this again).
      modelTurnActive: modelTurnActive || postTurnFold.inFlight(),
      runningLanes: backgroundRuntime === undefined
        ? 0
        : backgroundRuntime.tasks.filter((t) => t.status === "running").length,
    });
  };
  // W2-02 — mid-turn STEER registry. Enter-while-busy registers a steer here; it is folded into
  // `history` at the next tool-result boundary INSIDE the owning turn (never a second submit). Esc
  // flushes it back to the composer. Pure state machine (see steer-delivery.ts) — this file only
  // drives the register/deliver/flush lifecycle at the runtime-loop io seam.
  const steerRegistry = createSteerRegistry();
  let turnAcc = ""; let withdrawnCutAnswer: WithdrawnCutAnswer | undefined;
  // For the opt-in turn-timing sample: when this turn's first answer text streamed, and the run time
  // of its settled tools (approval waits excluded).
  let turnFirstStreamAtMs: number | undefined;
  let turnToolTimeMs = 0;
  // turnAcc length up to which on-screen answer text was already labelled as progress.
  let progressLabelledLen = 0;
  // The undo stack holds no file a shell command wrote. Each turn that wrote files through the shell is remembered with
  // the depth of the stack at its end, so /undo can tell that the latest turn is one it cannot revert instead of
  // silently reverting an older turn.
  const shellWriteTurns: Array<{
    readonly turn: number;
    readonly paths: readonly string[];
    readonly reply: ChatEditReply;
    readonly depth: number;
    /** An /undo of the other changes of the turn has named these files. */
    named?: true;
  }> = [];
  // Each file's text from before the turn first touched it (`null` = absent), so the turn's diff stat is
  // computed from before/after text outside Git instead of "whole file added".
  let turnBaselines = new Map<string, string | null>();
  // A candidate-resolution envelope is runtime evidence, not assistant prose. Once the society
  // boundary arms it, retain a marker-length tail so a provider cannot expose the envelope merely
  // by splitting the marker across stream chunks. The settled RunOutput still carries the complete
  // block for host validation; only the user-facing live stream is filtered here.
  let candidateResolutionStreamBoundaryActive = false;
  let candidateResolutionStreamTail = "";
  let candidateResolutionStreamHidden = false;
  const appendVisibleStreamDelta = (delta: string, h: TuiEventHandlers): void => {
    if (delta.length === 0) return;
    turnFirstStreamAtMs ??= Date.now();
    turnAcc += delta;
    // High-risk answers remain provisional until their terminal resolution receipt is durable.
    // Retain the text for runtime validation/recovery, but never expose even the pre-envelope
    // candidate through the transient stream. The accepted answer is published once, below, only
    // after the strict receipt write succeeds.
    if (!candidateResolutionStreamBoundaryActive) h.onStreamDelta(delta);
  };
  const flushCandidateResolutionStreamTail = (h: TuiEventHandlers, resetHidden = true): void => {
    if (!candidateResolutionStreamHidden && candidateResolutionStreamTail.length > 0) {
      appendVisibleStreamDelta(candidateResolutionStreamTail, h);
    }
    candidateResolutionStreamTail = "";
    if (resetHidden) candidateResolutionStreamHidden = false;
  };
  const appendCandidateResolutionAwareDelta = (delta: string, h: TuiEventHandlers): void => {
    if (!candidateResolutionStreamBoundaryActive) {
      appendVisibleStreamDelta(delta, h);
      return;
    }
    h.onStreamHeld?.(delta.length); if (candidateResolutionStreamHidden) return; // held, not shown: the activity line still sees a live stream
    const combined = candidateResolutionStreamTail + delta;
    const markerIndex = combined.indexOf(SOCIETY_CANDIDATE_RESOLUTION_MARKER);
    if (markerIndex >= 0) {
      appendVisibleStreamDelta(combined.slice(0, markerIndex), h);
      candidateResolutionStreamTail = "";
      candidateResolutionStreamHidden = true;
      return;
    }
    const safeChars = Math.max(0, combined.length - SOCIETY_CANDIDATE_RESOLUTION_MARKER.length + 1);
    appendVisibleStreamDelta(combined.slice(0, safeChars), h);
    candidateResolutionStreamTail = combined.slice(safeChars);
  };
  const takenBack = createTakenBack();
  // The foreground run opts into provisional read-only verifier streaming (live-controller-stream-draft.ts). A
  // retracted provisional draft leaves `turnAcc` and the live region; text already settled as its own block, a
  // failed run's partial (settled below with its cut-off marker) and a held draft that never published are kept.
  // A mid-answer stream cut the runtime resends (STREAM_CUT_AFTER_OUTPUT_REASON) withdraws the same way, with its
  // own notice: the half-shown reply is replaced by the resend's, never shown twice.
  const withdrawRetractedStreamDraft = (
    draft: { withdraw(reason: string | undefined, accumulatedLength: number, settledLength: number): ProvisionalStreamWithdrawal | undefined },
    event: ModelStreamEvent,
    h: TuiEventHandlers,
    notice?: string,
  ): ProvisionalStreamWithdrawal | undefined => {
    const reason = streamRetractionReason(event.metadata);
    const withdrawal = draft.withdraw(reason, turnAcc.length, uiSettledLen);
    if (withdrawal === undefined) return undefined;
    // A held candidate-resolution tail belonged to the withdrawn draft too; the next draft is screened afresh.
    candidateResolutionStreamTail = "";
    candidateResolutionStreamHidden = false;
    if (withdrawal.keepLength >= turnAcc.length) return withdrawal;
    const retainedUnsettled = turnAcc.slice(uiSettledLen, withdrawal.keepLength);
    const draftText = turnAcc.slice(withdrawal.keepLength);
    turnAcc = turnAcc.slice(0, withdrawal.keepLength);
    if (progressLabelledLen > turnAcc.length) progressLabelledLen = turnAcc.length;
    if (!withdrawal.painted) return withdrawal;
    const { kept, line } = notice === undefined ? takenBack(turn, reason, draftText) : { kept: undefined, line: notice };
    if (kept !== undefined) {
      // Like an answer that the check refused: it stays, and what follows stands below it.
      h.onMessage({ id: `refused-answer-${createIdentifierSuffix()}`, role: "assistant", text: retainedUnsettled + kept });
      h.onMessage({ id: `went-on-${createIdentifierSuffix()}`, role: "system", text: line });
      refusedAnswers.wentOn(retainedUnsettled + kept, reason);
      uiSettledLen = turnAcc.length;
      return withdrawal;
    }
    h.onMessage({
      id: `stream-withdrawn-${createIdentifierSuffix()}`,
      role: "system",
      text: line,
      // Discard is a stream-control effect, not an optional verbose receipt.
      liveStream: "discard",
    });
    if (retainedUnsettled.length > 0 && !candidateResolutionStreamBoundaryActive) h.onStreamDelta(retainedUnsettled);
    return withdrawal;
  };
  // Keep streamed reasoning isolated to its owning turn; this feeds the live thinking panel and a
  // short status phrase without allowing an unbounded provider stream to grow in memory.
  let turnReasoning = "";
  let turnReasoningStartedAt: number | undefined;
  const settledReasoning = (): Pick<TuiMessage, "reasoning" | "reasoningDurationMs"> => {
    if (turnReasoning.length === 0) return {};
    const durationMs = turnReasoningStartedAt === undefined
      ? undefined
      : Math.max(0, Date.now() - turnReasoningStartedAt);
    return { reasoning: turnReasoning, ...(durationMs !== undefined ? { reasoningDurationMs: durationMs } : {}) };
  };
  // UXC-8 — how much of `turnAcc` has been SETTLED into the UI as an assistant block. The narration that precedes
  // a tool call is flushed as its own message BEFORE the tool card (so the turn reads top-to-bottom). `turnAcc`
  // remains a live/recovery trace only; the runtime's accepted RunOutput is the sole final-answer authority.
  let uiSettledLen = 0;
  // `/rewind` runs in the backend chat. Its backup is in this store, so /redo asks here when no /undo is left to redo.
  let rewindCheckpoints: RewindCheckpointStore | undefined;
  const structuredEditUndoStack: ChatEditDelta[] = [], filesRead = new FilesRead();
  const structuredEditRedoStack: ChatEditDelta[] = [];
  /** The answer that is running, or that a command started: /undo takes all its file changes back at once. */
  let editReply: ChatEditReply = { turn: 1 }; let lastMessage: ChatEditReply | undefined; const messageReplies: ChatEditReply[] = [];
  /** The answer of each row of the open chat. A chat that is opened has new rows, so this never reaches into another one. */
  const answerOfRow = new WeakMap<Message, AnswerOfMessage>();
  /** The newest message, when all it did to files it did with commands. */
  const turnOfCommandsOnly = (): (typeof shellWriteTurns)[number] | undefined => {
    const newest = structuredEditUndoStack.at(-1)?.reply;
    while (shellWriteTurns.at(-1)?.named === true && shellWriteTurns.at(-1)!.reply !== newest) shellWriteTurns.pop();
    const last = shellWriteTurns.at(-1);
    return last !== undefined && structuredEditUndoStack.length <= last.depth && newest !== last.reply ? last : undefined;
  };
  const filesOfCommands = (reply: ChatEditReply | undefined): typeof shellWriteTurns =>
    shellWriteTurns.filter((entry) => entry.reply === reply || (entry.named !== true && entry.turn > (reply?.turn ?? 0)));
  /** The messages of this chat with their place in the history, as the screen numbers them: a scheduled prompt or a step of a plan has a number too. */
  const messageRows = () => history.flatMap((message, index) =>
    message.role !== "user" || typeof message.content !== "string" || opensNoTurn(message.content) || !opensTranscriptTurn(message)
      ? [] : [{ message, index, text: typedWords(message.content), answer: answerOfRow.get(message) }]);
  /** A message begins. Its row stands in the history already; a message that is tried again keeps its row and its first number. */
  const noteSent = (text: string): void => {
    const reply = beginReply(turn + 1, text);
    editReply = lastMessage = reply;
    messageReplies.push(reply);
    const row = history.filter(({ role }) => role === "user").at(-1);
    if (row !== undefined) answerOfRow.set(row, { reply, since: answerOfRow.get(row)?.since ?? reply.nth ?? 0 });
  };
  const rewindOptions = (point: RewindPoint): RewindFilesOptions => ({
    ...placeOf(messageRows().map(({ answer }) => answer), point.turn - 1),
    workspaceRoot: options.workspaceRoot, replies: messageReplies, byCommands: shellWriteTurns,
  });
  let lastForgottenRecords: MemoryRecord[] = [];
  /** The same words in chats, when nothing that was saved has them. */
  const tellChatsWithWords = async (query: string): Promise<void> => {
    if (memoryStore === undefined) return;
    const lines = chatsWithWordsLines(await chatsWithWords(memoryStore, query), query);
    if (lines.length > 0) handlers?.onMessage({ id: `forget-chats-${createIdentifierSuffix()}`, role: "system", text: `◇  ${lines.join(" ")}` });
  };
  /** `/forget` in a chat without `--user` also says how many matching records belong to named users. */
  const tellNamedUserMatches = async (query: string): Promise<void> => {
    if (memoryStore === undefined) return;
    const count = await countForgetMatchesOfNamedUsers(memoryStore, query, { projectId: workspaceId, ...(userId !== undefined ? { userId } : {}) }).catch(() => 0);
    if (count > 0) handlers?.onMessage({ id: `forget-named-users-${createIdentifierSuffix()}`, role: "system", text: `◇  ${namedUserRecordsLine(count)}` });
  };
  let pendingBackgroundMerge: ChatPendingBackgroundMerge | undefined;
  let pendingSubmittedTurnRouteText: string | undefined;
  // Phase V — scheduler: a deps-injected service (file-backed) + a wall-clock tick + the App-supplied fire handler
  // (which enqueues the prompt as a real turn). Lazily built so the controller's scheduler methods work pre-start.
  let schedulerService: SchedulerService | undefined;
  let scheduledFireHandler: ((prompt: string, origin: "scheduled", workflow?: ScheduledWorkflowTarget) => void) | undefined;
  let isReservedWorkflowCommand = (_command: string): boolean => false;
  // Until startup binds the registry, no fired scheduled workflow is run.
  let runsSavedWorkflowFn: ((line: string, command: string) => boolean) | undefined; // none until the commands are there
  // GATE-CT-018 — prompts a scheduled task handed to the App to run as a turn (directly or through its
  // queue). Such a turn is the HOST speaking, not the operator: `submit` must not let it lift the
  // declined writes of earlier turns (a model can schedule a prompt). Consumed when the turn starts.
  // Each prompt carries the origin "scheduled" (to the fire handler, and to `submit` through this count by text): it
  // is not the operator's turn, and nothing that marks an operator's turn holds it.
  const scheduledTurnInputs = new Map<string, readonly string[]>(); // the ids of the tasks handed over
  let stopSchedules: (() => void) | undefined;
  // The TUI approval card, once the runtime has built it: a command monitor that needs a person is
  // confirmed here at creation (undefined before start → such a monitor is refused, never unasked).
  let scheduleMonitorConfirm: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined; const refusedTeamChanges = createRefusedTeamChanges(options.headless !== true, (mode) => levelInFolder(mode, { workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }));
  // W3-02 — the elicitation controller: MCP `elicitation/create` → durable permission queue + native
  // form, with an out-of-band poll draining `omega permissions approve|reject` back into a still-open
  // form. Built up-front (the App narrows `elicitation` out via `tuiElicitationOf`); the poll ticks
  // only while a request is open so an idle session never touches the queue file.
  const elicitationController: TuiElicitationController = createTuiElicitationController({
    store: openElicitationQueue(options.workspaceRoot, options.io.env ?? process.env),
    sessionId: () => currentSessionId(),
    emitReceipt: (line) => handlers?.onMessage({ id: `elicit-${createIdentifierSuffix()}`, role: "system", text: line })
  });
  // Connect the core MCP callback to the same controller the App uses for its form overlay. This
  // is passed to every production MCP client, so both stdio elicitation/create and HTTP
  // input_required rounds reach the TUI instead of the core "cannot collect input" fallback.
  const mcpElicitation: McpElicitationOptions = {
    ask: async ({ message, requestedSchema }, context) => {
      const result = await elicitationController.requestElicitation({
        serverName: context.server,
        message,
        requestedSchema,
        signal: context.signal
      });
      return result.action === "accept"
        ? { action: "accept", content: result.content ?? {} }
        : { action: result.action };
    }
  }; const shownMcpWarnings = new Set<string>(); // each text once: a second server or a restart says the same
  let elicitationPollTimer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    if (elicitationController.pendingElicitations().length > 0) {
      void elicitationController.pollElicitations();
    }
  }, 1500);
  elicitationPollTimer.unref();
  // Phase N-FLEET forge — persisted inline-code forged tools that COMPOUND across sessions. Loaded into the chat
  // tool set at start; society members forge them (as text), extracted+persisted after a turn. SECURITY: forged code
  // runs in a DEDICATED, ENV-SCRUBBED sandbox (`inheritEnv:false` → minimalProcessEnv: PATH/HOME only, NO API keys /
  // connect.json path), so an obfuscated `process['en'+'v']` read that the admission regex can't catch finds NO
  // secrets in the process. (Network/fs confinement is a named follow-up via node --permission flags.)
  const forgedToolStore = new ForgedToolStore(resolveForgedToolStorePath(options.workspaceRoot));
  // Forged code is scrubbed-env, but it is still a process admission and must carry the same
  // provenance token and shutdown ownership as every normal chat sandbox command.
  const forgeSandbox = wrapGovernedSandbox(
    guardCompileCacheFrom(new LocalSandbox({ mode: "local", root: options.workspaceRoot, inheritEnv: false }))
  );
  // The repo's `.omega` stores are read only in a trusted folder (`workspaceOmegaStoresTrusted`, read fresh). In any
  // other folder the scheduler holds this session's own schedules only, and it is rebuilt when the answer changes.
  const omegaStoresTrusted = (): boolean => workspaceOmegaStoresTrusted({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env });
  let schedulerBuiltTrusted = false;
  /** A task of a chat whose words may not go to this one's model stays due for a chat there. Said once for each. */
  const toldToWait = new Set<string>(), scheduleWaitsHere = (task: ScheduledTask): boolean => {
    const isElsewhere = !wordsOfChats.admitsPlanned(ownField(task, "ranAt"));
    if (!isElsewhere && !waitsForItsWorkflow(task, runsSavedWorkflowFn ?? (() => false))) return false;
    const isDue = dueTasks([task], Date.now()).length > 0 && (isElsewhere || runsSavedWorkflowFn !== undefined);
    if (isDue && handlers !== undefined && !toldToWait.has(task.id)) {
      toldToWait.add(task.id);
      handlers.onMessage({ id: `sched-waits-${task.id}`, role: "system", text: safeTuiText(isElsewhere ? scheduleWaitsNotice(task, model) : waitingWorkflowNotice(task)) });
    }
    return true;
  };
  const getScheduler = (): SchedulerService => {
    const trustedNow = omegaStoresTrusted();
    if (schedulerService === undefined || trustedNow !== schedulerBuiltTrusted) {
      // `schedulerBuiltTrusted` is set below, once the file is read: until then each call tries again.
      const reportedScheduleRefusals = new Set<string>();
      schedulerService = new SchedulerService({
        now: () => Date.now(),
        place: wordsOfChats.goesTo, waits: scheduleWaitsHere,
        admit: (task) => {
          const refusal = scheduledLineRefusal(task.prompt);
          if (refusal === undefined) return true;
          // Report the skip without notifying or tagging it as a real turn.
          if (handlers !== undefined && !reportedScheduleRefusals.has(task.id)) {
            reportedScheduleRefusals.add(task.id);
            handlers.onMessage({ id: `sched-skip-${task.id}`, role: "system", text: refusal });
          }
          return false;
        },
        run: (task) => {
          // W2-15 — a fired schedule is notify-worthy: you may be away from the terminal entirely.
          // Saved workflow schedules are routed through the live slash registry; ordinary schedules remain plain prompt text.
          if (task.workflow !== undefined) {
            const admitted = scheduledWorkflowLine(task.workflow, runsSavedWorkflowFn ?? (() => false));
            if (admitted === undefined) {
              handlers?.onMessage({ id: `sched-refused-${task.id}-${createIdentifierSuffix()}`, role: "system", text: `⏰ scheduled task ${task.id} not run: its workflow is not a loaded saved workflow. Save it and schedule it again.` });
              return;
            }
            notifyRouter({ kind: "schedule-fired", taskId: task.id, prompt: `workflow ${admitted.line}` });
            if (scheduledFireHandler !== undefined) {
              scheduledFireHandler(task.prompt, "scheduled", admitted.workflow);
            }
            return;
          }
          const refusal = scheduledPromptRefusal(task.prompt);
          if (refusal !== undefined) {
            handlers?.onMessage({ id: `sched-refused-${task.id}-${createIdentifierSuffix()}`, role: "system", text: `⏰ scheduled task ${task.id} not run: ${refusal}.` });
            return;
          }
          notifyRouter({ kind: "schedule-fired", taskId: task.id, prompt: task.prompt });
          if (scheduledFireHandler !== undefined) {
            const key = task.prompt.trim();
            scheduledTurnInputs.set(key, [...(scheduledTurnInputs.get(key) ?? []), task.id]);
            scheduledFireHandler(task.prompt, "scheduled", task.workflow);
          }
        },
        // Monitor evaluator: V.2a file existence (read-only); V.2b a command's success via the GOVERNED sandbox
        // (same policy as `!shell`). The re-entrancy guard in tickMonitors prevents a slow command piling up.
        evaluateMonitor: async (check) => {
          if (check.kind === "file-exists") return existsSync(path.resolve(options.workspaceRoot, check.path));
          if (check.kind === "command") {
            const sandbox = mentionSandbox;
            if (sandbox === undefined) return false; // sandbox not ready (pre-start)
            // Re-inspected every tick (the verdict depends on the filesystem): a refusal, or a factor
            // nobody confirmed, ENDS the monitor with a visible note instead of retrying as "not met".
            const verdict = await checkMonitorTick(check, (command) => sandbox.inspectCommand(command), scheduleToolRules(sandbox));
            if (!verdict.run) return { stop: verdict.stop };
            const res = await sandbox.run({ command: "sh", args: ["-c", check.command] });
            return res.exitCode === 0;
          }
          if (check.kind === "url") {
            // A url monitor is a host-side fetch: refused in a folder that is not trusted.
            if (!omegaStoresTrusted()) return { stop: "url monitors run only in a trusted folder." };
            // V.2c — fire when the URL is reachable (2xx). Read-only GET via the injected/global fetch.
            const doFetch = options.io.fetch ?? globalThis.fetch;
            if (doFetch === undefined) return false;
            try {
              const res = await doFetch(check.url, { method: "GET" });
              return res.ok;
            } catch { return false; }
          }
          return false;
        },
        onPersistenceFailure: (reason) => { handlers?.onMessage({ id: `sched-unsaved-${createIdentifierSuffix()}`, role: "system", text: scheduleNotSavedNotice(reason) }); },
        onMonitorStopped: (task, reason) => {
          handlers?.onMessage({ id: `sched-stop-${task.id}-${createIdentifierSuffix()}`, role: "system", text: `⚠ monitor ${task.id} stopped: ${reason}` });
        },
        ...(schedulerService !== undefined ? { previous: schedulerService } : {}),
        store: workspaceScheduledTaskStore(options.workspaceRoot, options.io.env ?? process.env, (text) => handlers?.onMessage({ id: `sys-schedules-not-saved-${createIdentifierSuffix()}`, role: "system", text: `⏰ ${safeTuiText(text)}` }), resolveChatUserId(options.args))
      }); schedulerBuiltTrusted = trustedNow;
    }
    return schedulerService;
  }; let toldSchedulesUnreadable = false; const schedulerIfReadable = (): SchedulerService | undefined => { try { return getScheduler(); } catch (error) { if (!toldSchedulesUnreadable && handlers !== undefined) { toldSchedulesUnreadable = true; handlers.onMessage({ id: "sys-schedules-unreadable", role: "system", text: schedulesUnreadableText(error) }); } return schedulerService; } };
  // A run this window took goes on while it is the running turn or its prompt still waits in the queue. Two tasks can
  // have the same prompt, so the running turn is known by the id of its task (of several, when they shared one queued copy).
  let scheduledRunIds: readonly string[] = [];
  const queuedCopies = (prompt: string): number => turnQueue.snapshot().items.filter((item) => item.input === prompt).length;
  const isScheduledTurn = ({ id }: ScheduledTask): boolean => activeTurnOrigin === "scheduled" && scheduledRunIds.includes(id);
  const isQueuedRun = ({ id, prompt }: ScheduledTask): boolean => queuedCopies(prompt.trim()) > 0 && scheduledTurnInputs.get(prompt.trim())?.includes(id) === true;
  const settleScheduledRuns = (): void => schedulerService?.settle((task) => isScheduledTurn(task) || isQueuedRun(task));
  // What the scheduled turn has done: nothing yet, its first card is open ("asking"), or something ("begun").
  let scheduledRun: "idle" | "asking" | "begun" = "idle";
  const markScheduledRun = (next: "asking" | "begun"): string | undefined => {
    if (activeTurnOrigin !== "scheduled" || scheduledRun === "begun" || scheduledRun === next) return undefined;
    const saved = scheduledRun === "idle" && next === "begun" // the task is saved as taken already
      ? undefined : schedulerService?.setAsking(isScheduledTurn, next === "asking");
    if (saved === undefined) scheduledRun = next;
    return saved;
  };
  // Every schedule is created through here: a command monitor is inspected by the sandbox and, when
  // it needs a person, confirmed on the approval card first (`schedule-monitor-admission.ts`).
  const admitAndSchedule = async (spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }, origin: MonitorOrigin): Promise<ScheduledTask> => {
    if (spec.workflow !== undefined && resolveSavedWorkflowTarget(options.workspaceRoot, spec.workflow.command, options.io.env ?? process.env, isReservedWorkflowCommand) === undefined) {
      throw new ScheduleRefusedError(`not scheduled: saved workflow ${spec.workflow.command} was not found or is invalid.`);
    }
    if (spec.trigger.kind === "monitor" && spec.trigger.check.kind === "url" && !omegaStoresTrusted()) {
      throw new ScheduleRefusedError("not scheduled: this folder is not trusted, so url monitors are refused. Trust it with /trust to use them.");
    }
    const sandbox = mentionSandbox;
    const trigger = await admitScheduleTrigger(spec.trigger, {
      inspect: sandbox === undefined ? undefined : (command) => sandbox.inspectCommand(command),
      confirm: scheduleMonitorConfirm, isConfined: sandbox !== undefined && chatShellConfined(sandbox), ...(sandbox === undefined ? {} : { toolRules: scheduleToolRules(sandbox) })
    }, origin);
    return getScheduler().add({ prompt: spec.prompt, ...(spec.workflow !== undefined ? { workflow: spec.workflow } : {}), trigger });
  };
  let approvalSeq = 0; const scheduleToolRules = (sandbox: LocalSandbox) => (command: string) => toolRulesForSchedule(command, sandbox, options.workspaceRoot, options.io.env ?? process.env, activePermissionProfile?.());
  // The live model provider. Provider-bound organs read this ref so onboarding/model switches reach society,
  // background lanes, task-tree planning, forge, foraging, and metacognition without rebuilding the whole app.
  let liveProvider: ModelProvider | undefined;
  // Background/autonomy consumers must not observe a speculative foreground failover. This moves
  // only when an operator rebind completes or an automatic failover commits successfully.
  let committedLiveProvider: ModelProvider | undefined;
  let liveTools: readonly ToolDefinition[] = []; let liveLearnedSkills: LearnedSkillSet | undefined; // SW-TOOLS-11: the learned skills this session loaded, for /skills
  let liveViewImageTool: ToolDefinition | undefined;
  let setLiveTools: ((tools: readonly ToolDefinition[]) => void) | undefined;
  let rebuildToolsForProvider: ((provider: ModelProvider) => readonly ToolDefinition[]) | undefined;
  const renderLiveProjectPrompt = (text: string | undefined) =>
    chatAgent(activeProviderId, liveTools, text, liveChatEnvironment()).spec.instructions;
  let getLiveProjectInstructionText: () => string | undefined = () => undefined;
  const instructionFileEvents = new InstructionFileEvents();
  // TUI-B08 (X15) — rebuild the chat agent's instructions from a FRESH trust read, so a decision on the trust card
  // or `/trust` applies to the very next turn. Set once the runtime has assembled them; until then the startup
  // assembly below reads the decision itself.
  let reloadLiveProjectInstructions: (() => ReturnType<typeof collectProjectInstructions>) | undefined;
  // Re-read the bounded instruction set at every turn. This catches edits made outside Omega, not only
  // files the agent happened to touch, while the snapshot comparison avoids rebuilding the agent when unchanged.
  let refreshLiveProjectInstructionsIfChanged: (() => boolean) | undefined;
  let liveInstructionTrust: boolean | undefined;
  let registerLiveProvider: ((provider: ModelProvider) => void) | undefined; let liveMemoryBlockSection = ""; let liveMemoryBlockSend: ChatMemoryBlockSendSetting | undefined; let refreshLiveMemoryBlockSection: ((opening?: string) => Promise<void>) | undefined; let savedFacts: FewFacts | undefined; let refreshLiveLearnedSkills: (() => Promise<void>) | undefined; let liveLearnedSkillsReload: Promise<void> | undefined; let upgradeLiveMemory: (() => Promise<void>) | undefined; let liveMemoryUpgrade: Promise<void> | undefined; /* a trust decision in the session reads the learned skills again before the next model turn */ /* the project memory-block section the composed prompt ends with ("" sends none) */ const liveInstructionTrustChanged = () => liveInstructionTrust !== undefined && liveInstructionTrust !== directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env });
  let registerLiveAgent: ((nextAgent: OmegaAgent) => void) | undefined;
  let mayKeepPage: ((path: string) => boolean) | undefined; let activePermissionProfile: (() => PermissionProfile | undefined) | undefined;
  let registerExactLiveAgent: ((nextAgent: OmegaAgent) => void) | undefined;
  let liveMemberBaseAgentSpec: AgentSpec | undefined;
  interface ActiveAutomaticFailover {
    readonly id: number;
    readonly ownerEpoch: number;
    readonly originRevision: number;
    readonly targetVendor: string;
    readonly startedAtMs: number;
    appliedRevision?: number; failureReason?: string; // one describeFailoverFailure label for the rollback receipt
    rollback(emitReceipt: boolean): boolean;
  }
  let automaticFailoverSequence = 0;
  let activeAutomaticFailover: ActiveAutomaticFailover | undefined;
  const quarantinedAutomaticFailoverVendors = new Set<string>();
  const rollbackActiveAutomaticFailover = (emitReceipt: boolean, reason?: FailoverFailureReason): boolean => {
    const transaction = activeAutomaticFailover;
    if (transaction === undefined) return false;
    // Retire first: rollback emits UI and re-registers runtime objects, neither of which may let a
    // re-entrant control path observe this speculative transaction as still active.
    activeAutomaticFailover = undefined;
    if (reason !== undefined && transaction.failureReason === undefined) transaction.failureReason = reason; return transaction.rollback(emitReceipt);
  };
  let liveRsiEnabled = false;
  let executionCompositionSequence = 0;
  let composeLiveAgent = (nextAgent: OmegaAgent): OmegaAgent => nextAgent;
  let adoptLiveAgent = (nextAgent: OmegaAgent): OmegaAgent => {
    agent = nextAgent;
    return nextAgent;
  };
  const defaultSocietyRouting = resolveDefaultSocietyRouting(options.args, options.io.env ?? process.env);
  // Society routing (Phase F): explicit ON means every eligible submitted turn runs through the fixed-roster
  // multi-agent society + live tree instead of a single agent.
  let societyModeOn = defaultSocietyRouting.societyModeOn;
  // L4 dual-process AUTO routing: trivial/familiar turns stay fast; complex/decomposable turns automatically engage
  // the society. It remains available via `--society-auto`, `/society-mode auto`, or `OMEGA_SOCIETY_AUTO=1`.
  let societyAutoMode = defaultSocietyRouting.societyAutoMode;
  // Phase ELASTIC / EL1 — product default. Society turns route through the ELASTIC fork-join
  // (`runElasticSocietyChatTurn`): membership scales to the request's decomposition (N independent units -> N
  // parallel members -> join), instead of the fixed roster. Disable at launch with `--no-society-auto` or
  // `OMEGA_SOCIETY_AUTO=0`, or change live with `/society-mode auto|on|off`.
  let societyElasticMode = defaultSocietyRouting.societyElasticMode;
  const applyWorkflowRouteChange = (change: ChatWorkflowRouteStateChange) => {
    societyModeOn = change.societyRouting.societyModeOn;
    societyAutoMode = change.societyRouting.societyAutoMode;
    societyElasticMode = change.societyRouting.societyElasticMode;
  };
  const preferredOrganismTaskTreeRoute = (route?: ChatWorkflowTurnRoute): ChatWorkflowTaskTreeRoute => {
    if (route?.routeMode === "organism" && route.source === "operator") {
      return "elastic";
    }
    if (workflowRouteState.getMode() === "organism") {
      return "elastic";
    }
    return societyElasticMode ? "elastic" : societyModeOn && !societyAutoMode ? "society" : "auto";
  };
  // Broad workflow override (TUI `/workflow`): default "auto" keeps existing classifier + society gate behavior.
  // Explicit direct/organism/society/elastic only changes future submitted turns.
  const workflowRouteState = createChatWorkflowRouteState({ onChange: applyWorkflowRouteChange });
  let lastWorkflowReceipt: ChatWorkflowTurnReceipt | undefined;
  // v2/L4 epsilon-greedy roster exploration rate (fraction of SOFT-roster recalls that re-derive a competitor).
  const societyRosterExploreRate = (() => {
    const raw = Number((options.io.env ?? process.env)["OMEGA_SOCIETY_ROSTER_EXPLORE"]);
    return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.2;
  })();
  // The always-on machine-local SHARED BRAIN (Phase D): every society turn recalls prior learnings + contributes
  // a soft-prior insight, so 10–100 sessions across terminals learn from each other. Opened at startup.
  let brain: SocietyBrain | undefined;
  // Address (Phase G): a role/solver the user is addressing. Routes the next society turn (bias folded into the
  // goal), still 1-in/1-out. Undefined = address the whole society (normal).
  let addressee: string | undefined;
  let autoModelMode = options.autoModel === true || valueAfter(options.args, "--model")?.trim().toLowerCase() === "auto"; let autoStart: ModelProvider | undefined; // where such a chat started, until a question or a person moves it
  // Closed-loop auto routing: keep a bounded, session-local outcome ledger so a bad route can
  // escalate on the next turn and `/model status` can show the recent signal without guessing.
  const autoModelOutcomes = createAutoModelOutcomeTracker();
  const autoModelRefusals = createAutoModelRefusals(options.io.env ?? process.env);
  // Society recursion depth (perf knob): `--society-depth 0|1` runs far fewer sequential model calls than the
  // default 2 (full arch). undefined → runSocietyChatTurn's default (2). MUTABLE so `/society-config depth <n>` can
  // change it live (R17 — closes the "no in-chat way to see/set society depth" gap).
  let societyDepth = resolveSocietyDepth(options.args);
  // Phase L2 — cap-only budget: `--society-max-agents` / `--society-max-depth` set the only fixed input; the society
  // self-configures within it. undefined → engine defaults (depth 2 / capacity 5). MUTABLE (`/society-config agents`).
  let societyBudget = resolveSocietyBudgetFromArgs(options.args); let societyMemberCopies = resolveSocietyMemberCopiesFromArgs(options.args); // opt-in member copies (`--society-member-copies`, `/society-config member-copies`)
  // Session persistence (Phase H): captured at startup so each turn checkpoints the transcript → the session is
  // genuinely resumable (the TUI controller previously never persisted turns; resume restored nothing).
  let sessionStore: DurableRunStore | undefined;
  let chatAnswersFn: (recordId: string) => void = () => undefined; let sessionRecordId: string | undefined; const summaryModelNote = createProjectSummaryModelNote({ line: () => summariesKeepChatModel({ ...providerDeadlinePolicy, budgetUsd: tuiHardBudgetFlag.budgetUsd }) ? undefined : projectSummaryModelLine(model, overlayVendor(), options.io.env ?? process.env), say: (text) => handlers?.onMessage({ id: `summary-model-${createIdentifierSuffix()}`, role: "system", text }) }); // no line where resolveCompactionProvider keeps every summary with the active model
  const observeAndPersistExecutionCompositionAttestation = async (
    attestation: OmegaExecutionCompositionAttestation
  ): Promise<void> => {
    try {
      options.onExecutionCompositionAttestation?.(attestation);
    } catch {
      // A telemetry observer cannot alter the model dispatch.
    }
    if (sessionStore === undefined || sessionRecordId === undefined) {
      emitLifecycle(
        "execution-composition.persist-failed",
        attestation.attestationFingerprint
      );
      return;
    }
    const liveRecordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId);
    const persisted = await persistChatExecutionCompositionAttestation(
      sessionStore,
      liveRecordId,
      attestation
    );
    emitLifecycle(
      persisted
        ? "execution-composition.persisted"
        : "execution-composition.persist-failed",
      attestation.attestationFingerprint
    );
  };
  let taskTreeReceipts: ChatTaskTreeReceiptRecord[] = []; const taskTreesStartedHere = new Set<string>(); // receipt ids of trees this process started, not the ones a saved session brought back
  // LOCAL society lane tree. Controller-scoped on purpose: BOTH society routes (the `delegate_to_society`
  // tool and the routed `run_task_tree_society` fan-out) record into this ONE store, and both read
  // surfaces (`/status`, `society_status`) read it — a per-turn or per-route store would recreate the
  // split that was already a shipped bug for `onSocietyTree`. The hooks FAIL OPEN (see
  // `society-lane-tree`), so attaching them cannot change whether a delegation succeeds.
  const societyLaneTree = createSocietyLaneTree();
  let activeSocietyControl: SocietyTreeControl | undefined;
  let foregroundSocietyEpoch: number | undefined;
  // The turn identity lanes are stamped with. Mutable + read lazily per hook call because `/resume`
  // switches the session under a run that is still going.
  let societyLaneOrigin: ChatTaskTreeReceiptOrigin | undefined;
  const societyLaneTreeHooks = createSocietyLaneTreeHooks(societyLaneTree, () => societyLaneOrigin);
  const staleTaskTreeReceiptRegistries = new Map<string, ChatTaskTreeReceiptRecord[]>();
  const recoverTaskTreeReceipts = async (
    results: readonly ToolResult[],
    receiptTurn: number,
    lifecycleDetail: string,
    origin?: ChatTaskTreeReceiptOrigin,
  ): Promise<ChatTaskTreeReceiptRecord[]> => {
    const live = sessionStore === undefined ? undefined : liveChatSessionRef(sessionStore);
    const currentOrigin = origin === undefined || (
      live?.sessionId === origin.sessionId && live.recordId === origin.durableRunRecordId
    );
    const target = currentOrigin
      ? taskTreeReceipts
      : staleTaskTreeReceiptRegistries.get(origin!.durableRunRecordId) ?? [];
    if (!currentOrigin && origin !== undefined && !staleTaskTreeReceiptRegistries.has(origin.durableRunRecordId)) {
      staleTaskTreeReceiptRegistries.set(origin.durableRunRecordId, target);
    }
    const added = appendTaskTreeReceiptsByResultIdentity(target, results, receiptTurn, origin); for (const record of added) taskTreesStartedHere.add(record.id);
    // A live dispatch is visible now, even if the foreground model or durable write still waits.
    if (added.length > 0 && currentOrigin) handlers?.onStatus({});
    if (added.length > 0 && sessionStore !== undefined) {
      emitLifecycle("task-tree-receipt.persist", lifecycleDetail);
      if (origin !== undefined) {
        const status = await persistTaskTreeReceiptsForOrigin(sessionStore, origin, target);
        if (status !== "stored") {
          emitLifecycle("task-tree-receipt.stale", status);
        }
      } else if (sessionRecordId !== undefined) {
        await persistTaskTreeReceipts(sessionStore, resolveLiveChatSessionRecordId(sessionStore, sessionRecordId), target);
      }
    }
    return added;
  };
  // MC-1 — the BOOT session id. Assigned once, in `start()`. It is NOT "the current session": `/resume`
  // (and `/fork`) rebind the store's live session in session-switch.ts without touching this, so after a
  // switch this still names the session the process started in. Read `currentSessionId()` instead.
  let activeSessionId = valueAfter(options.args, "--session") ?? "tui-session";
  /**
   * MC-1 — the session id new turns save to: POST-SWITCH truth (session-lifecycle-surface.ts, "finding 31").
   * Anything that scopes, stamps or DISPLAYS "the current session" must read this — the `/sessions` picker's
   * `● current` marker, project-memory reads and writes, durable approval rules, society/member run ids and
   * every execution id. Falls back to the boot id before `start()` has opened a store.
   */
  const currentSessionId = (): string =>
    (sessionStore === undefined ? undefined : liveChatSessionRef(sessionStore)?.sessionId) ?? activeSessionId;
  const toolOutputRoot = path.join(
    chatSessionStoreV2Root(resolveSessionStorePath(options.args, options.workspaceRoot)),
    "tool-output"
  );
  /** The chat's teams stand beside its long outputs, so they are deleted with it, and are masked in the same way. */
  const teamWipes = new Set<() => void>(); const teamLog: TeamLogPlace = {
    directory: () => toolOutputSessionDirectory(toolOutputRoot, currentSessionId()), onDeleted: (wipe) => void teamWipes.add(wipe), newestMessage: () => newestMessageOf(history),
    mask: maskedTexts,
  };
  const saveLongToolOutput = (tool: TuiTool, complete: string | undefined): TuiTool => {
    if (complete === undefined) return tool;
    if (safeTuiText(complete).length <= 16_384) return tool;
    let sanitized: string;
    try {
      sanitized = maskOutput(complete);
    } catch {
      return tool; // An incomplete set of held values cannot mask: the card keeps its preview and nothing is saved.
    }
    return withOutputFile(tool, writeToolOutputFile(toolOutputRoot, currentSessionId(), tool.id, sanitized));
  };
  /**
   * The file outlives the turn, so it is masked like the session record: by the values of the keys this process holds as
   * well as by shape. Once more after the clean-up, which can join a value that control codes had split.
   */
  const maskOutput = (text: string): string => {
    const maskHeld = (value: string): string =>
      JSON.parse(heldValueRegistry.stringifyRedacted(value, heldValueRegistry.heldSecretValuesNow())) as string;
    return maskHeld(safeTuiText(maskHeld(text)));
  };
  /** Characters of whole outputs in the files of this chat. */
  let outputCharsKept = 0;
  /** A command that ended: the card of the person has what it printed, not the form that was cut for the model. */
  const withWholeOutput = (tool: TuiTool, printed: PrintedOutput): TuiTool | undefined => {
    let written: WrittenToolOutput | undefined;
    try {
      const whole = wholeOutput(printed, {
        mask: maskOutput,
        cardChars: 16_384,
        failed: tool.state === "failed",
        room: () => OUTPUT_CHARS_KEPT - outputCharsKept,
        open: (first) => {
          const file = openToolOutputFile(toolOutputRoot, currentSessionId(), tool.id, first, (chars) => { outputCharsKept += chars; });
          written = file;
          return file;
        },
      });
      if (whole === undefined) return undefined;
      return withOutputFile({ ...tool, output: whole.output, facts: whole.facts }, written);
    } catch {
      return undefined; // As above: the card then has the model's form.
    }
  };
  const withOutputFile = (tool: TuiTool, written: WrittenToolOutput | undefined): TuiTool => {
    if (written === undefined) return tool;
    const artifact: StoredToolOutputArtifact = {
      artifactId: written.artifactId,
      name: tool.name,
      state: tool.state,
      outputPath: written.outputPath,
      ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
      ...(tool.output !== undefined ? { output: tool.output } : {}),
      ...(tool.raw !== undefined ? { raw: tool.raw } : {}),
      ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
      ...(tool.elapsedMs !== undefined ? { elapsedMs: tool.elapsedMs } : {}),
      turn
    };
    if (sessionStore !== undefined && sessionRecordId !== undefined) {
      const recordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId);
      void persistToolOutputArtifact(sessionStore, recordId, artifact, modelTurnActive ? turnBegan : undefined);
    }
    return { ...tool, outputPath: written.outputPath };
  };
  // W3-07 — captured so `/import` can land foreign chats as records IN the current project namespace.
  let activeProjectId: string | undefined;
  let createElasticMemberRunner: ((hooks?: {
    readonly toolCallBudget?: RuntimeToolCallBudget; readonly runId?: string;
    readonly toolCallBudgetForLane?: (input: ElasticMemberRunnerInput) => RuntimeToolCallBudget | undefined;
    readonly onToolCall?: (event: ElasticMemberToolCallEvent) => Promise<void> | void;
    readonly onToolResult?: (event: ElasticMemberToolEvent) => Promise<void> | void;
  }) => ReturnType<typeof createToolCapableElasticMemberRunner> | undefined) | undefined;
  let createSocietyMemberRunner: ((hooks?: {
    readonly toolCallBudget?: RuntimeToolCallBudget;
    readonly onToolCall?: (event: SocietyMemberToolCallEvent) => Promise<void> | void;
    readonly onToolResult?: (event: SocietyMemberToolEvent) => Promise<void> | void;
  }) => ReturnType<typeof createToolCapableSocietyMemberRunner> | undefined) | undefined;
  let activeMemberToolResults: ToolResult[] | undefined;
  let activeCandidateResolutionToolCalls: CandidateResolutionToolCall[] | undefined;
  // Registered once through dormant brokers, then rebound only for the owning final audit. The
  // tools are absent from every ordinary agent spec and stale generations fail closed in the bound
  // implementations themselves.
  let activeCandidateResolutionSubmissionTools: ReadonlyMap<string, ToolDefinition> | undefined;
  let activeCandidateResolutionSubmissionObservation: {
    planned: number;
    executed: number;
  } | undefined;
  const recordCandidateResolutionToolCall = (call: CandidateResolutionToolCall): void => {
    const active = activeCandidateResolutionToolCalls;
    if (active === undefined) return;
    const duplicate = active.find((entry) => entry.resultId === call.resultId);
    if (
      duplicate !== undefined
      && duplicate.name === call.name
      && JSON.stringify(duplicate.arguments) === JSON.stringify(call.arguments)
    ) return;
    active.push(call);
  };
  const emitElasticMemberToolResult = (h: TuiEventHandlers, event: ElasticMemberToolEvent): void => {
    const result = elasticMemberToolEventToToolResult(event);
    const state = deriveToolResultState(result);
    const summary = summarizeToolResult(result.name, event.result.content, event.result.ok);
    activeMemberToolResults?.push(result);
    // X-6 (b) — a TEAM member's tool call is work this turn did. Without this the model, asked
    // "status" during a society turn (exactly when the owner asked), would report zero tool calls
    // while the screen showed a dozen member cards.
    runActivityLedger.recordToolResult({
      id: result.id,
      name: result.name,
      ok: event.result.ok,
      ...(event.result.error !== undefined ? { error: event.result.error } : {}),
      via: `team: ${event.unitId}`,
    });
    const preview = previewToolResult(event.result, summary);
    const { fullOutput: complete, ...previewCard } = preview;
    h.onTool(saveLongToolOutput({
      id: result.id,
      name: result.name,
      state,
      detail: memberObjectiveDetail(event.subtask),
      ...previewCard,
      ...(summary !== undefined ? { summary } : {}),
    }, complete));
  };
  const emitSocietyMemberToolResult = (h: TuiEventHandlers, event: SocietyMemberToolEvent): void => {
    const result = societyMemberToolEventToToolResult(event);
    const state = deriveToolResultState(result);
    const summary = summarizeToolResult(result.name, event.result.content, event.result.ok);
    activeMemberToolResults?.push(result);
    // X-6 (b) — same for the depth-N society lane: member work enters the model-readable run ledger.
    runActivityLedger.recordToolResult({
      id: result.id,
      name: result.name,
      ok: event.result.ok,
      ...(event.result.error !== undefined ? { error: event.result.error } : {}),
      via: `team: ${event.memberId}`,
    });
    const preview = previewToolResult(event.result, summary);
    const { fullOutput: complete, ...previewCard } = preview;
    h.onTool(saveLongToolOutput({
      id: result.id,
      name: result.name,
      state,
      detail: memberObjectiveDetail(event.objective),
      ...previewCard,
      ...(summary !== undefined ? { summary } : {}),
    }, complete));
  };
  // D16 — CONVERSATIONAL SOCIETY: fold the engine's raw SocietyEvent stream into short transcript lines
  // in real time (who's planning, who's working, who's DMing whom, who finished) so a delegated society
  // task reads like a team you can watch, not a silent block that dumps one result. The narration logic
  // is a pure, unit-tested module (`society-narration.ts`); here we only bind its `emit` to onMessage.
  const createSocietyTurnNarrator = (h: TuiEventHandlers, options: SocietyNarratorOptions): ((event: SocietyEvent) => void) =>
    createSocietyNarrator((line) => h.onMessage({ id: line.id, role: "system", text: line.text }), undefined, options);
  // The workspace id for memory recall + the `remember` tool (must match across both). Set at startup.
  let workspaceId = "tui";
  // The chat memory store (captured at startup) for per-turn RECALL — the runtime's contextManager assembles only
  // the transcript, not the persistent store, so chat would never recall remembered facts without this.
  let memoryStore: MemoryStore | undefined;
  /** The provider that the next request goes to, as the automatic change after a failure reads it. */
  const vendorNow = (): string => (activeProvider === "echo" && !isLocalServerVendor(activeCredentialVendor) ? activeCredentialVendor : activeProvider).trim().toLowerCase();
  const wordsOfChats = createWordsOfChats({ place: () => options.io.provider !== undefined ? AT_A_PROVIDER : placeOfModel(vendorNow(), model, options.io.env ?? process.env, liveInnerProvider), mayMove: () => remoteFailoverAllowed(options.io.env ?? process.env) || agreedOthers.size > 0, pastTurnsFile: () => liveTrajectDb?.storePath, earlier: () => earlierChats({ env: options.io.env ?? process.env, workspaceRoot: options.workspaceRoot, asked: vendorNow(), pastTurnsFile: liveTrajectDb?.storePath }), openChat: () => currentSessionId(), helpers: () => backgroundRuntime?.tasks ?? [], chosen: () => isChosenStart(valueAfter(options.args, "--backend")) }); const mayReadWorkflow = wordsOfChats.ofWindow(() => lastWorkflowReceipt === undefined ? [] : [lastWorkflowReceipt], (one) => one), workflowForModel = () => lastWorkflowReceipt !== undefined && mayReadWorkflow(lastWorkflowReceipt) ? lastWorkflowReceipt : undefined;
  // The last recalled fact-set signature — so the "💭 recalled …" chip fires only when what's applied CHANGES,
  // not every turn (a stable fact like your name would otherwise re-announce on every message).
  let lastRecallSig = "";
  let turnRecalledFactCount = 0;
  /** Messages that begin with a pasted text. Its words are often somebody else's, so they order nothing. */
  const pastedMessages = new Set<string>(), typedParts = new Map<string, string>(), sentByPrograms = new Set<string>();
  let saidWhereFactsStand = false;
  let turnRecalledPlaybooks: TurnRecalledPlaybook[] = [];
  // active route chat S6: facts and playbooks this turn's recall put in front of the model, for the turn-end recall line
  // Builds a live process snapshot (Phase U) from background tasks + society + MCP — set at startup.
  let buildProcessSnapshot: (() => ProcessSnapshot) | undefined;
  let buildProcessSnapshotAsync: (() => Promise<ProcessSnapshot>) | undefined;
  // Background shell jobs belong to this chat session, not one model invocation. Their output cursor is a
  // separate UI cursor so the model can still read its own shell_output stream independently.
  const sessionShellJobs: RunShellJobs = createRunShellJobs({ persistent: true }); const jobsForModel = new JobsForModel((sessionId) => readBeside(stepsFolder(sessionStore, sessionId)));
  const besideChat = createBesideChat({
    folder: () => stepsFolder(sessionStore, currentSessionId()),
    jobs: () => jobsForModel.ofChat(sessionShellJobs.list(), currentSessionId()),
    turns: () => { const count = countTranscriptTurns(history); return count.live + count.summarized; },
    isTold: (jobId) => jobsForModel.isTold(jobId),
  });
  /** A chat that is opened again, with what it said about commands beside it, and one line for those that no longer run. */
  const withBeside = (messages: readonly TuiMessage[], sessionId: string): { readonly messages: readonly TuiMessage[]; readonly ended?: string } => {
    const here = new Set(sessionShellJobs.list().map(idOf)), kept = readBeside(stepsFolder(sessionStore, sessionId));
    const ended = notRunningLine(kept.filter(({ id }) => !here.has(id)));
    return { messages: withStoppedLines(messages, countResumedTurns(messages), kept), ...(ended === undefined ? {} : { ended }) };
  };
  const runningShellJobs = (): readonly string[] => sessionShellJobs.list().filter((job) => job.state === "running").map((job) => job.jobId);
  /**
   * Ends the background commands and waits for their end, before another chat gets this terminal. This process stands still from then on
   * (chat-relaunch.ts), so a command that is only told to stop would hold its port until that chat is closed too.
   */
  const endShellJobs = async (): Promise<void> => { besideChat.keep(true); await Promise.all(runningShellJobs().map((id) => sessionShellJobs.stop(id))); };
  const sessionShellCursors = new Map<string, { stdout: number; stderr: number }>();
  const sessionShellOutput = new Map<string, string>();
  const rememberSessionShellOutput = (jobId: string, chunk: string): string => {
    if (chunk.length > 0) {
      const next = `${sessionShellOutput.get(jobId) ?? ""}${chunk}`;
      sessionShellOutput.set(jobId, next.slice(-4_000));
    }
    return sessionShellOutput.get(jobId) ?? "";
  };
  // R23 — per-process kill: set during start (the background runtime is start-scoped), so `/processes` can cancel a
  // specific background task by id (not just interrupt the active turn).
  let cancelBackgroundTaskImpl: ((id: string, onlyWhatIsLeft?: boolean) => void) | undefined;
  // Phase Y2 bug-fix: the pending approval carries its REQUEST too, so when the operator picks
  // "session"/"always" the gate's `onApprovalScope` fires (registering the command for auto-approval) —
  // without this the scope was collapsed to a boolean and session/always re-prompted every time.
  // `cause` rides a "no" back to the gate (ChatConfirmRequest.reportDecline) so the model is told
  // whether the operator chose deny or nobody answered — two outcomes with different next steps.
  const pendingApprovals = new Map<string, { resolve: (allowed: boolean, cause?: ChatConfirmDeclineCause, words?: string) => void; request: ChatConfirmRequest }>();
  const backgroundAttentionSummary = (): LaneAttentionSummary => summarizeLaneAttention(
    (backgroundRuntime?.tasks ?? []).filter((task) => task.bestOf?.hidden !== true).map((task) => {
      const origin = [...pendingApprovals.values()]
        .find((pending) => pending.request.origin?.startsWith(`background lane ${task.id} ·`))?.request.origin;
      return backgroundTaskAttention({ ...task, ...(origin !== undefined ? { approvalOrigin: origin } : {}) });
    }),
  );
  // F3 — did the operator ask for task-tree orchestration on the CURRENT turn? Resolved with the turn's
  // route (submit) and bound to that turn's epoch, so it dies with the turn: an interrupt, a newer turn
  // or an idle slash command (no model turn active) all read `false`. See turnAsksForOrchestration.
  let turnOrchestrationConsent = { epoch: -1, requested: false, text: "" };
  const orchestrationRequestedThisTurn = (request: ToolApprovalRequest): boolean =>
    modelTurnActive && turnOrchestrationConsent.epoch === turnEpoch && turnAsksForOrchestration(turnOrchestrationConsent, request, taskTreeReceipts, taskTreesStartedHere);
  const history: Message[] = [];
  let saidOldestStay = false;
  /** The conversation before the newest message, as the chat's next run is sent it. Says it once when the oldest messages stay behind. */
  const conversationToSend = (h: TuiEventHandlers): Message[] => {
    const before = history.slice(0, -1), isCached = keepsOneSystemPrompt(liveInnerProvider, options.io.env ?? process.env); // the vendor's own address
    contextHudFields(); // counts what stands beside the conversation now: the ledger's own shares shrink when old rows stay behind
    const room = roomForHistory(statedContextWindow(model, liveProvider, overlayVendor(), isCached), isCached, estimateTokensFromChars(charsBesideHistory));
    const stay = rowsLeftBehind(before, room) > 0;
    if (stay && !saidOldestStay) h.onMessage({ id: `oldest-stay-${createIdentifierSuffix()}`, role: "system", text: OLDEST_STAY_BEHIND });
    saidOldestStay = stay;
    return liveHistoryContext(before, room);
  };
  const historyCharCount = createHistoryCharCount();
  // These prompt additions are real request bytes but intentionally do not enter the durable
  // transcript: memory recall is prepended to one turn, while loaded skill bodies live in the
  // runtime's tool history. The ledger clears them when the turn settles.
  let turnRecalledMemoryChars = 0;
  let turnLoadedSkillChars = 0;
  const appendHistory = (...messages: Message[]): void => {
    // Keep this array complete. It is the durable transcript as well as the model's source history;
    // only the per-request model view is bounded below.
    history.push(...messages);
    historyCharCount.appendMany(messages);
  };

  // W2-02 — fold a drained steer batch into the turn's conversation: each pushes an explicit
  // course-correction user message the model reads from this boundary + prints its honest receipt.
  // Callers gate delivery on the owning turn (signal.aborted / ownsTurn) so a superseded/interrupted
  // turn never delivers a steer into a successor's stream.
  const deliverSteersToHistory = (deliveries: readonly SteerDeliveryRecord[]): readonly Message[] | undefined => {
    const h = handlers;
    const injected: Message[] = [];
    if (deliveries.length > 0) personWrote(editReply, structuredEditUndoStack.length);
    for (const delivery of deliveries) {
      appendHistory(withChatTurnAuthor(delivery.historyMessage, userId));
      injected.push(asSaidMeanwhile(delivery)); typedInTurn.push(delivery.steer);
      h?.onMessage({ id: `steer-${delivery.steer.id}-${createIdentifierSuffix()}`, role: "system", text: delivery.receipt });
    }
    return injected.length > 0 ? injected : undefined;
  };

  // T6 — how many DELIVERY boundaries the active turn has actually drained (the single-agent tool
  // boundary and the society's member/turn boundaries all land in `drainTurnBoundarySteers`). Read
  // by registerSteer to answer, at Enter-time, the only question the user cares about: can this
  // steer still land in the turn I am watching?
  let turnBoundariesDrained = 0;
  const drainTurnBoundarySteers = (ownerId: number): readonly SteerDeliveryRecord[] => {
    turnBoundariesDrained += 1;
    return steerRegistry.deliverTurnBoundary(ownerId);
  };

  // W2-02 — register a steer only when a MODEL turn is actually in flight (the register/deliver
  // lifecycle lives in-turn). With nothing running there is nothing to steer, so the caller is told
  // to send it as a normal message instead. Returns the immediate acknowledgment receipt.
  const registerSteer = (target: SteerTarget, text: string, display?: string): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !modelTurnActive) {
      return { registered: false, receipt: formatSteerIdleNotice() };
    }
    steerRegistry.register({
      ownerId: turnEpoch,
      text: body,
      ...(display !== undefined ? { display } : {}),
      target,
      nowMs: Date.now()
    });
    // T6 — the footer says Enter STEERS, and it does; but on a text-only turn (most chat) there is
    // no tool boundary to fold into, so the steer waits out the whole turn and is only reconciled at
    // settle. The user used to learn that at settle. They learn it NOW: the receipt reports the
    // turn's real state — a tool running (or boundaries already drained) means it folds in; nothing
    // reached yet means it will run as the next turn unless the model starts a tool.
    return {
      registered: true,
      receipt: formatSteerRegisteredReceipt(target, {
        boundaryReachable: toolStart.size > 0 || turnBoundariesDrained > 0,
      }),
    };
  };

  // Built-in vendors + any user-declared providers from ~/.omega/providers.json (one merged registry). A
  // local server (Ollama, LM Studio) the last probe found running with models counts as configured (TUI-B06).
  // SC-004 — include `gateway` whenever an OpenAI-compatible gateway endpoint is configured or active so
  // `/model <id>`, `/model gateway/<id>`, and `/model gateway <id>` can switch models in-session.
  let claudeCodeAuthProbed: ClaudeCodeAuthStatus | undefined;
  const bedrockRow = createBedrockModelRow(() => ({ vendor: activeProvider, providerId: activeProviderId, model }));
  let leftToChoose: string | undefined; // after a sign-out: a vendor with another account, which the list does not know from its files
  let signedOutOf: ProviderCredential | undefined; // the credential after which the person has to choose
  const providersWithKeys = (): readonly string[] => modelOptions().filter(({ configured, via }) => configured && via !== "local").map(({ vendor }) => vendor); const awaitsModelChoice = (): boolean => signedOutOf !== undefined && providerCredential(liveInnerProvider) === signedOutOf;
  const modelOptions = (): readonly TuiModelOption[] => {
    const effectiveEnv = options.io.env ?? process.env;
    const found = withProbedLocalServers(withKeysOfSavedProfile(detectAllProviderOptions(effectiveEnv), effectiveEnv, keyHomesAtStart)), base = [...found, ...bedrockRow(found)]
      .map((option) => (option.vendor === leftToChoose && !option.configured ? { ...option, configured: true, via: "connect" as const } : option));
    const gatewayConfigured =
      activeProvider === "gateway" ||
      activeProviderId === "gateway" ||
      Boolean(effectiveEnv["OMEGA_MODEL_BASE_URL"]?.trim());
    const gatewayOpt: readonly TuiModelOption[] = gatewayConfigured && !base.some((o) => o.vendor === "gateway")
      ? [{ vendor: "gateway", label: "gateway", defaultModel: model || effectiveEnv["OMEGA_MODEL"]?.trim() || "claude-sonnet-5-5", configured: true, via: "env" }]
      : [];
    const showClaudeCode =
      activeProvider === CLAUDE_CODE_BACKEND ||
      activeProviderId.startsWith(`${CLAUDE_CODE_BACKEND}:`) ||
      claudeCodeAuthProbed !== undefined ||
      claudeCodeBinaryPresent(effectiveEnv);
    const claudeCodeOpt: readonly TuiModelOption[] = showClaudeCode && !base.some((o) => o.vendor === CLAUDE_CODE_BACKEND)
      ? [{
          vendor: CLAUDE_CODE_BACKEND,
          label: "Claude Code (Claude subscription)",
          defaultModel: CLAUDE_CODE_DEFAULT_MODEL,
          configured: claudeCodeAuthProbed?.loggedIn === true || activeProvider === CLAUDE_CODE_BACKEND,
          via: "local",
          credential: "local-cli",
          ...(claudeCodeAuthProbed !== undefined
            ? {
                serverStatus: claudeCodeAuthProbed.loggedIn
                  ? "Claude Code signed in (no token stored)"
                  : "not signed in: run `omega login --reuse`"
              }
            : {})
        }]
      : [];
    return withAsked(modelChosenHere ? [] : argsAsked(startupFailure, activeBootArgs), [
      ...gatewayOpt,
      ...withEndedAccess(base, keyHomesAtStart), ...waitingProviderOptions(base, effectiveEnv),
      ...claudeCodeOpt,
      { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" }
    ]);
  };
  // TUI-B06 (FR-02): ask a keyless local server whether it is running and what it has installed. GET only,
  // no credential, about 1 s at most; the answer is remembered for the picker's model list.
  const probeLocalModelServer = (vendor: LocalServerVendor): Promise<LocalServerProbeResult> =>
    probeLocalServer(vendor, {
      env: options.io.env ?? process.env,
      ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}),
    });
  let localServerRefresh: Promise<void> | undefined;
  const refreshLocalServerOptions = (): Promise<void> => {
    if (localServerRefresh !== undefined) return localServerRefresh;
    const vendors = detectAllProviderOptions(options.io.env ?? process.env)
      .filter((option) => option.via === "local" && !option.configured)
      .map((option) => option.vendor)
      .filter(isLocalServerVendor);
    localServerRefresh = Promise.all(vendors.map(probeLocalModelServer))
      .then(() => { handlers?.onModelOptions(modelOptions()); })
      .catch(() => undefined)
      .finally(() => { localServerRefresh = undefined; });
    return localServerRefresh;
  };
  /** The models that GitHub lists for the Copilot account of this chat; `/model` shows them from then on. Undefined without one. */
  const askCopilotModels = async (): Promise<readonly string[] | undefined> => {
    const env = options.io.env ?? process.env;
    const { keyHome } = keyHomeInUse("github-copilot");
    const store = new OmegaConnectStore({ env, ...(keyHome !== undefined ? { dir: keyHome } : {}) });
    const models = await modelsOfSignIn((await store.load()).credentials["github-copilot"], env, options.io.fetch);
    if (models !== undefined) {
      rememberModelsOfAccount("github-copilot", models);
      handlers?.onModelOptions(modelOptions());
    }
    return models;
  };
  /**
   * The model to bind for a pick of a keyless local server, decided by asking the server: the requested model
   * when it is installed, else an installed default; a server that is down, empty or without the model is a
   * refusal that says what to do. Undefined for every other option (its credential decides as before).
   */
  const localServerPick = async (
    opt: TuiModelOption,
    modelId: string | undefined,
  ): Promise<{ readonly ok: true; readonly model: string } | { readonly ok: false; readonly reason: string } | undefined> => {
    if (opt.via !== "local" || !isLocalServerVendor(opt.vendor)) return undefined;
    const probe = await probeLocalModelServer(opt.vendor);
    handlers?.onModelOptions(modelOptions());
    return chooseLocalServerModel(probe, modelId, "pick it again");
  };
  let tuiHardBudget: ChatHardBudgetController | undefined;
  const tuiHardBudgetFlag = parseMaxBudgetUsdFlag(options.args);
  // Every model call this session makes is counted here, once. `/cost`, the session budgets and the hard cap read the
  // same records; a call sent outside every turn and side task still reaches the session.
  const meterCallsOn = (getContext: ModelCallMeterOptions["getContext"]) => createModelCallMeter({
    getContext,
    beforeCall: (pricing) => tuiHardBudget?.beforeCall(pricing),
    onCall: (call, pricing) => {
      tuiHardBudget?.recordCall(call, pricing);
      try { if (call !== undefined) handlers?.onTeamWatch?.(teamUsage(call)); } catch { /* the screen counts nothing for this call */ }
    },
    onUnowned: (call) => sessionSpendFn()?.add(call.usage, "side", modelCallChild(call.agentId, call)),
    onLeaf: (leaf) => hearToolWriting(leaf, {
      listens: (request) => options.headless !== true && typeof request.agent?.id === "string" && isForegroundRequest(request),
      writes: (writing) => handlers?.onToolWriting?.(writing),
      alive: () => handlers?.onStreamHeld?.(0),
    }),
  });
  const modelCalls = meterCallsOn(() => ({ providerId: activeProviderId, model, route: liveProvider?.route }));
  const decorateReasoningProvider = (provider: ModelProvider): ModelProvider =>
    createChatReasoningEffortProvider(modelCalls.wrapProvider(provider), {
      getEffort: () => effortFn(),
      getModel: () => model,
      getProviderId: () => activeProviderId,
      getRoute: () => liveEffortRoute(),
      getEffortChosen: () => effortChosenFn(),
      getSpeed: () => speedFn(),
      forwardLimits: chatAutoCompactEnabled(options.args, controllerEnv),
      ...(providerDeadlinePolicy.providerOperationDeadline === "none"
        ? { overrideExplicitRequestEffort: true }
        : {}),
    });
  // Retry must sit at the physical-provider boundary. Every consumer (the runtime plus
  // provider-bound organs) receives this one shared wrapper, so a transient model call is
  // retried in place before a whole turn can consider route failover.
  const retryingProviders = new WeakMap<ModelProvider, ModelProvider>(); const saidElsewhere = new Set<string>(); const signedOutGate = new SignedOutGate(); const rulesInUse = new RulesInUse(options.io.env ?? process.env, (text) => handlers?.onMessage({ id: `managed-settings-${createIdentifierSuffix()}`, role: "system", text: safeTuiText(text) }));
  // Every consumer shares the wrapper, so only the foreground turn's OWN requests (the live agent's
  // id — lanes are `chat-sub-*`, the verifier `chat-model-skeptic-verifier`) may paint the HUD.
  let vendorSaid: unknown; let vendorTrouble = new VendorTrouble(); let leavesVendor: (() => ((error: unknown, shown: boolean) => boolean) | undefined) | undefined; let lastAsked: AskedModel | undefined; const transportRetryHud = createTransportRetryHud({ onError: (error) => { if (isVendorBrownout(error)) vendorSaid = error; vendorTrouble.note(error); }, // of this pass, see vendorTroubleOf
    isForeground: (request) => isForegroundRequest(request),
    currentLabel: () => lastHudLabel,
    show: (statusLabel) => { handlers?.onStatus({ statusLabel }); },
    maxRetries: () => providerTransportRetryPolicy.maxRetries,
  });
  const isForegroundRequest = (request: ModelRequest): boolean => !stopped && modelTurnActive && request.agent.id === (agent?.spec.id ?? CHAT_AGENT_ID);
  let otherVendorNext: ((error: unknown) => boolean) | undefined; const typedRetryCount = createTypedRetryCount({ most: () => providerRetryMaxRetries, isForeground: isForegroundRequest, keepsLast: (error) => otherVendorNext?.(error) === true });
  const societyRetryWait = createSocietyRetryWait((societyWait) => { if (!stopped) handlers?.onStatus({ societyWait }); }); let providerRetryMaxRetries = resolveExplicitMaxRetries(options.args, options.io.env ?? process.env);
  let providerTransportRetryPolicy = resolveModelTransportRetryPolicy(
    providerRetryMaxRetries === undefined ? {} : { maxRetries: providerRetryMaxRetries }
  );
  // Each provider's saved key is read from one home (key-homes.ts), chosen when the chat takes the provider and kept until
  // it is chosen again: the check before a turn and a new connection look where the key in use came from. The profile is
  // the one at the start of the chat: `omega profiles use` in another window is for the next chat.
  const keyHomesAtStart = keyHomes(options.io.env ?? process.env), savedKeyHomes = new Map<string, string>(), signedOutVendors = new Set<string>(), loginsHere = new Set<string>(), signedOutProviders = new SignedOutProviders(savedKeyPlaces(keyHomesAtStart, options.io.env ?? process.env));
  const keyHomeId = (vendor: string): string => vendorForBackend(vendor) ?? vendor.trim().toLowerCase();
  const keyHomeInUse = (vendor: string): { readonly keyHome?: string } => {
    if (keyHomesAtStart.own === keyHomesAtStart.base) return {};
    const id = keyHomeId(vendor), keyHome = savedKeyHomes.get(id) ?? keyHomeOf(id, keyHomesAtStart);
    savedKeyHomes.set(id, keyHome);
    return { keyHome };
  };
  const saidOtherHome = new Set<string>(), sayKeyOfOtherHome = (vendor: string): void => { // said once for each provider
    const id = keyHomeId(vendor), { own, base, profile } = keyHomesAtStart, source = activeCredentialSnapshot?.source;
    if (own === base || savedKeyHomes.get(id) !== base || (source !== "store" && source !== "key-file") || saidOtherHome.has(id)) return;
    saidOtherHome.add(id);
    handlers?.onMessage({ id: `key-home-${createIdentifierSuffix()}`, role: "system", text: `This chat uses the ${id} key or sign-in in the home ${base}, because the profile "${profile}" has none. /login ${id} saves one for the profile.` });
  };
  const chooseKeyHomeAgain = (vendor: string): void => { dropKeyCheck(vendor); savedKeyHomes.delete(keyHomeId(vendor)); signedOutVendors.delete(keyHomeId(vendor)); loginsHere.delete(keyHomeId(vendor)); }; const loggedInHere = (vendor: string): void => { signedOutProviders.signIn(vendor); chooseKeyHomeAgain(vendor); loginsHere.add(keyHomeId(vendor)); savedKeyHomes.set(keyHomeId(vendor), keyHomesAtStart.own); }; const modelNamedForSetup = (vendor: string): string | undefined => modelChosenHere && activeProvider === vendor ? model : modelNamedFor(vendor, modelChosenHere ? [] : argsAsked(startupFailure, activeBootArgs), options.workspaceRoot, options.io.env ?? process.env);
  const keyStore = () => new OmegaConnectStore(keyHomesAtStart.own === keyHomesAtStart.base ? { env: options.io.env ?? process.env } : { dir: keyHomesAtStart.own }); // where a sign-in is saved
  const resolveTuiProviderRebind = async (request: ResolveTuiConnectProviderRebindOptions) => resolveProviderRebind({ ...request, ...keyHomeInUse(request.vendor) });
  const resolveLiveCredentialSnapshot = async (vendor: string, env: NodeJS.ProcessEnv) => readLiveCredential(vendor, env, keyHomeInUse(vendor));
  const checkLiveCredentialBeforeTurn = async (check: Parameters<typeof checkCredentialBeforeTurn>[0]) => checkCredentialBeforeTurn({ ...check, ...keyHomeInUse(check.vendor) });
  if (options.showsUnsavedSignIn === true) holdUnsavedSignIn(); const sayDefaultModelLine = (text: string): void => {
    handlers?.onMessage({ id: `default-model-${createIdentifierSuffix()}`, role: "system", text });
  };
  const prepareLiveProvider = (provider: ModelProvider): ModelProvider => {
    if (
      providerDeadlinePolicy.providerOperationDeadline === "none" &&
      provider.id !== TUI_TERMINAL_BENCH_RELEASE_MODEL
    ) {
      throw new Error(
        `Terminal-Bench release mode refuses provider rebinds away from ${TUI_TERMINAL_BENCH_RELEASE_MODEL}.`
      );
    }
    // The provider the session's requests now take, cached wrapper or not: `/effort` and `/fast` read its route.
    liveInnerProvider = provider;
    const cached = retryingProviders.get(provider);
    if (cached !== undefined) {
      return cached;
    }
    const elsewhere = signInElsewhereLine(provider, options.io.env ?? process.env);
    if (elsewhere !== undefined && !saidElsewhere.has(elsewhere)) { saidElsewhere.add(elsewhere); handlers?.onMessage({ id: `sign-in-host-${createIdentifierSuffix()}`, role: "system", text: elsewhere }); }
    onPreviousDefault(provider, (next) => {
      if (liveInnerProvider !== provider) return; // the person has switched since
      const previous = { vendor: activeProvider, model: next.model, providerId: next.provider.id, provider: next.provider, source: "connect" } as const;
      const check = rebindCheck(previous);
      rulesInUse.admit(previous.provider, () => check());
      autoModelRefusals.add(activeProvider, model); applyLiveProviderRebind(
        previous,
        activeOpenAiAuthRoute,
      );
      committedLiveProvider = liveProvider;
      contextLedger.setModel(next.model, liveProvider);
      const { used, max, composition } = contextLedger.snapshot();
      handlers?.onStatus({ contextUsed: used, contextMax: max, contextSegments: composition, model: next.model, providerId: next.provider.id, ...effortStatusFn() });
    });
    const observedProvider = releaseRuntimeObservation === undefined
      ? provider
      : instrumentTuiReleaseProviderOperations(provider, releaseRuntimeObservation);
    const prepared = guardLiveProvider(decorateReasoningProvider(observedProvider), provider);
    retryingProviders.set(provider, prepared);
    return prepared;
  };
  /**
   * The held-secret admission gate, transport retry and operation deadline every physical model call of the session
   * takes. `fresh` must be a wrapper this session owns: the gate is installed on it in place, so its existing
   * metadata/capability projection is unchanged.
   */
  const guardLiveProvider = (fresh: ModelProvider, given: ModelProvider = fresh): ModelProvider => { // `given`: what `fresh` goes around
    hearInnerWaits(fresh, pausesOf(transportRetryHud)); typedRetryCount.count(fresh, isRetryingModelProvider(given)); rulesInUse.guard(fresh, given); // the managed rules as they are now
    // Gate each physical attempt, inside transport retries, and every provider-bound organ.
    const generate = fresh.generate;
    fresh.generate = async (request) => {
      assertControllerHeldAdmission();
      return signedOutGate.generate(providerCredential(given), request, (sent) => heldAdmissionApply(generate, fresh, [sent])); // a removed key stops here
    };
    const stream = fresh.stream;
    if (stream !== undefined) {
      fresh.stream = async function* (request): AsyncIterable<ModelStreamEvent> {
        assertControllerHeldAdmission();
        yield* signedOutGate.stream(providerCredential(given), request, (sent) => heldAdmissionApply(stream, fresh, [sent]) as AsyncIterable<ModelStreamEvent>);
      };
    }
    leaveTroubledVendor(fresh, (request) => isForegroundRequest(request) ? leavesVendor?.() : undefined); const retrying = retrySocietyCalls(
      // With `--max-retries 0` too: this layer then sends nothing again, and its errors are final to the
      // runtime's own retry, which would send the request three more times.
          createRetryingModelProvider(
            fresh,
            chatModelRetryOptions({
              ...providerTransportRetryPolicy,
              // Another vendor that can take the message does not have to wait for this one's limit.
              ...rateLimitBackoff({ totalMs: (refusal) => providerRetryMaxRetries !== undefined || (isForegroundRequest(refusal.request) && otherVendorNext?.(refusal.error) === true) ? 0 : RATE_LIMIT_BACKOFF.totalMs(refusal) }),
              ...(providerRetryMaxRetries === undefined ? {} : namedModelRetries(providerRetryMaxRetries)),
              // A transport retry (a 429 backoff, a refused connection) used to be silent: the HUD showed
              // the same shimmer for the whole backoff. It is named ("↻ reconnecting …", never the
              // whole-turn "↻ retrying") and taken down when the backoff ends — foreground turn only.
              onRetry: transportRetryHud.onRetry,
              onRetryResume: transportRetryHud.onRetryResume,
            }, given),
          ), { ...societyRetryWait, maxRetries: providerRetryMaxRetries });
    return providerDeadlinePolicy.providerOperationDeadlineMs === undefined || isPatientLocalProvider(given)
      ? retrying
      : withModelProviderOperationDeadline(endingOnlySilence(noteHeldRequests(retrying, isForegroundRequest)), providerDeadlinePolicy.providerOperationDeadlineMs);
  };
  /** The question to the managed settings about `rebind`, with what the chat uses at the moment it is taken. */
  const rebindCheck = (rebind: TuiResolvedProviderRebind, typed?: string) => {
    const chatVendor = chatCredentialVendor();
    return (action?: string) => managedCredentialRebindRefusal(options.io.env ?? process.env, rebind, action, options.args, { typed, chatVendor });
  };
  /** Why the managed settings refuse `rebind`. When they do not, the question is asked again after they have changed. */
  const permittedRebind = (rebind: TuiResolvedProviderRebind, action: string | undefined, typed?: string): string | undefined => {
    const check = rebindCheck(rebind, typed), refusal = check(action);
    if (refusal === undefined) rulesInUse.admit(rebind.provider, () => check());
    return refusal;
  };
  const applyLiveProviderRebind = (
    rebind: TuiResolvedProviderRebind,
    openAiAuthRoute: TuiOpenAiAuthRoute,
  ): boolean => {
    if (providerDeadlinePolicy.providerOperationDeadline === "none") {
      assertTuiTerminalBenchReleaseRoute({
        backend: rebind.vendor,
        provider: rebind.vendor,
        providerId: rebind.providerId,
        model: rebind.model,
        authRoute: openAiAuthRoute,
      });
    }
    const effortRebind: TuiResolvedProviderRebind = {
      ...rebind,
      provider: prepareLiveProvider(rebind.provider),
    };
    if (registerLiveProvider !== undefined && registerLiveAgent !== undefined) {
      const applied = applyTuiProviderRebind({
        rebind: effortRebind,
        tools: liveTools,
        ...(rebuildToolsForProvider !== undefined ? { rebuildToolsForProvider } : {}),
        ...(liveViewImageTool !== undefined ? { viewImageTool: liveViewImageTool } : {}),
        getProjectInstructionText: getLiveProjectInstructionText,
        getEnvironment: () => liveChatEnvironment(effortRebind.providerId),
        setModel: (next) => { model = next; },
        setActiveProviderId: (next) => { activeProviderId = next; },
        setAgent: (next) => { adoptLiveAgent(next); },
        setLiveProvider: (next) => { liveProvider = next; },
        setTools: (next) => {
          if (setLiveTools !== undefined) setLiveTools(next);
          else liveTools = next;
        },
        registerProvider: registerLiveProvider,
        registerAgent: registerLiveAgent,
      });
      const wasKeyless = keylessFallback; rebindBeforeReady = undefined;
      keylessFallback = false; // a real provider is bound now — the HUD stops saying "no model"
      activeBackend = rebind.vendor;
      activeProvider = rebind.vendor;
      activeCredentialVendor = rebind.vendor; activeModelRoute = rebind.modelRoute;
      activeProviderSource = rebind.source === "connect" ? "connect" : "other";
      activeOpenAiAuthRoute = openAiAuthRoute;
      activeCredentialInvalidatedReason = undefined;
      providerBindingRevision += 1;
      sendHeldKeylessTasks(wasKeyless);
      return applied.liveRebound;
    }
    const wasKeyless = keylessFallback; rebindBeforeReady = { rebind, authRoute: openAiAuthRoute };
    model = effortRebind.model;
    activeProviderId = effortRebind.providerId;
    liveProvider = effortRebind.provider;
    keylessFallback = false;
    activeBackend = rebind.vendor;
    activeProvider = rebind.vendor;
    activeCredentialVendor = rebind.vendor; activeModelRoute = rebind.modelRoute;
    activeProviderSource = rebind.source === "connect" ? "connect" : "other";
    activeOpenAiAuthRoute = openAiAuthRoute;
    activeCredentialInvalidatedReason = undefined;
    providerBindingRevision += 1;
    sendHeldKeylessTasks(wasKeyless);
    return false;
  };
  /**
   * After the credential of this chat is gone: why `rebind` is not taken. Only the one saved in its place is; another one
   * may be paid for by somebody else, or for each request, so the person chooses it. From a sign-in to a key the chat never
   * goes by itself, also when the sign-in is still saved and does not work any more. `aside`: `rebind` is only for a call
   * beside the answer (a summary), so a refusal leaves the chat on its model.
   */
  const otherCredentialRefusal = async (rebind: TuiResolvedProviderRebind, aside = false): Promise<string | undefined> => {
    const removed = providerCredential(liveInnerProvider), next = providerCredential(rebind.provider);
    if (removed === undefined || takesItsPlace(removed, next) || (loginsHere.has(keyHomeId(rebind.vendor)) && chosenByLogin(removed, next))) return undefined;
    if (!(removed.authMode === "oauth" && next?.authMode === "apiKey") && await signedOutGate.allows(removed)) return undefined;
    if (!aside) {
      leftToChoose = next === undefined ? undefined : rebind.vendor;
      signedOutOf = removed;
    }
    const vendor = vendorForBackend(rebind.vendor) ?? rebind.vendor;
    return next === undefined ? signInAgainLine(vendor) : chooseWhatIsLeftLine(removed, next, environmentKeyName(vendor, options.io.env ?? process.env));
  };
  const chatCredentialVendor = (): string | undefined => providerCredential(liveInnerProvider)?.vendor ?? activeProvider;
  /** Said when the chat goes over, from another vendor or from the saved sign-in, to a key because the managed settings forbid that sign-in. */
  const keyInsteadLine = (rebind: TuiResolvedProviderRebind, used = providerCredential(liveInnerProvider)): string | undefined => used?.vendor !== rebind.vendor || used.authMode === "oauth" ? rebind.keyInsteadOfSignIn : undefined;
  const bindLiveProviderRebind = async (rebind: TuiResolvedProviderRebind): Promise<boolean> => {
    const controllerEnv = options.io.env ?? process.env, account = otherAccountLine(providerCredential(liveInnerProvider), providerCredential(rebind.provider)) ?? keyInsteadLine(rebind);
    const applied = applyLiveProviderRebind(rebind, await resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
      provider: rebind.vendor,
      source: rebind.source === "connect" ? "connect" : "other",
      env: controllerEnv,
    }));
    committedLiveProvider = liveProvider;
    if (account !== undefined) handlers?.onMessage({ id: `account-${createIdentifierSuffix()}`, role: "system", text: account });
    quarantinedAutomaticFailoverVendors.delete(rebind.vendor.trim().toLowerCase());
    await knownSecretValues(controllerEnv).catch(() => undefined);
    activeCredentialSnapshot = !sessionUsesInjectedProvider && isCredentialCheckedVendor(rebind.vendor)
      ? await resolveLiveCredentialSnapshot(rebind.vendor, controllerEnv).catch(() => undefined)
      : undefined; sayKeyOfOtherHome(rebind.vendor);
    return applied;
  };
  const compactBeforeSmallerModelSwitch = async (resolved: TuiResolvedProviderRebind): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
    // A manual switch must not strand a transcript that the destination cannot accept. Size the
    // destination before binding it, then summarize with the still-active (usually larger) route.
    contextHudFields();
    const targetWindow = contextWindowForModel(resolved.model, resolved.provider, resolved.vendor);
    if (!contextSwitchNeedsCompaction(contextLedger.snapshot().used, targetWindow)) return { ok: true };
    if (dispatchSlashImpl === undefined) {
      return { ok: false, reason: `the ${resolved.model} context window is too small for this conversation; compact it before switching.` };
    }
    if (!canFoldDefaultHistory(history, compactionKeepRecentTurnsFor(model, overlayVendor()))) {
      return { ok: false, reason: `the ${resolved.model} context window is too small for this conversation, and there are no older turns to compact.` };
    }
    handlers?.onMessage({
      id: `model-switch-compact-${createIdentifierSuffix()}`,
      role: "system",
      text: `the ${resolved.model} window is smaller than this conversation — compacting older turns with ${model} before switching.`
    });
    const compact = async (args: string): Promise<boolean> => {
      const output = await runSlashCaptured(`/compact ${args} --json`);
      if (output === undefined) return false;
      try {
        const receipt = JSON.parse(output.trim()) as { compact?: { status?: string } };
        return receipt.compact !== undefined && Object.hasOwn(receipt.compact, "status") && receipt.compact.status === "compacted";
      } catch {
        return false;
      }
    };
    await compact("");
    contextHudFields();
    if (contextSwitchNeedsCompaction(contextLedger.snapshot().used, targetWindow)) {
      // A very long final tail can survive the default four-turn keep. Use the smallest tail as
      // a second, still pre-switch pass rather than binding a route that cannot make /compact run.
      await compact("--keep-recent 1");
      contextHudFields();
    }
    if (contextSwitchNeedsCompaction(contextLedger.snapshot().used, targetWindow)) {
      return { ok: false, reason: `could not compact this conversation enough for the ${resolved.model} context window; staying on ${model}.` };
    }
    handlers?.onMessage({
      id: `model-switch-compact-done-${createIdentifierSuffix()}`,
      role: "system",
      text: `✓ compacted older turns; switching to ${resolved.model}.`
    });
    return { ok: true };
  };

  const switchLiveModel = async (
    vendor: string,
    modelId: string | undefined,
    statusLabel: string,
    switchOptions: {
      readonly automatic?: boolean; readonly saved?: boolean /* a key is saved, also where the options do not show it */; readonly requestedName?: string; // the name typed (`fable`), kept beside the id
      readonly autoChoice?: AutoModelChoice;
      readonly beforeApply?: () => boolean;
      readonly afterApply?: () => void;
      /** `/resume` goes on with the route of the chat it opens. */
      readonly own?: ChatSessionRoute;
    } = {},
  ): Promise<TuiModelSwitchResult> => {
    if (startupFailure !== undefined) {
      return {
        ok: false,
        reason: "this session never started — no model was switched. Run /login to connect a provider, or restart with `omega chat`.",
      };
    }
    if (switchOptions.automatic !== true && modelTurnActive) {
      return {
        ok: false,
        reason: "a turn is in progress; interrupt or let it finish before switching models.",
      };
    }
    if (switchOptions.automatic !== true) {
      // A speculative failover should normally close in its owning pass. Retire any stale one before
      // honoring an idle, operator-owned route change so it cannot later overwrite that choice.
      rollbackActiveAutomaticFailover(true, FAILOVER_FAILURE_REASONS.routeChanged);
    }
    if (switchOptions.beforeApply !== undefined && !switchOptions.beforeApply()) {
      return { ok: false, reason: "the automatic failover was superseded before it could bind." };
    }
    if (modelId !== undefined && modelId === activeModelRoute?.named && vendor === activeCredentialVendor) modelId = activeModelRoute.modelId; // /login keeps the model in use
    if (modelId !== undefined) nameUnlistedModels(vendor, [modelId], options.io.env ?? process.env);
    const opt = modelOptions().find((m) => m.vendor === vendor);
    if (opt === undefined || opt.waiting === true) {
      return { ok: false, reason: overlayBackendUnavailable(vendor, options.io.env ?? process.env) ?? `unknown model provider: ${vendor}` };
    }
    const blockReason = remoteChatRouteBlockReason({
      option: opt,
      env: options.io.env ?? process.env,
    });
    if (blockReason !== undefined) return { ok: false, reason: blockReason }; const earlyManaged = loadManagedSettings(options.io.env ?? process.env); if (earlyManaged.failClosed === true) return { ok: false, reason: "Model switching is blocked because managed settings failed closed." };
    // TUI-B06 (FR-02): a keyless local server binds with no key once it answers; it used to be refused here
    // as "not configured" although the picker said "no key needed".
    const local = await localServerPick(opt, modelId);
    if (local !== undefined && !local.ok) {
      return { ok: false, reason: local.reason };
    }
    if (local === undefined && opt.credential !== "local-cli" && !opt.configured && switchOptions.saved !== true) { const earlyPolicy = checkManagedModelPolicy(earlyManaged.settings, modelId ?? opt.defaultModel, vendor); if (!earlyPolicy.allowed) return { ok: false, reason: earlyPolicy.reason };
      const effectiveEnv = options.io.env ?? process.env;
      const customDef = loadCustomProviders(effectiveEnv)
        .find((provider) => provider.id.toLowerCase() === opt.vendor.toLowerCase());
      if (customDef !== undefined) {
        return { ok: false, reason: `${customDef.label} is not configured; set ${customDef.apiKeyEnv} before switching to it.` };
      }
      if (opt.vendor === "vertex" || opt.vendor === "vertex-maas") {
        return { ok: false, reason: `${opt.label} is not configured; set OMEGA_VERTEX_CREDS or GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON key file.` };
      }
      return { ok: false, reason: `${opt.label} is not configured; log in before switching to it.` };
    }
    chooseKeyHomeAgain(vendor);
    const resolved = await resolveTuiProviderRebind({
      vendor,
      model: local?.model ?? modelId ?? opt.defaultModel,
      ...(modelId === undefined ? { onUnnamedNotice: sayDefaultModelLine } : {}), autoChoice: switchOptions.autoChoice,
      workspaceRoot: options.workspaceRoot,
      env: options.io.env ?? process.env,
      cwd: options.workspaceRoot,
      ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}), maxRetries: providerRetryMaxRetries,
    });
    if (!resolved.ok) {
      return { ok: false, reason: resolved.reason };
    }
    if (switchOptions.automatic === true && signedOutProviders.among([vendor], activeProvider).size > 0) return { ok: false, reason: SIGNED_OUT_OF_IT }; if (switchOptions.automatic === true && !(await signedOutGate.allows(providerCredential(liveInnerProvider)))) {
      return { ok: false, reason: "the key or sign-in of this chat was removed, and only you choose another one." };
    }
    // Resolve first, then enforce policy on the canonical model/provider pair. This is the single
    // mutation boundary shared by picker, /model, auto-model, and failover; keeping it here also
    // prevents any persistence callback from observing a refused switch.
    const refusal = permittedRebind(resolved.rebind, undefined, switchOptions.requestedName) ?? (switchOptions.own === undefined ? undefined : otherPayer(switchOptions.own, resolved.rebind.provider));
    if (refusal !== undefined) {
      return { ok: false, reason: refusal };
    }
    // Provider resolution may await credential/network work. Re-check ownership at the exact
    // mutation boundary so a superseding submit, Esc, stop, or binding revision wins the race.
    if (switchOptions.beforeApply !== undefined && !switchOptions.beforeApply()) {
      return { ok: false, reason: "the automatic failover was superseded before it could bind." };
    }
    // The chat that `/resume` opens fitted its own model before, and the model of the chat that was left must not read it.
    if (switchOptions.automatic !== true && switchOptions.own === undefined) {
      const compacted = await compactBeforeSmallerModelSwitch(resolved.rebind);
      if (!compacted.ok) return compacted;
    }
    const openAiAuthRoute = await resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
      provider: resolved.rebind.vendor,
      source: resolved.rebind.source === "connect" ? "connect" : "other",
      env: options.io.env ?? process.env,
    });
    if (switchOptions.beforeApply !== undefined && !switchOptions.beforeApply()) {
      return { ok: false, reason: "the automatic failover was superseded before it could bind." };
    }
    const keyInstead = keyInsteadLine(resolved.rebind);
    const payerLine = switchOptions.automatic === true || keyInstead !== undefined ? undefined : leftSignInLine(activeCredentialVendor, resolved.rebind.vendor, resolved.rebind.model, options.io.env ?? process.env);
    const moved = switchOptions.automatic === true ? undefined : wordsOfChats.personMoves(), before = model, liveRebound = applyLiveProviderRebind(resolved.rebind, openAiAuthRoute);
    if (moved?.() === true && history.length > 0) handlers?.onMessage({ id: `words-go-along-${createIdentifierSuffix()}`, role: "system", text: goesAlongLine(providerName(resolved.rebind.vendor), before) });
    if (keyInstead !== undefined) handlers?.onMessage({ id: `account-${createIdentifierSuffix()}`, role: "system", text: keyInstead });
    if (payerLine !== undefined) handlers?.onMessage({ id: `payer-${createIdentifierSuffix()}`, role: "system", text: payerLine });
    const deprecated = switchOptions.automatic === true ? undefined : deprecatedModelNote(vendorForBackend(resolved.rebind.vendor), resolved.rebind.model, options.io.env ?? process.env); if (deprecated !== undefined) handlers?.onMessage({ id: `deprecated-${createIdentifierSuffix()}`, role: "system", text: deprecated });
    if (switchOptions.automatic !== true) {
      committedLiveProvider = liveProvider;
      quarantinedAutomaticFailoverVendors.delete(resolved.rebind.vendor.trim().toLowerCase());
    }
    const switchEnv = options.io.env ?? process.env;
    await knownSecretValues(switchEnv).catch(() => undefined);
    activeCredentialSnapshot = !sessionUsesInjectedProvider && isCredentialCheckedVendor(resolved.rebind.vendor)
      ? await resolveLiveCredentialSnapshot(resolved.rebind.vendor, switchEnv).catch(() => undefined)
      : undefined;
    sayKeyOfOtherHome(resolved.rebind.vendor); switchOptions.afterApply?.(); if (switchOptions.automatic !== true) { requestedModel = chatRequestedModel(switchOptions.requestedName, resolved.rebind.model); modelChosenHere = true; onItsOwnRoute = switchOptions.own !== undefined; }
    contextLedger.setModel(resolved.rebind.model, liveProvider);
    const swSnap = contextLedger.snapshot();
    handlers?.onStatus({
      contextUsed: swSnap.used,
      contextMax: swSnap.max,
      contextSegments: swSnap.composition,
      model: resolved.rebind.model, requestedModel,
      providerId: resolved.rebind.providerId,
      vendor: resolved.rebind.vendor,
      keylessFallback: false,
      statusLabel,
      mode: modeFn(),
      ...effortStatusFn(),
    });
    return {
      ok: true,
      vendor: resolved.rebind.vendor,
      model: resolved.rebind.model,
      providerId: resolved.rebind.providerId,
      liveRebound,
    };
  };

  // W1-03 — the ONE TUI turn queue: the App adds/renders/drains it (attached to the returned
  // controller below); the slash composition's /queue command lists + mutates the same instance.
  const turnQueue = createTuiTurnQueue();
  // Saved with the live session on every change. Opening or switching a session puts its saved prompts
  // (held) before what was sent in the meantime; it never replaces that text. What still waits follows
  // the user to the next session; `/resume` leaves the held prompts of the old session in its record.
  //
  // The store can still name an earlier session while this one starts, so the live record counts only
  // once the slash surface, which binds it, exists.
  const queuePersistence = createTuiTurnQueuePersistence<DurableRunStore>(turnQueue, {
    liveRecordId: (store) =>
      dispatchSlashImpl === undefined ? undefined : liveChatSessionRef(store)?.recordId,
    save: persistTuiTurnQueue
  });
  // One queued item runs at a time, and only when nothing else owns the session: a submit beside a
  // running turn stops that turn. The App runs the next item when a busy period settles; the ready step
  // of start() runs one itself, for what arrived after the App looked. A host without the App gets the
  // first item from there, and the rest stays queued.
  const queueCanRun = (): boolean =>
    !stopped &&
    !modelTurnActive &&
    busyPeriodHolderLabel() === undefined &&
    !postTurnFold.inFlight();

  /** The first item of the queue, when no turn runs. The others follow, each when the one before it settles. */
  const runQueuedNow = (): void => {
    if (!queueCanRun()) return;
    runNextTuiQueueItem(turnQueue, {
      isBusy: () => !queueCanRun(),
      echo: (display) => { handlers?.onMessage({ id: `queued-${createIdentifierSuffix()}`, role: "user", text: display }); },
      submit: (text) => { controller.submit(text); },
      slash: (line) => { controller.dispatchSlash?.(line); },
      shell: (command) => { controller.runShell?.(command); }
    });
  };

  const queueUndeliveredSteers = (ownerId: number, reason: "settled" | "superseded"): void => {
    for (const steer of steerRegistry.flushOwner(ownerId)) {
      // The App already echoed the input when it registered the steer. Run it as a follow-up
      // without printing the same user line a second time when the queue drains.
      const queued = turnQueue.add(steer.text, steer.display, { echoOnDrain: false });
      const reader = steer.target.kind === "society" ? `the ${steer.target.role}` : "Omega";
      handlers?.onMessage({
        id: `steer-deferred-${steer.id}-${createIdentifierSuffix()}`,
        role: "system",
        text: queued.accepted
          ? reason === "superseded"
            ? `That work ended before ${reader} read this. It goes as a message of its own.`
            : `The answer was done before ${reader} read this. It goes as a message of its own.`
          : formatTuiTurnQueueAddRefusal(queued),
      });
    }
  };

  // W4-04 — the standing `/goal` loop (pure controller in ../goal-loop.ts). CONSENT-GATED: it never
  // arms itself — only an explicit `/goal run <objective>` starts it (intercepted in dispatchSlash),
  // and every stop is visible (`/goal stop`, Esc, or an announced budget/objective stop). BOUNDED:
  // `--max-iterations` and `--max-tokens` set a limit, and a stall ends it. Each iteration is a REAL turn driven through
  // `controller.submit` (respecting turnEpoch + settledTurn), receipted, and the loop advances only on
  // a GENUINE settle of the turn it owns.
  const goalLoop: GoalLoop = createGoalLoop(); let goalNews = 0; // how many steps of the goal brought something new, as of its last round
  const goalLoopSessionTokens = (): number => sessionInputTokens + sessionOutputTokens;
  // Run the next iteration as a real turn. Submitting SYNCHRONOUSLY inside the settle block claims
  // busy:true before the App's queue-drain effect runs, so the drain defers ("a newer turn already
  // claimed this settle") and no CONCURRENT turn starts — the loop owns the turns it runs. A user's
  // typed message queues and runs after the loop stops; `/goal stop` / Esc (both immediate, even
  // mid-turn) interrupt it. Because only the loop's OWN iterations settle while it's active, iteration
  // accounting never conflates a user turn with a goal iteration.
  const submitNextGoalIteration = (): void => {
    const prompt = goalLoop.nextIterationPrompt();
    if (prompt !== undefined) { controller.submit(prompt); }
  };
  const startGoalLoop = (
    h: TuiEventHandlers,
    cmd: Extract<GoalLoopCommand, { kind: "start" }>
  ): void => {
    if (goalLoop.isActive()) {
      h.onMessage({ id: `goal-busy-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopStatus(goalLoop.snapshot()) });
      return;
    }
    if (modelTurnActive) {
      h.onMessage({ id: `goal-turn-${createIdentifierSuffix()}`, role: "system", text: "a turn is in progress — let it finish (or press Esc), then /goal run <objective>." });
      return;
    }
    noProgress = createNoProgressWatch(); goalNews = 0; const receipt = goalLoop.start({ objective: cmd.objective, budget: cmd.budget, tokensAtStart: goalLoopSessionTokens() });
    h.onMessage({ id: `goal-start-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopStart(receipt) });
    submitNextGoalIteration();
  };
  const handleGoalLoopCommand = (h: TuiEventHandlers, cmd: GoalLoopCommand): void => {
    if (cmd.kind === "start-error") {
      h.onMessage({ id: `goal-err-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopStartError(cmd.message) });
      return;
    }
    if (cmd.kind === "start") {
      startGoalLoop(h, cmd);
      return;
    }
    if (cmd.kind === "resume" && !goalLoop.isActive()) {
      const goesOn = !modelTurnActive && goalLoop.resume(goalLoopSessionTokens()); if (goesOn) { noProgress = createNoProgressWatch(); goalNews = 0; }
      h.onMessage({ id: goesOn ? `goal-start-${createIdentifierSuffix()}` : `goal-status-${createIdentifierSuffix()}`, role: "system", text: modelTurnActive ? "a turn is in progress — let it finish (or press Esc), then /goal resume." : goesOn ? formatGoalLoopStatus(goalLoop.snapshot()) : formatGoalLoopNothingToResume() });
      if (goesOn) submitNextGoalIteration();
      return;
    }
    if (cmd.kind === "stop") {
      const stopped = goalLoop.stop("stopped");
      h.onMessage({ id: `goal-stop-${createIdentifierSuffix()}`, role: "system", text: stopped !== undefined ? formatGoalLoopStop(stopped) : formatGoalLoopNotRunning() });
      return;
    }
    // status
    h.onMessage({ id: `goal-status-${createIdentifierSuffix()}`, role: "system", text: goalLoop.isActive() ? formatGoalLoopStatus(goalLoop.snapshot()) : formatGoalLoopNotRunning() });
  };
  // W4-04 — called on every GENUINE settle (the same settledTurn frame the queue drain keys on). When
  // a loop is active it records the just-settled iteration (honest token spend + objective/blocked/
  // failed/stall detection), prints the iteration receipt, and either submits the next real turn or prints
  // the terminal stop receipt. A no-op when no loop is running.
  const advanceGoalLoopOnSettle = (h: TuiEventHandlers, input: { readonly assistantText: string; readonly turnFailed: boolean; readonly toolCalls: number }, runOutput?: RunOutput): void => {
    if (!goalLoop.isActive()) { return; }
    const news = noProgress.news(), hasNews = news > goalNews; goalNews = news;
    const result = goalLoop.recordSettledIteration({ ...(toolRepetitionGuardMode === "off" ? {} : { hasNews }),
      assistantText: input.assistantText,
      toolCalls: input.toolCalls,
      tokensNow: goalLoopSessionTokens(),
      runOutput,
      currentRunId: runOutput?.id, stalled: noProgress.stopped(),
      turnFailed: input.turnFailed
    });
    if (result === undefined) { return; }
    h.onMessage({ id: `goal-iter-${result.iteration.iteration}-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopIteration(result.iteration) });
    if (result.action === "continue") {
      submitNextGoalIteration();
    } else if (result.stop !== undefined) {
      h.onMessage({ id: `goal-done-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopStop(result.stop) });
    }
  };

  const controller: ChatTuiController = {
    async start(inputHandlers: TuiEventHandlers) {
      if (stopped) {
        return;
      }
      let resolveStartup: () => void = () => {};
      startupSettled = new Promise<void>((resolve) => {
        resolveStartup = resolve;
      });
      const safeHandlers = safeTuiHandlers(inputHandlers); let shownBranch: string | undefined; const gitLeftAlone = saysGitLeftAlone(options.workspaceRoot); const showBranch = (): void => void currentGitBranchAsync(options.workspaceRoot).then((name) => { const alone = stopped || options.headless === true ? undefined : gitLeftAlone(); if (alone !== undefined) safeHandlers.onMessage({ id: `git-left-alone-${createIdentifierSuffix()}`, role: "system", text: alone }); if (stopped || name === undefined || name === shownBranch) return; shownBranch = name; safeHandlers.onStatus({ branch: name }); }).catch(() => {});
      const h: TuiEventHandlers = {
        ...safeHandlers,
        onStatus: (status) => {
          if (typeof status.statusLabel === "string") { lastHudLabel = status.statusLabel; }
          safeHandlers.onStatus(ready ? { ...status, ...levelFacts(answersFn(), liveInstructionTrust) } : status); if (status.settledTurn === true && options.headless !== true) showBranch(); // a command of the turn may have gone to another one
        },
      };
      handlers = h; if (options.showsUnsavedSignIn === true) showUnsavedSignIn((text) => h.onMessage({ id: `unsaved-sign-in-${createIdentifierSuffix()}`, role: "system", text }));
      h.onModelOptions(modelOptions()); signedOutProviders.look(providersWithKeys());
      const branch = currentGitBranch(options.workspaceRoot); shownBranch = branch;
      h.onStatus({ statusLabel: "starting", busy: true, start: undefined, ...(branch !== undefined ? { branch } : {}) });
      const startupTimeoutMs = resolveTuiStartupTimeoutMs(options.io.env ?? process.env, options.startupTimeoutMs);
      let startupStage = FIRST_START_STAGE;
      let startupTimedOut = false;
      let startupReady = false;
      let startupTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let startupTimeLeftMs = startupTimeoutMs;
      let startupTimeoutArmedAt = 0;
      const longStart = options.headless === true ? undefined : setTimeout(() => {
        if (startupTimedOut || startupReady || stopped || startupFailure !== undefined) return;
        const waitsFor = START_WAITS_FOR[startupStage] ?? "its settings";
        h.onStatus({ start: { waitsFor } });
        // The wait for MCP servers has a line of its own.
        if (startupStage !== MCP_START_STAGE) h.onMessage({ id: `sys-long-start-${createIdentifierSuffix()}`, role: "system", text: `Omega is still starting. It waits for ${waitsFor}. You can write already: your message goes out when it is ready.` });
      }, LONG_START_MS);
      longStart?.unref?.();
      const clearStartupTimeout = (): void => {
        if (startupTimeoutTimer !== undefined) {
          clearTimeout(startupTimeoutTimer);
          startupTimeoutTimer = undefined;
          startupTimeLeftMs -= performance.now() - startupTimeoutArmedAt;
        }
      };
      const startupStep = async <T>(stage: string, operation: Promise<T>): Promise<T | undefined> => {
        startupStage = stage;
        const result = await operation;
        return startupTimedOut ? undefined : result;
      };
      const onStartupTimeout = (): void => {
        if (startupTimedOut || startupReady || stopped) return;
        startupTimedOut = true; void closeBrowser(); // stops the MCP servers this start launched
        const timeout = formatTuiStartupTimeout(startupTimeoutMs);
        emitLifecycle("startup.error", `startup timed out after ${timeout} while ${startupStage}`);
        recordStartupFailure(h, {
          summary: `startup timed out after ${timeout} while ${startupStage}`,
          fixes: [
            "Retry: run `omega chat`",
            "Diagnose: run `omega doctor`",
            "Offline: run `omega chat --backend echo`"
          ],
          // Nothing was built yet while the provider was looked for: with another model or sign-in this chat can still start.
          code: startupStage === FIRST_START_STAGE ? TUI_STARTUP_REFUSED_CODE : TUI_STARTUP_TIMEOUT_CODE,
        });
        h.onStatus({ busy: false, statusLabel: "startup timeout" });
        resolveStartup();
      };
      const armStartupTimeout = (): void => {
        startupTimeoutArmedAt = performance.now();
        startupTimeoutTimer = setTimeout(onStartupTimeout, Math.max(1, startupTimeLeftMs));
        if (typeof startupTimeoutTimer.unref === "function") startupTimeoutTimer.unref();
      };
      armStartupTimeout();
      // MCP servers have their own time budget, so the time spent on them never counts against the startup deadline.
      let connectingMcpServers: readonly ChatMcpConnectingServer[] = []; const startupMcpClients: McpClient[] = [];
      const loadStartupMcpTools: typeof loadChatMcpTools = async (servers, io, bridgeOptions) => {
        if (stopped || startupTimedOut) return { tools: [], notes: [], diagnostics: [] }; clearStartupTimeout(); if (options.headless !== true) sayMapServersOnce(servers, io.env ?? process.env, h); disposeToolRuntime = () => closeMcpClients(startupMcpClients); // until the runtime that owns them exists
        try {
          // Headless runs have nobody to tell that a server joined late: they wait for every server's own budget.
          const waitMs = options.mcpStartupWaitMs ?? (options.headless === true ? undefined : TUI_MCP_STARTUP_WAIT_MS);
          const bridged = await sayWhenMcpWaitIsLong(loadChatMcpTools(servers, io, { ...bridgeOptions, onClient: (client) => { startupMcpClients.push(client); bridgeOptions?.onClient?.(client); }, ...(waitMs !== undefined ? { waitMs } : {}) }), waitMs, h);
          connectingMcpServers = bridged.connecting ?? [];
          return bridged;
        } finally {
          armStartupTimeout();
        }
      };
      try {
        if (providerDeadlinePolicy.providerOperationDeadline === "none") {
          assertTuiTerminalBenchReleaseRequest(options.args, options.io.provider);
          const requestedAuthRoute = await startupStep("resolving the OpenAI auth route", resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
            provider: "openai",
            source: "connect",
            env: options.io.env ?? process.env,
          }));
          if (requestedAuthRoute === undefined) return;
          assertTuiTerminalBenchReleaseRoute({
            backend: "openai",
            provider: "openai",
            providerId: TUI_TERMINAL_BENCH_RELEASE_MODEL,
            model: TUI_TERMINAL_BENCH_RELEASE_MODEL,
            authRoute: requestedAuthRoute,
          });
        }
        const startup = await startupStep("resolving the provider and session configuration", resolveStartOfChat(activeBootArgs, options.io, { onNotice: sayDefaultModelLine, ...(options.headless === true ? {} : { asksForModel: true }) }, activeBootArgs === options.args ? options.typedArgs : undefined, options.typedArgs ?? options.args));
        if (startup === undefined) return;
        printConfigWarnings(h, startup);
        if (!startup.ok) {
          // ONE short card: the cause, the next action, the stable code. The setup-required guidance
          // and live-terminal-UX receipts (~150 lines measured for `--backend bogus`, the card then
          // printed twice) stay on their own surfaces (`/setup check`, `/status`); an unknown model is
          // never answered with sign-in advice.
          const rawFixes = startup.actionable.fixes.map((fix) => (fix.label.length > 0 ? `${fix.label}: ${fix.text}` : fix.text));
          const hasPlainRestart = rawFixes.some((f) => f.includes("omega chat") && !f.includes("--backend"));
          const isUnknownModel =
            startup.actionable.summary.startsWith('model "') &&
            startup.actionable.summary.includes(' is not available on ');
          const fixes = hasPlainRestart || isUnknownModel || startup.staysWhereItRan !== undefined
            ? rawFixes
            : [...rawFixes, rawFixes.some((f) => f.endsWith(CONFIRM_PROVIDER_FIX)) ? "Or here: type /trust and choose to trust this folder; this chat then starts" : "Restart: run `omega chat` (or run `/login <vendor>` to connect a provider in this session)"];
          recordStartupFailure(h, {
            summary: startup.actionable.summary,
            fixes,
            code: TUI_STARTUP_REFUSED_CODE,
          });
          h.onStatus({ busy: false, statusLabel: "no backend" }); h.onModelOptions(modelOptions());
          return;
        }
        const rt = startup.runtime; onItsOwnRoute = rt.reopened === true;
        normalTurnContinuationOn = normalTurnContinuationEnabled(rt.config, options.io.env ?? process.env);
        configuredAnswerChecks = rt.config?.answerChecks;
        const tuiLaunch: ManagedLaunchEvaluationInput = {
          args: activeBootArgs,
          workspaceRoot: options.workspaceRoot,
          env: options.io.env ?? process.env,
          resolvedModel: rt.model, started: rt,
          ...(rt.chatVendor !== undefined && rt.chatVendor.length > 0 ? { resolvedVendor: rt.chatVendor } : {})
        };
        const tuiLaunchPolicy = evaluateChatManagedLaunchPolicy(tuiLaunch);
        if (!tuiLaunchPolicy.ok) {
          recordStartupFailure(h, {
            summary: `Blocked by managed settings: ${tuiLaunchPolicy.reason}`,
            fixes: ["Check /etc/omega/managed-settings.json or pass a permitted --model / --permission-profile / --org."],
            code: TUI_STARTUP_REFUSED_CODE,
          });
          h.onStatus({ busy: false, statusLabel: "blocked by managed settings" });
          return;
        }
        rulesInUse.admit(rt.provider, () => launchModelRefusal(tuiLaunch));
        const tuiSandboxPolicyOptions = {
          ...tuiLaunchPolicy.sandboxPolicyOptions,
          ...(rt.config.sandbox?.protectIgnoredPaths === true ? { protectIgnoredPaths: true } : {})
        };
        let activeTuiProfileCache: PermissionProfile | undefined = tuiLaunchPolicy.profile;
        activeManagedAllowedProviders = tuiLaunchPolicy.managed.settings.auth?.allowedProviders;
        // f0000 — the configured MCP servers as they are NOW. `rt.config` is the startup snapshot, but
        // `/mcp add|enable|disable` write the user config mid-session (addMcpServer / the enable
        // toggle below), so `/mcp list` read from the snapshot said "mcp servers · 0 … none configured"
        // right after a successful add. Same pure read (and project-MCP security floor) as startup;
        // an unreadable config falls back to the snapshot rather than showing nothing.
        let pluginMcpServersRef: readonly ChatMcpServerConfig[] = [];
        const liveMcpServerConfig = (): readonly ChatMcpServerConfig[] => {
          const base = (() => {
            try {
              return loadChatConfig(options.workspaceRoot, options.io.env ?? process.env).mcpServers ?? [];
            } catch {
              return rt.config.mcpServers ?? [];
            }
          })();
          // Also include bridged plugin-installed MCP servers so `/mcp` displays them alongside user-configured servers.
          const seen = new Set(base.map((sv) => sv.name.toLowerCase()));
          const extra = pluginMcpServersRef.filter((sv) => !seen.has(sv.name.toLowerCase()));
          return extra.length > 0 ? [...base, ...extra] : base;
        };
        model = rt.model; requestedModel = chatRequestedModel(rt.requestedModel, rt.model);
        activeProviderId = rt.activeProviderId;
        // A strict task cap cannot attest a closed tool surface while the in-process forge can
        // synthesize new executors. Force the forge posture off even when argv/config requested it.
        const runtimeArgs = strictTaskToolCap
          ? strictTaskToolCapRuntimeArgs(options.args)
          : options.args;
        const cfgArgs = strictTaskToolCap
          ? strictTaskToolCapRuntimeArgs(rt.cfgArgs)
          : rt.cfgArgs;
        providerRetryMaxRetries = resolveExplicitMaxRetries(cfgArgs, options.io.env ?? process.env);
        turnRetryWindowMs = resolveRetryWindowMs(cfgArgs, options.io.env ?? process.env);
        providerTransportRetryPolicy = resolveModelTransportRetryPolicy(
          providerRetryMaxRetries === undefined ? {} : { maxRetries: providerRetryMaxRetries }
        );
        const injectedProvider = options.io.provider !== undefined;
        activeBackend = injectedProvider ? "injected" : rt.liveTerminalUx.backend;
        routeWitnessBackend = rt.requestedBackend ?? activeBackend;
        // `--model groq/<id>` with no --backend: the provider that answers, not the echo demo. One with an endpoint in it is no provider `/model` can bind.
        const startedOn = activeBackend === "echo" && rt.boundRoute?.includes("/") === false ? rt.boundRoute : undefined;
        activeProvider = injectedProvider ? rt.provider.id : rt.chatVendor ?? startedOn ?? activeBackend; if (autoModelMode && startedOn !== undefined) autoStart = rt.provider;
        activeCredentialVendor = injectedProvider ? "echo" : (rt.chatVendor ?? rt.resolvedCredentialVendor ?? activeBackend); if (rt.credentialHome !== undefined) savedKeyHomes.set(keyHomeId(activeCredentialVendor), rt.credentialHome); activeModelRoute = rt.modelRoute;
        activeProviderSource = !injectedProvider && rt.chatVendor !== undefined ? "connect" : "other"; if (activeProvider === "bedrock") h.onModelOptions(modelOptions()); // the first list was made before the route was known
        const activeRouteOption = modelOptions().find(
          (option) => option.vendor.trim().toLowerCase() === activeProvider.trim().toLowerCase(),
        );
        const startupRouteBlockReason = remoteChatRouteBlockReason({
          ...(activeRouteOption !== undefined ? { option: activeRouteOption } : {}),
          env: options.io.env ?? process.env,
        });
        if (startupRouteBlockReason !== undefined) {
          recordStartupFailure(h, {
            summary: startupRouteBlockReason,
            fixes: ["Choose Ollama or LM Studio, or unset OMEGA_LOCAL_ONLY before starting chat."],
            code: TUI_STARTUP_REFUSED_CODE,
          });
          h.onStatus({ busy: false, statusLabel: "blocked by local-only mode" });
          return;
        }
        const activeOpenAiAuthRouteResult = await startupStep("resolving the active provider auth route", resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
          provider: activeProvider,
          source: activeProviderSource,
          env: options.io.env ?? process.env,
        }));
        if (activeOpenAiAuthRouteResult === undefined) return;
        activeOpenAiAuthRoute = activeOpenAiAuthRouteResult;
        if (providerDeadlinePolicy.providerOperationDeadline === "none") {
          assertTuiTerminalBenchReleaseRoute({
            backend: activeBackend,
            provider: activeProvider,
            providerId: activeProviderId,
            model,
            authRoute: activeOpenAiAuthRoute,
          });
        }
        keylessFallback = rt.keylessFallback;
        if (tuiHardBudgetFlag.budgetUsd !== undefined) {
          const check = checkHardBudgetRoutePricing({
            budgetUsd: tuiHardBudgetFlag.budgetUsd,
            providerId: activeProviderId,
            model,
            route: rt.provider.route
          });
          if (!check.ok) {
            recordStartupFailure(h, {
              summary: safeTuiText(check.why.sentence),
              fixes: [
                "Another model: /model",
                "Without the limit: start again without --max-budget-usd",
                ...(check.why.priceCommand === undefined ? [] : ["Or give its price, in US dollars for 1 million tokens, and start again:", `  ${check.why.priceCommand}`]),
              ],
              code: TUI_STARTUP_REFUSED_CODE,
              needsOtherModel: true,
            });
            h.onStatus({ busy: false, statusLabel: "no price for the cost limit" }); h.onModelOptions(modelOptions());
            return;
          }
          tuiHardBudget = createChatHardBudgetController({
            budgetUsd: tuiHardBudgetFlag.budgetUsd,
            getContext: () => ({ providerId: activeProviderId, model, route: liveProvider?.route }), spentUsd: carriedSettings().spentUsd, goOn: (limitUsd) => sessionRecordId === undefined || sessionRecordId.startsWith("chat-ephemeral-") ? undefined : goOnWithNewLimit(limitUsd, undefined, activeBootArgs === options.args ? undefined : routeNow())
          });
        }
        const startupProvider = prepareLiveProvider(rt.provider);
        liveProvider = startupProvider;
        committedLiveProvider = startupProvider;
        // Once the credential of this chat is gone: the provider that had it, whose calls stop, never the one of the start.
        const sessionProvider = (): ModelProvider => committedLiveProvider ?? prepareLiveProvider(liveInnerProvider ?? rt.provider);
        const startupEnv = options.io.env ?? process.env;
        await knownSecretValues(startupEnv).catch(() => undefined);
        activeCredentialInvalidatedReason = undefined;
        activeCredentialSnapshot = !injectedProvider && isCredentialCheckedVendor(activeCredentialVendor)
          ? await resolveLiveCredentialSnapshot(activeCredentialVendor, startupEnv).catch(() => undefined)
          : undefined; sayKeyOfOtherHome(activeCredentialVendor);
        let lastTaskTreeSocietyTreeMs = 0;
        const emitTaskTreeSocietyTree = (tree: SocietyTree): void => {
          const now = Date.now();
          const final = tree.final !== undefined;
          if (!final && now - lastTaskTreeSocietyTreeMs < 120) { return; }
          lastTaskTreeSocietyTreeMs = now;
          h.onSocietyTree?.(tree);
        };
        const delegateSocietyWiring = createDelegateSocietyWiring();
        delegateSocietyWiring.attachSocietyTreeSink(emitTaskTreeSocietyTree);
        // Society Watch's board for the societies a model turn starts through a tool (delegate_to_society, run_task_tree).
        const emitToolSocietyStreamEvent = (event: SocietyTreeStreamEvent): void => {
          h.onSocietyBoardEvent?.(event as unknown as SocietyBoardEvent); // also after Esc and after the message: the board knows whose it is
        };
        delegateSocietyWiring.attachSocietyStreamSink(emitToolSocietyStreamEvent);
        delegateSocietyWiring.attachMemberToolResultSink((event) => emitSocietyMemberToolResult(h, event)); delegateSocietyWiring.attachMoneyLimit(() => tuiHardBudget !== undefined);
        const watchTeam: TeamWatch = (event) => h.onTeamWatch?.(event);
        delegateSocietyWiring.attachTeamWatchSink(watchTeam);
        // Esc/Ctrl-C on the foreground turn must abort a delegated society run too (all member lanes),
        // not just detach the UI. Gated on modelTurnActive: `abort` outlives its turn, so an idle or
        // background-lane delegate call must never inherit a stale (possibly already-aborted) signal.
        delegateSocietyWiring.attachSignal(() => (modelTurnActive ? abort?.signal : undefined));
        // Deliberately NOT gated on modelTurnActive the way the signal is: there is no stale-identity
        // hazard in RECORDING a lane, and gating would silently drop every lane opened by a background
        // or idle delegate call — the exact lanes an operator most needs described.
        delegateSocietyWiring.attachTaskTreeHooks(() => societyLaneTreeHooks);
        const autonomyTools = createChatAutonomyTools({
          provider: startupProvider, workspaceRoot: options.workspaceRoot,
          getProvider: sessionProvider,
          mergeCoordinator: {
            getEditStackSize: () => structuredEditUndoStack.length,
            setPendingBackgroundMerge: (next) => {
              pendingBackgroundMerge = next;
            },
          },
          createElasticMemberRunner: (hooks) => createElasticMemberRunner?.(hooks),
          getElasticToolCallBudget: () => delegatedToolCallBudget(activeTurnToolCallBudget),
          getElasticRunSignal: () => modelTurnActive ? abort?.signal : undefined,
          onElasticMemberToolResult: (event) => emitElasticMemberToolResult(h, event),
          createSocietyMemberRunner: (hooks) => createSocietyMemberRunner?.(hooks),
          onSocietyMemberToolResult: (event) => emitSocietyMemberToolResult(h, event),
          getSocietyBrain: () => brain,
          getSocietySessionId: () => currentSessionId(),
          getSocietyVerifyNode: () => mentionSandbox !== undefined ? createExecutionVerifier(mentionSandbox, { env: options.io.env ?? process.env }) : undefined,
          // Route parity: the routed fan-out records into the SAME lane store the delegate tool uses.
          getSocietyTaskTreeHooks: () => societyLaneTreeHooks,
          onSocietyTree: emitTaskTreeSocietyTree,
          onSocietyStreamEvent: emitToolSocietyStreamEvent, onTeamWatch: watchTeam, onTaskTreePlan: (plan) => tellPlan(watchTeam, plan),
          getElasticBrain: () => brain,
          getElasticSessionId: () => currentSessionId(),
          getElasticVerifyNode: () => mentionSandbox !== undefined ? createExecutionVerifier(mentionSandbox, { env: options.io.env ?? process.env }) : undefined,
          getSessionSpend: () => sessionSpendFn(),
          getSocietyMemberCopies: () => societyMemberCopies ? { memberCopies: true, workspaceRoot: options.workspaceRoot, ...(scheduleMonitorConfirm !== undefined ? refusedTeamChanges.card(scheduleMonitorConfirm, (text) => h.onMessage({ id: `society-refused-${createIdentifierSuffix()}`, role: "system", text })) : {}) } : undefined,
          // Opt-in (--orchestration-scripts / OMEGA_ORCHESTRATION_SCRIPTS=1); the same roster the lanes run with.
          orchestrationScripts: {
            enabled: chatOrchestrationScriptsRequested(options.args, options.io.env ?? process.env),
            permissionMode: () => levelInFolder(permissionModeFn(), { workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }),
            getSubagents: () => CHAT_SUBAGENTS,
            journalRoot: options.workspaceRoot,
            env: options.io.env ?? process.env, studioRecorder: createChatOrchestrationScriptStudioRecorder(options.args, options.io.env ?? process.env, (line) => h.onMessage({ id: `script-run-recording-${createIdentifierSuffix()}`, role: "system", text: line })),
          },
        });
        // A live orchestration-script run draws its progress chip on the running row of its tool call.
        watchOrchestrationToolRows(autonomyTools.orchestrationRuns, {
          onTool: (tool) => h.onTool(tool),
          isRunning: (toolCallId) => toolStart.has(toolCallId) && !toolSettledAt.has(toolCallId),
          // Two cells of body indent, plus the spinner and its trailing space.
          getColumns: () => Math.max(1, (chatOutputColumns(options.io) ?? 80) - 4),
        });
        // Open the shared brain (Phase D) — honors --solo / --brain-dir / OMEGA_BRAIN_DIR; never throws.
        brain = withChatUserBrain(brainWithPlace(openSocietyBrain(options.args, { workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }), wordsOfChats), resolveChatUserId(options.args));
        let runtimeFlagshipOrgans = false;
        let runtimeForgeEnabled = false;
        let runtimePreactionDeny = false;
        const reducedNotice = chatReducedTrustNotice({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env, fullAccess: launchRequestsFullAccess(options.args) }); if (reducedNotice.length > 0) h.onMessage({ id: `reduced-trust-${createIdentifierSuffix()}`, role: "system", text: reducedNotice.trimEnd() }); /* ruling 92 */ const leftOut = leftOutInChat({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }); if (leftOut !== undefined) h.onMessage({ id: `left-out-${createIdentifierSuffix()}`, role: "system", text: leftOut });
        // Deterministic fixture tools are opt-in (simulator harness only); kept in the normal tool runtime, they get the same approval and registration.
        const tuiSimFixture = loadTuiSimFixtureTools({
          args: options.args,
          env: options.io.env ?? process.env,
          workspaceRoot: options.workspaceRoot
        }); const learnedSkills = strictTaskToolCap ? fixedLiveLearnedSkillSet(emptyLearnedSkillSet()) : await startupStep("loading learned skills", loadLiveLearnedSkillSet({ workspaceRoot: options.workspaceRoot, pluginRoots: pluginDirectoriesFromChatArgs(options.args, options.workspaceRoot), env: options.io.env ?? process.env, off: options.args.includes("--no-learned-skills"), admitTool: (tool) => filterBenchmarkIsolationTools([tool], options.io.env ?? process.env).length > 0 })); if (learnedSkills === undefined) return; liveLearnedSkills = learnedSkills; // SW-TOOLS-11: index + load_skill (chat/learned-skills-loader.ts). This loads while the start trust card may be open; the set reads directory trust at each use, so the card's decision (applyDirectoryTrust -> composeLiveAgent) takes project entries out of the next request and /skills
        // Hoisted out of `extraTools`: the surface binding names the store from the SAME list that was mounted.
        // `.omega/forged-tools.json` is mounted only in a trusted folder; any other folder gets one notice instead.
        const forgedToolsTrusted = omegaStoresTrusted();
        const omegaWithheldNotice = forgedToolsTrusted ? undefined : workspaceOmegaWithheldNotice(options.workspaceRoot);
        if (omegaWithheldNotice !== undefined) h.onMessage({ id: `omega-withheld-${createIdentifierSuffix()}`, role: "system", text: omegaWithheldNotice });
        const loadedForgedTools = strictTaskToolCap || !forgedToolsTrusted
          ? []
          : forgedToolsAsDefinitions(forgedToolStore.load(), forgeSandbox);
        if (!strictTaskToolCap && forgedToolsTrusted && forgedToolStore.lastNotAttached.length > 0) h.onMessage({ id: `forge-not-attached-${createIdentifierSuffix()}`, role: "system", text: forgedToolsNotAttachedNotice(forgedToolStore.lastNotAttached) });
        if (!strictTaskToolCap && forgedToolsTrusted && forgedToolStore.lastUnread !== undefined) h.onMessage({ id: `forge-unread-${createIdentifierSuffix()}`, role: "system", text: forgedToolStore.lastUnread });
        const benchmarkSessionId = valueAfter(options.args, "--session");
        const benchmarkProjectId = valueAfter(options.args, "--project")
          ?? valueAfter(options.args, "--workspace-id");

        const scheduleTaskTool = createScheduleTaskTool((spec) => admitAndSchedule(spec, "model"));
        recordEarlierMcpServersAtStart(options.io.env ?? process.env);
        if (options.headless !== true) setMcpWarningSink((text) => { if (!shownMcpWarnings.has(text)) { shownMcpWarnings.add(text); h.onMessage({ id: `mcp-warning-${createIdentifierSuffix()}`, role: "system", text }); } });
        const toolRuntime = await startupStep(MCP_START_STAGE, createChatToolRuntime({
          provider: startupProvider, browserConfirm: () => scheduleMonitorConfirm, // the overlay's confirmation, once the first turn has one
          mayKeepPage: (path) => mayKeepPage?.(path) === true,
          getSessionSpend: () => sessionSpendFn(),
          elicitation: mcpElicitation,
          ...(options.headless === true ? {} : { askPluginUnconfined, plainStart: true }),
          config: rt.config,
          workspaceRoot: options.workspaceRoot,
          ...(pluginDirectoriesFromChatArgs(options.args, options.workspaceRoot).length > 0 ? { pluginDirectories: pluginDirectoriesFromChatArgs(options.args, options.workspaceRoot) } : {}),
          io: options.io,
          loadMcpTools: loadStartupMcpTools,
          json: false,
          isTty: true,
          getExtraReadDirs: () => extraReadDirsFn(),
          getExtraWritableDirs: () => extraWritableDirsFn(),
          sandboxPolicyOptions: {
            ...tuiSandboxPolicyOptions,
            ...(rt.config.setup?.shellEnvironment !== undefined ? { shellEnvironment: rt.config.setup.shellEnvironment } : {})
          },
          delegateSociety: delegateSocietyWiring,
          benchmarkIdentity: {
            solo: hasFlag(options.args, "--solo"),
            sharedBrain: brain?.shared ?? true,
            ...(brain?.dir !== undefined ? { brainDir: brain.dir } : {}),
            ...(benchmarkSessionId !== undefined ? { sessionId: benchmarkSessionId } : {}),
            ...(benchmarkProjectId !== undefined ? { projectId: benchmarkProjectId } : {}),
          },
          ...(options.hardIsolationPreflight !== undefined
            ? { hardIsolationPreflight: options.hardIsolationPreflight }
            : {}),
          // Phase V.4 — the agent-callable schedule tool + Phase N-FLEET — persisted forged tools (compounding,
          // sandboxed, approval-gated). The forged defs execute via the lazy sandbox proxy (resolved at call time).
          extraTools: [
            ...(strictTaskToolCap ? [] : [scheduleTaskTool]),
            ...autonomyTools.tools.filter((tool) => (
              !strictTaskToolCap || strictTaskToolCapAllowsAutonomyTool(tool.name)
            )),
            ...loadedForgedTools,
            ...tuiSimFixture.tools, ...learnedSkills.registeredTools
          ]
        }));
        if (toolRuntime === undefined) return;
        rebuildToolsForProvider = toolRuntime.rebuildToolsForProvider;
        if (strictTaskToolCap) {
          toolRuntime.removeSearchableTools(TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAMES);
        }
        // The teardown hook: from here on, stop()/shutdown() close the browser this runtime opened.
        clearedBrowserNotice = (ending) => browserProfileClearedNotice(toolRuntime.browserProfile, ending); disposeToolRuntime = () => Promise.all([autonomyTools.orchestrationScriptRecorder?.remoteApprovals?.close().catch(() => undefined), browserProfileClearedNotice(toolRuntime.browserProfile, true).then(writeAtProcessExit, () => undefined).then(() => toolRuntime.dispose({ leaving: true }))]).then(() => undefined); browserUploadAttachments = toolRuntime.uploadAttachments;
        // Audit §3: the TUI inventory is machine-history-dependent, so a number measured on it cannot
        // be transferred to a reproducible one. Name the sources that actually contributed here; an
        // empty list is the surface claiming `deterministic`, which the binding validator holds it to.
        const tuiToolInventorySources: string[] = [
          ...(loadedForgedTools.length > 0
            ? ["persisted forged tools under <workspace>/.omega (live-controller.ts:2051,2666)"]
            : []),
          ...(toolRuntime.mcpToolNames.size > 0
            ? ["user-configured MCP servers (tool-runtime.ts:1246)"]
            : []),
          ...(tuiSimFixture.tools.length > 0
            ? ["TUI sim fixture tools (live-controller.ts:2634)"]
            : []),
          ...(toolRuntime.platformNotes.length > 0
            ? ["host-discovered platform tools (tool-runtime.ts:1252-1254)"]
            : []),
        ];
        // cli/src/chat/sandbox-policy.ts:11-12,36-49 — what this sandbox actually REFUSES, which
        // reaches neither attestation today. `BenchmarkIsolationSandbox` builds from the same
        // `chatSandboxPolicy` (tool-runtime.ts:946), so these four facts hold for both sandbox
        // classes; `resolveChatShellConfinement()` is read off `process.env` exactly as the policy
        // itself reads it.
        const tuiSandboxRestrictions: SurfaceSandboxRestrictions = {
          commandDenylist: CHAT_DENIED_COMMANDS,
          forbiddenPaths: CHAT_FORBIDDEN_PATHS,
          inheritEnv: false,
          confineShell: resolveChatShellConfinement(),
        };
        hardIsolatedAgentCommands = tuiAgentTerminalContainmentMode(toolRuntime.hardIsolationProven)
          === "docker-hard-isolation";
        emitLifecycle(
          "runtime.agent-terminal-containment",
          tuiAgentTerminalContainmentMode(toolRuntime.hardIsolationProven)
        );
        // W3-03 — the MCP process supervisor: one live 5-state lifecycle per stdio server, restart-with-
        // backoff, and a 3-strike circuit breaker. Seed it from the STARTUP bridge outcomes (each
        // diagnostic is one real spawn attempt), and route call-time transport failures (a child that
        // died mid-session) back in as strikes. `/processes` reads its lifecycle; `tooling_status` reads
        // its breaker verdict so the model stops retry loops.
        const mcpSupervisor = new McpProcessSupervisor();
        ingestMcpBridgeOutcomes(mcpSupervisor, toolRuntime.mcpDiagnostics);
        // f0000 — the per-server bridge outcome that `/mcp list` and the status tools report: the
        // startup outcome, replaced by each `/mcp reconnect` outcome for that server. It used to be the
        // startup outcomes only, so a server whose reconnect just failed (TUI-MCP-006) still listed as
        // "configured · auth ok", and one added this session never showed its real state.
        const mcpDiagnosticsByName = new Map<string, ChatMcpBridgeDiagnostic>(
          toolRuntime.mcpDiagnostics.map((d) => [d.name, d] as const)
        );
        pluginMcpServersRef = toolRuntime.pluginMcpServers ?? [];
        const liveMcpDiagnostics = (): readonly ChatMcpBridgeDiagnostic[] => [...mcpDiagnosticsByName.values()];
        const disabledMcpToolOffers = new Set<string>();
        const mcpLessonWrites = new Set<Promise<unknown>>();
        setMcpRuntimeFailureSink((serverName, error) => mcpSupervisor.observeRuntimeFailure(serverName, error));
        setMcpServerStateReader((serverName) => mcpSupervisor.lifecycle(serverName)?.state);
        // W3-01 — a mid-session 401 from a bridged MCP tool surfaces the HUD re-auth note (the bridge
        // also returned a `needs_reauth` result so the model stops retrying). Fired once per server;
        // re-login (`omega mcp login <name>`) + `/mcp reconnect <name>` re-arms it. Answerable
        // out-of-band from another terminal (the CLI writes the durable 0600 token store).
        setMcpReauthListener((serverName) => {
          handlers?.onMessage({ id: `mcp-reauth-${serverName}-${createIdentifierSuffix()}`, role: "system", text: formatMcpReauthNote(serverName), signInAgain: serverName });
        });
        setMcpSurfaceChangeListener((change) => {
          handlers?.onMessage({ id: `mcp-surface-${change.server}-${change.name}-${createIdentifierSuffix()}`, role: "system", text: withProjectProfile(formatMcpSurfaceChange(change), options.io.profile) });
        });
        // Phase N (memory-governance organ): wrap the chat memory store so EVERY write is provenance-stamped
        // (source/writerAgent/timestamp in metadata.provenance) — an audit trail of "who wrote this + when".
        // Additive Proxy: only `put` is intercepted; reads/recall are byte-identical.
        // `graph: true` turns on ASSOCIATIVE recall: the store projects its records into entities and
        // relations, so a question whose answer is split across two remembered facts can be answered by
        // connecting them. Additive — it can only re-rank records the scope filter already admitted.
        if (options.io.memory === undefined) { upgradeLiveMemory = () => upgradeChatMemoryFile(resolveMemoryStorePath(options.args, options.workspaceRoot, options.io.env ?? process.env), options.io.env ?? process.env, (text) => handlers?.onMessage({ id: `memory-upgrade-${createIdentifierSuffix()}`, role: "system", text }), hasFlag(options.args, "--memory-store")); if (!shouldRunDirectoryTrustCeremony({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })) await upgradeLiveMemory(); } /* undecided: the card asks first, and its answer runs this */ const rawMemory: MemoryStore = withKnownCredentialMemoryWrites(
          options.io.memory === undefined
            ? createChatMemoryStore(resolveMemoryStorePath(options.args, options.workspaceRoot, options.io.env ?? process.env), options.io.env ?? process.env, false, hasFlag(options.args, "--memory-store"))
            : withChatMemoryWritePolicy(options.io.memory),
          options.io.env ?? process.env
        );
        const memory: MemoryStore = withRankedRecall(withoutDeletedChats(withOwnWordsOnly(withChatUserMemory(createProvenanceStampingMemoryStore(rawMemory, { source: "conversation", writerAgentId: CHAT_AGENT_ID }), resolveChatUserId(options.args), wordsOfChats))), options.headless !== true);
        memoryStore = memory; brain = brain === undefined ? undefined : brainWithoutDeletedChats(brain, memory, options.workspaceRoot, () => lookForDeletion()); forgetsTurnsOfDeletedChats(memory, () => runActivityLedger.forgetRequests());
        // The workspace id used for BOTH the turn's memory recall AND the `remember` tool's writes — they MUST
        // match or remembered facts won't be recalled. Same resolver the session runtime uses → consistent.
        workspaceId = resolveProjectId(options.args, options.workspaceRoot);
        userId = resolveChatUserId(options.args);
        memorySettled();
        const operatorState = createChatOperatorState(rt.config.terminalPreferences);
        if (activeTuiProfileCache !== undefined) {
          operatorState.permissionProfile = activeTuiProfileCache.name;
          operatorState.permissionMode = activeTuiProfileCache.mode;
        } else if (rt.config.permissionMode !== undefined) {
          operatorState.permissionMode = rt.config.permissionMode;
        }
        const launchEffort = resolveLaunchReasoningEffort(options.args, options.io.env ?? process.env)?.wire;
        if (launchEffort !== undefined) {
          writeEffortPosture(operatorState, applyExplicitEffortPosture(launchEffort));
          operatorState.effortChosen = true;
        } else if (rt.config.thinking !== undefined && !options.args.includes("--effort")) {
          writeEffortPosture(operatorState, applyExplicitEffortPosture(rt.config.thinking));
        }
        if (
          rt.config.societyAuto !== undefined &&
          !options.args.includes("--society-auto") &&
          !options.args.includes("--no-society-auto") &&
          (options.io.env ?? process.env).OMEGA_SOCIETY_AUTO === undefined
        ) {
          societyAutoMode = rt.config.societyAuto;
        }
        liftDeclinedWritesFn = (message) => { liftDeclinedWritesForNewUserTurn(operatorState.declinedWritePaths); refusedTeamChanges.lift(); operatorState.approvedToolCalls.nextMessage(message); };
        // HUD mode tag (Phase Y) = the named permission posture. Source of truth is operatorState.permissionMode
        // (set by /mode + Shift+Tab); NO longer derived from approvedCommandPrefixes (which misleadingly flipped to
        // "auto-edit" the moment any shell command was session-approved).
        modeFn = () => operatorState.permissionMode; answersFn = () => operatorState;
        localePreferenceFn = () => operatorState.locale;
        extraReadDirsFn = () => operatorState.extraReadDirs;
        extraWritableDirsFn = () => operatorState.extraWritableDirs ?? [];
        sessionTitleFn = () => operatorState.title;
        permissionModeFn = () => operatorState.permissionMode;
        applyOperatorFrameFn = (input) => applyOperatorControlFrame(input, operatorState); // D3 — bind the control-plane injector for runTurn
        endEditAnswersFn = () => { const said = endEdits(operatorState); if (said.length > 0) { handlers?.onMessage({ id: `edits-end-${createIdentifierSuffix()}`, role: "system", text: said.join("\n") }); handlers?.onStatus({}); } }; setPermissionModeImpl = (mode) => { const prevMode = operatorState.permissionMode; operatorState.permissionMode = mode; if (prevMode !== mode) { getTelemetryClient({ env: options.io.env ?? process.env, workspaceRoot: options.workspaceRoot, isTty: true }).capture("tui_mode_changed", { from_mode: prevMode, to_mode: mode, source: "tui", surface: "tui" }); } handlers?.onStatus({ mode: modeFn() }); refreshLiveSelfAwareness?.(); };
        browserAutonomyFn = () => operatorState.browserAutonomy;
        setBrowserAutonomyImpl = (mode) => { operatorState.browserAutonomy = mode; refreshLiveSelfAwareness?.(); };
        applyDisplayPreferencesFn = () => {
          if (displayPreferences !== undefined) { applyTuiDisplayPreferences(operatorState, displayPreferences); }
        };
        applyDisplayPreferencesFn();
        // Honor a startup flag (`--mode plan` or `--mode=plan`): it beats the saved mode. A value that
        // is no mode is said below (startupPermissions.attach), and nothing is sent until the user
        // has seen it: the saved mode can be a looser one than the user meant.
        if (startupPermissions.launchMode !== undefined) {
          operatorState.permissionMode = startupPermissions.launchMode;
        }
        if (options.args.includes("--browser-approve")) {
          operatorState.browserAutonomy = "approve";
        }
        // D2 — honor the "easy full access" launch flags on the TUI surface too. The line-mode path
        // (chat-command.ts:456) applies these, but the interactive TUI early-returns in chat-command
        // BEFORE that code runs, so `omega chat --yolo` / `--full-access` / `--dangerously-allow-all-tools`
        // used to launch fail-closed with no banner on the DEFAULT surface. Opt-in only, never inferred;
        // the loud banner mirrors line mode so the operator always knows the safety floor is lifted.
        managedModeSettings = tuiLaunchPolicy.managed.settings; confinementNotice = unknownShellConfinementNotice(process.env, tuiLaunchPolicy.sandboxPolicyOptions.confineShell);
        if (launchRequestsFullAccess(options.args) && checkManagedModePolicy(tuiLaunchPolicy.managed.settings, "full-access").allowed) {
          operatorState.permissionMode = "full-access";
          handlers?.onMessage({
            id: `full-access-${createIdentifierSuffix()}`,
            role: "system",
            text: "⚠ FULL-ACCESS mode: every tool call is auto-approved (--dangerously-allow-all-tools). Use only for trusted, sandboxed, or supervised runs. Type /mode default to turn prompts back on.",
          });
        } else if (!checkManagedModePolicy(tuiLaunchPolicy.managed.settings, operatorState.permissionMode).allowed) {
          operatorState.permissionMode = checkManagedModePolicy(tuiLaunchPolicy.managed.settings, "default").allowed ? "default" : "plan";
        } startupPermissions.attach({ state: operatorState, settings: tuiLaunchPolicy.managed.settings, setMode: setPermissionModeImpl, setBrowser: setBrowserAutonomyImpl }); // what the user chose meanwhile beats every flag
        // A team's execution check runs bash and python answers outside a container only on OMEGA_SOCIETY_VERIFY_UNCONFINED=1: say so, with the access they get (or that another value is refused).
        const societyVerifyNotice = societyVerifyUnconfinedNotice(options.io.env ?? process.env);
        if (societyVerifyNotice !== undefined) {
          handlers?.onMessage({ id: `society-verify-unconfined-${createIdentifierSuffix()}`, role: "system", text: societyVerifyNotice });
        }
        if (providerDeadlinePolicy.providerOperationDeadline === "none") {
          // The release contract owns the only provider route that may run without ordinary
          // deadlines. Keep the UI state and every provider request on that exact xhigh route.
          // GATE-RW-204: through the posture module like every other effort write, so this pin also
          // clears anything fast mode was holding instead of leaving a stale restore target behind.
          writeEffortPosture(operatorState, applyExplicitEffortPosture(TUI_TERMINAL_BENCH_RELEASE_EFFORT));
        }
        // Effective native reasoning effort from the live operator state — `/effort` mutates this in place.
        // Model-aware: the level the session's settings resolve to on the CURRENT model (its own memory, else
        // the session level fitted to the levels it takes). The strict release route keeps its pinned level.
        if (providerDeadlinePolicy.providerOperationDeadline === "none") {
          effortFn = () => TUI_TERMINAL_BENCH_RELEASE_EFFORT;
        } else {
          const liveResolvedEffort = () => resolveChatEffort(operatorState, chatModelEffortProfile(liveEffortRoute()));
          effortFn = () => {
            const resolved = liveResolvedEffort();
            return activeAutomaticTurnEffort ?? resolved.level ?? resolved.requested;
          };
          effortChosenFn = () => !liveResolvedEffort().modelDecides;
          speedFn = () => chatRequestSpeed(operatorState, chatModelEffortProfile(liveEffortRoute()));
          // The route the last status frame described, so a model switch (any path: /model, the picker,
          // onboarding, failover) is noticed the first time the HUD redraws on the new model.
          let effortNoticeRouteKey: string | undefined;
          effortStatusFn = () => {
            const route = liveEffortRoute();
            const profile = chatModelEffortProfile(route);
            const resolved = resolveChatEffort(operatorState, profile);
            const routeKey = `${route.vendor ?? ""}|${effortMemoryKey(route.model)}|${route.authMode ?? ""}|${route.customBaseUrl === true}`;
            if (effortNoticeRouteKey !== routeKey) {
              const first = effortNoticeRouteKey === undefined;
              effortNoticeRouteKey = routeKey;
              const notice = first ? chatEffortStartNotice(operatorState, profile) : chatEffortSwitchNotice(operatorState, profile);
              if (notice !== undefined && !keylessFallback) {
                handlers?.onMessage({ id: `effort-route-${createIdentifierSuffix()}`, role: "system", text: notice });
              }
            }
            return {
              effort: activeAutomaticTurnEffort ?? resolved.level ?? resolved.requested,
              effortLevels: [...profile.levels],
              effortOff: true,
              effortModelDecides: activeAutomaticTurnEffort === undefined && resolved.modelDecides,
              fast: profile.fast !== undefined
                ? { label: profile.fast.label, on: chatFastTierOn(operatorState, profile), tradeoff: profile.fast.tradeoff }
                : undefined,
            };
          };
        }
        // `/statusline on|off` writes `operatorState.statusline`; the HUD reads it from here.
        statuslineFn = () => operatorState.statusline;
        // Memory tools (`remember`/`recall`): the agent can now durably store a user fact at workspace scope, which
        // the runtime auto-recalls in future sessions — fixes "remember my name" landing in a stray file.
        const facts = savedFacts = fewFacts(memory, () => ({ projectId: workspaceId, sessionId: "", agentId: CHAT_AGENT_ID, ...(userId !== undefined ? { userId } : {}) }));
        const memoryTools = createChatMemoryTools({
          memory, factNamed: facts.idOf,
          ...(brain !== undefined ? { brain } : {}),
          workspaceId,
          ...(userId !== undefined ? { userId } : {}),
          agentId: CHAT_AGENT_ID,
          getSessionId: () => currentSessionId(),
          ...(options.headless === true ? {} : { keptRules: { place: controller.keptRules!.place, typedNow: wordsOfChats.typedNow, typedHere: wordsOfChats.typedHere } }), // who writes to a bot makes no rule for its owner
        });
        toolRuntime.addSearchableTools(memoryTools);
        const memoryStatusTools = [createMemoryStatusTool({
          memory,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getAgentId: () => agent?.spec.id ?? CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {}),
          getBrain: () => brain,
          getLastWorkflowReceipt: workflowForModel,
        })];
        const toolingStatusTools = [createToolingStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getTools: () => liveTools,
          getMcpToolNames: () => toolRuntime.mcpToolNames,
          getMcpServers: liveMcpServerConfig,
          getMcpNotes: () => toolRuntime.mcpNotes,
          getMcpDiagnostics: liveMcpDiagnostics,
          getMcpSupervision: () => mcpSupervisor.verdicts(),
          getSubagents: () => CHAT_SUBAGENTS,
          getLastWorkflowReceipt: workflowForModel,
          getFlags: () => ({
            learningEnabled: resolveLearningEnabled(cfgArgs),
            rsiEnabled: liveRsiEnabled,
            flagshipOrgans: runtimeFlagshipOrgans,
            forgeEnabled: runtimeForgeEnabled,
          }),
        })];
        const societyStatusTools = [createSocietyStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getModel: () => model,
          getProviderId: () => activeProviderId,
          getTools: () => liveTools,
          getSubagents: () => CHAT_SUBAGENTS,
          getBrain: () => brain,
          getRouting: () => ({
            mode: resolveChatWorkflowRouteMode({
              override: workflowRouteState.getMode(),
              societyModeOn,
              societyAutoMode,
              societyElasticMode,
            }),
            societyModeOn,
            societyAutoMode,
            societyElasticMode, memberCopies: societyMemberCopies, ...(societyBudget?.maxAgents !== undefined ? { maxAgents: societyBudget.maxAgents } : {}),
            preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
          }),
          getBackgroundTasks: () => (backgroundRuntime?.tasks ?? []).filter(wordsOfChats.admitsHelper),
          getSocietyLanes: () => societyLaneTree,
          getTaskTreeReceiptCount: () => taskTreeReceipts.length,
          getLastWorkflowReceipt: workflowForModel,
          getFlags: () => ({
            fixedSocietyMemberTools: createSocietyMemberRunner !== undefined,
            elasticMemberTools: createElasticMemberRunner !== undefined,
            taskTreeLiveSocietyTree: true,
          }),
        })];
        const workflowStatusTools = [createWorkflowStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getRoute: () => ({
            mode: resolveChatWorkflowRouteMode({
              override: workflowRouteState.getMode(),
              societyModeOn,
              societyAutoMode,
              societyElasticMode,
            }),
            override: workflowRouteState.getMode(),
            preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
          }),
          getTools: () => liveTools,
          getMcpServers: liveMcpServerConfig,
          getTaskTreeReceiptCount: () => taskTreeReceipts.length,
          getLastWorkflowReceipt: workflowForModel,
        })];
        const frameworkStatusTools = [createFrameworkStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getModel: () => model,
          getProviderId: () => activeProviderId,
          getTools: () => liveTools,
          getLastRunId: () => lastRunOutput?.id,
          getLastTraceEvents: () => lastTraceSink?.events.length ?? 0,
          getLastWorkflowReceipt: workflowForModel,
          getFlags: () => ({
            learningEnabled: resolveLearningEnabled(cfgArgs),
            rsiEnabled: liveRsiEnabled,
            flagshipOrgans: runtimeFlagshipOrgans,
            forgeEnabled: runtimeForgeEnabled,
            preactionDeny: runtimePreactionDeny,
            whyAvailable: (lastTraceSink?.events.length ?? 0) > 0,
          }),
        })];
        const harnessStatusTools = [createHarnessStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getTools: () => liveTools,
          getLastWorkflowReceipt: workflowForModel,
          // X-6 (b) — the one-site fix: the per-run tool accumulator is now handed to the model.
          getRunActivity: () => runActivityLedger.snapshot(),
          getFlags: () => ({
            harnessRuntimeAttached: false,
            durableRuntime: false,
          }),
        })];
        const organismStatusTools = [createOrganismStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getModel: () => model,
          getProviderId: () => activeProviderId,
          getTools: () => liveTools,
          getMcpServers: liveMcpServerConfig,
          getRoute: () => ({
            mode: resolveChatWorkflowRouteMode({
              override: workflowRouteState.getMode(),
              societyModeOn,
              societyAutoMode,
              societyElasticMode,
            }),
            override: workflowRouteState.getMode(),
            societyModeOn,
            societyAutoMode,
            societyElasticMode, memberCopies: societyMemberCopies, ...(societyBudget?.maxAgents !== undefined ? { maxAgents: societyBudget.maxAgents } : {}),
            preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(),
          }),
          getTaskTreeReceiptCount: () => taskTreeReceipts.length,
          getBackgroundTasks: () => (backgroundRuntime?.tasks ?? []).filter(wordsOfChats.admitsHelper),
          getLastWorkflowReceipt: workflowForModel,
          getFlags: () => ({
            setupConfigured: rt.config.setup?.completedAt !== undefined,
            sharedSocietyBrain: brain !== undefined,
            learningEnabled: resolveLearningEnabled(cfgArgs),
            rsiEnabled: liveRsiEnabled,
            flagshipOrgans: runtimeFlagshipOrgans,
            forgeEnabled: runtimeForgeEnabled,
            preactionDeny: runtimePreactionDeny,
            fixedSocietyMemberTools: createSocietyMemberRunner !== undefined,
            elasticMemberTools: createElasticMemberRunner !== undefined,
          }),
        })];
        const realtimeTools = [createRealtimeStatusTool({
          workspaceRoot: options.workspaceRoot,
          getProjectId: () => workspaceId,
          getSessionId: () => currentSessionId(),
          getAgentId: () => agent?.spec.id ?? CHAT_AGENT_ID,
          getModel: () => model,
          getProviderId: () => activeProviderId,
          getAttachment: () => realtimeAttachment,
          getLastWorkflowReceipt: workflowForModel,
          ...(options.io.env !== undefined ? { env: options.io.env } : {}),
          ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}),
        })];
        const safetyTools = [createSafetyStatusTool({
          workspaceRoot: options.workspaceRoot,
          getOperatorState: () => operatorState,
          getConfiguredReadRoots: () => rt.config.setup?.sandboxRoots ?? [],
          getLastWorkflowReceipt: workflowForModel,
        })];
        const componentTools = [createComponentStatusTool({
          getTools: () => liveTools,
          getLastWorkflowReceipt: workflowForModel,
        })];
        // W2-09 — governed cross-session search: the agent can find prior sessions by id/title/content
        // and gets each hit's durable receipt/artifact refs back. Reads the LIVE store lazily at call
        // time, and reports `current` from the post-switch session identity (session-switch truth).
        const ownTools = toolsForCommandsOfChats(toolRuntime.tools, () => sessionShellJobs.list(), wordsOfChats), sessionSearchTools = [createSessionSearchTool({ admits: wordsOfChats.admitsChat,
          listRecords: async () => sessionStore === undefined ? [] : sessionStore.list(),
          getCurrentSessionId: () => currentSessionId(), getProjectId: () => activeProjectId,
          // only this chat's user's sessions (the project filter is the live project, active route).
          ...(userId !== undefined ? { userId } : {}),
        })];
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
        toolRuntime.addSearchableTools(sessionSearchTools);
        const hostExtendedTools = [
          ...ownTools,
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
          ...sessionSearchTools
        ].filter((tool) => (
          !strictTaskToolCap || !TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAME_SET.has(tool.name)
        ));
        // Exact Terminal-Bench release may execute only the Docker-routed terminal tools assembled
        // by tool-runtime. Memory, browser, MCP, status, scheduler, and other host-side tools are
        // deliberately absent from the model inventory rather than covered by a false Docker claim.
        const tools = (
          providerDeadlinePolicy.providerOperationDeadline === "none"
            ? [...ownTools]
            : filterBenchmarkIsolationTools(hostExtendedTools, options.io.env ?? process.env)
        ).filter((tool) => (
          !strictTaskToolCap || !TUI_STRICT_TASK_FORGE_CONTROL_TOOL_NAME_SET.has(tool.name)
        ));
        liveTools = tools;
        const existingViewImageTool = tools.find((tool) => tool.name === "view_image");
        const dormantViewImageTool = createChatViewImageTool();
        // Apply benchmark isolation to the dormant executor too. Appending it after the main
        // filter would let a later provider upgrade bypass an explicit allowedTools policy.
        const admittedDormantViewImageTool = filterBenchmarkIsolationTools(
          [dormantViewImageTool],
          options.io.env ?? process.env,
        )[0];
        // Exact release sessions (`deadline === none`) keep their startup executor inventory
        // immutable. If the viewer was not already admitted there, a later provider rebind cannot
        // synthesize/register it behind the release manifest or pre-action authority.
        liveViewImageTool = existingViewImageTool ?? (
          providerDeadlinePolicy.providerOperationDeadline === "none"
            ? undefined
            : admittedDormantViewImageTool
        );
        const runtimeTools = existingViewImageTool !== undefined || liveViewImageTool === undefined
          ? tools
          : [...tools, liveViewImageTool];
        const reservedSubmissionToolNameCollision = CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES.find(
          (submissionToolName) => runtimeTools.some((tool) => tool.name === submissionToolName),
        );
        if (reservedSubmissionToolNameCollision !== undefined) {
          throw new Error(
            `Reserved internal candidate-resolution tool name is already registered: ${reservedSubmissionToolNameCollision}`,
          );
        }

        // A capturing io for slash output (its stdout feeds the running command's own scope); confirm → TUI overlay.
        const captureIo: ChatCommandIo = {
          ...options.io, ...(options.headless === true ? { nobodyAnswers: true } : { personTyped: true }),
          stdout: { write: (value: string) => { writeCommandOutput(value); return true; } },
          // `/copy-context` must reach the REAL clipboard: its OSC-52 fallback writes to `stdout`, which
          // here is the transcript capture (sanitised), so it used to report a copy that never happened.
          copyText: options.io.copyText ?? terminalClipboardCopyText(
            process.stdout.isTTY === true ? { writeEscape: (sequence: string) => { process.stdout.write(sequence); } } : {}
          ),
          withControlPrompt: withSlashQuestionSession,
          getControlPromptSignal: () => commandScopes.current()?.signal ?? (modelTurnActive ? abort?.signal : undefined),
          getPermissionProfile: (): PermissionProfile | undefined => {
            if (operatorState.permissionProfile === undefined) return activeTuiProfileCache;
            if (activeTuiProfileCache?.name.toLowerCase() === operatorState.permissionProfile.toLowerCase()) return activeTuiProfileCache;
            const lookedUp = resolvePermissionProfile(operatorState.permissionProfile, options.workspaceRoot, options.io.env ?? process.env);
            activeTuiProfileCache = lookedUp.ok ? lookedUp.profile : undefined;
            return activeTuiProfileCache;
          },
          onToolApprovalDecision: (ev) => {
            if (ev.asked) tuiTurnApprovalsAsked += 1;
            if (ev.approved) tuiTurnApprovalsGranted += 1;
            else tuiTurnApprovalsDenied += 1;
          },
          confirm: async (request: ChatConfirmRequest) => {
            const owner = untilHelperEnds(request.signal ?? commandScopes.current()?.signal ?? (modelTurnActive ? abort?.signal : undefined));
            // Another card may be on the screen: what the person answers there, or a mode they pick, can settle this one.
            const cardsBefore = approvalSeq, waits = pendingApprovals.size > 0;
            const decision = await controlPrompts.run(owner, async (signal) => (waits || approvalSeq !== cardsBefore ? await request.settledMeanwhile?.() : undefined) ?? await new Promise<boolean>((resolve) => {
              approvalSeq += 1;
              const id = `appr-${approvalSeq}`;
              const approvalOpenedAt = Date.now();
              // HMAC always-rules still exist. Offer `always` whenever this command is not a
              // destructive/opaque shape — even if the gate omitted `onApprovalScope` (the `shell`
              // tool takes the non-terminal path). First Enter still never grants; `always` takes a
              // second Enter. Do not auto-approve low-risk commands here (that would weaken the floor).
              // A background lane's request (`origin`) never offers or matches an always-rule: lanes do
              // not consult durable rules, so the overlay must not become the path that does. A request whose
              // `command` is a label (an edit's file name, an orchestration sentence) says which scoped grants
              // its gate can honour (`grants`); a saved rule keyed on a label would grant far more than the
              // card showed, so `always` needs the gate's explicit say-so.
              const canAlways = request.refusalReason === undefined && request.origin === undefined
                && (request.grants === undefined || request.grants.includes("always"))
                && (request.keepRules !== undefined || !looksUnclassifiedDestructive(request.command)
                && !rateAskedLine(() => looksOpaqueOrEgressCapable(request.command)));
              const trustOk = directoryTrustAllowsRelaxations({
                workspaceRoot: options.workspaceRoot,
                env: options.io.env ?? process.env
              });
              if ((canAlways || request.askedForLackOfTrust === true) && request.hasHiddenControlCharacters !== true && !hasHiddenApprovalText(request.command)) {
                const rulesSnapshot = loadApprovalRules(options.workspaceRoot, options.io.env);
                if (canAlways && trustOk && !refusedTeamChanges.refused() && rulesSnapshot.chainOk && matchApprovalRule(rulesSnapshot.rules, request.ruleKey ?? request.command) !== undefined) {
                  resolve(true);
                  return;
                }
                // A command asks in a folder that is not trusted whatever is saved; only a tool's answer is news there.
                if ((trustOk || request.ruleKey !== undefined) && matchApprovalRule(rulesSnapshot.askedAgain?.rules ?? [], request.ruleKey ?? request.command) !== undefined) {
                  // The card already says that a folder without trust asks each time; this adds what `/trust` does for an older answer.
                  h.onMessage({ id: `approval-rule-again-${createIdentifierSuffix()}`, role: "system", text: rulesSnapshot.askedAgain?.because === "another-project" ? "Answers saved before 1.10 do not count here: \".omega\" is a link to another project. To save answers for this folder, replace the link with a folder of its own" : trustOk ? "Omega asks once more about answers saved before 1.10 · \"always\" saves this one again" : rulesSnapshot.askedAgain?.because === "not-trusted-now" ? "Answers saved before 1.10 can count again after \"/trust\"" : "Answers saved before 1.10: \"/trust\" first, then \"always\" saves this one again" });
                }
              }
              const persisted: ChatConfirmRequest = !canAlways ? request : {
                ...request,
                onApprovalScope: (scope) => {
                  if (scope !== "always" || (request.ruleKey === undefined && request.keepRules === undefined)) void request.onApprovalScope?.(scope); // a saved rule of a tool or script counts alone, so revoking it counts at once
                  if (scope !== "always") { return; }
                  // Durable rule (HMAC-SHA256 keyed by a machine-local 0600 secret) so the NEXT session skips this prompt too.
                  // The receipt prints only AFTER the write succeeded — the copy is never ahead of disk.
                  try {
                    if (request.keepRules !== undefined) {
                      for (const pattern of request.keepRules) saveApprovalRule({ workspaceRoot: options.workspaceRoot, pattern, kind: "command-prefix", sessionId: currentSessionId(), ...(options.io.env !== undefined ? { env: options.io.env } : {}) });
                      h.onMessage({ id: `approval-rule-${createIdentifierSuffix()}`, role: "system", text: `✓ Omega will not ask again for ${request.yes?.brief ?? "this"} in ${request.yes?.place ?? "this folder"}, also after it was closed · /permissions rules lists what is kept` });
                      return;
                    }
                    const saved = saveApprovalRule({ workspaceRoot: options.workspaceRoot, pattern: request.ruleKey ?? request.command, sessionId: currentSessionId(), ...(options.io.env !== undefined ? { env: options.io.env } : {}) });
                    const quarantineNote = saved.quarantinedTo !== undefined ? ` · previous store failed verification, quarantined to ${saved.quarantinedTo}` : saved.earlierKeptAt !== undefined ? ` · Omega asks once more about the other answers saved before 1.10 (kept in ${saved.earlierKeptAt})` : "";
                    h.onMessage({ id: `approval-rule-${saved.rule.id}-${createIdentifierSuffix()}`, role: "system", text: `${savedApprovalRuleLine(saved.rule.id, trustOk)}${quarantineNote}` });
                  } catch (error) {
                    if (request.ruleKey !== undefined || request.keepRules !== undefined) void request.onApprovalScope?.("session"); h.onMessage({ id: `approval-rule-err-${createIdentifierSuffix()}`, role: "system", text: error instanceof ApprovalRulesOfOtherFolderError ? error.message : "Couldn't save the always-rule. [TUI-APPROVAL-001] Approved for this session only." });
                  }
                },
              };
              // A command asking mid-run (a /plan step gate, a /run risk check, a diff card from
              // /delegate) has buffered the context the question is about; show it BEFORE the overlay.
              flushCommandOutputBeforeQuestion(h);
              if (signal.aborted) { resolve(false); return; }
              const removePending = () => {
                if (!pendingApprovals.delete(id)) return;
                approvalWaits.push({ openedAt: approvalOpenedAt, closedAt: Date.now() });
                resetTerminalTitle();
                emitLifecycle("approval.resolved", "deny");
                h.onApprovalResolved?.(id);
                resolve(false);
              };
              signal.addEventListener("abort", removePending, { once: true });
              pendingApprovals.set(id, {
                resolve: (allowed, cause, words) => {
                  signal.removeEventListener("abort", removePending);
                  approvalWaits.push({ openedAt: approvalOpenedAt, closedAt: Date.now() });
                  // A yes counts only once it is saved: a window killed after it must not let the task ask and run again.
                  const unsaved = request.origin === undefined && cause !== "interrupted" ? markScheduledRun("begun") : undefined;
                  if (allowed && unsaved !== undefined) {
                    allowed = false;
                    h.onMessage({ id: `sched-unsaved-${createIdentifierSuffix()}`, role: "system", text: scheduleStoppedNotice(unsaved) });
                  }
                  if (!allowed) { request.reportDecline?.(cause ?? "denied", words); }
                  resolve(allowed);
                },
                request: { ...persisted, signal }
              });
              // Generic K3 lifecycle/notification copy remains separate from the in-process K1
              // carrier. Never serialize the carrier or feed its marker text into these sinks.
              const shownCommand = request.origin === undefined ? request.command : `${request.origin} — ${request.command}`;
              emitLifecycle("approval.requested", shownCommand);
              // K7: the agent is now blocked on you — ping the terminal (desktop notification + bell +
              // title). W2-15: routed, so the same copy now honors the approval toggle + configured sinks.
              notifyRouter({ kind: "approval", command: shownCommand,
                hasHiddenControlCharacters: request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
                  request.command, request.detail, request.tool, request.factor, request.risk, request.origin
                ])
              });
              if (signal.aborted || !pendingApprovals.has(id)) return;
              if (request.origin === undefined) markScheduledRun("asking");
              h.onApproval({
                id,
                // Keep provenance visible even for legacy requests without a mapped display.
                // It is a separate renderer field, never part of command identity or bytes.
                command: request.outsideFolder?.command ?? request.command,
                ...(request.outsideFolder !== undefined ? { standing: request.outsideFolder.rows } : {}),
                origin: request.origin ?? "foreground",
                ...(currentHelper() !== undefined ? { askedBy: currentHelper()! } : {}),
                ...(request.decisionIdentity !== undefined ? { decisionIdentity: request.decisionIdentity } : {}),
                ...(request.decisionDisplay !== undefined ? { decisionDisplay: request.decisionDisplay } : {}),
                ...(request.hasHiddenControlCharacters === true ? { hasHiddenControlCharacters: true } : {}),
                ...(request.maskedSpanCount !== undefined && request.maskedSpanCount > 0 ? { maskedSpanCount: request.maskedSpanCount } : {}),
                risk: String(request.risk),
                ...(request.factor !== undefined ? { factor: request.factor } : {}),
                // F3/F4 — what the card is about and its reviewable body (an edit's diff).
                ...(request.kind !== undefined ? { kind: request.kind } : request.ruleKey !== undefined ? { kind: "tool-call" as const } : {}),
                ...(request.refusalReason !== undefined ? { detail: request.refusalReason }
                  : request.detail !== undefined ? { detail: request.detail } : {}),
                // Where the edit lands, as the gate resolved it — the only input that can open an edit
                // card on "once" (approval-default-tier.ts). Never inferred from the card's text here.
                ...(request.workspaceContained !== undefined ? { workspaceContained: request.workspaceContained } : {}),
                // This card came from THIS process's FOREGROUND approval gate: the only source whose risk
                // rating and workspace placement the tiered default may trust enough to open on "once".
                // A background lane's card (it carries `origin`) placed its edit against the lane's worktree.
                fromLocalGate: approvalFromLocalGate(request),
                ...(request.refusalReason !== undefined ? { allowedDecisions: ["deny"] }
                  : request.origin !== undefined && request.kind === "file_edit"
                  ? { allowedDecisions: ["deny", "once"] }
                  : request.grants !== undefined
                    ? { allowedDecisions: ["deny", "once", ...request.grants.filter((grant) => grant !== "always" || canAlways)] }
                    : {}),
                ...(request.yes === undefined ? {} : { yes: withUsualLines(request.yes, request.tool) }),
                allowPermanent: canAlways, ...(request.askedForLackOfTrust === true ? { askedForLackOfTrust: true } : {}),
                ...(trustOk ? {} : { permanentNeedsTrust: true }),
                requestedAt: new Date(approvalOpenedAt).toISOString()
              });
              // An opted-in editor can answer the same approval card without taking the terminal's
              // slot away. Keep the TUI card visible and let whichever surface answers first win. Only
              // a plain in-workspace edit card is offered: never a refusal, a card with hidden text, or
              // an edit outside the workspace.
              if (persisted.edit !== undefined && options.io.ideBridgeApproval !== undefined && request.origin === undefined &&
                  request.workspaceContained === true && request.refusalReason === undefined &&
                  request.hasHiddenControlCharacters !== true) {
                void options.io.ideBridgeApproval({ ...persisted, signal }).then((editorDecision) => {
                  if (editorDecision === undefined) return;
                  // The editor's answer closes the card exactly as a key on it would: the entry goes, the
                  // title resets and the App drops the card, so a later key on it does nothing.
                  const pending = pendingApprovals.get(id);
                  if (pending === undefined || signal.aborted) return;
                  pendingApprovals.delete(id);
                  emitLifecycle("approval.resolved", editorDecision ? "once" : "deny");
                  resetTerminalTitle();
                  h.onApprovalResolved?.(id);
                  pending.resolve(editorDecision, editorDecision ? undefined : "denied");
                }).catch(() => {
                  // A stale editor bridge falls back to the visible terminal card.
                });
              }
            }));
            if (decision === undefined) request.reportDecline?.("interrupted");
            return decision === true;
          }
        };
        confirmMeteredFailover = captureIo.confirm; askAboutFarFiles = (files, refs, signal) => files.ask(refs, operatorState.approvedToolCalls, (request) => captureIo.confirm!({ ...request, signal }));
        scheduleMonitorConfirm = captureIo.confirm;
        mayKeepPage = (path) => { const mode = refusedTeamChanges.permissionMode(operatorState.permissionMode); return mayKeepFetchedPage({ path, mode, profile: captureIo.getPermissionProfile?.(), env: options.io.env ?? process.env, changesRefused: refusedTeamChanges.refused() && mode !== "auto-edit", personIsThere: options.headless !== true }); }; activePermissionProfile = () => captureIo.getPermissionProfile?.();
        // The 7th arg: "session" and "always" on a command's card are kept in `operatorState.approvedToolCalls`, for exactly
        // that line (no re-prompt loop). `approvedCommandPrefixes` holds only what the person typed with `/approve`.
        // The gate asks through `captureIo.confirm` (the overlay, which carries an edit's diff in its
        // body), so its line-mode writes have no reader here. They are discarded, as the lanes' are
        // (`approvalIo` below): a file_write's '┌ edit · … apply this edit? [y]es · [N]o' card landed in
        // the transcript whenever a slash command drove the turn (`/plan`, `/delegate`), because a
        // command's output buffer IS the transcript — a second prompt whose keys never worked.
        const permissionModeForRun = () => refusedTeamChanges.permissionMode(permissionModeForChatRun(operatorState.permissionMode));
        const sessionEgressHostSources = new Map<string, Set<EgressHostSource>>();
        const approveTool = makeChatApproveTool(
          { ...captureIo, sessionToolApprovals: operatorState.approvedToolCalls, stdout: { write: () => true } }, true, toolRuntime.mentionSandbox, false,
          () => operatorState.approvedCommandPrefixes,
          (file, isChange) => undoKeeps(options.workspaceRoot, file, isChange),
          true,
          permissionModeForRun,
          // W1-05: durable "always" rules — read fresh per approval so /permissions revoke applies
          // immediately; a store whose hash chain fails verification is IGNORED (fail-closed).
          () => {
            const rulesSnapshot = loadApprovalRules(options.workspaceRoot);
            return rulesSnapshot.chainOk ? rulesSnapshot.rules : [];
          },
          // Directory-trust posture: withhold the remembered auto-approvals unless THIS directory is
          // trusted (reduced and undecided both withhold) — read fresh per approval so a mid-session trust
          // change applies at once. GATE-CMP-019: the shared constructor, so this surface and the other
          // assemblies cannot drift apart again.
          refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })),
          () => operatorState.browserAutonomy,
          orchestrationRequestedThisTurn,
          undefined,
          (host, kind) => { recordEgressHostSource(sessionEgressHostSources, host, kind); }
        );
        // GATE-CT-018 — the same wrapper the line-mode assembly adds, for the same reason: the
        // operator's Esc on a write overlay has to bind the FILE for the rest of the turn (submit()
        // lifts it at their next message), not just the tool call that happened to ask. The ledger lives on `operatorState`, so a
        // handler rebuilt by a `/model` switch or a provider recovery inherits every decline.
        const approveToolGoverned = enforceDeclinedWrites({
          approveTool: withOrchestrationScriptGateRecording(withUploadApprovalPreview(approveTool, () => browserUploadAttachments), autonomyTools.orchestrationScriptRecorder),
          declinedWritePaths: operatorState.declinedWritePaths,
          workspaceRoot: options.workspaceRoot,
          permissionMode: permissionModeForRun,
          editsAllowed: () => operatorState.approvedToolCalls.editFolders.length > 0,
          onRefused: ({ toolName, paths }) => {
            emitLifecycle("approval.declined-write-refused", `${toolName}: ${paths.join(", ")}`);
          }
        });
        // Ruling 116: a team member's tool has its tests run only after this gate asks once, as a call of it would; headless refuses.
        approveForgedToolTestsImpl = forgedToolTestApproval({ gate: (confirm) => makeChatApproveTool({ ...captureIo, confirm, stdout: { write: () => true } }, true, toolRuntime.mentionSandbox, false, () => operatorState.approvedCommandPrefixes, undefined, undefined, permissionModeForRun, () => { const rules = loadApprovalRules(options.workspaceRoot); return rules.chainOk ? rules.rules : []; }, refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })), () => operatorState.browserAutonomy, orchestrationRequestedThisTurn), ...(options.headless === true ? {} : { confirm: captureIo.confirm }) });
        const trace = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
        liveRuntimeTrace = trace;
        refusedAnswers.listen(trace); firstPieces.listen(trace);
        const runtimeUnbounded = providerDeadlinePolicy.providerOperationDeadline === "none";
        // Keep a large external catalog out of every request. MCP's plan preserves explicitly eager
        // servers; persisted forged tools use the same threshold and are discovered through tool_search.
        const surfaceOperatorToolNames = chatSurfaceOperatorToolNames({
          mcpToolNames: [...toolRuntime.mcpToolNames],
          forgedToolNames: loadedForgedTools.map((tool) => tool.name),
          ...(toolRuntime.mcpSmartRouting !== undefined ? { smartRouting: toolRuntime.mcpSmartRouting } : {})
        });
        const omega = createChatOmegaRuntime({
          args: runtimeArgs, cfgArgs, provider: startupProvider, getProvider: sessionProvider, model: activeProviderId, personAtTerminal: true,
          transportRetryPolicy: providerTransportRetryPolicy,
          tools: runtimeTools,
          // Operator-enabled tools the default core surface always sends (`tool-surface.ts`).
          // Large MCP and forged catalogs are deferred behind `tool_search`.
          alwaysVisibleToolNames: [
            ...surfaceOperatorToolNames,
            ...tuiSimFixture.tools.map((tool) => tool.name), ...learnedSkills.registeredTools.map((tool) => tool.name),
            ...(autonomyTools.orchestrationRuns !== undefined && runtimeTools.some((tool) => tool.name === ORCHESTRATION_SCRIPT_TOOL_NAME)
              ? [ORCHESTRATION_SCRIPT_TOOL_NAME] : []),
          ],
          memory, memoryOfRuns: withoutFactsInBlock(memory, facts),
          cardFacts: () => operatorState.approvedToolCalls.facts.seenBy(toolRuntime.browserProvider), outsideFiles: () => operatorState.approvedToolCalls.outside,
          editHistory: { undoStack: structuredEditUndoStack, redoStack: structuredEditRedoStack, reply: () => editReply, filesRead },
          approveTool: approveToolGoverned, onPageLook: (page, seen) => { if (seen === undefined) pageLook = createIdentifierSuffix(); handlers?.onTool({ id: `tool-${pageLook}`, name: "open_page", detail: `the page ${page}`, ...(seen === undefined ? { state: "running" } : { state: seen.opened ? "ok" : "failed", output: factsOf(seen) }) }); }, onPageUnseen: (line) => void unseenPages.add(line),
          // Plan mode reaches the gate for EVERY writer, and a reduced directory for every network tool.
          ...chatApprovalPosture(permissionModeForRun, refusedTeamChanges.trust(directoryTrustAutoApprovalGate({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }))),
          sandboxFactory: wrapGovernedSandboxFactory(toolRuntime.sandboxFactory),
          ...(toolRuntime.executedVerifierSandboxFactory !== undefined
            ? { executedVerifierSandboxFactory: wrapGovernedSandboxFactory(toolRuntime.executedVerifierSandboxFactory) }
            : {}),
          hardIsolationProven: toolRuntime.hardIsolationProven, forgeHost: { workspaceRoot: options.workspaceRoot, toolSearch: toolRuntime, writeReceipt: (text) => h.onMessage({ id: `forge-receipt-${createIdentifierSuffix()}`, role: "system", text: redactSensitiveText(text.trim()) }) }, // Visible repair receipts, including explicit full-access calls.
          trace,
          ...(runtimeUnbounded ? { unboundedTurns: true } : {}),
          // Only an answer of the current turn's own run, and never one the host itself may still withhold.
          ...(options.headless === true ? {} : { onAnswerRefused: (run, refused) =>
            run !== undefined && foregroundTurnRunInputs.has(run.input) && !candidateResolutionStreamBoundaryActive && refusedAnswers.refused(refused) }),
          onAnswerCheck: (run) => run !== undefined && foregroundTurnRunInputs.has(run.input) ? noteAnswerCheck() : undefined, isGoalRound: () => goalLoop.isActive(),
          // The skeptic judges every effectful turn it is armed for with the turn's reproducer
          // commands and the workspace diff; a red→green turn (proportional audit only) gets that one
          // pass and no repair round (interactive-verification.ts rule 4), and the critic when the
          // skeptic did not judge it. Answered only for the CURRENT foreground turn's own runs; the
          // runtime drops it on a benchmark assembly.
          turnReview: (run) => foregroundTurnReview(run, foregroundTurnRunInputs, async () => {
            const guard = implementationProgressGuard;
            if (guard.takesBack()) return { takesBack: true };
            const readCommands = guard.readCommands();
            const evidence = guard.redGreenEvidence();
            const reproducer = guard.redGreenReproducer();
            // Against the commit the turn STARTED from, so a commit made during the turn cannot
            // empty the diff while its red→green still holds.
            const baseRevision = await turnBaseRevision;
            const workspaceDiff = await readWorkspaceDiff(options.workspaceRoot, {
              touchedPaths: guard.touchedPaths(),
              ...(baseRevision !== undefined ? { baseRevision } : {}),
            });
            turnDiffReviewed = workspaceDiffReviewable(workspaceDiff);
            const failedTest = guard.failedTest(), hasNewFiles = await hasFilesSince(options.workspaceRoot, workspaceDiff, turnBeganAt);
            return {
              ...(evidence !== undefined ? { evidence } : {}), ...(failedTest !== undefined ? { failedTest } : {}), ...(hasNewFiles !== undefined ? { hasNewFiles } : {}),
              ...(reproducer !== undefined ? { reproducer } : {}),
              ...(workspaceDiff !== undefined ? { workspaceDiff } : {}),
              ...(readCommands !== undefined ? { readCommands } : {}), ...(guard.hasChangedCode() ? { hasChangedCode: true } : {}),
            };
          }),
          isTty: true,
          json: false, onLifecycleHookAudit: warnLifecycleHookConfig,
          answersOthers: options.headless === true, io: options.io
        }); onlyReads = onlyReadsOf(omega.app.runtime.tools);
        rewindCheckpoints = omega.rewindCheckpoints;
        // The same benchmark predicate the runtime applies to its tool surface and skeptic; and
        // `proportional` only where that skeptic is actually armed — `--lean` builds none, and
        // red→green buys its speed only because the skeptic still reviews the turn's diff.
        const benchmark = chatBenchmarkAssembly({
          unboundedTurns: runtimeUnbounded,
          hardIsolationProven: toolRuntime.hardIsolationProven,
          executedVerifierSandboxFactory: toolRuntime.executedVerifierSandboxFactory,
        });
        benchmarkChat = benchmark !== undefined || strictTaskToolCap;
        completionAudit = resolveChatCompletionAudit({
          env: options.io.env ?? process.env,
          benchmark,
          skepticArmed: omega.surfaceComposition.verifierSubstitution?.mode === "model-skeptic",
          ...(options.completionAudit !== undefined ? { requested: options.completionAudit } : {}),
        });
        const dormantSubmissionSchema = {
          type: "object",
          properties: {},
          additionalProperties: false,
        } as const;
        const reservedSubmissionRuntimeCollision = CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES.find(
          (submissionToolName) => omega.app.runtime.tools.get(submissionToolName) !== undefined,
        );
        if (reservedSubmissionRuntimeCollision !== undefined) {
          throw new Error(
            `Reserved internal candidate-resolution tool name is already registered: ${reservedSubmissionRuntimeCollision}`,
          );
        }
        for (const submissionToolName of CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES) {
          const submissionBroker: ToolDefinition = {
            name: submissionToolName,
            get description() {
              return activeCandidateResolutionSubmissionTools?.get(submissionToolName)?.description
                ?? "Internal turn-bound candidate-resolution submission boundary.";
            },
            get inputSchema() {
              return activeCandidateResolutionSubmissionTools?.get(submissionToolName)?.inputSchema
                ?? dormantSubmissionSchema;
            },
            get annotations() {
              return activeCandidateResolutionSubmissionTools?.get(submissionToolName)?.annotations ?? {};
            },
            async execute(input, context) {
              const active = activeCandidateResolutionSubmissionTools?.get(submissionToolName);
              if (active === undefined) {
                return {
                  ok: false,
                  accepted: false,
                  authoritative: false,
                  code: "stale_generation",
                  message: "No candidate-resolution submission boundary is active for this turn.",
                };
              }
              if (activeCandidateResolutionSubmissionObservation !== undefined) {
                activeCandidateResolutionSubmissionObservation.executed += 1;
              }
              // Core adds callId only at the physical execution boundary. It is runtime metadata,
              // not a model field in either strict submission schema, so do not forward it.
              const { callId: _runtimeCallId, ...submissionInput } = input;
              return await active.execute(submissionInput, context);
            },
          };
          omega.app.runtime.tools.register(submissionBroker);
        }
        bindExecutedVerifierEligibilityGoal = omega.bindExecutedVerifierEligibilityGoal;
        emitLifecycle("runtime.provider-deadline", providerDeadlinePolicy.providerOperationDeadline);
        runtimeFlagshipOrgans = omega.flagshipOrgans;
        runtimeForgeEnabled = omega.forgeEnabled;
        runtimePreactionDeny = omega.preactionDeny;
        liveRsiEnabled = !omega.preactionDeny && options.args.includes("--rsi");
        runtimeCapabilityManifest = omega.capabilityManifest;
        liveToolSurface = omega.toolSurface; updateMcpToolDeferral(omega.toolSurface, toolRuntime.mcpToolNames, toolRuntime.mcpSmartRouting);
        // `runtimeTools` includes a dormant read-only viewer on normal TUI sessions. The manifest
        // therefore remains an honest, stable inventory of registered executors across rebinds;
        // `liveTools` and tool_search are the narrower provider-visible inventory.
        setLiveTools = (nextTools) => {
          tools.splice(0, tools.length, ...nextTools);
          liveTools = tools;
          toolRuntime.useBaseToolsFrom(nextTools); // the lead's registered built-ins follow the set now in use
          const viewer = tools.find((tool) => tool.name === "view_image");
          if (viewer === undefined) {
            toolRuntime.removeSearchableTools(["view_image"]);
          } else {
            toolRuntime.addSearchableTools([viewer]);
            if (omega.app.runtime.tools.get("view_image") === undefined) {
              omega.app.runtime.tools.register(viewer);
            }
          }
        };
        // A release artifact is emitted only after the live TUI run has handed us a runtime-issued
        // harness result. The regular OmegaRuntime path intentionally has no static substitute.
        let alphaParityTaskResult: Pick<
          AgentTaskResult,
          "status" | "alphaParityReceipt" | "alphaParityExecutionAttestation"
        > | undefined;
        let alphaParityReleaseRecorder: AlphaParityReleaseRecorder | undefined;
        if (releaseAttempt !== undefined) {
          if (omega.alphaParityCompositionReference === undefined) {
            throw new Error("Terminal-Bench release TUI did not construct the exact alpha runtime composition.");
          }
          alphaParityReleaseRecorder = createAlphaParityReleaseRecorder({
            releaseAttempt,
            composition: omega.alphaParityCompositionReference,
          });
        }
        if (releaseRuntimeObservation !== undefined) {
          // This is intentionally before `ready`: a provider operation cannot precede the
          // construction witness, and the witness cannot accidentally contain runtime results.
          writeTuiTerminalBenchRuntimeLimitsWitness({
            env: options.io.env ?? process.env,
            runtimeUnboundedTurns: omega.app.runtime.unboundedTurns,
            providerOperationDeadline: providerDeadlinePolicy.providerOperationDeadline,
            terminalToolTimeoutMs: toolRuntime.terminalToolTimeoutMs,
            authRoute: activeOpenAiAuthRoute,
            backend: activeBackend,
            provider: activeProvider,
            providerId: activeProviderId,
            model,
            reasoningEffort: effortFn(),
            hardIsolationProven: toolRuntime.hardIsolationProven,
          });
        }
        finalizeReleaseRuntimeWitness = () => {
          if (releaseRuntimeObservation === undefined) return;
          if (alphaParityTaskResult === undefined) return;
          const runtimeObservation = releaseRuntimeObservation.snapshot();
          const writeResult = writeTuiAgentParityEvidenceResult({
            taskResult: alphaParityTaskResult,
            runtime: {
              hardIsolationProven: toolRuntime.hardIsolationProven,
              providerOperationDeadline: providerDeadlinePolicy.providerOperationDeadline,
              terminalToolTimeoutMs: toolRuntime.terminalToolTimeoutMs,
              runtimeTurnMode: providerDeadlinePolicy.providerOperationDeadline === "none"
                ? "explicit-unbounded"
                : "numeric-sentinel",
            },
            observation: runtimeObservation,
            env: options.io.env ?? process.env,
          });
          if (!writeResult.written) {
            throw new Error(
              `Terminal-Bench release TUI did not emit canonical runtime execution evidence [${writeResult.failureCode}].`
            );
          }
        };
        // Directory-trust: outside a trusted directory (reduced or undecided), repo instruction FILES
        // (AGENTS.md/CLAUDE.md/…) are withheld from the system prompt (kept visible in /instructions) so a
        // file you did not write can't inject instructions. The user file's setup note is kept.
        // A rebuild passes `fresh`: a new config load applies this moment's trust (a decision on the trust card or
        // `/trust` may have changed it) to the project config's setup fields.
        const readProjectInstructions = (fresh = false) => collectProjectInstructions({
          workspaceRoot: options.workspaceRoot,
          cwd: instructionFileCwd(options.workspaceRoot),
          env: options.io.env ?? process.env,
          config: fresh ? loadChatConfig(options.workspaceRoot, options.io.env ?? process.env) : rt.config,
          touchedPaths: instructionFileEvents.touchedPaths,
          trustAllowsFileInstructions: liveInstructionTrust = directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })
        });
        const readProjectInstructionSnapshot = () => collectProjectInstructionSnapshot({
          workspaceRoot: options.workspaceRoot,
          cwd: instructionFileCwd(options.workspaceRoot),
          env: options.io.env ?? process.env,
          config: loadChatConfig(options.workspaceRoot, options.io.env ?? process.env),
          touchedPaths: instructionFileEvents.touchedPaths,
          trustAllowsFileInstructions: liveInstructionTrust = directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env })
        });
        let projectInstructionStatus = readProjectInstructions();
        const withTuiSimFixtureInstructions = (text: string | undefined): string =>
          [text, tuiSimFixture.instructions].filter((part): part is string => part !== undefined && part.length > 0).join("\n\n");
        let projectInstructionText = withTuiSimFixtureInstructions(projectInstructionSystemText(projectInstructionStatus));
        getLiveProjectInstructionText = () => projectInstructionText;
        registerChatWorkflowRuntimeProvider(omega.app.runtime.providers, startupProvider);
        registerLiveProvider = (provider) => { registerChatWorkflowRuntimeProvider(omega.app.runtime.providers, provider); };
        composeLiveAgent = (nextAgent) => ({
          ...nextAgent,
          spec: {
            ...nextAgent.spec,
            instructions: withChatMemoryBlockSection(learnedSkills.composeInstructions(omega.composeAgentInstructions(nextAgent.spec.instructions)), liveMemoryBlockSection), ...(learnedSkills.tools.length === 0 && nextAgent.spec.tools !== undefined ? { tools: nextAgent.spec.tools.filter((name) => name !== LOAD_SKILL_TOOL_NAME) } : {}) // load_skill leaves the request once directory trust withholds every entry it holds
          }
        });
        adoptLiveAgent = (nextAgent) => {
          liveMemberBaseAgentSpec = nextAgent.spec;
          agent = composeLiveAgent(nextAgent);
          return agent;
        };
        registerLiveAgent = (nextAgent) => { omega.app.registerAgent(composeLiveAgent(nextAgent)); };
        registerExactLiveAgent = (nextAgent) => { omega.app.registerAgent(nextAgent); };
        liveSelfAwarenessSandboxFn = () => ({
          mode: toolRuntime.hardIsolationProven ? "docker" : "local workspace",
          isolated: toolRuntime.hardIsolationProven,
        });
        liveSelfAwarenessLearningFn = () => resolveLearningEnabled(cfgArgs);
        liveSelfAwarenessForgedFn = () => [...new Set([...loadedForgedTools.map((tool) => tool.name), ...omega.forgeTools])];
        liveSelfAwarenessInstructionFilesFn = () => ({
          loaded: projectInstructionStatus.sources
            .filter((source) => source.included && source.kind === "file")
            .map((source) => source.path ?? source.title),
          withheldCount: projectInstructionStatus.sources.filter(
            (source) => !source.included && source.omittedReason === "not trusted",
          ).length,
        });
        let lastComposedBaseInstructions: string | undefined;
        const buildComposedLiveAgent = (): ReturnType<typeof chatAgent> => {
          const env = liveChatEnvironment();
          lastLiveSelfAwarenessKey = JSON.stringify({
            model: activeProviderId,
            tools: liveTools.map((tool) => tool.name),
            selfAwareness: env.tuiSelfAwareness,
          });
          const next = chatAgent(activeProviderId, liveTools, projectInstructionText, env);
          lastComposedBaseInstructions = next.spec.instructions;
          return adoptLiveAgent(next);
        };
        refreshLiveSelfAwareness = () => {
          if (!agent || !liveMemberBaseAgentSpec) return;
          if (lastComposedBaseInstructions !== undefined && liveMemberBaseAgentSpec.instructions !== lastComposedBaseInstructions) {
            return;
          }
          const nextKey = JSON.stringify({
            model: activeProviderId,
            tools: liveTools.map((tool) => tool.name),
            selfAwareness: liveSelfAwarenessSnapshot(activeProviderId),
          });
          if (nextKey === lastLiveSelfAwarenessKey) return;
          agent = buildComposedLiveAgent();
          omega.app.registerAgent(agent);
        };
        agent = buildComposedLiveAgent();
        liveMemoryBlockSend = resolveChatMemoryBlockSend(cfgArgs); const readStanding = standingSectionReader({ memory, scope: () => ({ projectId: workspaceId, agentId: CHAT_AGENT_ID }), send: liveMemoryBlockSend, rules: controller.keptRules!.place, onlyPlaces: options.headless === true, facts: options.headless === true ? undefined : facts }); refreshLiveMemoryBlockSection = async (opening): Promise<void> => { const next = await readStanding(opening); if (next === liveMemoryBlockSection) return; liveMemoryBlockSection = next; if (!agent || !liveMemberBaseAgentSpec) return; agent = adoptLiveAgent({ ...agent, spec: liveMemberBaseAgentSpec }); omega.app.registerAgent(agent); }; // read at each turn start, as line mode does, so a block made mid-session reaches the next turn
        // Directory trust changed in this session (the trust card, `/trust`, another process): read the learned skills again,
        // so a project skill the folder withheld reaches the index and `load_skill` before the next model turn.
        refreshLiveLearnedSkills = async (): Promise<void> => {
          if (!learnedSkills.trustChanged()) return;
          const before = new Set(learnedSkills.entries.map((entry) => entry.name));
          await learnedSkills.reload();
          if (agent && liveMemberBaseAgentSpec) {
            if (lastComposedBaseInstructions === undefined || liveMemberBaseAgentSpec.instructions === lastComposedBaseInstructions) {
              agent = buildComposedLiveAgent();
              lastComposedBaseInstructions = liveMemberBaseAgentSpec.instructions;
            } else {
              agent = adoptLiveAgent({ ...agent, spec: liveMemberBaseAgentSpec });
            }
            omega.app.registerAgent(agent);
          }
          const added = learnedSkills.entries.map((entry) => entry.name).filter((name) => !before.has(name));
          if (added.length > 0 && learnedSkills.tools.length > 0) h.onMessage({ id: `skills-loaded-${createIdentifierSuffix()}`, role: "system", text: `Skills used from your next message on: ${added.join(", ")}.` });
        };
        omega.app.registerAgent(agent);
        // TUI-B08 (X15) — one launch line while the directory's posture keeps its instruction files out of the
        // prompt (`AGENTS.md not loaded (directory not trusted) · /trust`); it used to drop them in silence.
        const launchWithheld = directoryTrustWithheldLine(directoryTrustWithheldFiles(projectInstructionStatus), "/trust");
        if (launchWithheld !== undefined) h.onMessage({ id: `trust-withheld-${createIdentifierSuffix()}`, role: "system", text: launchWithheld });
        // GATE-CMP-019 — every re-read applies the trust gate the first read applies, from a FRESH posture read (it may
        // have changed): `/instructions reload` and, TUI-B08, a decision on the trust card or `/trust`.
        const rebuildProjectInstructions = (): ReturnType<typeof collectProjectInstructions> => {
          projectInstructionStatus = readProjectInstructions(true);
          const previous = projectInstructionText;
          projectInstructionText = withTuiSimFixtureInstructions(projectInstructionSystemText(projectInstructionStatus));
          if (!agent || !liveMemberBaseAgentSpec) return projectInstructionStatus;
          const wasDefaultBase =
            lastComposedBaseInstructions === undefined ||
            liveMemberBaseAgentSpec.instructions === lastComposedBaseInstructions;
          const spec = refreshInstructionSpec(liveMemberBaseAgentSpec, previous, projectInstructionText, renderLiveProjectPrompt);
          if (wasDefaultBase) lastComposedBaseInstructions = spec.instructions;
          agent = adoptLiveAgent({ ...agent, spec });
          omega.app.registerAgent(agent);
          return projectInstructionStatus;
        };
        reloadLiveProjectInstructions = rebuildProjectInstructions;
        refreshLiveProjectInstructionsIfChanged = (): boolean => {
          const snapshot = readProjectInstructionSnapshot();
          const nextText = withTuiSimFixtureInstructions(snapshot.text);
          if (nextText === projectInstructionText) return false;
          const previous = projectInstructionText;
          projectInstructionStatus = snapshot.status;
          projectInstructionText = nextText;
          if (!agent || !liveMemberBaseAgentSpec) return true;
          const wasDefaultBase =
            lastComposedBaseInstructions === undefined ||
            liveMemberBaseAgentSpec.instructions === lastComposedBaseInstructions;
          const spec = refreshInstructionSpec(liveMemberBaseAgentSpec, previous, projectInstructionText, renderLiveProjectPrompt);
          if (wasDefaultBase) lastComposedBaseInstructions = spec.instructions;
          agent = adoptLiveAgent({ ...agent, spec });
          omega.app.registerAgent(agent);
          return true;
        };
        // Members are sent their own (member-safe) tools, so their prompt is rendered for those
        // tools rather than the chat's lean surface (`chatMemberBaseAgentSpec`).
        const memberBaseSpec = (spec: AgentSpec): AgentSpec => chatMemberBaseAgentSpec(spec, memberSafeTools(liveTools), liveMemoryBlockSection);
        const memberRuntime = trackMemberInstructionFiles(omega.app.runtime, currentSessionId, instructionFileEvents);
        createElasticMemberRunner = (hooks) => {
          if (liveMemberBaseAgentSpec === undefined) return undefined;
          const toolCallBudget = delegatedToolCallBudget(activeTurnToolCallBudget, hooks?.toolCallBudget);
          return createToolCapableElasticMemberRunner({
              runtime: memberRuntime, watch: watchTeam, ...(hooks?.runId !== undefined ? { runId: hooks.runId } : {}),
              // Member prompts and drafts are internal orchestration state. Only the root's accepted
              // marker-free presentation belongs in conversation memory/transcript authority.
              baseAgent: withoutAutomaticConversationWrites(memberBaseSpec(liveMemberBaseAgentSpec)),
              tools: liveTools,
              sessionId: currentSessionId(),
              workspaceId,
              ...(userId !== undefined ? { userId } : {}),
              ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
              ...(hooks?.toolCallBudgetForLane !== undefined
                ? { toolCallBudgetForLane: hooks.toolCallBudgetForLane }
                : {}),
              ...(hooks?.onToolCall !== undefined ? { onToolCall: hooks.onToolCall } : {}),
              ...(hooks?.onToolResult !== undefined ? { onToolResult: hooks.onToolResult } : {}),
            });
        };
        createSocietyMemberRunner = (hooks) => {
          if (liveMemberBaseAgentSpec === undefined) return undefined;
          const toolCallBudget = delegatedToolCallBudget(activeTurnToolCallBudget, hooks?.toolCallBudget);
          return createToolCapableSocietyMemberRunner({
              runtime: memberRuntime, watch: watchTeam,
              baseAgent: withoutAutomaticConversationWrites(memberBaseSpec(liveMemberBaseAgentSpec)),
              tools: liveTools,
              sessionId: currentSessionId(),
              workspaceId,
              ...(userId !== undefined ? { userId } : {}),
              ...(toolCallBudget !== undefined ? { toolCallBudget } : {}),
              ...(hooks?.onToolCall !== undefined ? { onToolCall: hooks.onToolCall } : {}),
              ...(hooks?.onToolResult !== undefined ? { onToolResult: hooks.onToolResult } : {}), ...(societyMemberCopies ? { memberCopies: chatSocietyMemberCopyTools({ workspaceRoot: options.workspaceRoot, tools: liveTools, wrap: (sandbox) => wrapGovernedSandbox(sandbox) }) } : {}),
            });
        };
        delegateSocietyWiring.attachMemberBinding(() => liveMemberBaseAgentSpec === undefined
          ? undefined
          : {
              runtime: memberRuntime,
              baseAgent: memberBaseSpec(liveMemberBaseAgentSpec),
              tools: liveTools,
              sessionId: currentSessionId(),
              workspaceId,
              ...(userId !== undefined ? { userId } : {}),
              ...(activeTurnToolCallBudget !== undefined
                ? { toolCallBudget: activeTurnToolCallBudget }
                : {}),
              // A society depth set above the default lets members of a delegated society delegate in turn.
              ...(societyDepth !== undefined && societyDepth > DEFAULT_MAX_DEPTH ? { nestingDepth: societyDepth } : {}),
            });

        // MCP.4 hot-reconnect: re-bridge a configured-but-not-yet-loaded MCP server's tools INTO this running
        // session (no restart). `loadedMcpServers` starts with what was bridged at startup; each reconnect adds to
        // it. Re-registering the agent puts the new tool defs in the app registry + the new names in its spec, so
        // the next `runtime.run(agent.spec, …)` can call them. Gated tools still require approval at call time.
        // Seed from servers that ACTUALLY bridged at startup (not merely configured) — so a server that was
        // configured but FAILED to connect (0 tools) can still be retried via `/mcp reconnect <it>`, which is the
        // most natural meaning of "reconnect". "already connected" then only fires for genuinely-bridged servers.
        const loadedMcpServers = new Set(
          toolRuntime.mcpDiagnostics.filter((d) => d.status === "imported").map((d) => d.name.toLowerCase())
        );
        liveSelfAwarenessMcpFn = () => {
          const liveToolCount = (name: string): number =>
            [...toolRuntime.mcpToolNames].filter((toolName) => isToolOfMcpServer(toolName, name)).length;
          const rows = new Map<string, OmegaTuiSelfAwarenessMcpServer>();
          for (const diag of liveMcpDiagnostics()) {
            const key = diag.name.toLowerCase();
            rows.set(key, loadedMcpServers.has(key)
              ? { name: diag.name, status: "connected", toolCount: liveToolCount(diag.name) }
              : { name: diag.name, status: "unavailable" });
          }
          for (const key of loadedMcpServers) {
            if (!rows.has(key)) {
              rows.set(key, { name: key, status: "connected", toolCount: liveToolCount(key) });
            }
          }
          return { servers: [...rows.values()], toolCount: toolRuntime.mcpToolNames.size };
        };
        // A server that filled an empty resource or prompt list since the last turn gets its context tools now.
        adoptLateLiveMcpTools = () => {
          if (!toolRuntime.adoptLateMcpTools(tools)) return;
          rebuildToolSearchIndex(tools);
          replanMcpRouting();
          agent = buildComposedLiveAgent();
          omega.app.registerAgent(agent);
        };
        applyMcpTrust = async (serverName) => {
          const name = serverName.trim();
          if (name.length === 0) return { ok: false, note: "a server name is required" }; if (name === "--reset") { resetPinnedMcpSurface(options.io.env ?? process.env); const reconnected = await applyMcpReconnect!(undefined); return { ok: reconnected.ok, note: `started a new MCP surface ledger; current tools are pinned again — ${reconnected.note}` }; }
          const { accepted, note } = trustPinnedMcpSurface(name, options.io.env ?? process.env);
          if (accepted === 0) return { ok: note !== undefined, note: note ?? `no changed MCP surface is waiting for "${name}" (or its ledger could not be verified)` };
          const reconnected = await applyMcpReconnect!(name);
          return { ok: reconnected.ok, note: `trusted ${accepted} changed MCP surface${accepted === 1 ? "" : "s"} for "${name}" — ${reconnected.note}` };
        };
        applyMcpReauth = async (target) => {
          const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
          const server = configuredServers("user", cmdIo).find((entry) => entry.name.toLowerCase() === target.trim().toLowerCase());
          if (server === undefined || ownField(server, "url") === undefined) return { ok: false, note: `no configured remote MCP server named "${target}"` };
          const resolved = resolveMcpOAuthProvider(server, cmdIo.env);
          if (!resolved.ok) return { ok: false, note: resolved.reason };
          try {
            const scopes = mcpSignInScopes(server.name, cmdIo.env, resolved.provider.scopes);
            await loginMcpServer({ server: server.name, provider: { ...resolved.provider, scopes }, env: cmdIo.env, openBrowser: defaultOpenBrowser, beforeSave: () => nameLoginClient(scopeFile("user", cmdIo), server, ownField(server, "oauth"), cmdIo), log: (line) => handlers?.onMessage({ id: `mcp-reauth-progress-${createIdentifierSuffix()}`, role: "system", text: line }) });
            clearMcpScopeChallenge(server.name);
            const reconnected = await applyMcpReconnect!(server.name);
            return reconnected.ok
              ? { ok: true, note: `Signed in to ${server.name}. Its tools work again.` }
              : { ok: false, note: `Signed in to ${server.name}, but its tools do not work yet: ${reconnected.note}` };
          } catch (error) {
            return { ok: false, note: `MCP sign-in failed: ${error instanceof Error ? error.message : String(error)}` };
          }
        };
        // MCP tools came or went: plan again, over all that are loaded now, which of them wait behind `tool_search`.
        const replanMcpRouting = (): void => {
          const plan = computeMcpSmartRoutingPlan({
            mcpTools: tools.filter((tool) => toolRuntime.mcpToolNames.has(tool.name)),
            servers: liveMcpServerConfig(),
            ...(rt.config.mcpDeferLoading !== undefined ? { configDeferLoading: rt.config.mcpDeferLoading } : {}),
          });
          updateMcpToolDeferral(omega.toolSurface, toolRuntime.mcpToolNames, plan);
          const notes = toolRuntime.mcpNotes as string[];
          const noteOf = (of: McpSmartRoutingPlan | undefined): string[] => of?.active === true ? [`  · ${of.receipt}`] : [];
          const [before] = noteOf(toolRuntime.mcpSmartRouting);
          const at = before === undefined ? -1 : notes.indexOf(before);
          notes.splice(at < 0 ? notes.length : at, at < 0 ? 0 : 1, ...noteOf(plan));
          (toolRuntime as { mcpSmartRouting?: McpSmartRoutingPlan }).mcpSmartRouting = plan;
        };
        // Put freshly bridged tools into this running session: the live tool array, the `tool_search` index and the agent spec.
        const attachBridgedMcpTools = async (
          bridged: Pick<ChatMcpBridgeResult, "tools" | "diagnostics">
        ): Promise<readonly ToolDefinition[]> => {
          for (const d of bridged.diagnostics) mcpDiagnosticsByName.set(d.name, d);
          const existingNames = new Set(tools.map((t) => t.name));
          const fresh: ToolDefinition[] = bridged.tools.filter((t) => !existingNames.has(t.name));
          for (const t of fresh) {
            tools.push(t);
            (toolRuntime.mcpToolNames as Set<string>).add(t.name);
          }
          toolRuntime.addSearchableTools(fresh);
          const restoredTools = new Set(fresh.map(({ name }) => name));
          for (const name of restoredTools) disabledMcpToolOffers.delete(name);
          if (restoredTools.size > 0) {
            try {
              await Promise.allSettled(mcpLessonWrites);
              await clearRestoredToolFailureLessons(memory, restoredTools, workspaceId, CHAT_AGENT_ID, userId);
            } catch {
              emitLifecycle("memory.lesson.error", "Failed to retire MCP tool cautions.");
            }
          }
          // W1-08 — keep the `tool_search` index EXACTLY the live tool set: a prior disable replaced
          // the index instance, so re-adding through the runtime alone could miss it.
          rebuildToolSearchIndex(tools);
          // Mark loaded ONLY the servers that actually bridged — a server that failed this reconnect stays
          // un-loaded so it can be retried again (consistent with the imported-only seed above).
          for (const d of bridged.diagnostics) {
            if (d.status === "imported") loadedMcpServers.add(d.name.toLowerCase());
          }
          replanMcpRouting();
          // Rebuild + re-register so the new tools are in the agent spec + the app registry.
          agent = buildComposedLiveAgent();
          omega.app.registerAgent(agent);
          return fresh;
        };
        // Servers the start did not wait for. Each joins the session when it answers, unless the operator reconnected
        // or disabled it first (that closes the pending client and takes it off this list).
        const connectingMcp = new Map(connectingMcpServers.map((entry) => [entry.server.name.toLowerCase(), entry]));
        const abandonConnectingMcp = (serverName: string): void => {
          const entry = connectingMcp.get(serverName.toLowerCase());
          connectingMcp.delete(serverName.toLowerCase());
          entry?.cancel();
        };
        const joinLateMcpServer = async (key: string, entry: ChatMcpConnectingServer): Promise<void> => {
          const say = (text: string): void => handlers?.onMessage({ id: `mcp-late-${createIdentifierSuffix()}`, role: "system", text });
          try {
            const bridged = await entry.settled;
            if (stopped || connectingMcp.get(key) !== entry) return;
            connectingMcp.delete(key);
            for (const d of bridged.diagnostics) {
              mcpDiagnosticsByName.set(d.name, d);
              if (d.status === "imported") mcpSupervisor.observeReady(d.name, d.toolCount);
              else mcpSupervisor.observeFailure(d.name, d.error);
            }
            // `/mcp` lists the startup notes: this server's "still connecting" line becomes its outcome.
            const startupNotes = toolRuntime.mcpNotes as string[];
            const at = startupNotes.indexOf(entry.note);
            if (at >= 0) startupNotes.splice(at, 1, ...bridged.notes);
            if (bridged.tools.length > 0) await attachBridgedMcpTools(bridged);
            for (const note of bridged.notes) say(note);
          } catch (error) {
            // A credential refusal is latched too, so the next message is refused with the same reason.
            connectingMcp.delete(key);
            if (!stopped) say(safeTuiError("TUI-MCP-002", `MCP server ${entry.server.name}`, error));
          }
        };
        attachConnectingMcpServers = (): void => {
          for (const [key, entry] of connectingMcp) void joinLateMcpServer(key, entry);
        };
        applyMcpReconnect = async (target) => {
          const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
          const wantName = target?.trim().toLowerCase();
          const disk = configuredServers("user", cmdIo);
          // These effective user-scope values are already held. Admission must precede
          // every reconnect filter/early return; never resolve a disabled placeholder.
          for (const server of disk) {
            for (const [name, value] of Object.entries(server.env ?? {})) {
              if (isSensitiveSecretFieldName(name, [], { passphrase: false })) {
                try { registerHeldSecretValues([value]); } catch (error) {
                  markMcpCredentialAdmissionError(error);
                  throw error;
                }
              }
            }
          }
          // W1-08 — a disabled server never auto-loads: the bare sweep skips it, and a targeted
          // reconnect names the real re-enable command instead of silently bridging around the disable.
          const disabledTarget = wantName !== undefined && wantName.length > 0
            ? disk.find((sv) => sv.name.toLowerCase() === wantName && sv.enabled === false)
            : undefined;
          if (disabledTarget !== undefined) {
            return { ok: false, note: `"${disabledTarget.name}" is disabled (config kept) — /mcp enable ${disabledTarget.name} re-loads it` };
          }
          // REVIEW-19 (behavior, deferred at the wave-1 gate) — a targeted reconnect on a CONNECTED
          // server is a real teardown + re-bridge: unload its live tools first, then fall through to
          // the normal bridge below (fresh client from CURRENT disk config → tool_search rebuild →
          // agent re-register). Config changes now apply live through the ONE verb the copy
          // advertises — no disable→enable dance. Bare `/mcp reconnect` keeps its sweep semantics
          // (bridge only what isn't loaded) — teardown is opt-in by naming the server.
          if (wantName !== undefined && wantName.length > 0 && loadedMcpServers.has(wantName)) {
            const sv = disk.find((s) => s.name.toLowerCase() === wantName);
            if (sv !== undefined && sv.enabled !== false) {
              unloadMcpServerTools(sv.name, tools, toolRuntime.mcpToolNames as Set<string>, disk.map((s) => s.name));
              loadedMcpServers.delete(wantName);
            }
          }
          const wanted = wantName !== undefined && wantName.length > 0
            ? disk.filter((sv) => sv.name.toLowerCase() === wantName && !loadedMcpServers.has(sv.name.toLowerCase()))
            : disk.filter((sv) => sv.enabled !== false && !loadedMcpServers.has(sv.name.toLowerCase()));
          if (wantName !== undefined && wantName.length > 0 && wanted.length === 0) {
            return loadedMcpServers.has(wantName)
              ? { ok: false, note: `MCP server "${target}" is already connected this session` }
              : { ok: false, note: `no configured MCP server named "${target}" (try /mcp add … first)` };
          }
          if (wanted.length === 0) {
            return { ok: true, note: "all configured MCP servers are already connected this session" };
          }
          for (const sv of wanted) abandonConnectingMcp(sv.name);
          // W3-03 — an EXPLICIT operator reconnect of a NAMED server is a forced half-open trial: clear
          // that server's supervisor backoff/breaker (reset() is W3-03's "forced-reconnect seam") so the
          // deliberate `/mcp reconnect <name>` is not blocked by the automatic degraded-backoff window.
          // A BARE sweep (no name) keeps breaker semantics — it must not hammer every server past cooldown.
          if (wantName !== undefined && wantName.length > 0) {
            mcpSupervisor.reset(wantName);
          }
          // W3-03 — a reconnect is a supervised (re)spawn: the bridge records ready/failure and REFUSES
          // any server whose breaker is still open, so the verdict the model reads is enforced here too.
          const bridged = await loadChatMcpTools(wanted, options.io, { supervisor: mcpSupervisor, elicitation: mcpElicitation, onLateTools: toolRuntime.onLateMcpTools });
          const fresh = await attachBridgedMcpTools(bridged);
          const unavailable = bridged.diagnostics.filter((d) => d.status === "unavailable");
          if (fresh.length === 0) {
            return { ok: false, note: unavailable.length > 0
              ? unavailable.find((d) => d.failure === "needs-oauth" || d.failure === "needs-key")?.note.split("\n")[0]!.trim() /* names the server and the variable, never the raw error */ ?? safeTuiError("TUI-MCP-006", "MCP reconnect")
              : "reconnect added no new tools" };
          }
          const names = wanted.map((sv) => `"${sv.name}"`).join(", ");
          return { ok: true, added: fresh.length, note: `reconnected ${names} → +${fresh.length} tool${fresh.length === 1 ? "" : "s"} (gated, approval-gated at call time). Callable now — no restart.` };
        };

        // W1-08 — `/mcp enable|disable <name>` made REAL. Both flip `enabled` through the SAME
        // user-scope config writer `omega mcp enable|disable` uses (config kept — nothing here ever
        // removes an entry). Disable then unloads the server's bridged tools from THIS session: out
        // of the live tool array, the MCP name set, and the tool_search index, with the agent
        // re-registered so its spec drops the names. Enable re-loads via the hot reconnect above.
        applyMcpSetEnabled = async (rawName, enabled) => {
          const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
          const wantedName = rawName.trim();
          const disk = configuredServers("user", cmdIo);
          const server = disk.find((sv) => sv.name.toLowerCase() === wantedName.toLowerCase());
          if (server === undefined) {
            const pluginServer = pluginMcpServersRef.find((sv) => sv.name.toLowerCase() === wantedName.toLowerCase() && sv.pluginId !== undefined);
            if (pluginServer !== undefined) {
              const verb = enabled ? "enable" : "disable";
              return {
                ok: false,
                note: `"${pluginServer.name}" is managed by plugin ${pluginServer.pluginId} — run: omega plugins ${verb} ${pluginServer.pluginId}`
              };
            }
            return { ok: false, note: `no configured MCP server named "${wantedName}" — /mcp list shows what's configured` };
          }
          const currentlyEnabled = server.enabled !== false;
          if (enabled === currentlyEnabled) {
            return enabled
              ? { ok: false, note: `"${server.name}" is already enabled — /mcp reconnect ${server.name} re-bridges it if its tools aren't loaded` }
              : { ok: false, note: `"${server.name}" is already disabled (config kept) — /mcp enable ${server.name} re-loads it` };
          }
          writeMcpServerEnabled(server.name, enabled, "user", cmdIo);
          if (enabled) turnedOffMcpServers.delete(server.name.toLowerCase()); else turnedOffMcpServers.add(server.name.toLowerCase());
          if (!enabled) {
            abandonConnectingMcp(server.name);
            const removed = unloadMcpServerTools(server.name, tools, toolRuntime.mcpToolNames as Set<string>, disk.map((sv) => sv.name));
            for (const name of removed) disabledMcpToolOffers.add(name);
            loadedMcpServers.delete(server.name.toLowerCase());
            // Clear stale startup bridge diagnostics so `/mcp` no longer marks the disabled server's old tools as imported.
            mcpDiagnosticsByName.delete(server.name);
            for (const [key] of mcpDiagnosticsByName) {
              if (key.toLowerCase() === server.name.toLowerCase()) {
                mcpDiagnosticsByName.delete(key);
              }
            }
            rebuildToolSearchIndex(tools); replanMcpRouting();
            agent = buildComposedLiveAgent();
            omega.app.registerAgent(agent);
            return { ok: true, note: formatMcpDisabledNote(server.name, removed.length) };
          }
          const reconnected = await applyMcpReconnect!(server.name);
          return { ok: reconnected.ok, note: formatMcpEnabledNote(server.name, reconnected) };
        };

        const session = await startupStep("opening the chat session", createChatSessionRuntime({
          args: options.args,
          workspaceRoot: options.workspaceRoot,
          io: options.io,
          agent: agent.spec,
          rsiEnabled: liveRsiEnabled
        }));
        if (session === undefined) return;
        history.push(...session.history);
        historyCharCount.appendMany(session.history);
        // X-8 — only the conversation, and only when there IS one. System/developer/tool rows carry the
        // prompt scaffolding, not the exchange the operator remembers; replaying those would make a
        // resume look like a wall of machinery. A fresh session has no history, so this stays empty and nothing is painted.
        // The controller's own steering rows (guards/gates stored as role:user for the model) and a
        // compaction summary are not the operator's words: resumed-transcript.ts keeps them out.
        resumedTranscript = session.history.length === 0
          ? []
          : resumedTranscriptMessages(withKeptSteps(session.sessionStore, session.sessionRecord, restoreTranscript(session.sessionRecord)));
        resumedTurnCount = session.restoredTurnCount;
        sessionStore = session.sessionStore;
        const beside = withBeside(resumedTranscript, session.sessionId);
        resumedTranscript = beside.messages;
        const restoredQueueItems = queuePersistence.begin(
          session.sessionStore, session.sessionRecord.id, session.restoredTuiTurnQueue
        );
        if (restoredQueueItems > 0) {
          // Restored work is held (turn-queue skips it on drain); it runs only once /queue edit or move releases it.
          inputHandlers.onMessage({ id: `sys-queue-restored-${createIdentifierSuffix()}`, role: "system", text: `${restoredQueueItems} queued prompt${restoredQueueItems === 1 ? "" : "s"} restored and held — review with /queue; /queue move <id> 1 or /queue edit <id> <text> sends one, /queue clear drops them.` });
        }
        instructionFileEvents.restore(session.sessionId, session.sessionRecord, session.sessionStore, options.workspaceRoot);
        sessionRecordId = session.sessionRecord.id; summaryModelNote.restore(session.sessionStore, session.sessionRecord);
        activeSessionId = session.sessionId;
        h.onSessionId?.(session.sessionId);
        activeProjectId = session.projectId;
        lastAssistantMessage = session.lastAssistantMessage;
        realtimeAttachment = restoreRealtimeAttachment(session.sessionRecord);
        operatorState.title = session.restoredTitle ?? operatorState.title;
        if (session.restoredRsiSpec !== undefined) {
          agent = adoptLiveAgent({ ...agent, spec: restoreInstructionSpec(session.restoredRsiSpec, projectInstructionText, renderLiveProjectPrompt) });
          omega.app.registerAgent(agent);
        }
        lastWorkflowReceipt = restoreWorkflowReceipt(session.sessionRecord);
        pinnedContexts = restorePinnedContexts(session.sessionRecord);
        taskTreeReceipts = restoreTaskTreeReceipts(session.sessionRecord);
        const mayReadTree = wordsOfChats.ofWindow(() => taskTreeReceipts, ({ id }) => id), treesForModel = () => taskTreeReceipts.filter(mayReadTree); autonomyTools.attachTaskTreeReceipts(treesForModel, () => taskTreeReceipts.length); wordsOfChats.chatOpened();
        const restoredUsage = session.restoredUsage ?? zeroChatUsageAccounting();
        let usageAccountingActive = session.restoredUsage !== undefined; if (usageAccountingActive) goOnFromUsed(restoredUsage);
        sessionInputTokens = restoredUsage.inputTokens;
        sessionOutputTokens = restoredUsage.outputTokens;
        const sessionCost: ChatSessionCost = {
          outcomes,
          inputTokens: restoredUsage.inputTokens,
          outputTokens: restoredUsage.outputTokens,
          usd: restoredUsage.usd,
          priced: restoredUsage.priced,
          unpricedTurns: restoredUsage.unpricedTurns,
          unpricedReasons: [...restoredUsage.unpricedReasons],
          usage: restoredUsage.usage,
          children: [],
          ...(restoredUsage.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: restoredUsage.cacheReadInputTokens } : {}),
          ...(restoredUsage.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: restoredUsage.cacheWriteInputTokens } : {}),
          ...(restoredUsage.cacheWrite1hInputTokens !== undefined ? { cacheWrite1hInputTokens: restoredUsage.cacheWrite1hInputTokens } : {}),
          ...(restoredUsage.cacheSavingsUsd !== undefined ? { cacheSavingsUsd: restoredUsage.cacheSavingsUsd } : {})
        };
        liveSessionCost = sessionCost;
        // D1 — keep `sessionCost` LIVE so /cost · /status · /recap · /health · /handoff report the real
        // spend instead of a frozen 0 while the HUD shows the true count on the same screen. Called after
        // each token accrual with that turn's usage. F-L03-04: the turn is priced once, as line mode prices
        // it, at the list price of the vendor whose route it ran on (cached input and thinking tokens at their
        // own rates), so a /model switch never reprices earlier turns; an unpriced turn adds no dollars.
        // No dollar figure is ever fabricated: a session none of whose turns had a price keeps
        // priced:false, and /cost reports its tokens with "(price unknown for this model)". The rates
        // themselves live in `@omega/core`'s OMEGA_MODEL_LIST_PRICES, each with its vendor page and date.
        const refreshSessionCost = (usage?: TurnUsageTokens, cost?: ModelCallsCost): void => {
          sessionCost.inputTokens = sessionInputTokens;
          sessionCost.outputTokens = sessionOutputTokens;
          // MA-N6-b: priced by how the route is billed (a subscription login unpriced, `--backend gateway` at the cost
          // the gateway reported), and an unpriced turn is counted with the reason it has none, so `/cost` prints
          // "(N turns unpriced)" beside the dollars and its record carries `unpricedTurns` and `reason`.
          const turnCost: ModelCallsCost | undefined = cost ?? priceChatTurn({ providerId: activeProviderId, usage, model, route: liveProvider?.route });
          if (turnCost !== undefined) addModelCallsCost(sessionCost, turnCost);
          recordChatCacheUsage(sessionCost, usage, {
            model,
            ...(turnCost?.cacheSavingsUsd !== undefined ? { estimatedSavingsUsd: turnCost.cacheSavingsUsd } : {})
          });
          // An unpriced turn adds no dollars.
        };
        refreshSessionCostFn = refreshSessionCost; // D1 — expose to runTurn (different lexical scope)
        cacheStatusFn = () => chatCacheStatus(sessionCost);
        // Resume-picker data (SE1): the live store's sessions, summarized for this project.
        // MC-1 — the ● current marker names the session new turns save to, NOT the boot session:
        // after `/resume` the picker used to keep marking the session the process started in.
        listSessionsFn = async () => listChatSessionSummaries(session.sessionStore, session.projectId, currentSessionId(), userId);
        // Resume reload (SE1b): a session's persisted transcript as TUI messages.
        loadTranscriptFn = async (id: string) => {
          const record = findChatSessionRecord(await session.sessionStore.list(), id, undefined, userId);
          if (record === undefined) { return []; }
          // the same repaint as a startup resume: a `/compact` summary is a labelled summary
          // row (its stored text kept as is), not a user bubble; steering rows stay hidden.
          const kept = withKeptSteps(session.sessionStore, record, restoreTranscript(record)), known = kept.flatMap((row) => turnWorkOf(row)?.rows ?? []);
          const { found, others } = outputsWithoutCard(record, outputsOf(toolOutputRoot, id), known); await Promise.all(found.map((card) => persistToolOutputArtifact(session.sessionStore, record.id, card)));
          const shown = withBeside(resumedTranscriptMessages(kept), id);
          return [...shown.messages, ...restoredToolOutputMessages(found.length === 0 ? record : (await session.sessionStore.get(record.id)) ?? record, toolOutputRoot), ...(others === 0 || isOpenElsewhere(id) ? [] : [outputsNotListed(others, outputsOf(toolOutputRoot, id))]),
            ...(shown.ended === undefined ? [] : [{ id: `beside-ended-${id}`, role: "system" as const, text: shown.ended }])]; // last: it is true now
        };
        // GATE-CMP-008 — the launch spend caps. `chatCommand` routes an interactive launch here and
        // returns early, ~500 lines above the line-mode `new ChatSentinel({ tokenBudget, costBudgetUsd })`,
        // so this surface used to build a budget-FREE guard: `--cost-budget-usd 5` was accepted without
        // error and had no effect. Read from `cfgArgs`, so a saved `chat.config.json` budget counts too.
        const sentinelTokenBudget = numericValueAfter(cfgArgs, "--token-budget");
        const sentinelCostBudgetUsd = numericValueAfter(cfgArgs, "--cost-budget-usd");
        const sentinel = new ChatSentinel({
          ...(sentinelTokenBudget !== undefined ? { tokenBudget: sentinelTokenBudget } : {}),
          ...(sentinelCostBudgetUsd !== undefined ? { costBudgetUsd: sentinelCostBudgetUsd } : {})
        });
        sentinel.seedBaseline({
          totalTokens: restoredUsage.billedTotalTokens,
          totalCostUsd: restoredUsage.billedTotalCostUsd,
          priced: restoredUsage.priced
        });
        const readCurrentUsageAccounting = (): ChatUsageAccounting | undefined => {
          if (
            !usageAccountingActive &&
            sessionInputTokens === 0 &&
            sessionOutputTokens === 0 &&
            sessionCost.usd === 0 &&
            !sessionCost.priced &&
            (sessionCost.unpricedTurns ?? 0) === 0 &&
            sentinel.status.totalTokens === 0 &&
            sentinel.status.totalCostUsd === 0
          ) return undefined;
          // A side lane's spend is already in the session totals but reaches the sentinel only at the next
          // settle; a checkpoint taken in between must count it as billed too, or a resume undercounts it.
          const unreplayed = sessionSpendFn()?.peekPendingBilled();
          return {
            protocol: "omega-chat-session-usage/v1",
            version: 1,
            inputTokens: sessionInputTokens,
            outputTokens: sessionOutputTokens,
            usd: sessionCost.usd,
            priced: sessionCost.priced,
            unpricedTurns: sessionCost.unpricedTurns ?? 0,
            unpricedReasons: [...(sessionCost.unpricedReasons ?? [])],
            cacheReadInputTokens: sessionCost.cacheReadInputTokens ?? 0,
            cacheWriteInputTokens: sessionCost.cacheWriteInputTokens ?? 0,
            cacheWrite1hInputTokens: sessionCost.cacheWrite1hInputTokens ?? 0,
            cacheSavingsUsd: sessionCost.cacheSavingsUsd ?? 0,
            billedTotalTokens: sentinel.status.totalTokens + (unreplayed?.totalTokens ?? 0),
            billedTotalCostUsd: sentinel.status.totalCostUsd + (unreplayed?.totalCostUsd ?? 0),
            usage: sessionCost.usage
          };
        };
        const applyUsageAccounting = (usage: ChatUsageAccounting | undefined): void => {
          usageAccountingActive = true;
          const next = usage ?? zeroChatUsageAccounting();
          sessionInputTokens = next.inputTokens;
          sessionOutputTokens = next.outputTokens;
          sessionCost.inputTokens = next.inputTokens;
          sessionCost.outputTokens = next.outputTokens;
          sessionCost.usd = next.usd;
          sessionCost.priced = next.priced;
          sessionCost.unpricedTurns = next.unpricedTurns;
          sessionCost.unpricedReasons = [...next.unpricedReasons];
          sessionCost.usage = next.usage;
          sessionCost.children = [];
          sessionCost.cacheReadInputTokens = next.cacheReadInputTokens ?? 0;
          sessionCost.cacheWriteInputTokens = next.cacheWriteInputTokens ?? 0;
          sessionCost.cacheWrite1hInputTokens = next.cacheWrite1hInputTokens ?? 0;
          sessionCost.cacheSavingsUsd = next.cacheSavingsUsd ?? 0;
          sentinel.seedBaseline({ totalTokens: next.billedTotalTokens, totalCostUsd: next.billedTotalCostUsd, priced: next.priced }); goOnFromUsed(next);
        };
        const resetUsageAccounting = (): void => {
          applyUsageAccounting(undefined);
          sentinel.reset();
        };
        currentUsageAccountingFn = readCurrentUsageAccounting;
        checkpointUsageFn = () => {
          if (sessionStore === undefined || sessionRecordId === undefined) return;
          const checkpointStore = sessionStore;
          const checkpointRecordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId);
          const checkpointHistory = [...history];
          const checkpointUsage = currentUsageAccountingFn();
          void postTurnWork.run(() => saveTranscript(checkpointStore, checkpointRecordId, checkpointHistory, checkpointUsage));
        };
        // SOC-S2 — lanes' calls reach the session's tokens as they finish, and the next turn's sentinel reading.
        const sessionSpend = createChatSessionSpend({
          cost: {
            get inputTokens() { return sessionInputTokens; }, set inputTokens(value) { sessionInputTokens = value; },
            get outputTokens() { return sessionOutputTokens; }, set outputTokens(value) { sessionOutputTokens = value; },
            // Each add writes its canonical billed cost here; refreshSessionCost only refreshes the token view.
            get usd() { return sessionCost.usd; }, set usd(value) { sessionCost.usd = value; },
            get priced() { return sessionCost.priced; }, set priced(value) { sessionCost.priced = value; },
            get unpricedTurns() { return sessionCost.unpricedTurns ?? 0; }, set unpricedTurns(value) { sessionCost.unpricedTurns = value; },
            get unpricedReasons() { return sessionCost.unpricedReasons ?? []; }, set unpricedReasons(value) { sessionCost.unpricedReasons = value; },
            get usage() { return sessionCost.usage; }, set usage(value) { sessionCost.usage = value; },
            get cacheReadInputTokens() { return sessionCost.cacheReadInputTokens ?? 0; }, set cacheReadInputTokens(value) { sessionCost.cacheReadInputTokens = value; },
            get cacheWriteInputTokens() { return sessionCost.cacheWriteInputTokens ?? 0; }, set cacheWriteInputTokens(value) { sessionCost.cacheWriteInputTokens = value; },
            get cacheWrite1hInputTokens() { return sessionCost.cacheWrite1hInputTokens ?? 0; }, set cacheWrite1hInputTokens(value) { sessionCost.cacheWrite1hInputTokens = value; },
            get cacheSavingsUsd() { return sessionCost.cacheSavingsUsd ?? 0; }, set cacheSavingsUsd(value) { sessionCost.cacheSavingsUsd = value; },
            get children() { return (sessionCost.children ??= []); }, set children(value) { sessionCost.children = value; },
          },
          getModel: () => model,
          priceUsage: (usage, attribution) => priceChatTurn({
            providerId: attribution?.providerId ?? activeProviderId,
            usage,
            model: attribution?.model ?? model,
            route: attribution?.route ?? liveProvider?.route
          }),
          billed: () => sentinel.status, // S2-spend-b: a society checks the sentinel's own billed totals and price
          ...(sentinelTokenBudget !== undefined ? { tokenBudget: sentinelTokenBudget } : {}),
          ...(sentinelCostBudgetUsd !== undefined ? { costBudgetUsd: sentinelCostBudgetUsd } : {}),
          onAdd: () => {
            refreshSessionCost();
            const cache = cacheStatusFn();
            handlers?.onStatus({
              inputTokens: sessionInputTokens,
              outputTokens: sessionOutputTokens,
              ...(cache !== undefined ? {
                cacheReadInputTokens: cache.cacheReadInputTokens,
                cacheWriteInputTokens: cache.cacheWriteInputTokens,
                ...(cache.hitRate !== undefined ? { cacheHitRate: cache.hitRate } : {}),
                ...(cache.cacheMissNotice !== undefined ? { cacheMissNotice: cache.cacheMissNotice } : {})
              } : {})
            });
            checkpointUsageFn();
          },
        });
        sessionSpendFn = () => sessionSpend;
        // GATE-CMP-008 — and FEED it. A budget that is never observed can never trip: this surface
        // constructed a sentinel but called `observe` nowhere, so its status stayed the boot snapshot
        // ("on track · 0 tok · $0.00") for the whole session. Prices the turn with the SAME rate table
        // `refreshSessionCost` above uses, so the cap engages against the number `/cost` shows.
        observeSentinelTurnFn = ({ turn: settledTurn, usage: runUsage, cost, actionSignature, progressed }) => {
          // SOC-S2 — the turn's reading also carries the lanes that finished since the last one.
          let sidePrice: { readonly usd?: number; readonly unpricedReason?: string } = {};
          const lanes = sessionSpend.takePending((price) => { sidePrice = price; });
          const stopLine = formatSocietyBudgetStops(sessionSpend.takeSocietyStops());
          // `mergeTurnUsage` keeps the run's own `totalTokens` (Gemini counts thinking tokens there), as the reading
          // without lanes does, and adds the lanes' input and output on top, so a pending lane never makes the
          // sentinel count less than the run alone.
          const usage = lanes === undefined ? runUsage : mergeTurnUsage(runUsage, lanes);
          // Price the lead through the same canonical route-aware function as line mode.
          // Side calls retain their prices from settlement, including their cache and thinking usage;
          // never reprice them from merged tokens after a model switch. Plan-billed or unreported
          // gateway calls keep their unpriced reason beside any known dollars from other calls.
          // A route with no list price contributes no invented USD figure.
          //
          // GATE-CMP-018 residual — the pricing lives in ONE place (`chat/turn-cost.ts`); F-L03-04 made it read the
          // provider id (a regional Vertex AI rate) and its declared route (that vendor's own price, never another's).
          const turnCost: ModelCallsCost | undefined = cost ?? priceChatTurn({ providerId: activeProviderId, usage: runUsage, model, route: liveProvider?.route });
          const turnCostUsd = turnCost?.usd !== undefined || sidePrice.usd !== undefined ? (turnCost?.usd ?? 0) + (sidePrice.usd ?? 0) : undefined;
          const unpricedReason = turnCost?.unpricedReason ?? sidePrice.unpricedReason;
          const turnTokens = usageTokenCount(usage);
          const status = sentinel.observe({
            turn: settledTurn,
            actionSignature,
            progressed,
            ...(turnTokens !== undefined ? { tokens: turnTokens } : {}),
            ...(turnCostUsd !== undefined ? { costUsd: turnCostUsd } : {}),
            ...(unpricedReason !== undefined ? { costUnpricedReason: unpricedReason } : {})
          });
          // Only the SPEND breach is announced here: `level === "alert"` is also raised by a
          // loop+stall predicament, which this surface has never surfaced and which is not this cap.
          if (!sentinelBudgetExceeded(status, {
            tokenBudget: sentinelTokenBudget,
            costBudgetUsd: sentinelCostBudgetUsd
          }) && status.costBudgetNotice === undefined) { // ... or a USD cap that cannot count this route
            return stopLine;
          }
          const card = renderSentinelCard(toChatSentinelRecord(status));
          return stopLine === undefined ? card : `${card}\n${stopLine}`;
        };
        const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

        // D1 — the lane runtime's own output (the `/background` start receipt, the artifact-only notice,
        // the worktree-sweep receipts) must reach the screen THROUGH Ink. `options.io` is the raw process
        // stdout: a write there lands outside Ink's frame, Ink's next paint erases its previous height from
        // a cursor those rows moved, and the busy HUD ("running /background · esc to interrupt" + "agent
        // working · ⌃C stop") is committed to scrollback as a ghost that reads as stuck until it scrolls
        // away. Inside a running command the write belongs to that command's output; outside one (a lane
        // started by the model, the startup sweep, the sweep after a lane settles) it is a system line.
        let laneRuntimeNoticeSeq = 0;
        const laneRuntimeIo: ChatCommandIo = {
          ...options.io,
          stdout: {
            write: (value: string) => {
              if (commandScopes.current() !== undefined) {
                writeCommandOutput(value);
                return true;
              }
              const text = cleanSlashOutput(value);
              if (text.trim().length > 0) {
                laneRuntimeNoticeSeq += 1;
                handlers?.onMessage({ id: `bg-runtime-${laneRuntimeNoticeSeq}-${createIdentifierSuffix()}`, role: "system", text });
              }
              return true;
            },
          },
        };

        const laneReports = new LaneReports(watchTeam, () => backgroundRuntime?.tasks ?? []); const background = await startupStep("starting background task support", createChatBackgroundRuntime({
          app: omega.app, provider: startupProvider, getProvider: sessionProvider, memory, atOnePlace: wordsOfChats.atOnePlace, placeOfLane: wordsOfChats.goesTo, mayReadLane: wordsOfChats.admitsHelper, tools, io: laneRuntimeIo, isTty: true, json: false,
          // P0 — a lane's approval opens the SAME overlay a foreground approval does (labelled with the
          // lane). The raw io has no `confirm`, so lanes used to print a gate card to stdout and read
          // stdin underneath Ink. The lane's diff card is discarded: the overlay is the prompt.
          approvalIo: { ...captureIo, stdout: { write: () => true } },
          // /mode applies to lanes too (plan blocks their writes, full-access is the loud opt-in),
          // exactly as it does in line mode.
          permissionMode: () => operatorState.permissionMode,
          sessionStore: session.sessionStore, sessionRecord: session.sessionRecord, sessionId: session.sessionId,
          projectId: session.projectId, workspaceRoot: options.workspaceRoot, verificationCommand: backgroundVerificationCommand(rt.config, options.workspaceRoot),
          ...(userId !== undefined ? { userId } : {}),
          getAgentSpec: () => agent!.spec, getHistory: () => history,
          sleep, subagents: CHAT_SUBAGENTS,
          // GATE-CT-018 — a lane inherits the conversation's declines.
          declinedWritePaths: operatorState.declinedWritePaths,
          getToolCallBudget: () => activeTurnToolCallBudget,
          onLaneUsage: (usage, child) => sessionSpend.add(usage, "lanes", child), onTeamWatch: watchTeam,
          browserOriginPolicy: toolRuntime.browserOriginPolicy,
          onTaskStarted: (task) => { laneReports.began(task, commandScopes.current() !== undefined ? "you" : "omega");
            // Keep the always-on workspace HUD honest as soon as an isolated lane receives its checkout.
            // The startup callback can run before `backgroundRuntime` is assigned, so include the task
            // directly rather than briefly reporting zero lanes.
            const tasks = backgroundRuntime?.tasks;
            handlers?.onStatus({
              bgTasks: tasks === undefined ? 1 : tasks.filter((t) => t.status === "running").length,
              backgroundWorktrees: tasks === undefined
                ? (task.status === "running" && task.worktree !== undefined ? 1 : 0)
                : tasks.filter((t) => t.status === "running" && t.worktree !== undefined).length,
            });
          },
          onBackgroundMerged: (event) => {
            handlers?.onStatus({
              bgTasks: backgroundRuntime === undefined ? 0 : backgroundRuntime.tasks.filter((task) => task.status === "running").length,
            });
            for (const name of event.eventNames) {
              try { schedulerService?.fireEvent(name); } catch { /* merge events are advisory */ }
            }
          },
          onTaskSettled: (event) => { laneReports.settled();
            // W1-01 — a lane settled: refresh the HUD's "N background" chip from the live roster
            // immediately (not just at the next turn boundary).
            handlers?.onStatus({
              bgTasks: backgroundRuntime === undefined ? 0 : backgroundRuntime.tasks.filter((t) => t.status === "running").length,
              backgroundWorktrees: backgroundRuntime === undefined
                ? 0
                : backgroundRuntime.tasks.filter((t) => t.status === "running" && t.worktree !== undefined).length,
            });
            // W4-09 — a lane settled: release the sleep hold once the last running lane drains (and,
            // if a turn is still active, this is a no-op — the turn keeps the hold).
            refreshSleepInhibitor();
            // W2-15 — route the settled lane through the notification policy; done work parked in a
            // worktree ALSO raises merge-pending (its result hasn't landed — /merge-task reviews it).
            notifyRouter({ kind: "lane-settled", laneId: event.task.id, status: event.status, task: event.task.task });
            if (event.status === "done" && event.task.worktree !== undefined) {
              notifyRouter({ kind: "merge-pending", taskId: event.task.id });
            }
            const settledLine = strictTaskToolCap ? undefined : settledLanes.add(event, currentSessionId(), wordsOfChats.admitsHelper); if (settledLine !== undefined && !stopped) handlers?.onMessage({ id: `lane-settled-${event.task.id}-${createIdentifierSuffix()}`, role: "system", text: settledLine }); const scheduler = schedulerService;
            if (scheduler === undefined) {
              return;
            }
            const causedByScheduledWork = scheduledBackgroundTaskIds.delete(event.task.id);
            for (const name of event.eventNames) {
              if (!suppressScheduledCoordinationEvent(scheduler, name, causedByScheduledWork)) scheduler.fireEvent(name);
            }
          },
          ...(omega.preActionAuthorizer !== undefined ? { preActionAuthorizer: omega.preActionAuthorizer } : {})
        }));
        if (background === undefined) return;
        backgroundRuntime = background;
        bindLiveTaskTreeTodoSource(controller, createLiveTaskTreeTodoReader(() => taskTreeReceipts.at(-1), () => background.tasks, taskTreeReceipts.at(-1)?.id));
        if (stopped) {
          // A signal can land while startup awaits provider/session setup. Do not continue wiring a
          // controller that is already terminal; close the newly constructed runtime immediately.
          void background.shutdown().catch(() => undefined);
          return;
        }

        // Phase U: a live process snapshot (background tasks + society + MCP) for the `/processes` manager.
        // GATE-CT-003 — the /processes manager's cancel now has a receipt to show, so show it
        // rather than dropping it: a cancel that reports nothing is indistinguishable from one that
        // never ran.
        cancelBackgroundTaskImpl = (id: string, onlyWhatIsLeft?: boolean) => {
          void background.cancelBackgroundTask(id, false)
            .then((receipt) => {
              const text = receipt.trim();
              if (text.length > 0 && (onlyWhatIsLeft !== true || /still stopping|worktree (?:kept|not released)|saved/u.test(text))) {
                h.onMessage({ id: `cancel-task-${id}-${createIdentifierSuffix()}`, role: "system", text });
              }
            })
            .catch(() => undefined);
        };
        autonomyTools.attachBackgroundRuntime(helpersForModel(background, wordsOfChats.admitsHelper, () => treesForModel().map(({ task }) => task)));
        let asyncGovernedChildren: ReturnType<typeof ownedGovernedChildren> | undefined;
        let asyncProcessSnapshotInFlight: Promise<ProcessSnapshot> | undefined;
        buildProcessSnapshot = () => ({
          backgroundTasks: background.tasks.filter((t) => t.bestOf?.hidden !== true).map((t) => {
            const approvalOrigin = [...pendingApprovals.values()]
              .find((pending) => pending.request.origin?.startsWith(`background lane ${t.id} ·`))?.request.origin;
            return {
              id: t.id,
              label: t.task,
              state: t.status,
              startedAt: t.startedAt,
              detail: t.target,
              attention: backgroundTaskAttention({ ...t, ...(approvalOrigin !== undefined ? { approvalOrigin } : {}) }),
            };
          }),
          // W2-05 — LIVE controller-owned shell children only. The process table can also include
          // detached test/runtime helpers, so it is not itself an ownership boundary.
          // f0000 — plus the shell work the controller itself knows is running (see liveShellJobs).
          shellJobs: (() => {
            const governed = asyncGovernedChildren ?? ownedGovernedChildren(readProcessTable());
            const sessionJobs = sessionShellJobs.list();
            const runningSessionJobs = sessionJobs.filter((job) => job.state === "running");
            // Persistent jobs expose their spawned pid when the sandbox has one. Remove those exact
            // process-table rows before adding the session-owned row, so `/ps` has one killable identity
            // instead of a `job_` row plus a duplicate `pid-` row. The command match is a fallback for
            // sandboxes that cannot expose a pid.
            const sessionGoverned = governed.filter((row) => runningSessionJobs.some((job) =>
              (job.pid !== undefined && job.pid === row.pid) ||
              (job.pid === undefined && row.command.includes(job.commandLine ?? job.command))
            ));
            const visibleGoverned = governed.filter((row) => !sessionGoverned.includes(row));
            return [
              ...liveShellJobs(visibleGoverned),
              ...sessionJobs.map((job): SnapshotShellJob => {
                const previous = sessionShellCursors.get(job.jobId) ?? { stdout: 0, stderr: 0 };
                const polled = sessionShellJobs.poll(job.jobId, previous);
                sessionShellCursors.set(job.jobId, polled.cursor);
                const output = rememberSessionShellOutput(job.jobId, `${polled.stdout}${polled.stderr}`);
                return {
                  id: job.jobId,
                  command: job.commandLine ?? job.command,
                  state: job.state === "exited" && job.exitCode === 0 ? "done" : job.state,
                  ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
                  startedAt: job.startedAt,
                  detail: "shell tool · chat session",
                  ...(output.length > 0 ? { output } : {})
                };
              }),
            ];
          })(),
          societyActive: (foregroundSocietyEpoch === turnEpoch && modelTurnActive) || societyLaneTree.summary().running > 0,
          // W1-09 — per-SERVER bridge truth for `/processes`: one row per configured/bridged server
          // (imported + LIVE tool count, or unavailable + why), not one always-green row per tool.
          // `loadedMcpServers` is the live connection set (reconnect adds, in-session disable removes),
          // so a server unloaded after startup honestly stops reading as running.
          mcpServers: ((): SnapshotMcpServer[] => {
            const liveToolCount = (name: string): number =>
              // REVIEW-23: match by the NORMALIZED bridge prefix (exotic chars → '_'), not the raw name.
              [...toolRuntime.mcpToolNames].filter((t) => isToolOfMcpServer(t, name)).length;
            // W3-03 — overlay the supervised lifecycle when the server is loaded (an unloaded/disabled
            // server keeps its explicit W1-09 "unloaded" row; the breaker still gates its reconnect).
            const withLifecycle = (row: SnapshotMcpServer): SnapshotMcpServer => {
              const life = mcpSupervisor.lifecycle(row.name);
              if (life === undefined) return row;
              return {
                ...row,
                lifecycle: life.state,
                ...(life.retryAfterSeconds !== undefined ? { retryAfterSeconds: life.retryAfterSeconds } : {}),
                ...(life.toolCount !== undefined ? { toolCount: life.toolCount } : {}),
                ...(life.lastError !== undefined && row.error === undefined ? { error: safeTuiError("TUI-MCP-001", `MCP server ${row.name}`) } : {}),
              };
            };
            const rows = new Map<string, SnapshotMcpServer>();
            for (const d of toolRuntime.mcpDiagnostics) {
              const key = d.name.toLowerCase();
              rows.set(key, loadedMcpServers.has(key)
                ? withLifecycle({ name: d.name, status: "imported", toolCount: liveToolCount(d.name) })
                : connectingMcp.has(key)
                  ? withLifecycle({ name: d.name, status: "unavailable" })
                : turnedOffMcpServers.has(key)
                  ? { name: d.name, status: "off", detail: `off — /mcp enable ${d.name} turns it on again` }
                : d.status === "imported"
                  ? { name: d.name, status: "unavailable", detail: `unloaded — /mcp enable ${d.name} re-loads it` }
                  : { name: d.name, status: "unavailable", ...(d.error !== undefined ? { error: safeTuiError("TUI-MCP-001", `MCP server ${d.name}`) } : {}) });
            }
            for (const key of loadedMcpServers) {
              // Bridged AFTER startup (`/mcp add` + reconnect) — no startup diagnostic exists.
              if (!rows.has(key)) rows.set(key, withLifecycle({ name: key, status: "imported", toolCount: liveToolCount(key) }));
            }
            return [...rows.values()];
          })(),
          // Phase V.4 — surface active scheduled tasks in the Phase U process panel (inspect/cancel).
          scheduled: (schedulerIfReadable()?.list() ?? [])
            .filter((task) => task.status === "pending" || task.status === "recurring" || task.status === "monitoring" || task.status === "waiting")
            .map((task) => {
              const next = nextFireOf(task);
              return {
                id: task.id,
                label: task.prompt.length > 50 ? task.prompt.slice(0, 47) + "…" : task.prompt,
                state: task.status,
                ...(next !== undefined ? { nextRunAt: new Date(next).toISOString() } : {})
              };
            }),
        });
        buildProcessSnapshotAsync = () => {
          if (asyncProcessSnapshotInFlight !== undefined) {
            return asyncProcessSnapshotInFlight;
          }
          const snapshot = (async (): Promise<ProcessSnapshot> => {
            // Keep the async process-table result scoped to this one snapshot; the legacy sync method
            // remains for non-panel callers and test controllers.
            asyncGovernedChildren = await ownedGovernedChildrenAsync();
            try {
              return buildProcessSnapshot!();
            } finally {
              asyncGovernedChildren = undefined;
            }
          })();
          asyncProcessSnapshotInFlight = snapshot.finally(() => { asyncProcessSnapshotInFlight = undefined; });
          return asyncProcessSnapshotInFlight;
        };

        // W1-01 — bind the context-ledger status feed: measure the LIVE prompt inputs (agent
        // instructions · pinned files · history · tool schemas), snapshot the ledger, and hand
        // every status frame contextUsed/contextMax + the composition + the live lane count.
        // Tool schemas are cached by tool count (they only change on reconnect/forge growth).
        let toolSchemaCharsCache: { count: number; chars: number } | undefined; // the number of tools counted
        const charsOf = (counted: readonly ToolDefinition[]): number =>
          counted.reduce((sum, t) => sum + t.name.length + t.description.length + JSON.stringify(t.inputSchema).length, 0);
        const toolSchemaChars = (): number => {
          const counted = toolsCountedInWindow(liveToolSurface, tools, liveProvider);
          if (toolSchemaCharsCache?.count !== counted.length) toolSchemaCharsCache = { count: counted.length, chars: charsOf(counted) };
          return toolSchemaCharsCache.chars;
        };
        let sentToolCharsCache: typeof toolSchemaCharsCache;
        const sentToolChars = (): number => {
          const sent = liveToolSurface === undefined ? tools : chatToolSurfaceVisibleTools(liveToolSurface, tools);
          if (sentToolCharsCache?.count !== sent.length) sentToolCharsCache = { count: sent.length, chars: charsOf(sent) };
          return sentToolCharsCache.chars;
        };
        let windowQuestion: Promise<boolean> | undefined;
        contextHudFields = () => {
          contextLedger.setModel(model, liveProvider, overlayVendor());
          // Reading the window asks a local server for it: show the answer when it comes.
          const question = servedContextWindowQuestion(liveProvider?.limits);
          if (question !== undefined && question !== windowQuestion) {
            windowQuestion = question;
            void question.then((changed) => { if (changed && !stopped) handlers?.onStatus(contextHudFields()); });
          }
          const beside = {
            system: agent !== undefined ? agent.spec.instructions.length : 0,
            // Pinned files are re-read into the prompt each turn — estimate from file size (bytes≈chars).
            pins: pinnedContexts.reduce((sum, pin) => {
              try { return sum + statSync(path.resolve(options.workspaceRoot, pin.path)).size; } catch { return sum; }
            }, 0),
            toolSchemas: toolSchemaChars(),
          };
          charsBesideHistory = beside.system + beside.pins + beside.toolSchemas;
          contextLedger.setCharCounts({
            ...beside,
            history: historyCharCount.value,
            recalledMemory: turnRecalledMemoryChars,
            loadedSkills: turnLoadedSkillChars,
            sentToolSchemas: sentToolChars(),
          });
          const snap = contextLedger.snapshot();
          const requestIsCurrent =
            lastRequestAtMs !== undefined &&
            lastRequestRouteKey === cacheRouteKey() &&
            lastRequestSessionId === currentSessionId();
          return {
            contextUsed: snap.used,
            contextMax: snap.max,
            contextSegments: snap.composition,
            workspacePath: options.workspaceRoot,
            bgTasks: background.tasks.filter((t) => t.status === "running").length,
            backgroundAttention: backgroundAttentionSummary(),
            cacheWriteTracking: liveProvider?.cacheWriteTtl !== undefined,
            ...(liveProvider?.cacheWriteTtl !== undefined ? { cacheWriteTtl: liveProvider.cacheWriteTtl } : {}),
            lastRequestAtMs: requestIsCurrent ? lastRequestAtMs! : -1,
            backgroundWorktrees: background.tasks.filter((t) => t.status === "running" && t.worktree !== undefined).length,
          };
        };

        const healthRuntime = createChatHealthRuntime({
          workspaceRoot: options.workspaceRoot, projectId: session.projectId, sessionId: session.sessionId, getSessionId: currentSessionId,
          tools, mcpToolNames: toolRuntime.mcpToolNames, mcpConfigured: rt.config.mcpServers?.length ?? 0, mcpNotes: toolRuntime.mcpNotes,
          memoryStore: options.io.memory === undefined ? resolveMemoryStorePath(options.args, options.workspaceRoot, options.io.env ?? process.env) : "injected",
          sessionStore: options.io.sessionStore === undefined ? resolveSessionStorePath(options.args, options.workspaceRoot, options.io.env ?? process.env) : "injected",
          setupConfigured: rt.config.setup?.completedAt !== undefined, preactionDeny: omega.preactionDeny,
          ...(options.io.env !== undefined ? { env: options.io.env } : {}),
          ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}),
          getAgentId: () => agent!.spec.id, getModel: () => model,
          getProviderId: () => activeProvider,
          getSystemPrompt: () => agent?.spec.instructions ?? "",
          getTurn: () => turn, getHistory: () => history, getCost: () => sessionCost, getSentinel: () => sentinel.status,
          getBackgroundTasks: () => background.tasks, getLastRunId: () => lastRunOutput?.id,
          getLastTraceEvents: () => lastTraceSink?.events.length ?? 0, getRealtimeAttachment: () => realtimeAttachment,
          getPinnedContexts: () => pinnedContexts, getOperator: () => operatorSnapshot(operatorState),
          ...(toolRuntime.getShellReadinessFailure !== undefined ? { getShellReadinessFailure: toolRuntime.getShellReadinessFailure } : {})
        });

        const liveEnv = options.io.env ?? process.env;
        liveMcpSmartRoutingFn = () => toolRuntime.mcpSmartRouting;
        liveVerifyTree = createVerifyTreeController({
          initialMode: resolveVerifyTreeMode({ args: options.args, env: liveEnv, config: rt.config }),
          env: liveEnv,
          persistToUserConfig: options.io.provider === undefined
        });
        const explicitMemoryStorePath = valueAfter(cfgArgs, "--memory-store");
        const memoryScopedTuiTrajectories =
          explicitMemoryStorePath !== undefined && rt.config.trajectdb?.storePath === undefined
            ? path.join(path.dirname(path.resolve(options.workspaceRoot, explicitMemoryStorePath)), "trajectories.jsonl")
            : undefined;
        const vitestIsolatedTuiTrajectories =
          memoryScopedTuiTrajectories === undefined
          && process.env["VITEST"] !== undefined
          && options.io.env?.["OMEGA_HOME"] === undefined
          && options.io.env?.["HOME"] === undefined
          && rt.config.trajectdb?.storePath === undefined
          && userId === undefined
            ? path.join(options.workspaceRoot, ".omega", "trajectories.jsonl")
            : undefined;
        wordsOfChats.whenThePlaceChanges(() => { forgetEpisodes(omega.app.runtime.embodiment?.memory); runActivityLedger.forgetRequests(); }); liveTrajectDb = pastTurnsWithoutDeletedChats(pastTurnsWithPlace(createTrajectDbBridge({
          workspaceRoot: options.workspaceRoot,
          env: liveEnv,
          ...(userId !== undefined ? { userId } : {}),
          ...(rt.config.trajectdb !== undefined ? { config: rt.config.trajectdb } : {}),
          ...(memoryScopedTuiTrajectories !== undefined
            ? { storePath: memoryScopedTuiTrajectories }
            : vitestIsolatedTuiTrajectories !== undefined
              ? { storePath: vitestIsolatedTuiTrajectories }
              : {}),
          persistConfig: options.io.provider === undefined, notice: (text) => handlers?.onMessage({ id: `past-turns-${createIdentifierSuffix()}`, role: "system", text })
        }), wordsOfChats), memory, () => lookForDeletion());
        if (
          options.io.provider === undefined
          || liveEnv["OMEGA_TRAJECTDB_URL"] !== undefined
          || (rt.config.trajectdb !== undefined && ownField(rt.config.trajectdb, "url") !== undefined)
        ) {
          void liveTrajectDb.warmupAutoDetect();
        }
        liveLivingMemory = createLivingMemoryCoordinator({
          memory,
          projectId: session.projectId,
          workspaceRoot: options.workspaceRoot,
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {}),
          enabled: resolveLearningEnabled(cfgArgs),
          dreamStateDir: path.join(options.workspaceRoot, ".omega"),
          trajectDb: liveTrajectDb
        });
        void liveLivingMemory.refreshDreamHistory();

        const composition = createChatSlashComposition({ anotherChat: () => { wordsOfChats.anotherChat(); forgetEpisodes(omega.app.runtime.embodiment?.memory); }, chatOpened: wordsOfChats.chatOpened, onChatDeleted: () => { unfinishedTurn.wipe(); besideChat.forget(); for (const wipe of teamWipes) wipe(); }, forgetResults: (sessionId, deletedAt) => { settledLanes.forget(sessionId, deletedAt); jobsForModel.forget(sessionId, deletedAt); }, goalRun: goalLoop, getSocietyAuto: () => societyAutoMode, getHardBudget: () => tuiHardBudget,
          args: options.args, cfgArgs, io: captureIo, promptIo: captureIo, json: false, isTty: true,
          // `/review --independent`: the fresh-context reviewer is not part of this build. The flag says so
          // and queues a normal review in this conversation. Its runner is ../independent-review-live.ts; to
          // wire it, pass it here as `independentReviewer`, made with the workspace root, the provider that
          // answers now (so a review follows a `/model` switch), the delegation wiring and the id of the
          // session it is asked in.
          //
          // Esc / Ctrl-C / /stop: the dispatching command's own cancel, read from its scope at call
          // time — never a global, so a `/cost` beside a `/delegate` cannot pick up the other's stop.
          getSignal: () => commandScopes.current()?.signal,
          onBackgroundTaskFollowOutput: (text) => {
            if (text.trim().length > 0) handlers?.onMessage({ id: `bg-follow-${createIdentifierSuffix()}`, role: "system", text });
          },
          getSessionSpend: () => sessionSpendFn(), // an automatic fold's helper call counts toward /cost and the budgets
          getGatewayMonthlyQuota: () => loadGatewayAuth(liveEnv)?.monthlyQuota,
          // OMEGA-QA-042 — readline is not in play, but Ink's raw-mode reader is: name the layer
          // so /terminal-setup reports the capability this session actually has.
          usingReadline: false, inputLayer: "ink" as const, contextWords: () => { const { used, max, composition } = contextLedger.snapshot(); return composition?.windowKnown === false ? "" : contextNow({ contextUsed: used, contextMax: max, contextSegments: composition })?.words; }, rich: true, activityIndicatorEnabled: false,
          // `/help all` and `/help <name>` list this view's own commands, in this view's words.
          surfaceCommands: tuiNativeHelpCommands(),
          workspaceRoot: options.workspaceRoot, projectId: session.projectId, sessionId: session.sessionId,
          ...(userId !== undefined ? { userId } : {}),
          config: rt.config, browserOriginPolicy: toolRuntime.browserOriginPolicy, provider: startupProvider,
          ...(toolRuntime.getShellReadinessFailure !== undefined ? { getShellReadinessFailure: toolRuntime.getShellReadinessFailure } : {}),
          chatVendor: rt.chatVendor, app: omega.app, tools,
          mcpToolNames: toolRuntime.mcpToolNames, mcpNotes: toolRuntime.mcpNotes, mcpDiagnostics: toolRuntime.mcpDiagnostics,
          getMcpServers: liveMcpServerConfig, getMcpDiagnostics: liveMcpDiagnostics,
          getMcpSmartRouting: liveMcpSmartRoutingFn,
          verifyTree: liveVerifyTree,
          getEgressHosts: () => [...sessionEgressHostSources.keys()].sort(),
          getEgressHostEntries: () => snapshotEgressHostEntries(sessionEgressHostSources),
          trajectDb: liveTrajectDb,
          livingMemory: liveLivingMemory,
          mentionSandbox: toolRuntime.mentionSandbox,
          previewInputCost: async (input) => {
            const price = chatModelPrice(activeProviderId, liveProvider?.route?.providerId);
            return estimateInputPreview(input, toolRuntime.mentionSandbox, price, price === undefined ? "price unknown for this model" : undefined);
          },
          memory, operatorState, getEffortRoute: liveEffortRoute, goOnWithRoute: async (route) => {
            const env = runningChatEnvironment(options.workspaceRoot, options.io);
            if (options.io.provider !== undefined || autoModelMode || environmentNamesRoute(env) || sameSessionRoute(liveRoute(), route)) return undefined;
            const barred = await barredRoute(route, options.workspaceRoot, env, options.io);
            const switched = barred !== undefined ? { ok: false as const, reason: barred } : await switchLiveModel(route.provider, route.model, "model switched", { own: route });
            return switched.ok ? sessionRouteKept(route, env, options.workspaceRoot) : sessionRouteLost(route, switched.reason, liveRoute());
          },
          keepRouteIn: async (store, id, env) => {
            const route = liveRoute(), place = wordsOfChats.goesTo();
            if (route !== undefined && place !== AT_A_PROVIDER) await saveSessionRoute(store, id, route, env, place);
          },
          openWhereItRan: async (route, id, check) => {
            const env = runningChatEnvironment(options.workspaceRoot, options.io), now = liveRoute();
            const place = autoModelMode ? AT_A_PROVIDER : wordsOfChats.goesTo();
            if (options.io.provider !== undefined || mayOpenAt(route, place, env)) return undefined;
            const mayChange = !check && !autoModelMode && !environmentNamesRoute(env);
            const today = placeOfModel(route.provider, route.model, env);
            const barred = !mayChange ? undefined : mayOpenAt(route, today, env) ? await barredRoute(route, options.workspaceRoot, env, options.io) : `${route.provider} is another server today`;
            const switched = !mayChange || barred !== undefined ? { ok: false as const, reason: barred } : await switchLiveModel(route.provider, route.model, "model switched", { own: route });
            return switched.ok ? { line: sessionRouteKept(route, env, options.workspaceRoot) } : { stays: sessionRouteStays(route, id, now?.provider ?? activeProvider, env, { inChat: true, place, ...(switched.reason === undefined ? {} : { why: switched.reason }) }) };
          },
          // DEFECT C — `/browser take|give|close`. Present only when this session actually owns a
          // provider, so the command tells the truth on surfaces that have no browser.
          ...(toolRuntime.browserProfile !== undefined
            ? { getBrowserProfile: () => toolRuntime.browserProfile }
            : {}),
          ...(toolRuntime.browserProvider !== undefined
            ? {
                getBrowserTakeover: () => ({
                  visible: toolRuntime.browserVisible,
                  take: () => { toolRuntime.browserProvider!.lockAgentInput(); },
                  give: () => { toolRuntime.browserProvider!.unlockAgentInput(); },
                  held: () => toolRuntime.browserProvider!.isAgentInputLocked(),
                  close: () => toolRuntime.browserProvider!.close().catch(() => undefined),
                }),
              }
            : {}),
          sessionStore: session.sessionStore, sessionRecord: session.sessionRecord, history, historyCharCount,
          restoredInputHistoryEntries: session.restoredInputHistory.length, sessionCost,
          getChatUsageAccounting: readCurrentUsageAccounting,
          resetChatUsageAccounting: resetUsageAccounting,
          restoreChatUsageAccounting: applyUsageAccounting,
          sentinel,
          // GATE-CMP-008 — these were hardcoded `undefined`, so `/config` reported "budgets: none
          // configured" to a user who had just launched with `--cost-budget-usd 5`.
          sentinelTokenBudget, sentinelCostBudgetUsd,
          maxRetries: resolveMaxRetries(cfgArgs, options.io.env ?? process.env), learningEnabled: resolveLearningEnabled(cfgArgs),
          rsiEnabled: liveRsiEnabled, flagshipOrgans: omega.flagshipOrgans, forgeEnabled: omega.forgeEnabled, forgeTools: omega.forgeTools,
          preactionDeny: omega.preactionDeny, editUndoStack: structuredEditUndoStack, editRedoStack: structuredEditRedoStack,
          getEditStackSize: () => structuredEditUndoStack.length,
          onClearEditUndoStack: () => { shellWriteTurns.length = 0; filesRead.clear(); },
          ...(omega.rewindCheckpoints !== undefined ? { rewindCheckpoints: omega.rewindCheckpoints } : {}),
          invalidateContextLedger: () => { contextLedger.invalidateReportedPromptTokens(); },
          onRewind: ({ remainingTurns, filesRestored }) => {
            if (!filesRestored) return; // the files are as they were, so /undo still has them
            while (shellWriteTurns.length > 0 && shellWriteTurns[shellWriteTurns.length - 1]!.turn > remainingTurns) {
              shellWriteTurns.pop();
            }
          },
          backgroundRuntime: background, backgroundTasks: background.tasks, taskTreeReceipts, pinnedContexts, onTaskTreeStarted: (ids) => { for (const id of ids) taskTreesStartedHere.add(id); },
          getProviderUsageStatus: () => lastProviderUsageStatus,
          getOrchestrationRuns: () => autonomyTools.orchestrationRuns, // /scripts
          getSocietyLanes: () => societyLaneTree.summary(),
          persistPinnedContexts: () => persistPinnedContexts(session.sessionStore, resolveLiveChatSessionRecordId(session.sessionStore, session.sessionRecord.id), pinnedContexts),
          healthRuntime,
          // W1-03 — /queue (and the /now·/activity chips) read + mutate the REAL TUI queue: the same
          // instance the App renders, alt+↑-pops, and drains one-per-turn-completion.
          getActiveTurnQueueSnapshot: () => turnQueue.snapshot(),
          removeActiveTurnQueueItem: (id) => turnQueue.remove(id),
          editActiveTurnQueueItem: (id, text) => turnQueue.edit(id, text),
          moveActiveTurnQueueItem: (id, position) => turnQueue.move(id, position),
          clearActiveTurnQueue: () => turnQueue.clear(),
          restoreActiveTurnQueue: queuePersistence.switchTo,
          handOverActiveTurnQueue: queuePersistence.handOver, // /cd
          backgroundCommands: { // /restart
            running: runningShellJobs,
            end: endShellJobs
          },
          getModel: () => model, setModel: (next) => { model = next; }, requestedModel: { get: () => requestedModel, set: (next) => { requestedModel = next; } },
          autoModel: {
            get: () => autoModelMode,
            set: (next) => {
              autoModelMode = next;
              handlers?.onStatus({ autoModel: autoModelMode });
            },
            getPerformance: () => autoModelOutcomes.performance(),
          },
          getActiveProviderId: () => activeProviderId, setActiveProviderId: (next) => { activeProviderId = next; },
          resolveCompactionProvider: async (target) => {
            // Compaction stays on the active route where a second route could escape a session guarantee: the
            // Terminal-Bench release route, and the --max-budget-usd cap, which prices the active route's calls.
            if (summariesKeepChatModel({ ...providerDeadlinePolicy, budgetUsd: tuiHardBudgetFlag.budgetUsd })) return undefined;
            const resolved = await resolveTuiProviderRebind({
              vendor: activeProvider,
              model: target,
              workspaceRoot: options.workspaceRoot,
              env: options.io.env ?? process.env,
              cwd: options.workspaceRoot,
              ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}), maxRetries: providerRetryMaxRetries,
            });
            if (!resolved.ok) return { refused: resolved.reason };
            // models.json (a user's or a trusted project's) names this model, so the managed policy decides as for /model.
            // The summary goes to no other key or account than the chat itself.
            const rulesRefuse = rebindCheck(resolved.rebind);
            const refused = rulesRefuse() ?? await otherCredentialRefusal(resolved.rebind, true);
            if (refused !== undefined) return { refused };
            rulesInUse.admit(resolved.rebind.provider, () => rulesRefuse());
            // A fresh provider for this summary only: gated and retried like every live call, but never the session's
            // route (no /effort or /fast bookkeeping, and no reasoning level chosen for the active model). Its calls are
            // counted like every other, at this model's price.
            const { model: fastModel, provider: fast, providerId } = resolved.rebind;
            const fastCalls = meterCallsOn(() => ({ providerId, model: fastModel, route: fast.route }));
            return { model: fastModel, provider: guardLiveProvider(fastCalls.wrapProvider(fast), fast) };
          },
          // /status, /config and /doctor read the route a live /model switch committed, not the startup --backend.
          getActiveRoute: () => ({ backend: activeBackend, provider: activeProvider }),
          prepareProvider: prepareLiveProvider,
          getProvider: sessionProvider,
          setProvider: (next) => {
            liveProvider = next;
            committedLiveProvider = next;
            const scope = commandScopes.current();
            if (scope !== undefined) { scope.providerRebound = true; }
          },
          switchModel: async (target) => {
            const result = await switchLiveModel(activeProvider, target, "model switched", { requestedName: target });
            return result.ok
              ? { ok: true, model: result.model, providerId: result.providerId }
              : { ok: false, reason: result.reason };
          },
          getAgent: () => agent!, ...(liveMemoryBlockSend !== undefined ? { getMemoryBlockSend: () => liveMemoryBlockSend! } : {}), setAgent: (next) => { // /context reads the send the turns make
            const adopted = adoptLiveAgent(next);
            omega.app.registerAgent(adopted);
          },
          getProjectInstructionText: () => projectInstructionText,
          getProjectInstructionStatus: () => (liveInstructionTrustChanged() ? rebuildProjectInstructions() : projectInstructionStatus), // a decision saved by another chat
          // GATE-CMP-019 — the RELOAD path dropped the trust gate the first read applies, so `/instructions reload` in a
          // reduced directory folded the untrusted repo files straight back into the system prompt. It shares the
          // trust-gated rebuild (fresh posture read) with the trust card.
          reloadProjectInstructions: rebuildProjectInstructions,
          getTurn: () => turn, setTurn: (next) => { turn = next; },
          getLastAssistantMessage: () => lastAssistantMessage, setLastAssistantMessage: (next) => { lastAssistantMessage = next; },
          getLastRunOutput: () => lastRunOutput, setLastRunOutput: (next) => { lastRunOutput = next; },
          getLastTraceSink: () => lastTraceSink, setLastTraceSink: (next) => { lastTraceSink = next; },
          getLastCognitionClass: () => undefined, setLastCognitionClass: () => {},
          // `/debug` replays this session's redacted failures. Always supplied by the live TUI, so an
          // empty array honestly means "nothing failed", not "nobody was recording".
          getRecentFailures: () => [...recentFailures],
          getRealtimeAttachment: () => realtimeAttachment, setRealtimeAttachment: (next) => { realtimeAttachment = next; },
          setPendingBackgroundMerge: (next) => { pendingBackgroundMerge = next; },
          // `/route --json` (and the TUI's `/workflow --json`) report the route this session will
          // actually take — the same resolved mode the TUI's `/workflow` shows, society flags included.
          getWorkflowOverride: () => resolveChatWorkflowRouteMode({
            override: workflowRouteState.getMode(),
            societyModeOn,
            societyAutoMode,
            societyElasticMode,
          }),
          setWorkflowOverride: workflowRouteState.setMode,
          getLastWorkflowReceipt: () => lastWorkflowReceipt,
          setLastWorkflowReceipt: (next) => {
            lastWorkflowReceipt = next;
            if (sessionStore !== undefined && sessionRecordId !== undefined) {
              const liveRecordId = liveChatSessionRef(sessionStore)?.recordId ?? sessionRecordId;
              void persistWorkflowReceipt(sessionStore, liveRecordId, next);
            }
          }
        });

        setOwnSlashCommands(composition.ownCommands); isReservedWorkflowCommand = (command) => !resolvesToSavedWorkflow(composition.registry, command, command) && savedWorkflowTokenReserved(composition.registry, command);
        runsSavedWorkflowFn = (line, command) => resolvesToSavedWorkflow(composition.registry, line, command);
        resolveSlashResultChannel = (line: string) => composition.registry.resolve(line)?.command.resultChannel;
        // The composer asks while it draws, so the disk is not asked here: the names of the skills are those of the last
        // look of the App. One name is looked up once for each such look, and what cannot be told means "no".
        let answered: { readonly token: string; readonly yes: boolean; readonly names: ReadonlySet<string> } | undefined;
        answersSlashImpl = (token) => {
          const names = composition.ownCommands.names();
          if (answered?.token !== token || answered.names !== names) {
            let yes = false;
            try {
              yes = composition.registry.resolveRegistered(token, true) !== undefined || names.has(token);
            } catch {
              // Enter then does what the menu says, as for a name that no command has.
            }
            answered = { token, yes, names };
          }
          return answered.yes;
        };
        liveRegisteredSlashCommandsFn = () => [
          ...new Set([
            ...TUI_NATIVE_COMMANDS.map((command) => command.name),
            ...composition.registry.palette().map((entry) => entry.name),
          ]),
        ];
        refreshLiveSelfAwareness?.();
        // The model turn a command asks for is ITS OWN: the shared composition context reads and
        // writes `pendingTurnInput` through the dispatching command's scope, so a second command
        // running beside it can neither take nor drop it.
        Object.defineProperty(composition.context, "pendingTurnInput", {
          configurable: true,
          enumerable: true,
          get: () => commandScopes.current()?.pendingTurnInput,
          set: (next: string | undefined) => {
            const scope = commandScopes.current();
            if (scope !== undefined) { scope.pendingTurnInput = next; }
          },
        });
        Object.defineProperty(composition.context, "replaceLatestTurn", {
          configurable: true,
          enumerable: true,
          get: () => commandScopes.current()?.replaceLatestTurn,
          set: (next: boolean | undefined) => {
            const scope = commandScopes.current();
            if (scope !== undefined) { scope.replaceLatestTurn = next; }
          },
        });
        dispatchSlashImpl = async (line: string, autoCompactionSignal?: AbortSignal) => {
          const slashToken = line.trim().startsWith("/") ? line.trim().split(/\s+/u)[0]!.toLowerCase() : undefined; if (slashToken !== undefined && READS_THE_CONVERSATION.has(slashToken)) await lookForDeletion(); if (!modelTurnActive) memoryWorkBegins(memory);
          if (slashToken !== undefined) {
            const tuiTel = getTelemetryClient({ env: options.io.env ?? process.env, workspaceRoot: options.workspaceRoot, isTty: true });
            tuiTel.capture("tui_slash_command", { command_name: slashToken, success: true, surface: "tui" });
            if (slashToken === "/resume" || slashToken === "/fork" || slashToken === "/export") {
              tuiTel.capture("tui_session_lifecycle", { action: slashToken.slice(1), surface: "tui" });
            }
          }
          const output = currentCommandOutput();
          // OMEGA-QA-011 — a cancelled wizard must not poison the next command. Re-arm only when this
          // is the ONLY dispatch in flight: re-arming rejects an open question, and a second command
          // (the 70% compaction forecast in a turn's settle tail, a drained queue item) must not
          // cancel a `/setup wizard` question the user is still answering.
          if (slashDispatches.live().length <= 1) { slashQuestions.reset(); }
          const matched = await composition.registry.dispatch(line, autoCompactionSignal === undefined
            ? composition.context : { ...composition.context, autoCompactionSignal }).catch((error: unknown) => { if (!answeredMemoryProblem(error, line, { io: captureIo, json: false, endsChat: false })) throw error; return true; });
          // D12 — an unregistered command used to fall silently to "(no output)". When the registry
          // reports no match AND nothing was written, surface the real unknown-command card ("did you
          // mean /x?") so typos and mode-only commands (/backend, /modelswitch, /eff, /connectors) tell
          // the user what happened instead of confidently printing nothing.
          if (matched === false && output.length === 0) {
            output.push(renderUnknownSlashCommand(line, composition.registry.palette(), {}));
            // F2 — tell the TUI the registry did not know this line, so a sentence that merely began
            // with `/` can go back into the composer instead of being lost. Hosted refusals are answers.
            if (!isHostedBackendUnavailableToken(line.trim().split(/\s+/)[0] ?? "")) { handlers?.onUnknownSlash?.(line); }
          }
          if (commandScopes.current()?.providerRebound === true) {
            activeOpenAiAuthRoute = await resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
              provider: activeProvider,
              source: activeProviderSource,
              env: options.io.env ?? process.env,
            });
          }
          const pendingTurnInput = composition.context.pendingTurnInput; sentAgainPrompt = pendingTurnInput; sentByCommand = pendingTurnInput === undefined ? undefined : { line, prompt: pendingTurnInput };
          if (pendingTurnInput !== undefined && composition.context.replaceLatestTurn === true) {
            replacingTurnPrompt = pendingTurnInput;
          }
          // A backend command may have changed the model/provider (e.g. `/model`, which rebinds via switchModel →
          // setModel/setActiveProviderId) — re-emit status so the bottom HUD reflects the new model immediately.
          // W1-01: a backend command may also have changed context pressure (`/compact`, `/pin`) —
          // refresh the ledger-fed fields in the same frame so the bar drops the moment compaction lands.
          handlers?.onStatus({ model, requestedModel, providerId: activeProviderId, vendor: activeProvider, keylessFallback, mode: modeFn(), ...effortStatusFn(), statusline: statuslineFn(), workflowReceipt: lastWorkflowReceipt, ...contextHudFields() });
          return pendingTurnInput;
        };

        // `!cmd` quick-shell parity (Gemini CLI / Claude Code) — runs through the REAL governed sandbox.
        // `!cmd` is an explicit operator action. The release boundary applies to agent-dispatched
        // terminal mutations; this path retains only normal cleanup observation.
        mentionSandbox = wrapGovernedSandbox(toolRuntime.mentionSandbox, "operator-terminal"); for (const [name, value] of chatSecrets) giveChatSecret(mentionSandbox, name, value);
        const typedFolder = createTypedFolder(options.workspaceRoot);
        runShellImpl = async (cmd: string, signal?: AbortSignal, onNoResult?: (how: QuickShellNoResult) => void) => {
          currentCommandOutput().length = 0;
          await handleQuickShell({
            command: cmd,
            sandbox: mentionSandbox!,
            folder: typedFolder,
            io: captureIo,
            json: false,
            // NOT a tty. `isTty` controls exactly one thing in handleQuickShell
            // (input-workflow.ts:151): whether to run the line-mode activity spinner. That spinner
            // repaints in place with `\r` + erase-to-EOL, which needs a real terminal where it owns
            // the last line — and `captureIo.stdout` is a BUFFER whose contents become the command's
            // rendered output. Measured: `!sleep 18` pushed 76 frames into the capture buffer and they
            // rendered as the command's output, so switching sessions mid-run left a wall of
            // "running sleep 18 15s | sandboxed" in the transcript. The `\r` cannot overwrite
            // anything inside an array of strings. The TUI already draws its own working indicator.
            isTty: false, ...(onNoResult !== undefined ? { onNoResult } : {}), onPrinted: (line, printed) => settledLanes.typed(line, printed, currentSessionId(), wordsOfChats.goesTo(), namesPrivateFile(line)),
            escalation: quickShellEscalation,
            confirm: (request) => captureIo.confirm!({ ...request, ...(signal !== undefined ? { signal } : {}) }),
            // T5 — Esc reaches the spawned process through this signal (and, if Esc lands while the
            // risk confirmation is still open, stops the command before it is ever spawned).
            ...(signal !== undefined ? { signal } : {})
          });
        };

        turnMaxRetries = resolveMaxRetries(cfgArgs, options.io.env ?? process.env); // W1-02 — same budget the line-mode retry honors
        turnRetryWindowMs = resolveRetryWindowMs(cfgArgs, options.io.env ?? process.env);
        runTurn = async (
          input,
          signal,
          ownerId,
          receiptTurn,
          recoveryReadOnly = false,
          receiptOrigin,
          allowedToolNames,
          initialToolChoice,
          toolCallBudgetOverride,
          suppressAutomaticConversationWrites = false,
          initialReasoningEffort,
        ) => {
          assertControllerHeldAdmission();
          if (!sessionUsesInjectedProvider && isCredentialCheckedVendor(activeCredentialVendor)) {
            const turnEnv = options.io.env ?? process.env;
            if (activeCredentialInvalidatedReason !== undefined || liveProvider === undefined) {
              const refreshed = await resolveLiveCredentialSnapshot(activeCredentialVendor, turnEnv).catch(() => undefined);
              if (refreshed?.present === false) throw new SignedOutError(activeCredentialVendor, signInAgainLine(vendorForBackend(activeCredentialVendor) ?? activeCredentialVendor));
              if (refreshed === undefined) {
                throw new Error(
                  activeCredentialInvalidatedReason ??
                    `Credentials for "${activeCredentialVendor}" were signed out or removed. Run /login ${activeCredentialVendor} or /model to choose another configured provider.`
                );
              }
              const rebound = await resolveTuiProviderRebind({
                vendor: activeCredentialVendor,
                model, modelRoute: activeModelRoute,
                env: turnEnv,
                workspaceRoot: options.workspaceRoot,
                ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {})
              });
              if (!rebound.ok) {
                throw new Error(rebound.reason);
              }
              const policyRefusal = permittedRebind(rebound.rebind, "Model rebind") ?? await otherCredentialRefusal(rebound.rebind);
              if (policyRefusal !== undefined) {
                liveProvider = undefined;
                committedLiveProvider = undefined;
                activeCredentialSnapshot = undefined;
                activeCredentialInvalidatedReason = policyRefusal;
                handlers?.onModelOptions(modelOptions());
                handlers?.onStatus({ statusLabel: awaitsModelChoice() ? "signed out — /login to reconnect" : "blocked by managed policy" });
                throw awaitsModelChoice() ? new SignedOutError(activeCredentialVendor, policyRefusal) : new Error(policyRefusal);
              }
              await bindLiveProviderRebind(rebound.rebind);
              activeCredentialSnapshot = refreshed;
            } else {
              const credCheck = await checkLiveCredentialBeforeTurn({
                vendor: activeCredentialVendor,
                previousSnapshot: activeCredentialSnapshot,
                env: turnEnv
              });
              if (credCheck.status === "removed") {
                liveProvider = undefined;
                committedLiveProvider = undefined;
                activeCredentialSnapshot = undefined;
                activeCredentialInvalidatedReason = credCheck.reason;
                handlers?.onModelOptions(modelOptions());
                handlers?.onStatus({ statusLabel: "signed out — /login to reconnect" });
                throw new SignedOutError(activeCredentialVendor, signInAgainLine(vendorForBackend(activeCredentialVendor) ?? activeCredentialVendor));
              }
              if (credCheck.status === "changed" || !(await signedOutGate.allows(providerCredential(liveInnerProvider)))) { // or the same key was removed and saved again
                const rebound = await resolveTuiProviderRebind({
                  vendor: activeCredentialVendor,
                  model, modelRoute: activeModelRoute,
                  env: turnEnv,
                  workspaceRoot: options.workspaceRoot,
                  ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {})
                });
                if (!rebound.ok) {
                  liveProvider = undefined;
                  committedLiveProvider = undefined;
                  activeCredentialSnapshot = undefined;
                  activeCredentialInvalidatedReason = rebound.reason;
                  handlers?.onModelOptions(modelOptions());
                  handlers?.onStatus({ statusLabel: "signed out — /login to reconnect" });
                  throw new Error(rebound.reason);
                }
                const policyRefusal = permittedRebind(rebound.rebind, "Model rebind") ?? await otherCredentialRefusal(rebound.rebind);
                if (policyRefusal !== undefined) {
                  liveProvider = undefined;
                  committedLiveProvider = undefined;
                  activeCredentialSnapshot = undefined;
                  activeCredentialInvalidatedReason = policyRefusal;
                  handlers?.onModelOptions(modelOptions());
                  handlers?.onStatus({ statusLabel: awaitsModelChoice() ? "signed out — /login to reconnect" : "blocked by managed policy" });
                  throw awaitsModelChoice() ? new SignedOutError(activeCredentialVendor, policyRefusal) : new Error(policyRefusal);
                }
                await bindLiveProviderRebind(rebound.rebind);
                activeCredentialSnapshot = credCheck.snapshot;
              } else {
                activeCredentialSnapshot = credCheck.snapshot;
              }
            }
          }
          const instructionSessionId = currentSessionId();
          // Per invocation, not controller-scoped: a cancelled predecessor may resume after
          // persistence or runtime awaits, but can never reset its successor's draft custody.
          const provisionalStreamDraft = createProvisionalStreamDraft();
          const replaceableStreamDraft = createReplaceableStreamDraft();
          writeTuiRuntimeRouteWitness({
            env: options.io.env ?? process.env,
            backend: routeWitnessBackend,
            provider: activeProvider,
            providerId: activeProviderId,
            model,
            reasoningEffort: effortFn(),
            providerSource: activeProviderSource,
            authRoute: activeOpenAiAuthRoute,
            state: routeWitnessState,
          });
          if (providerDeadlinePolicy.providerOperationDeadline === "none") {
            const currentAuthRoute = await resolveBoundOpenAiAuthRoute({ ...keyHomeInUse("openai"),
              provider: activeProvider,
              source: activeProviderSource,
              env: options.io.env ?? process.env,
            });
            if (
              currentAuthRoute.authMode !== activeOpenAiAuthRoute.authMode ||
              currentAuthRoute.oauthAccountBinding !== activeOpenAiAuthRoute.oauthAccountBinding
            ) {
              throw new Error("Terminal-Bench release mode detected an authentication-route change after provider binding.");
            }
            const activeEffort = effortFn();
            assertTuiTerminalBenchReleaseRoute({
              backend: activeBackend,
              provider: activeProvider,
              providerId: activeProviderId,
              model,
              reasoningEffort: activeEffort,
              authRoute: activeOpenAiAuthRoute,
              hardIsolationProven: toolRuntime.hardIsolationProven,
            });
          }
          const runtimeRunIndex = releaseRuntimeObservation?.beginRuntimeRun();
          adoptLateLiveMcpTools?.();
          refreshLiveSelfAwareness?.();
          // Capture this turn's ledger object. Nested plans consume the same object, while a later
          // user turn replaces only the controller's active pointer.
          const runtimeToolCallBudget = toolCallBudgetOverride ?? activeTurnToolCallBudget;
          const remainingToolCallBudget = maxToolCallsPerTurn === undefined ? undefined : activeTurnToolCallBudget?.snapshot().remaining;
          const toolCallBudgetExhaustedForRun = remainingToolCallBudget === 0;
          const turnInquiryText = typeof input.input === "string" ? input.input : textOf(input.input);
          const detailedSelfAwarenessSpec =
            !recoveryReadOnly &&
            liveToolSurface?.mode !== "full" &&
            isTuiCapabilityInquiry(turnInquiryText) &&
            (lastComposedBaseInstructions === undefined || liveMemberBaseAgentSpec?.instructions === lastComposedBaseInstructions)
              ? composeLiveAgent(
                  chatAgent(
                    activeProviderId,
                    liveTools,
                    projectInstructionText,
                    liveChatEnvironment(activeProviderId, "detailed"),
                  ),
                ).spec
              : undefined;
          const keepsPrompt = !strictTaskToolCap && keepsOneSystemPrompt(liveInnerProvider, options.io.env ?? process.env);
          const asTyped = keepsPrompt ? withoutFront(input.input, liveTurnFront) : undefined; // what was recalled for the message goes behind it there
          const unfronted = asTyped ?? withoutFront(input.input, liveTurnFront), recallText = unfronted === undefined ? undefined : liveTurnSearchFront === "" ? asTyped !== undefined ? undefined /* the run has the bare message, and looks at the one before it by itself */ : turnRecallQuery(textToSearchWith(unfronted), input.history ?? []) : textToSearchWith(typeof unfronted === "string" ? `${liveTurnSearchFront}${unfronted}` : [{ type: "text", text: liveTurnSearchFront }, ...unfronted]); // the facts of the block are there already: searched with, they would fill the places of all else
          const sentInput = unfronted === undefined ? input : { ...input, input: asTyped ?? input.input, ...(recallText === undefined ? {} : { recallText }) };
          const turnNotes = [asTyped === undefined ? undefined : liveTurnFront.trimEnd(), liveTurnPriorTrajectoriesHint, liveTurnCostFacts].filter((note) => note !== undefined);
          const turnPrompt = liveTurnPrompts.next({ // the same system prompt every turn where the vendor caches it
            chatBefore: liveChatBefore, spec: agent!.spec, detailed: detailedSelfAwarenessSpec, note: turnNotes.length > 0 ? turnNotes.join("\n\n") : undefined, historyLength: history.length,
            keep: keepsPrompt
          }), activeTurnAgentSpec = turnPrompt.spec;
          const unguardedDispatchAgent = recoveryReadOnly
            ? { ...activeTurnAgentSpec, tools: [] }
            : activeTurnAgentSpec;
          const effectiveMemoryProfile = resolveChatMemoryProfile(ownField(options.io.env ?? process.env, "OMEGA_CHAT_MEMORY_PROFILE"));
          const baseDispatchAgent = dispatchMemoryForTurn(unguardedDispatchAgent, {
            trivialTurn: isTrivialChatPrompt(turnInquiryText, { hasPriorAssistantTurn: turn > 0 }),
            defaultProfileOff: effectiveMemoryProfile === "off",
            disableAutoWrites: suppressAutomaticConversationWrites,
          });
          const dispatchToolNames = dispatchToolNamesForPass({
            baseToolNames: baseDispatchAgent.tools,
            allowedToolNames,
            registeredToolNames: omega.app.runtime.tools.list().map((tool) => tool.name),
            initialToolChoice,
            toolsDisabled: recoveryReadOnly || toolCallBudgetExhaustedForRun,
          });
          const dispatchAgent = dispatchToolNames === undefined
            ? baseDispatchAgent
            : { ...baseDispatchAgent, tools: dispatchToolNames };
          if (initialToolChoice === "required" && (dispatchAgent.tools?.length ?? 0) === 0) {
            throw new Error("A provider-required tool pass has no registered tool inside its strict allowlist.");
          }
          executionCompositionSequence += 1;
          // ONE binding, not a second hand-written assembly. `assembleSurface` is handed the
          // controller the TUI already owns across turns, so it attests THAT controller and
          // constructs nothing; the sealed composition attestation below is byte-identical to the
          // one this call site built by hand before the migration
          // (`tui-surface-binding.test.ts`). The facts the audit named as the real transfer breaks
          // — the `rm` denylist, the anti-leak paths, the operator-machine browser with no origin
          // policy and its approval short-circuit, the four-way permission posture, the
          // forged/MCP/fixture inventory, the substituted verifier — are DECLARED here for the
          // first time.
          const turnSurface = assembleTuiTurnSurface({
            executionId: `${currentSessionId()}:${ownerId}:${executionCompositionSequence}`,
            controller: omega.app.controller,
            runtime: omega.app.runtime,
            composition: omega.surfaceComposition,
            agentSpec: dispatchAgent,
            memoryStore: memory,
            permissionMode: operatorState.permissionMode,
            browserAutonomy: operatorState.browserAutonomy,
            browserOriginPolicy: toolRuntime.browserOriginPolicy,
            sandboxRestrictions: tuiSandboxRestrictions,
            toolInventorySources: tuiToolInventorySources,
            hardIsolationProven: toolRuntime.hardIsolationProven,
            // Society/elastic routing never reaches THIS dispatch: it runs provider and member
            // runtimes outside the canonical controller and emits its own non-canonical attestation
            // (`live-controller.ts:4132-4141`). This path is the direct in-controller one.
            societyRoutingActive: false,
            trace,
            ...(providerDeadlinePolicy.providerOperationDeadlineMs !== undefined && !isPatientLocalProvider(liveInnerProvider)
              ? { providerDeadlineMs: providerDeadlinePolicy.providerOperationDeadlineMs }
              : {}),
            toolTimeoutMs: toolRuntime.terminalToolTimeoutMs,
            modelRoute: {
              backend: activeBackend,
              provider: activeProvider,
              providerId: activeProviderId,
              model,
              providerSource: activeProviderSource,
              authMode: activeOpenAiAuthRoute.authMode,
              ...(activeOpenAiAuthRoute.oauthAccountBinding !== undefined
                ? {
                    oauthAccountBinding:
                      activeOpenAiAuthRoute.oauthAccountBinding
                  }
                : {}),
              reasoningEffort: effortFn(),
              retryPolicy: {
                protocol: providerTransportRetryPolicy.protocol,
                maxRetries: providerTransportRetryPolicy.maxRetries,
                baseDelayMs: providerTransportRetryPolicy.baseDelayMs,
                maxDelayMs: providerTransportRetryPolicy.maxDelayMs
              }
            },
            memoryContext: {
              mode: memory.constructor.name,
              durability: session.sessionStore.constructor.name,
              workspaceId,
              sessionId: currentSessionId()
            },
            societyDeclaration: {
              routeMode: resolveChatWorkflowRouteMode({
                override: workflowRouteState.getMode(),
                societyModeOn,
                societyAutoMode,
                societyElasticMode
              }),
              societyModeOn,
              societyAutoMode,
              societyElasticMode,
              depth: societyDepth ?? null,
              maxAgents: societyBudget?.maxAgents ?? null
            },
            sandboxIdentity: {
              containment: tuiAgentTerminalContainmentMode(toolRuntime.hardIsolationProven),
              hardIsolationProven: toolRuntime.hardIsolationProven,
              workspaceId
            },
            rsi: {
              enabled: liveRsiEnabled,
              state: liveRsiEnabled && liveMemberBaseAgentSpec !== undefined
                ? {
                    agentId: liveMemberBaseAgentSpec.id,
                    model: liveMemberBaseAgentSpec.model,
                    instructions: liveMemberBaseAgentSpec.instructions,
                    tools: liveMemberBaseAgentSpec.tools ?? [],
                    toolConcurrency: liveMemberBaseAgentSpec.toolConcurrency ?? null,
                    reliabilityPolicy:
                      liveMemberBaseAgentSpec.reliabilityPolicy === undefined
                        ? null
                        : {
                            ...(liveMemberBaseAgentSpec.reliabilityPolicy.default !== undefined
                              ? {
                                  default:
                                    liveMemberBaseAgentSpec.reliabilityPolicy.default
                                }
                              : {}),
                            ...(liveMemberBaseAgentSpec.reliabilityPolicy.perTool !== undefined
                              ? {
                                  perTool: {
                                    ...liveMemberBaseAgentSpec.reliabilityPolicy.perTool
                                  }
                                }
                              : {})
                          }
                  }
                : { mode: "disabled" }
            }
          });
          await observeAndPersistExecutionCompositionAttestation(
            turnSurface.executionComposition
          );
          foregroundTurnRunInputs.add(input); foregroundTurnRunInputs.add(sentInput);
          // Settled before any tool can run: a turn that commits must still be diffed from its start.
          await turnBaseRevision;
          const priorToolOffers = [
            ...disabledMcpToolOffers,
            ...mcpBridgeToolOutages(liveMcpDiagnostics()).flatMap(({ withheldTools }) => withheldTools)
              .filter((name) => dispatchAgent.tools?.includes(name))
          ];
          const ownOutputLimit = outputLimit.tokens(outputLimitInUse());
          const output = await omega.app.controller.run(
            dispatchAgent,
            sentInput,
            {
            signal,
            ...chatPromptCacheOptions(currentSessionId()), ...(ownOutputLimit === undefined ? {} : { modelSettings: { maxOutputTokens: ownOutputLimit } }),
            // A reply cut mid-stream by the connection is sent once more and replaces the half-shown text
            // (core's opt-in post-output resend; replaceableStreamDraft below withdraws the cut text). Core still
            // refuses the resend for provider-side tools, approval grants and non-idempotent requests. Off when
            // the user turned retries off (`--max-retries 0`, OMEGA_MODEL_RETRY=off): the runtime default stands.
            ...(providerRetryMaxRetries !== 0
              ? {
                  modelRetry: {
                    enabled: true,
                    maxRetries: 1,
                    baseDelayMs: providerTransportRetryPolicy.baseDelayMs,
                    maxDelayMs: providerTransportRetryPolicy.maxDelayMs,
                    resendStreamCutAfterOutput: true,
                  },
                }
              : {}),
            ...(priorToolOffers.length > 0 ? { priorToolOffers } : {}), ...turnPrompt.run,
            // Own field (core reads it with ownField): this host honors `provisional` deltas and
            // `model.stream.retracted` below, so read-only verifier turns stream live instead of being held
            // until the verdict. Mutating evidence and output-stage checks keep the runtime hold.
            // Headless consumers keep held-stream delivery through the accepted assistant message.
            streamReadOnlyVerificationTurns: options.headless !== true, ...(options.headless !== true ? { ...SHOWN_BEFORE_CHECK, ...refusedAnswers.goOnAfterCut } : {}),
            // Core checks every final answer's claimed files, including in --lean. The TUI owns
            // the user-facing absolute-path receipt after the run settles.
            completionContract: { checkClaimedFiles: true, maxContinuations: 0 },
            ...(suppressAutomaticConversationWrites
              ? {
                  suppressEmbodimentEpisodeWrites: true,
                  suppressAdaptiveToolObservations: true,
                }
              : {}),
            ...(initialToolChoice !== undefined ? { initialToolChoice } : {}),
            ...(initialReasoningEffort !== undefined ? { initialReasoningEffort } : {}),
            ...(!strictTaskToolCap && remainingToolCallBudget !== undefined && remainingToolCallBudget > 0
              ? { maxToolCalls: remainingToolCallBudget }
              : {}),
            ...(runtimeToolCallBudget !== undefined
              ? { toolCallBudget: runtimeToolCallBudget }
              : {}),
            runContext: { explorationBudget: createChatExplorationBudget(turnInquiryText) },
            // Explicitly filtered turns are a security/behavior boundary, not a provider hint.
            // This also keeps read-only recovery passes from re-acquiring forge controls.
            strictToolAllowlist:
              recoveryReadOnly || toolCallBudgetExhaustedForRun || allowedToolNames !== undefined,
            shellJobs: jobsForModel.runsIn(currentSessionId(), sessionShellJobs),
            onModelResponse: (response: ModelResponse, context: { readonly turn: number }) => {
              // A completed provider request refreshes the prompt cache. Record the route/session pair
              // here rather than at submit time so a failed or still-running turn never starts the idle clock.
              if (!signal.aborted && liveProvider?.cacheWriteTtl !== undefined) {
                lastRequestAtMs = Date.now();
                lastRequestRouteKey = cacheRouteKey();
                lastRequestSessionId = currentSessionId();
              }
              // Per-call usage is value-free accounting, so it reaches the context ledger even when the
              // runtime holds this call's stream (its completed event may never be published).
              const promptTokens = requestTokens(response);
              if (!signal.aborted && typeof promptTokens === "number") {
                contextLedger.reportTurnPromptTokens(promptTokens);
              }
              if (runtimeRunIndex !== undefined) {
                releaseRuntimeObservation!.recordCompletedModelTurn(runtimeRunIndex, context.turn);
              }
            },
            onToolPlan: (calls: readonly ToolCall[], context: { readonly turn: number }) => {
              if (!signal.aborted && ownerId === turnEpoch) {
                if (activeCandidateResolutionSubmissionObservation !== undefined) {
                  // The terminal pass has a one-tool allowlist. Count every attempted call so an
                  // unknown/denied call followed by a valid submission cannot regain authority.
                  activeCandidateResolutionSubmissionObservation.planned += calls.length;
                }
                for (const call of calls) {
                  const id = call.id ?? call.name;
                  recordCandidateResolutionToolCall({
                    resultId: id,
                    name: call.name,
                    arguments: call.arguments,
                  });
                  registerOutstandingForegroundToolCall(
                    call,
                    id,
                    previewToolArgs(call.name, call.arguments),
                  );
                }
              }
              if (runtimeRunIndex !== undefined) {
                releaseRuntimeObservation!.recordToolPlan(runtimeRunIndex, calls, context.turn);
              }
            },
            onModelStreamEvent: (event: ModelStreamEvent, streamContext?: { readonly provisional?: boolean; readonly turn?: number }) => {
              if (signal.aborted || ownerId !== turnEpoch) { return; }
              if (event.kind === "model.stream.delta") {
                const delta = textOf(event.content);
                if (delta.length > 0) {
                  provisionalStreamDraft.noteDelta(
                    turnAcc.length,
                    streamContext?.provisional === true,
                    !candidateResolutionStreamBoundaryActive,
                  );
                  replaceableStreamDraft.noteDelta(
                    streamContext?.turn,
                    turnAcc.length,
                    !candidateResolutionStreamBoundaryActive,
                  );
                  appendCandidateResolutionAwareDelta(delta, h);
                }
              } else if (event.kind === "model.stream.retracted") {
                const retractionReason = streamRetractionReason(event.metadata);
                if (retractionReason === SCHEMA_FAILURE_REASON) {
                  // Claude's reply missed the format it was asked for. Its text leaves the live region and none of its
                  // tool calls ran; the provider sends the call once more when the retries allow it.
                  const again = typeof event.metadata?.retry === "number";
                  const withdrawal = withdrawRetractedStreamDraft(
                    replaceableStreamDraft, event, h, `Claude's reply did not match the required format; it was withdrawn${again ? " and is being sent again" : ""}.`,
                  );
                  provisionalStreamDraft.withdraw(retractionReason, turnAcc.length, uiSettledLen);
                  if (outstandingForegroundToolCalls.size > 0) {
                    settleOutstandingForegroundToolCalls("Not run: the reply did not match the required format.");
                  }
                  if (again && withdrawal !== undefined) h.onStatus?.({ statusLabel: "↻ asking again — replacing a reply that missed its format" });
                } else if (retractionReason === STREAM_CUT_AFTER_OUTPUT_REASON) {
                  const beforeCut = turnAcc;
                  // The runtime sends the cut call once more: the cut attempt's text (provisional or not) leaves the
                  // live region and the accumulator, so the resend replaces it instead of following it.
                  const withdrawal = withdrawRetractedStreamDraft(
                    replaceableStreamDraft, event, h, "Connection dropped mid-reply; the partial reply was withdrawn and is being sent again.",
                  );
                  // Any provisional draft of the cut attempt went with it; the resend anchors a new one.
                  provisionalStreamDraft.withdraw(retractionReason, turnAcc.length, uiSettledLen);
                  // A tool call the cut attempt streamed never ran (the runtime runs tools only after a complete
                  // response): its queued card says so now instead of waiting for the turn to end. Narration already
                  // settled above it stays; the resend may repeat it.
                  if (outstandingForegroundToolCalls.size > 0) {
                    settleOutstandingForegroundToolCalls(
                      "Not run: the connection dropped before the reply finished, so the reply was sent again.",
                    );
                  }
                  if (withdrawal !== undefined) {
                    if (!candidateResolutionStreamBoundaryActive) withdrawnCutAnswer = longerCutAnswer(withdrawnCutAnswer, { from: turnAcc.length, text: beforeCut.slice(turnAcc.length) });
                    const retry = typeof event.metadata?.retry === "number" ? event.metadata.retry : 1;
                    const maxRetries = typeof event.metadata?.maxRetries === "number" ? event.metadata.maxRetries : 1;
                    h.onStatus?.({ statusLabel: `↻ reconnecting ${retry}/${maxRetries} — replacing the cut-off reply` });
                  }
                } else {
                  withdrawRetractedStreamDraft(provisionalStreamDraft, event, h);
                }
                provisionalStreamDraft.noteRetraction(retractionReason, turnAcc.length);
                // A stalled model stream sent once more (the stream-idle guard) names the retry in the working row.
                const stallStatus = modelStreamStallStatusOf(event);
                if (stallStatus !== undefined) { stallRetries += 1; h.onStatus?.({ statusLabel: stallStatus }); }
              } else if (event.kind === "model.stream.reasoning") {
                const thought = textOf(event.content);
                // Candidate-bound reasoning can echo a rejected draft, evidence catalog, or the
                // live typed-submission capability token. It obeys the same presentation boundary
                // as streamed answer text and is never buffered for later disclosure.
                if (thought.length > 0 && !candidateResolutionStreamBoundaryActive) {
                  if (turnReasoning.length === 0) turnReasoningStartedAt = Date.now();
                  turnReasoning += thought;
                  if (turnReasoning.length > 4000) { turnReasoning = turnReasoning.slice(-4000); }
                  h.onThinking?.({ text: turnReasoning, streaming: true });
                  const phrase = reasoningStatusPhrase(turnReasoning);
                  if (phrase.length > 0) { h.onStatus?.({ statusLabel: phrase }); }
                } else if (thought.length > 0) { h.onStreamHeld?.(thought.length); }
              } else if (event.kind === "model.stream.raw") { h.onStreamHeld?.(0); /* a provider chunk with nothing to show (Chat Completions reasoning is kept, not streamed) still proves the stream is alive */ } else if (event.kind === "model.stream.completed") { withdrawnCutAnswer = undefined;
                // Per-call usage includes internal tool traffic that transcript character counts
                // cannot see, so it is the authoritative in-flight context floor.
                const promptTokens = requestTokens((event as { response?: Parameters<typeof requestTokens>[0] }).response);
                if (typeof promptTokens === "number") {
                  contextLedger.reportTurnPromptTokens(promptTokens);
                }
              } else if (event.kind === "model.stream.tool_call" && event.toolCall) {
                emitLifecycle("model.tool-call", event.toolCall.name);
                // UXC-8: settle the narration that PRECEDED this tool as its own assistant block BEFORE the tool
                // card, so a narrate→tool→narrate turn reads top-to-bottom (otherwise all prose accumulates in one
                // buffer that settles at streamEnd — AFTER the tool cards, out of order). `turnAcc` stays whole for
                // history/persist (below); skip the flush if the pending text holds an OPEN code fence (don't settle
                // a broken markdown block — it rides to the next tool boundary / streamEnd, as before).
                const pendingUi = turnAcc.slice(uiSettledLen);
                if (
                  !candidateResolutionStreamBoundaryActive
                  && pendingUi.trim().length > 0
                  && splitStreamForRender(pendingUi).pending.length === 0
                ) {
                  h.onMessage({ id: `a-seg-${turn}-${uiSettledLen}-${createIdentifierSuffix()}`, role: "assistant", text: pendingUi });
                  uiSettledLen = turnAcc.length;
                }
                const id = event.toolCall.id ?? event.toolCall.name;
                const args = previewToolArgs(event.toolCall.name, event.toolCall.arguments);
                registerOutstandingForegroundToolCall(event.toolCall, id, args);
                // W2-05 — a governed shell call carries its FULL command line: interrupt()'s kill-tree
                // uses it to target exactly this turn's spawned processes.
                const shellHint = governedShellCommandHint(event.toolCall.name, event.toolCall.arguments);
                if (shellHint !== undefined) {
                  inFlightShellCommands.set(id, shellHint);
                }
                if (/^browser_/u.test(event.toolCall.name) && event.toolCall.arguments !== undefined) {
                  browserGroundingLedger.recordInjected(
                    typeof event.toolCall.arguments === "string"
                      ? event.toolCall.arguments
                      : JSON.stringify(event.toolCall.arguments),
                  );
                }
                // Evidence ledger (source-diversity gate): classify the call and remember its target
                // origin/recompute candidacy. The ledger self-filters non-research, non-exec tools.
                evidenceLedger.noteToolCall({
                  id,
                  name: event.toolCall.name,
                  ...(event.toolCall.arguments !== undefined ? { args: event.toolCall.arguments } : {}),
                });
              }
            },
            onToolExecutionStarted: async (call) => {
              const left = stopsOver((one) => one.signal?.aborted === true); if (left !== undefined) await left; /* a stopped command cannot put an old file back over new work */ if (signal.aborted) return;
              const id = call.id ?? call.name;
              const preview = previewToolArgs(call.name, call.arguments);
              registerOutstandingForegroundToolCall(call, id, preview);
              const outstanding = outstandingForegroundToolCalls.get(id);
              if (outstanding !== undefined && !outstanding.physicallyStarted) {
                outstanding.physicallyStarted = true;
                turnToolCalls += 1;
                if (!liveTools.some((tool) => tool.name === call.name && countsAsReadOnlyTool(tool))) markScheduledRun("begun");
                runActivityLedger.recordToolStart(id, call.name);
              }
              const detail = toolArgs.get(id);
              const whole = wholeToolCall(call.name, call.arguments);
              for (const planned of plannedWritePathsForToolCall(call.name, call.arguments, options.workspaceRoot)) {
                rememberTurnBaseline(turnBaselines, options.workspaceRoot, planned);
              }
              toolStart.set(id, Date.now()); if (isCommandTool(call.name)) keepPrinted(id, liveLines(maskOutput, (lines) => h.onToolOutput?.(id, lines)));
              h.onTool({
                id,
                name: call.name,
                state: "running",
                ...(detail !== undefined ? { detail } : {}),
                ...(whole.length > 0 ? { whole } : {}),
                call: callWord(call.name, call.arguments),
              });
            },
            onToolExecutionSettled: (result, { call }) => {
              const recorded = instructionFileEvents.record(instructionSessionId, result, call);
              if (signal.aborted) return recorded;
              const id = result.id ?? result.name;
              const settledAt = Date.now();
              if (toolStart.has(id)) toolSettledAt.set(id, settledAt);
              const outstanding = outstandingForegroundToolCalls.get(id);
              if (outstanding !== undefined) outstanding.physicallySettled = true;
              const start = toolStart.get(id);
              const elapsedMs = start !== undefined
                ? Math.max(0, settledAt - start - approvalWaits.reduce(
                    (wait, w) => wait + Math.max(0, Math.min(settledAt, w.closedAt) - Math.max(start, w.openedAt)),
                    0
                  ))
                : undefined;
              const detail = browserToolResultDetail(result.name, toolArgs.get(id), result.content);
              const presentationState = deriveToolResultState(result);
              const summary = summarizeToolResult(result.name, result.content, result.ok !== false);
              const preview = previewToolResult(result, summary);
              runActivityLedger.recordToolResult({
                id,
                name: result.name,
                ok: result.ok !== false,
                ...(result.error !== undefined ? { error: result.error } : {}),
                ...(elapsedMs !== undefined ? { elapsedMs } : {}),
              });
              const { fullOutput: complete } = preview;
              const card: TuiTool = {
                id,
                name: result.name,
                state: presentationState,
                ...(detail !== undefined ? { detail } : {}),
                ...(preview.output.length > 0 ? { output: preview.output } : {}),
                ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
                ...(summary !== undefined ? { summary } : {}),
                ...(elapsedMs !== undefined ? { elapsedMs } : {})
              };
              const printed = takePrinted(id, result.content);
              h.onTool((printed === undefined ? undefined : withWholeOutput(card, printed)) ?? saveLongToolOutput(card, complete));
              // A physically completed shell is no longer an interrupt kill target even if ordered
              // transcript application is still waiting on a slower read-only sibling.
              inFlightShellCommands.delete(id);
              return recorded;
            },
            onToolResult: async (result: ToolResult, runtimeContext) => {
              if (runtimeRunIndex !== undefined) {
                releaseRuntimeObservation!.recordCompletedTool(runtimeRunIndex, result);
              }
              if (signal.aborted) { return; }
              if (result.name === LOAD_SKILL_TOOL_NAME) {
                turnLoadedSkillChars += typeof result.content === "string" ? result.content.length : JSON.stringify(result.content).length;
                // The next model call will carry this tool result, so capture it before that call
                // reports its prompt usage. It is cleared after the run because it is not durable chat history.
                contextHudFields();
              }
              const id = result.id ?? result.name;
              const physicallySettled = outstandingForegroundToolCalls.get(id)?.physicallySettled === true;
              outstandingForegroundToolCalls.delete(id);
              turnScriptRunId = orchestrationScriptRunIdOf(result.name, result.content) ?? turnScriptRunId; emitLifecycle("tool.result", result.name); const secretNotice = liveRuntimeTrace === undefined ? undefined : takeToolSecretNotice(result, runtimeContext?.call?.arguments, liveRuntimeTrace.events); if (secretNotice !== undefined) h.onMessage({ id: `tool-secret-${id}-${createIdentifierSuffix()}`, role: "system", text: secretNotice, ...(aboutOwnReceipt(result.name, secretNotice) ? { verboseOnly: true } : {}) }); const replacedNotice = replacedChangeNotice(result.content); if (replacedNotice !== undefined) h.onMessage({ id: `replaced-change-${id}`, role: "system", text: replacedNotice }); // the secret screen masked this result before the model read it; one line under its card, once
              const noSearch = freeSearchNoticeOnce(options, result.name, result.content);
              if (noSearch !== undefined) h.onMessage({ id: `free-search-${id}`, role: "system", text: `◇  ${noSearch}` });
              const noCommand = result.ok === false ? noCommandRunsNoticeOnce(options, result.error) : undefined;
              if (noCommand !== undefined) h.onMessage({ id: `no-command-${id}`, role: "system", text: noCommand });
              // Phase N (failure-memory organ): a FAILED tool call → distill a durable "AVOID …" lesson so the
              // agent recalls "this tool failed before, try another" on a later similar action. The distiller
              // drops trivial/contentless outcomes itself.
              //
              // D4: this used to `put({ scope: "workspace", importance: 0.9 })` — the SAME permanent scope and
              // the SAME importance as a fact a human deliberately taught, with no dedupe and no expiry. In the
              // owner's live store that made machine-generated noise the highest-ranked content and 18% of all
              // records. `recordOperationalLesson` keeps the feature but scopes it to the AGENT, demotes it
              // below taught policy, de-duplicates it, and gives it a TTL the recall path already enforces.
              if (result.ok === false && result.metadata?.toolWithdrawn !== true && memoryStore !== undefined) {
                const lesson = failureMemoryFromToolResult(result);
                if (lesson !== undefined) {
                  const write = recordOperationalLesson(memoryStore, {
                    content: lesson.content,
                    tags: [...lesson.tags],
                    importance: lesson.importance,
                    ...(lesson.metadata !== undefined ? { metadata: lesson.metadata } : {}),
                    agentId: CHAT_AGENT_ID,
                    workspaceId, ...(userId !== undefined ? { ownerId: userId } : {})
                  }).catch((error: unknown) => {
                    // A lost lesson must not break the turn, but it must not be invisible either: `/debug`
                    // reads this ring, so a silently failing write is now discoverable.
                    emitLifecycle("memory.lesson.error", error instanceof Error ? error.message : String(error));
                  });
                  if (toolRuntime.mcpToolNames.has(result.name) || disabledMcpToolOffers.has(result.name)) {
                    mcpLessonWrites.add(write);
                    void write.then(() => { mcpLessonWrites.delete(write); }, () => { mcpLessonWrites.delete(write); });
                  }
                }
              }
              // Phase V.3b — a REAL event source: a SUCCEEDING tool emits scheduler event `tool:<name>`, so a
              // task `/schedule on-event tool:<name> <prompt>` runs when that tool next succeeds (owner example
              // "when tool T succeeds"). One-shot + only fires tasks actually waiting on it, so this is cheap/quiet.
              if (result.ok !== false && result.name === "start_background_task" && activeTurnOrigin === "scheduled") {
                const content = typeof result.content === "string"
                  ? (() => { try { return JSON.parse(result.content) as unknown; } catch { return undefined; } })()
                  : result.content;
                if (typeof content === "object" && content !== null && !Array.isArray(content)) {
                  const taskId = (content as Record<string, unknown>).id;
                  if (typeof taskId === "string" && taskId.length > 0) scheduledBackgroundTaskIds.add(taskId);
                }
              }
              if (result.ok !== false && schedulerService !== undefined) {
                try {
                  const event = `tool:${result.name}`;
                  if (!suppressScheduledCoordinationEvent(schedulerService, event)) schedulerService.fireEvent(event);
                } catch { /* never break a turn */ }
              }
              // An origin that served an anti-bot wall instead of the page is named ON THE CARD, next
              // to the target it refused. Detection and honest reporting only — nothing solves or
              // works around the challenge. See browser-challenge-card.ts.
              const detail = browserToolResultDetail(result.name, toolArgs.get(id), result.content);
              const presentationState = deriveToolResultState(result);
              const summary = summarizeToolResult(result.name, result.content, result.ok !== false);
              const preview = previewToolResult(result, summary);
              if (result.name === "forget" && result.ok !== false) dropTurnWork(history);
              turnToolTraceResults.push(result);
              turnToolTraceMessages.push({
                role: "tool",
                name: result.name,
                toolCallId: result.id,
                content: JSON.stringify(result.content) ?? "",
              });
              noteUnfinishedTurn();
              const start = toolStart.get(id);
              const settledAt = toolSettledAt.get(id) ?? Date.now();
              const elapsedMs = start !== undefined
                ? Math.max(0, settledAt - start - approvalWaits.reduce(
                    (wait, w) => wait + Math.max(0, Math.min(settledAt, w.closedAt) - Math.max(start, w.openedAt)),
                    0
                  ))
                : undefined;
              turnToolTimeMs += elapsedMs ?? 0;
              toolStart.delete(id);
              toolSettledAt.delete(id);
              if (toolStart.size === 0 && approvalWaits.length > 64) { approvalWaits.splice(0, approvalWaits.length - 64); }
              inFlightShellCommands.delete(id); // W2-05 — a settled shell call is no longer a kill target
              // X-6 (b) — the SAME settled result that draws the tool card also enters the model-readable
              // run ledger, so the screen and the model can never disagree about what this turn did.
              if (!physicallySettled) {
                // Blocked, replayed, or synthetic results have no physical lifecycle callback, so
                // ordered apply remains their one presentation/activity boundary.
                runActivityLedger.recordToolResult({
                  id,
                  name: result.name,
                  ok: result.ok !== false,
                  ...(result.error !== undefined ? { error: result.error } : {}),
                  ...(elapsedMs !== undefined ? { elapsedMs } : {}),
                });
                const { fullOutput: complete } = preview;
                h.onTool(saveLongToolOutput({
                  id,
                  name: result.name,
                  state: presentationState,
                  ...(detail !== undefined ? { detail } : {}),
                  ...(preview.output.length > 0 ? { output: preview.output } : {}),
                  ...(preview.raw !== undefined ? { raw: preview.raw } : {}),
                  ...(summary !== undefined ? { summary } : {}),
                  ...(elapsedMs !== undefined ? { elapsedMs } : {})
                }, complete));
              }
              // A task-tree dispatch can finish while the enclosing turn still waits on member
              // lanes. Capture its durable continuation receipt at the owning tool boundary;
              // waiting for final turn settlement made receipt availability depend on unrelated
              // lane/timer completion and let a later controller run overtake it.
              await recoverTaskTreeReceipts([result], receiptTurn, result.name, receiptOrigin);
              const resultToolDefinition = omega.app.runtime.tools.get(result.name);
              const progressNotice = implementationProgressGuard.observe({
                name: result.name,
                ok: result.ok !== false,
                ...(detail !== undefined ? { detail } : {}),
                ...(result.content !== undefined ? { content: result.content } : {}),
                // What red→green needs to see where a call ran and what it touched: the shell's
                // `cwd`, the edited path, and whether the tool is declared read-only at all.
                ...(runtimeContext.call.arguments !== undefined ? { arguments: runtimeContext.call.arguments } : {}),
                ...(resultToolDefinition !== undefined
                  ? { readOnly: resultToolDefinition.annotations?.readOnly === true }
                  : {}),
              });
              const browserProgressNotice = browserCompletionGuard.observe({
                name: result.name,
                ok: result.ok !== false,
                ...(result.content !== undefined ? { content: result.content } : {}),
                // A FAILED tool result carries `content: null` and its message in `error`. Passing
                // only `content` made the guard structurally blind to every failure — including the
                // typed "this page has no aggregatable table" code it needs in order to stop
                // demanding one.
                ...(typeof result.error === "string" ? { error: result.error } : {}),
              });
              if (/^browser_/u.test(result.name)) {
                turnBrowserToolResults += 1;
                if (result.content !== undefined) {
                  browserGroundingLedger.record(
                    typeof result.content === "string" ? result.content : JSON.stringify(result.content) ?? "",
                  );
                }
              }
              // Reconcile from the runtime's completed call as well as the optional stream event.
              // Some providers do not emit tool-call stream events; noteToolCall is idempotent by id,
              // so this closes that evidence gap without double-counting normal streamed calls.
              evidenceLedger.noteToolCall({
                id,
                name: runtimeContext.call.name,
                args: runtimeContext.call.arguments,
              });
              const evidenceSnapshotBeforeResult = evidenceLedger.snapshot();
              noteScriptDeclined(evidenceLedger, result); // a script deny only words the withheld-answer card.
              // Only a SUCCESSFUL result turns the reconciled target into evidence (a failed open proves nothing about where it came from).
              evidenceLedger.noteToolResult({
                id,
                name: result.name,
                ok: result.ok !== false,
                content: result.content,
              });
              const repetitionDecision = toolRepetitionGuardMode === "off"
                ? undefined
                : toolRepetitionTracker.record({ call: runtimeContext.call, result }); const circle = toolRepetitionGuardMode === "off" ? undefined : noProgressStop(noProgress, runtimeContext.call, result, elapsedMs, runtimeContext.runId);
              if (isRetrievalDeadlineEnforced(toolRepetitionGuardMode, repetitionDecision)) {
                turnRetrievalDeadlineReached = true;
              }
              if (repetitionDecision?.artifactComputeObserved === true) {
                // Observation is useful for the bounded retrieval deadline, but it is neither an
                // independent recomputation certificate nor permission to arm exact-result fidelity.
                evidenceLedger.noteArtifactBackedComputeObserved();
              }
              if (repetitionDecision?.materialComputeObserved === true) {
                turnMaterialComputeObserved = true;
              }
              const evidenceSnapshot = evidenceLedger.snapshot();
              const structuredRowProgress = structuredRowRetrievalProgress(
                evidenceSnapshotBeforeResult,
                evidenceSnapshot,
                {
                  allowZeroProgress: !turnStructuredRowZeroProgressAdvisoryIssued,
                  ...(activeTurnToolCallBudget !== undefined && maxToolCallsPerTurn !== undefined
                    ? { remainingToolCalls: activeTurnToolCallBudget.snapshot().remaining }
                    : {}),
                },
              );
              if (structuredRowProgress !== undefined && !structuredRowProgress.coverageAdvanced) {
                turnStructuredRowZeroProgressAdvisoryIssued = true;
              }
              const structuredRowDeadlineAudit = structuredRowDeadlineAuditInstruction(evidenceSnapshot);
              const computeCoverageWasIssued = turnComputeCoverageAdvisoryIssued;
              const computeCoveragePolicy = computeCoverageAdvisoryPolicy(
                toolRepetitionGuardMode,
                turnMaterialComputeObserved,
                evidenceSnapshot.internetResearchCalls > 0 || evidenceSnapshot.distinctOrigins > 0,
                computeCoverageWasIssued,
                repetitionDecision,
              );
              if (computeCoveragePolicy !== "none") turnComputeCoverageAdvisoryIssued = true;
              const computeCoverageNotice = computeCoveragePolicy === "inject"
                ? {
                    level: "compute-coverage",
                    modelInstruction: [
                      "[compute coverage check]",
                      "A successful local interpreter or aggregation computation was observed.",
                      "Before finalizing, verify that every requested item, operand, range, threshold, and source linkage was actually processed.",
                      "Re-read the original wording and verify that the script used the requested operation, denominator, unit/scale, sign convention, and rounding rule — successful execution alone does not prove semantic correctness.",
                      "For an entity required to qualify in every period, require non-null data and strict predicate success in every requested period, exclude aggregate/non-entity rows, and print the requested period count plus minimum/maximum or first failure before listing names.",
                      "When ratio inputs are available at multiple rounded granularities, use numerator and denominator from the same record at one coherent granularity instead of mixing independently rounded totals; prefer a same-record per-unit pair over combining a rounded group total with a per-unit-derived denominator.",
                      "When a percentage composition is compared with a percentage standard, subtract the percentage values and report the signed percentage-point gap unless relative percent increase/decrease is explicitly requested.",
                      "For a per-item transformation, verify the output count and order against the requested inputs and verify the transformation invariant for every item.",
                      "If anything remains uncovered, do only the missing verification before synthesizing.",
                      "This observation is not a completeness or verification certificate; it does not waive source diversity, arm exact-result fidelity, or require finalization.",
                    ].join("\n"),
                    visibleReceipt: "Compute coverage guard: local computation observed; requesting one coverage check without certification or forced finalization.",
                  }
                : undefined;
              const structuredRowProgressNotice = structuredRowProgress === undefined
                ? undefined
                : {
                    level: `structured-row-retrieval-${evidenceSnapshot.structuredRowsCoveredBySources}`,
                    modelInstruction: structuredRowProgress.modelInstruction,
                    visibleReceipt: structuredRowProgress.visibleReceipt,
                  };
              const repetitionNotices = (repetitionDecision?.notices ?? [])
                .filter((notice: ToolRepetitionNotice) => (
                  shouldDeliverToolRepetitionNotice(computeCoverageWasIssued, notice, toolRepetitionGuardMode)
                ))
                .map((notice: ToolRepetitionNotice) => ({
                  level: `tool-repetition-${notice.kind}-${notice.count}`,
                  modelInstruction: [
                    `[tool convergence guard]\n${notice.modelInstruction}`,
                    ...(notice.kind === "post_artifact_compute_convergence"
                      && notice.level === "finalize"
                      && structuredRowDeadlineAudit !== undefined
                      ? [structuredRowDeadlineAudit]
                      : []),
                  ].join("\n"),
                  visibleReceipt: toolRepetitionVisibleReceipt(notice),
                }));
              let composeNowNotice: { modelInstruction: string; visibleReceipt: string; level: string } | undefined;
              if (asksForAnswerWhenFull({ hasStepLimit: maxToolCallsPerTurn !== undefined, alreadyAsked: turnComposeNowIssued, browserResults: turnBrowserToolResults })) {
                contextHudFields();
                const pressure = contextLedger.snapshot();
                const pct = pressure.max > 0 ? Math.round((pressure.used / pressure.max) * 100) : 0;
                if (pct >= 85) {
                  turnComposeNowIssued = true;
                  composeNowNotice = {
                    level: "context-budget",
                    modelInstruction: [
                      "[context budget guard]",
                      `The context window is ${pct}% used. Stop gathering evidence now.`,
                      "Compose your final answer immediately from what you have already read, in the exact required response format.",
                      "Omit any value you have not verified rather than browsing further.",
                    ].join("\n"),
                    visibleReceipt: `${100 - pct}% context left - asking the agent to compose its final answer now.`,
                  };
                }
              }
              const injectedMessages: Message[] = [];
              for (const notice of [
                progressNotice,
                browserProgressNotice,
                composeNowNotice,
                computeCoverageNotice,
                structuredRowProgressNotice,
                ...repetitionNotices,
              ]) {
                if (notice === undefined) continue;
                const progressMessage: Message = { role: "user", content: notice.modelInstruction, metadata: { omegaSyntheticTurn: "steering" } };
                appendHistory(progressMessage);
                injectedMessages.push(progressMessage);
                // Steering copy for the MODEL; the operator sees it only under /verbose.
                h.onMessage({
                  id: `turn-progress-${turn}-${notice.level}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: notice.visibleReceipt,
                  verboseOnly: true,
                });
              }
              // W2-02 — STEER at the tool boundary: a steer registered while this turn was busy
              // (Enter-while-busy / `/steer`) folds into the conversation HERE, inside the owning
              // turn. The top-of-callback `signal.aborted` guard means a superseded/interrupted turn
              // never delivers (its abort fired first), so a steer can't leak into a successor's stream.
              const steers = deliverSteersToHistory(drainTurnBoundarySteers(ownerId));
              if (steers !== undefined) injectedMessages.push(...steers); injectedMessages.push(...noProgressQuestion(noProgress));
              if (circle !== undefined) return { ...circle, messages: [...injectedMessages, ...circle.messages] };
              return toolRepetitionGuardResponse(
                toolRepetitionGuardMode,
                repetitionDecision,
                injectedMessages,
              );
            },
            onTurnCommitted: ({ messages }) => {
              if (signal.aborted) return;
              turnCommittedToolTrace.update(messages, turnToolTraceResults); turnWorkTrace.update(messages, turnToolTraceResults);
            },
            ...(recoveryReadOnly ? { strictToolAllowlist: true } : {}),
          });
          // A held stream (mutating evidence or an output check) is discarded by the runtime when the verifier
          // abstained, and the accepted answer then travels in the run's output only. It is accepted by now, so it
          // takes the place of the stream that never reached the live region (live-controller-stream-draft.ts). A
          // high-risk candidate boundary keeps its own presentation rule and is never published from here.
          const withheldAnswer = provisionalStreamDraft.withheldAnswer(turnAcc.length, textOf(output.content));
          provisionalStreamDraft.reset();
          replaceableStreamDraft.reset();
          if (
            withheldAnswer !== undefined
            // Only the interactive live region needs repainting; headless answers arrive via onMessage.
            && options.headless !== true
            && !signal.aborted
            && ownerId === turnEpoch
            && !candidateResolutionStreamBoundaryActive
          ) {
            appendCandidateResolutionAwareDelta(withheldAnswer, h);
          }
          if (alphaParityReleaseRecorder !== undefined && alphaParityTaskResult === undefined) {
            const completion = alphaParityReleaseRecorder.recordCompletedRunCompletion(output);
            if (completion.kind === "withheld") {
              throw new Error(
                `Terminal-Bench release TUI completed without acceptable isolated execution evidence [${completion.failureCode}].`
              );
            }
            if (completion.kind === "verified") {
              releaseRuntimeObservation!.bindCompletedReceipt(completion.receipt);
              alphaParityTaskResult = Object.freeze({
                status: "completed" as const,
                alphaParityReceipt: completion.receipt,
              });
            } else {
              releaseRuntimeObservation!.bindCompletedExecutionAttestation(completion.attestation);
              alphaParityTaskResult = Object.freeze({
                status: "completed" as const,
                alphaParityExecutionAttestation: completion.attestation,
              });
            }
          }
          return output;
        };

        startupReady = true;
        clearStartupTimeout();
        // A local server can answer model discovery while still hiding a VRAM/KV-cache failure until
        // the first request. Do the best-effort memory preflight before the ready frame so queued input
        // cannot become that first request before the warning is visible.
        if (isLocalServerVendor(activeProvider)) {
          try {
            const context = contextHudFields();
            const memory = await probeLocalModelMemory({
              vendor: activeProvider,
              model,
              contextTokens: context.contextMax ?? contextLedger.snapshot().max,
              env: options.io.env ?? process.env,
              ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}),
            });
            if (memory.warning !== undefined) {
              h.onMessage({ id: `local-memory-${createIdentifierSuffix()}`, role: "system", text: memory.warning });
            }
          } catch {
            // Local memory telemetry is advisory; an unavailable endpoint must never block chat startup.
          }
        }
        ready = true;
        // Settle lane — `sessionReady` makes this frame a DRAIN point. start() claimed busy
        // ("starting") above, so the App queued anything typed before now; a ready frame that only
        // flipped busy:false left those messages parked in the ⏳ panel until some unrelated turn
        // or slash happened to settle. It is not a turn settle (`settledTurn` stays off, so every
        // settle-counting consumer stays exact); the App's drain treats both the same way.
        { startupPermissions.settle(); // in the same step as `ready`: nothing can be sent in between
          const tuiTelEnv = options.io.env ?? process.env;
          const tuiTel = getTelemetryClient({ env: tuiTelEnv, workspaceRoot: options.workspaceRoot, isTty: true });
          tuiTel.capture("tui_session_started", {
            ...(activeProvider ? { backend: activeProvider } : {}),
            ...(model ? { model } : {}),
            endpoint_kind: classifyEndpointKind(tuiTelEnv["OMEGA_BASE_URL"] ?? tuiTelEnv["AGENTCC_BASE_URL"]),
            permission_mode: modeFn(),
            is_resumed: parseChatContinueFlag(options.args).requested || options.args.includes("--resume"),
            surface: "tui",
            mcp_server_count: toolRuntime.mcpDiagnostics.length,
            skill_count: learnedSkills.entries.length
          });
          if (toolRuntime.mcpDiagnostics.length > 0) {
            const connectedCount = toolRuntime.mcpDiagnostics.filter((d) => d.status === "imported").length;
            const blockedCount = toolRuntime.mcpDiagnostics.filter((d) => d.status === "unavailable" && (d.error ?? "").includes("managed")).length;
            const failedCount = toolRuntime.mcpDiagnostics.filter((d) => d.status === "unavailable" && d.connecting !== true && !(d.error ?? "").includes("managed")).length;
            tuiTel.capture("tui_mcp_connected", {
              server_count: toolRuntime.mcpDiagnostics.length,
              connected_count: connectedCount,
              failed_count: failedCount,
              blocked_count: blockedCount
            });
          }
        }
        if (rebindBeforeReady !== undefined) { applyLiveProviderRebind(rebindBeforeReady.rebind, rebindBeforeReady.authRoute); committedLiveProvider = liveProvider; } const endedAtStart = keylessFallback || !canAskAccess() ? undefined : endedBefore(providerCredential(liveInnerProvider), options.io.env ?? process.env); if (endedAtStart !== undefined) { endedCredential = providerCredential(liveInnerProvider); h.onMessage({ id: `access-ended-${createIdentifierSuffix()}`, role: "system", text: endedAtStart.sentence }); askAccess(endedAtStart); }
        h.onStatus({ busy: false, statusLabel: "ready", sessionReady: true, start: undefined, unlisted: keylessFallback ? rt.unlisted : undefined, autoModel: autoModelMode, model, requestedModel, providerId: activeProviderId, vendor: activeProvider, keylessFallback, mode: modeFn(), inputTokens: sessionInputTokens, outputTokens: sessionOutputTokens, ...effortStatusFn(), statusline: statuslineFn(), workflowReceipt: lastWorkflowReceipt, ...contextHudFields() });
        // X-8 — paint what was resumed, so a resumed session does not look like an empty one. Bounded:
        // a long session's full replay would push the composer off a scrollback and bury the very thing
        // the operator came back for, so the tail is shown and the rest is named, not silently dropped.
        if (resumedTranscript.length > 0) {
          const shown = resumedTranscriptTail(resumedTranscript, RESUMED_TRANSCRIPT_PAINT_LIMIT);
          const hidden = resumedTranscript.length - shown.length; const shownTurns = countResumedTurns(shown); // active route S5: the cut tail is named in turns too
          h.onMessage({
            id: `sys-resumed-${createIdentifierSuffix()}`,
            role: "system",
            text: `${openAgainLine(resumedTurnCount)}${hidden > 0 ? ` The last ${shownTurns.live + shownTurns.summarized} stand here; /history has all of them.` : ""}`
          });
          for (const message of shown) {
            h.onMessage(message);
          }
        } else if (requestedSessionId !== undefined) {
          // X-8b — ASKING FOR A SESSION AND SILENTLY GETTING A NEW ONE. The session store is scoped to the
          // project, and `resolveSessionRecord` CREATES the record when the id is not found there — so
          // `omega chat --session chat-abc` run from the wrong directory (or with a mistyped id) opens a
          // brand-new empty session under that name and says nothing at all. Measured in a pty: the screen
          // was indistinguishable from a successful resume, and only the model's own "I don't have any
          // information about previous interactions" revealed it. Name it instead of implying a restore.
          //
          // Gated on this project ALREADY HAVING other sessions, which is what makes the miss meaningful:
          // `--session <id>` is also the ordinary way to NAME a new session, and every PTY benchmark task
          // launches that way into a fresh isolated store (`batch-drive.mjs` benchmarkIdentityArguments).
          // Announcing "no saved turns" there would be noise on a correct first run, not a warning.
          const otherSessions = (await listSessionsFn().catch(() => [])).filter((summary) => summary.id !== activeSessionId);
          if (otherSessions.length > 0) {
            h.onMessage({
              id: `sys-resume-empty-${createIdentifierSuffix()}`,
              role: "system",
              text: `↺ no saved turns for ${requestedSessionId} in this project — starting fresh under that id. /sessions lists the ${otherSessions.length} this project does have.`
            });
          }
        }
        const answersOf = (recordId: string) => ({ store: session.sessionStore, recordId, workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env, mode: operatorState.permissionMode }); chatAnswersFn = (recordId) => void reopenKeptAnswers(operatorState.approvedToolCalls, answersOf(recordId)); tellInChat((text) => h.onMessage({ id: `sys-program-${createIdentifierSuffix()}`, role: "system", text })); const notes = [unreadMessagesNote(session.sessionRecord), sessionOpenElsewhereNote(activeSessionId, options.io.env ?? process.env), turnsRemovedNote(session.sessionRecord), beside.ended, keptInChat(activeSessionId, options.io.env), options.headless === true ? undefined : openKeptAnswers(operatorState.approvedToolCalls, answersOf(session.sessionRecord.id))]; for (const note of notes) if (note !== undefined) h.onMessage({ id: `sys-saved-session-${createIdentifierSuffix()}`, role: "system", text: note });
        if (notes.at(-1) !== undefined) h.onStatus({}); // what is still allowed in this chat stands beside the level at once (levelFacts)
        await summaryModelNote.check(); // Fresh startup (nothing resumed), before any held input drains below: the same one
        // Sandbox: line the line-mode first run prints, only where chat's own shell runs here without a mount namespace or
        // the workspace's project asks for a network-none sandbox this host cannot confine (chatSandboxStartLine).
        const choiceLine = rt.reopenedLine !== undefined ? rt.reopenedLine : rt.unlisted === undefined && options.storedChoice !== undefined ? storedChatChoiceLine(options.storedChoice, model) : options.io.provider === undefined && !keylessFallback ? refusedKeyInUseLine(liveInnerProvider ?? rt.provider, model, options.io.env ?? process.env) : undefined; if (choiceLine !== undefined) {
          h.onMessage({ id: "sys-stored-choice", role: "system", text: choiceLine });
        }
        const payerLine = rt.payerLine ?? (activeBootArgs === options.args ? options.payerLine ?? leftSavedProviderLine(options.leftProvider, rt.provider, options.io.env ?? process.env) : undefined); if (payerLine !== undefined) h.onMessage({ id: "sys-payer", role: "system", text: payerLine }); const priceLine = lineForTheScreen(); if (priceLine !== undefined) h.onMessage({ id: "sys-price-of-newest", role: "system", text: priceLine }); if (!keylessFallback) void localServerStartLine({ vendor: overlaySessionVendor(activeProvider, activeBackend), model, env: options.io.env ?? process.env, fetch: options.io.fetch }).then((line) => { if (line !== undefined) h.onMessage({ id: "sys-local-server", role: "system", text: line }); }).catch(() => undefined); if (activeBootArgs === options.args && options.bringOver !== undefined) h.onMessage({ id: "sys-bring-over", role: "system", text: options.bringOver });
        let sandboxLine: string | undefined; if (resumedTranscript.length === 0) {
          const networkNoneNotice = sandboxLine = await chatSessionSandboxStartLine(options.workspaceRoot, (project) => chatSandboxNetworkHost(project, options.io.sandboxNetworkHost), chatOwnShell(options.workspaceRoot, toolRuntime, options.io), chatOrchestrationScriptsRequested(options.args, options.io.env ?? process.env));
          if (networkNoneNotice !== undefined) {
            h.onMessage({ id: "sys-network-none", role: "system", text: networkNoneNotice });
          }
        } if (confinementNotice !== undefined) h.onMessage({ id: "sys-shell-confinement", role: "system", text: confinementNotice }); h.onMessage({ id: `start-safety-${createIdentifierSuffix()}`, role: "system", text: startSafetyLine({ mode: levelInFolder(modeFn() as ChatPermissionMode, { workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }), trusted: directoryTrustAllowsRelaxations({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }), sandboxLine, place: placeWithoutProject(options.workspaceRoot, options.io.env ?? process.env), withheldFiles: directoryTrustWithheldFiles(projectInstructionStatus), trustFix: "/trust" }, "It") });
        // T8 — run what the user submitted while the session was still starting: what the queue holds
        // NOW, not a copy from an earlier moment. The App may have started the first item on the ready
        // frame above; then this does nothing, because a second submit would stop that turn. A text the
        // App already echoed is in the transcript, so only the others are printed here.
        runQueuedNow(); void maskChatAhead(sessionStore, history, () => stopped || outcomes.submitted > 0 ? "over" : queueCanRun() ? "idle" : "busy"); // work of the first save
        // Later items run one by one, each when the one before it settles (the App's queue drain).
        for (const note of toolRuntime.mcpNotes) {
          h.onMessage({ id: `mcp-${createIdentifierSuffix()}`, role: "system", text: note });
        }
        attachConnectingMcpServers();
        // Phase V — start the scheduler tick now that the turn machinery is live. Fires due tasks every ~2s through
        // the App-supplied handler (which enqueues them as real turns). Cleared in stop().
        if (!strictTaskToolCap && stopSchedules === undefined) {
          // W2-08 — a live TUI owns visible schedule fires: its beacon tells the `omega personal` schedule daemon to
          // defer its chat-store drain. The tasks wait in memory, and `run` reads the file and the trust of the folder
          // anew: once at the start, when a task is due or a run has ended, and when a look each 30 s finds a change.
          stopSchedules = watchSchedules({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env,
            scheduler: () => schedulerService, run: () => {
            const scheduler = schedulerIfReadable();
            try {
              settleScheduledRuns();
              for (const task of scheduler?.cutOff(processIsGone) ?? []) h.onMessage({ id: `sched-cut-off-${createIdentifierSuffix()}`, role: "system", text: scheduleCutOffNotice(task, turnQueue.snapshot().items.some((item) => item.input === task.prompt.trim())) });
              scheduler?.tick();
            } catch { /* a bad task must not crash chat */ }
            void scheduler?.tickMonitors().catch(() => undefined); // monitor probes are async + best-effort
            }
          });
        }
      } catch (err) {
        if (startupTimedOut) return; if (!ready) void closeBrowser(); // this session can never run, so its MCP servers end here
        emitLifecycle("startup.error", safeTuiLifecycleErrorDetail(err));
        // X-6 (c) — a startup failure says WHAT HAPPENED and WHAT TO DO. The old copy was
        // `safeTuiError`'s one-size tail ("Check the connection and configuration, then retry"),
        // which names neither; `formatTuiStartupException` classifies the cause and gives one next
        // step that exists in this product (and admits when it cannot classify).
        h.onMessage({ id: "sys-start-err", role: "system", text: formatTuiStartupException(err) });
        // X-7 — a THROWN startup is as dead as a refused one, and the prompt cannot tell them apart, so
        // it must not behave differently. Without this, every later message hit T8's "holding your
        // message; it runs as soon as the session is ready" while `ready` could never become true again.
        // `ready` is only ever set at the very end of the try block, so reaching here means it is false.
        recordStartupFailure(h, {
          summary: "this session never finished starting — nothing you type can run in it",
          fixes: [
            "restart: omega chat",
            "check: omega setup check   (what is configured, without printing secrets)",
            "detail: the startup message above names the step that threw"
          ]
        }, false);
        h.onStatus({ busy: false, statusLabel: "error" });
      } finally {
        clearStartupTimeout();
        resolveStartup();
      }
    },
    externalRefusal: () => mentionSandbox === undefined ? null : chatSendRefusal(mentionSandbox, options.io.env ?? process.env),
    submitExternal(text: string): { readonly accepted: boolean; readonly turnId?: string; readonly error?: string } {
      if (stopped) return { accepted: false, error: "the TUI session is stopping" };
      const h = handlers;
      if (h === undefined) return { accepted: false, error: "the TUI session is still starting" };
      if (text.trim().length === 0) return { accepted: false, error: "operator prompt must not be empty" };
      if (text.trimStart().startsWith("/") && !beginsWithFile(text)) {
        return { accepted: false, error: "omega chat send accepts prompts, not slash commands" };
      }
      if (startupFailure !== undefined) {
        return { accepted: false, error: "the TUI session has no working backend" };
      }
      try { assertControllerHeldAdmission(); } catch (error) {
        return { accepted: false, error: (error as Error).message };
      }
      const turnId = `${currentSessionId()}:${turn + 1}:${createIdentifierSuffix()}`;
      if (modelTurnActive || postTurnFold.inFlight()) {
        const queued = turnQueue.add(text, text, { echoOnDrain: false });
        if (!queued.accepted) return { accepted: false, error: formatTuiTurnQueueAddRefusal(queued) };
        sentByPrograms.add(text);
        h.onMessage({ id: `external-${createIdentifierSuffix()}`, role: "user", text });
        return { accepted: true, turnId };
      }
      h.onMessage({ id: `external-${createIdentifierSuffix()}`, role: "user", text });
      sentByPrograms.add(text); controller.submit(text);
      return { accepted: true, turnId };
    },

    beginsWithPaste(text: string): void {
      if (pastedMessages.size > 100) pastedMessages.clear();
      pastedMessages.add(text);
    },

    holdsPasted(text: string, pasted: readonly string[]): void {
      if (typedParts.size > 100) typedParts.clear();
      const plain = (one: string): string => sanitizeUserMessageText(one).text;
      typedParts.set(plain(text), withoutPasted(plain(text), pasted.map(plain)));
    },

    submit(text: string) {
      if (stopped) { return; }
      const sanitized = sanitizeUserMessageText(text);
      text = sanitized.text;
      if (sanitized.changed) {
        const notice = formatUserMessageSanitizationNotice(sanitized);
        if (notice !== undefined) handlers?.onMessage({ id: `sys-sanitize-${history.length}`, role: "system", text: notice });
      }
      resetNotifiedTitle(); // W1-04 — user input: a "done" notification title is stale now
      const h = handlers;
      if (h === undefined) { return; }
      try { assertControllerHeldAdmission(); } catch (error) {
        // This assertion throws only the registry-owned marked refusal, without any credential value.
        h.onMessage({ id: `sys-${history.length}`, role: "system", text: (error as Error).message });
        h.onStatus({ busy: false, statusLabel: "error" });
        return;
      }
      if (!ready || runTurn === undefined) {
        // X-7 — "still starting up" is only true while startup is still RUNNING. Once it has failed,
        // holding the message is a promise the session can never keep: `ready` is set exactly once, at
        // the end of a successful start(), so after a failure there is no later moment at which a held
        // message runs. Refuse out loud, repeat the fix, and do NOT queue it.
        const failure = startupFailure;
        if (failure !== undefined) {
          h.onMessage({
            id: `sys-${history.length}`,
            role: "system",
            text: `Not sent — this session has no working backend, so there is nothing to send it to.\n${formatStartupFailureCard(failure)}`
          }); h.onTextReturned?.(text);
          return;
        }
        // T8 — the App has ALREADY echoed the user's bubble by the time we get here, so simply
        // returning left the message visible in the transcript but gone from the composer and never
        // run. Hold it in the queue, after what was sent before it; it runs once startup finishes.
        const held = turnQueue.add(text, text, { echoOnDrain: false });
        h.onMessage({
          id: `sys-hold-${createIdentifierSuffix()}`,
          role: "system",
          text: held.accepted ? "still starting up — holding your message; it runs as soon as the session is ready." : formatTuiTurnQueueAddRefusal(held)
        });
        if (!held.accepted) { h.onTextReturned?.(text); }
        return;
      }
      // Do not turn the user's first task into an "Echo: <task>" transcript entry when setup was
      // skipped (implicit keyless fallback; explicit `--backend echo` keeps keylessFallback=false).
      if (keylessFallback === true) {
        if (text.trim().length > 0) {
          heldKeylessTasks.push(text);
        }
        h.onMessage({
          id: `sys-keyless-${createIdentifierSuffix()}`,
          role: "system",
          text: "No model yet. Your message is kept and goes out as soon as you have chosen one."
        });
        h.onStatus({ busy: false, statusLabel: "offline echo — /login" });
        return;
      }
      if (accessQuestion !== undefined) {
        if (text.trim().length > 0) heldKeylessTasks.push(text);
        h.onMessage({ id: `sys-access-${createIdentifierSuffix()}`, role: "system", text: "Your message is kept until you choose how to go on." });
        return;
      }
      // Settle lane — the 90% "compact now?" prompt no longer captures this input: its answer is
      // `/compact`, so an ordinary message (a "yes" to the assistant's own question, a queued or
      // scheduled prompt) always runs as the turn it is. What DOES hold input is a context fold
      // that Esc released but that is still landing: it rewrites the shared history in place when
      // it lands, so a turn started now could be folded away under itself. Hold it in the visible
      // queue instead; the fold's closing settle frame drains it.
      if (postTurnFold.inFlight()) {
        // Held input routes as itself when it drains; a slash's route text must not outlive it.
        pendingSubmittedTurnRouteText = undefined;
        const queued = turnQueue.add(text, text, { echoOnDrain: false });
        h.onMessage({ id: `autocompact-hold-${createIdentifierSuffix()}`, role: "system", text: queued.accepted
          ? formatAutoCompactHeldInputNote()
          : formatTuiTurnQueueAddRefusal(queued) });
        return;
      }
      // GATE-CT-018 · ask again — a decline binds the rest of the turn it was given in. A NEW message
      // from the operator re-opens those paths, so the next attempt prompts again instead of being
      // refused ("you already declined…" while the card said "ask again"). A `/goal` iteration is the
      // loop talking, not the operator, so it re-opens nothing — and neither does a scheduled task's
      // prompt (the host started it; the model may have written it).
      const handedOver = scheduledTurnInputs.get(text.trim()) ?? [];
      const turnOrigin: "scheduled" | "operator" = handedOver.length > 0 ? "scheduled" : "operator";
      activeTurnOrigin = turnOrigin; scheduledRun = "idle";
      scheduledTurnCycleNoticeShown = false;
      const ownRuns = Math.max(1, handedOver.length - queuedCopies(text.trim())); // the rest still waits as its own turn
      scheduledRunIds = handedOver.slice(0, ownRuns);
      if (handedOver.length > ownRuns) scheduledTurnInputs.set(text.trim(), handedOver.slice(ownRuns));
      else scheduledTurnInputs.delete(text.trim());
      // The operator typed this turn (not a scheduled task, a `/goal` iteration or a workflow route).
      const operatorTurn = turnOrigin === "operator" && goalLoop.workflowRouteTextFor(text) === undefined; const typedForTurn = sentByCommand?.prompt === text ? sentByCommand.line : text; sentByCommand = undefined;
      if (operatorTurn) {
        liftDeclinedWritesFn(text);
      }
      // RESUME-AFTER-CANCEL: this turn's input is what a later interrupt would remember; a fresh submit
      // also supersedes any previously-cancelled turn (that resumable is now stale — the user moved on).
      activeTurnInput = text; const isResumed = resumingInterruptedTurn, isAgain = turnToGoOn(history)?.message === text;
      lastInterruptedInput = undefined;
      const farFiles = farFilesOf(operatorTurn && options.headless !== true && askAboutFarFiles !== undefined && permissionModeFn() !== "full-access"); const submittedImageInput = detectAttachmentRefs(text, farFiles.isThere);
      const persistedTurnText = submittedImageInput.refs.length > 0
        ? savedWithUnsentFiles.get(text) ?? attachmentHistoryText(submittedImageInput.cleanedText, submittedImageInput.refs.length)
        : text;
      const submittedRouteText = pendingSubmittedTurnRouteText ?? text;
      pendingSubmittedTurnRouteText = undefined;
      const routeImageInput = submittedRouteText === text
        ? submittedImageInput
        : detectAttachmentRefs(submittedRouteText, farFiles.isThere);
      // Routing controls, recovery prompts, the run ledger, and future model turns all consume this
      // sanitized representation. The raw refs remain only in `activeTurnInput` for an explicit
      // interrupt + /continue replay and in this turn's one-shot multimodal payload below.
      const routeText = routeImageInput.refs.length > 0
        ? attachmentHistoryText(routeImageInput.cleanedText, routeImageInput.refs.length)
        : submittedRouteText;
      foregroundTurnRunInputs = new WeakSet<RunInput>();
      turnDiffReviewed = false;
      refusedAnswers.newTurn(); typedInTurn = [];
      turnRepairsCode = false;
      turnBaseRevision = readWorkspaceBaseRevision(options.workspaceRoot); turnBeganAt = Date.now();
      browserCompletionGuard = createBrowserCompletionGuard(routeText);
      browserGroundingLedger = createBrowserGroundingLedger();
      browserGroundingLedger.record(routeText);
      evidenceLedger = createEvidenceLedger();
      turnMaterialComputeObserved = false;
      turnComputeCoverageAdvisoryIssued = false;
      turnStructuredRowZeroProgressAdvisoryIssued = false;
      if (!resumingInterruptedTurn) {
        toolRepetitionTracker = createToolRepetitionTracker();
        computedResultFidelityLedger = createComputedResultFidelityLedger();
        turnRetrievalDeadlineReached = false;
      }
      if (resumingInterruptedTurn || goalLoop.workflowRouteTextFor(text) === undefined) noProgress = createNoProgressWatch(); // the rounds of a goal are looked at together
      turnBrowserToolResults = 0;
      turnComposeNowIssued = false;
      // A `/goal` iteration is routed on the operator's objective, never on the loop's scaffold.
      const workflowRouteText = goalLoop.workflowRouteTextFor(text) ?? routeText;
      // Keep the classifier cheap and conservative: only an obvious short, scoped request can
      // suppress complexity-signal auto-routing. Explicit organism/task-tree requests still win.
      const initialTaskEffortPlan = classifyChatTaskEffort(routeText, {
        explicitEffort: effortChosenFn(),
      });
      // An operator organism/society/elastic route already opted into multi-agent work, so its task-tree entry keeps
      // following the words and complexity signals, as in line mode; on the default auto route the model decides.
      const wordsMayRoute = organismSignalAutoRoute || operatorRouteOptsIntoSignalRouting(workflowRouteState.getMode());
      const workflowChoice = decideOrganismWorkflowChoice({
        text: workflowRouteText,
        autoRoute: initialTaskEffortPlan.planning === "normal" && wordsMayRoute,
        modelDecides: !wordsMayRoute,
      });
      const workflowTurnRoute = resolveChatWorkflowTurnRoute({
        text: workflowRouteText,
        override: workflowRouteState.getMode(),
        backgroundMerge: pendingBackgroundMerge !== undefined,
        choice: workflowChoice,
        societyModeOn,
        societyAutoMode,
        societyElasticMode,
      });
      const workflowRouteMode = workflowTurnRoute.routeMode;
      const orchestrationRequested = taskTreeOrchestrationRequested({ route: workflowTurnRoute, text: routeText });
      const taskEffortPlan: ChatTaskEffortPlan = orchestrationRequested
        || workflowRouteMode === "organism"
        || workflowRouteMode === "society"
        || workflowRouteMode === "elastic"
        ? classifyChatTaskEffort(routeText, {
            explicitEffort: effortChosenFn(),
            explicitOrchestration: true,
          })
        : initialTaskEffortPlan;
      const automaticEffort: "low" | undefined = taskEffortPlan.reasoningEffort === undefined
        ? undefined
        : fitEffortToProfile(taskEffortPlan.reasoningEffort, chatModelEffortProfile(liveEffortRoute()))?.level === "low"
          ? "low"
          : undefined;
      activeAutomaticTurnEffort = taskEffortPlan.tier === "quick" ? automaticEffort : undefined;
      implementationProgressGuard = createImplementationProgressGuard(routeText, {
        completionAudit,
        workspaceRoot: options.workspaceRoot,
      });
      // `/society-mode elastic` + workflow auto: keep the in-process fork-join lane. The organism
      // classifier otherwise steals "use the team / then join" turns into run_task_tree + approval.
      const preferInProcessSocietyLane = pendingBackgroundMerge === undefined
        && workflowRouteState.getMode() === "auto" && societyElasticMode;
      const workflow = workflowStatusForRoute({
        routeMode: workflowRouteMode,
        choice: workflowChoice,
        source: workflowTurnRoute.source,
        ...(workflowRouteMode === "organism" && workflowTurnRoute.source !== "operator"
          ? { preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute() }
          : {}),
      });
      turnRecalledMemoryChars = 0;
      turnLoadedSkillChars = 0;
      // `/retry --replace` left this very prompt as the last row: reuse it. It still leaves the
      // model's prior context below (history.slice(0, -1)), so the prompt is sent once.
      const reusesPromptRow = replacingTurnPrompt === text
        && history.at(-1)?.role === "user" && history.at(-1)?.content === persistedTurnText;
      if (replacingTurnPrompt === text) replacingTurnPrompt = undefined;
      let turnRow = reusesPromptRow ? history.at(-1)! : withChatTurnAuthor(withTurnOrigin({ role: "user", content: persistedTurnText }, turnOrigin === "scheduled" ? "scheduled" : sentAgainPrompt === text ? tagOfSentAgain(history, persistedTurnText) : undefined), userId); sentAgainPrompt = undefined;
      if (!reusesPromptRow) appendHistory(turnRow);
      h.onStatus({
        busy: true,
        // Plain-verb working label — never route/classifier narration ("organism candidate",
        // "elastic override"). The route detail stays inspectable via /route last --json.
        // Elastic in-process must not flash "breaking this into tasks" (that's the task-tree path).
        statusLabel: preferInProcessSocietyLane
          ? "thinking"
          : plainWorkingLabelForRoute(workflowRouteMode, workflowChoice.route),
        workflow,
        // W1-01: the user message just joined history — move the context bar before the turn runs.
        ...effortStatusFn(),
        ...contextHudFields(),
      });
      // Defense-in-depth: a submit landing while a turn is still in flight (no UI path does this —
      // the App queues instead) takes ownership; abort the predecessor so its un-aborted stream
      // can't interleave deltas into this turn's shared buffer.
      if (modelTurnActive) {
        outcomes.interrupted += 1;
        const supersededOwnerId = turnEpoch;
        // A speculative provider belongs to the predecessor. Restore/retire it synchronously so
        // this successor snapshots the committed route rather than inheriting a transient target.
        rollbackActiveAutomaticFailover(true, FAILOVER_FAILURE_REASONS.superseded);
        settleOutstandingForegroundToolCalls(
          "Tool was cancelled because a newer turn superseded this turn.",
        );
        abort?.abort();
        queueUndeliveredSteers(supersededOwnerId, "superseded");
      }
      abort = new AbortController();
      const signal = abort.signal;
      // Turn ownership: this submit claims the shared turn state. Completion paths below check
      // `ownsTurn()` before settling anything — a stale (interrupted/superseded) turn stands down.
      turnEpoch += 1;
      const epoch = turnEpoch;
      turnOrchestrationConsent = { epoch, requested: orchestrationRequested || (operatorTurn && !pastedMessages.has(text) && helpersRequested(text)), text: routeText };
      const ownsTurn = (): boolean => epoch === turnEpoch;
      // `/resume` rebinds the store's live record without changing the process-boot record id.
      // Snapshot the record that owns this submitted turn so a late provisional/final receipt cannot
      // land on either the boot session or a session selected after this turn began.
      const turnWorkflowReceiptRecordId = sessionStore === undefined
        ? sessionRecordId
        : liveChatSessionRef(sessionStore)?.recordId ?? sessionRecordId;
      const taskTreeReceiptTurn = turn + 1;
      if (releaseRuntimeObservation !== undefined && !releaseBenchmarkTrialStarted) {
        releaseRuntimeObservation.beginBenchmarkTrial();
        releaseBenchmarkTrialStarted = true;
      }
      outcomes.submitted += 1;
      stallRetries = 0;
      modelTurnActive = true; turnBegan = Date.now();
      liveTurnPriorTrajectoriesHint = undefined; liveTurnCostFacts = undefined;
      const turnStartedAtMs = Date.now();
      turnFirstStreamAtMs = undefined;
      turnToolTimeMs = 0;
      refreshSleepInhibitor(); // W4-09 — hold the machine awake for the duration of this turn
      turnAcc = ""; withdrawnCutAnswer = undefined;
      candidateResolutionStreamBoundaryActive = false;
      candidateResolutionStreamTail = "";
      candidateResolutionStreamHidden = false;
      turnReasoning = "";
      turnReasoningStartedAt = undefined;
      h.onThinking?.({ text: "", streaming: false });
      uiSettledLen = 0;
      progressLabelledLen = 0;
      noteSent(text);
      turnBaselines = new Map();
      turnToolTraceMessages.length = 0;
      turnCommittedToolTrace.clear(); turnWorkTrace.clear();
      turnToolTraceResults.length = 0;
      outstandingForegroundToolCalls.clear();
      turnScriptRunId = undefined; turnToolCalls = 0; // W1-02 — fresh turn, fresh no-trace window for auto-retry
      if (!strictTaskToolCap || activeTurnToolCallBudget === undefined) {
        const countsOnly = maxToolCallsPerTurn === undefined && String(toolRepetitionGuard ?? "").trim() === "";
        activeTurnToolCallBudget = maxToolCallsPerTurn === undefined
          ? countsOnly ? createTurnToolCallBudget(Number.MAX_SAFE_INTEGER) : undefined
          : createTurnToolCallBudget(maxToolCallsPerTurn);
      }
      turnToolBudgetStartAdmitted = activeTurnToolCallBudget?.snapshot().admitted ?? 0;
      turnBoundariesDrained = 0; // T6 — a new turn has reached no steer boundary yet; never inherit
      // W3-08 — vendors already failed over to this turn, so a multi-brownout turn can't ping-pong.
      const failoverTriedVendors = new Set<string>([activeProvider]); let saidSignedOut = false, paidRouteAsked = false, sentWithNewer: string | undefined; signedOutProviders.look(providersWithKeys());
      inFlightShellCommands.clear(); // W2-05 — a fresh turn must never inherit a prior turn's kill hints
      const memberToolResults: ToolResult[] = [];
      const previousMemberToolResults = activeMemberToolResults;
      activeMemberToolResults = memberToolResults;
      const candidateResolutionToolCalls: CandidateResolutionToolCall[] = [];
      const previousCandidateResolutionToolCalls = activeCandidateResolutionToolCalls;
      activeCandidateResolutionToolCalls = candidateResolutionToolCalls;
      const turnBackgroundMerge = pendingBackgroundMerge;
      pendingBackgroundMerge = undefined;
      const showEvidence = (answer: string, results: ToolResult[]) => {
        const text = answerEvidence(persistedTurnText, answer, results, extractChangedFilesFromToolResults(results.filter((result) => !changedNothing(result)), options.workspaceRoot));
        if (text) h.onMessage({ id: `evidence-${epoch}`, role: "system", text });
      };
      let turnCompleted = false;
      // True once this turn pushed its accepted answer into `history`: a failure after that point
      // must not salvage the streamed text into history a second time.
      let turnAnswerCommitted = false;
      // If the first current-turn authority write fails, do not checkpoint the new user message
      // beside an older supported receipt. The live turn still fails visibly, while the durable
      // transcript/receipt pair remains on the last coherent boundary.
      let turnTranscriptCheckpointAllowed = true;
      // W1-04 — what the settle/fail hook needs to decide a completion notification: when the turn
      // started, whether it failed (the caught error), and the reply baseline (lastAssistantMessage
      // only counts as THIS turn's reply preview if the turn actually changed it).
      const turnStartedMs = Date.now();
      // X-6 (b) — open this turn in the model-readable run ledger BEFORE any tool can fire, so a
      // `harness_status` call made mid-turn reports the turn that is actually running (and pushes
      // the previous turn into `recentTurns`, which is what makes the owner's follow-up "status?"
      // answerable at all — by then the core runtime's own accumulator is gone).
      runActivityLedger.beginTurn(turn + 1, persistedTurnText, { route: workflowRouteMode });
      emitLifecycle("turn.accepted");
      const replyBeforeTurn = lastAssistantMessage;
      let turnError: unknown;
      let out: RunOutput | void = undefined;
      let autoModelSelection: AutoModelTurnSelection | undefined;
      let turnVerifyVerdict: string | undefined;
      let failedTurnRecordPromise: Promise<Awaited<ReturnType<typeof createFailedTurnRecord>> | undefined> | undefined;
      let failedTurnDispositionResult: ReturnType<typeof turnFailureDisposition> | undefined;
      let failedTurnHistoryMessage: Message | undefined; let failedTurnSteps: EndedTurnSteps | undefined;
      let turnUsageRecorded = false;
      // The turn's own model calls, counted as they are made, by the work each was made for: the lead's tool loop until a
      // retry resumes it (recovery) or a route failover rebinds it (failover). A failed pass, a recovered one and the
      // verifier's check are all in it, whatever each run's output or error reports again.
      const turnUsage: { readonly requests: ChatTurnRequests; source: "recovery" | "failover" | undefined } = { requests: {}, source: undefined };
      const turnLedgerCalls: ChatLedgerCall[] = [];
      const turnCalls = new ModelCallAccount(
        (call) => {
          const source = turnUsage.source ?? "lead";
          countTurnRequest(turnUsage.requests, source, call.usage);
          turnLedgerCalls.push({ call, source }); noteUsed(call);
        },
        (call) => { turnLedgerCalls.push({ call }); noteUsed(call); },
      );
      const publishTurnRequests = (): void => {
        if (liveSessionCost !== undefined) liveSessionCost.requests = requestLedgerFromCalls(turnLedgerCalls);
      };
      // Adds the turn to the session once. A call that finishes after this goes to the session on its own.
      const settleTurnCalls = (): { readonly usage: NonNullable<RunOutput["usage"]>; readonly cost: ModelCallsCost } | undefined => {
        const usage = turnCalls.usage();
        if (turnUsageRecorded || usage === undefined) return undefined;
        turnUsageRecorded = true;
        turnCalls.close();
        const cost = priceModelCalls(turnCalls.calls);
        sessionInputTokens += usage.inputTokens ?? 0;
        sessionOutputTokens += usage.outputTokens ?? 0;
        sessionSpendFn()?.recordTurn(usage, turnUsage.requests, turnUsage.source ?? "lead");
        refreshSessionCostFn(usage, cost);
        publishTurnRequests();
        const cache = cacheStatusFn();
        h.onStatus({
          inputTokens: sessionInputTokens,
          outputTokens: sessionOutputTokens,
          ...(cache !== undefined ? {
            cacheReadInputTokens: cache.cacheReadInputTokens,
            cacheWriteInputTokens: cache.cacheWriteInputTokens,
            ...(cache.hitRate !== undefined ? { cacheHitRate: cache.hitRate } : {}),
            ...(cache.cacheMissNotice !== undefined ? { cacheMissNotice: cache.cacheMissNotice } : {})
          } : {})
        });
        return { usage, cost };
      };
      const turnTraceStart = liveRuntimeTrace?.events.length ?? 0;
      const turnTraceAnchor = liveRuntimeTrace?.events.at(-1);
      // W2-17 — how many society agents this turn ran (0 = plain single-agent turn); the settle-site
      // worked-for separator cites it. Set from the folded tree when a society run completes below.
      let turnAgentCount = 0;
      void turnCalls.run(async () => {
        try {
          if (autoModelMode && !signal.aborted && ownsTurn()) {
            // User correction is feedback about the preceding route; consume it before selecting
            // this turn so "that's wrong" cannot be treated as an ordinary short prompt.
            autoModelOutcomes.noteUserCorrection(routeText);
            const escalation = autoModelOutcomes.takeEscalation();
            const pin = valueAfter(options.args, "--backend")?.trim(), own = await personAutoChoice(options.io.env ?? process.env, typedBackend(pin)), explicitBackend = automaticPin(pin, own.refused);
            const left = signedOutProviders.among(providersWithKeys(), activeProvider), candidates = modelOptions().map((opt) => ({
              vendor: opt.vendor,
              configured: !left.has(opt.vendor.trim().toLowerCase()) && ((usableUnasked(opt, [activeProvider, explicitBackend]) && !own.refused.has(opt.vendor)) || own.saved.has(opt.vendor)),
              defaultModel: opt.defaultModel,
              ...(opt.authMode !== undefined ? { authMode: opt.authMode } : {}),
              ...(asksOwnServer(opt.vendor, options.io.env ?? process.env) ? { ownServer: true } : {}),
              models: catalogModelsForVendor(opt.vendor, opt.authMode),
            }));
            const permitted = rulesInUse.refusal(liveInnerProvider) === undefined ? permittedInUse(options.io.env ?? process.env, activeProvider, liveInnerProvider) : undefined;
            const autoPick = selectAutoModelForTurn({
              refused: autoModelRefusals.all(),
              isAllowed: (vendor, newest) => isAllowed(vendor, newest, options.io.env ?? process.env),
              prompt: routeText,
              hasImages: submittedImageInput.refs.length > 0, ...(hasImageRefs(text) ? { readsPictures: await pictureReaders(options.io.env ?? process.env) } : {}),
              candidates: signInAllowedCandidates(candidates, options.io.env ?? process.env, permitted),
              currentVendor: activeProvider, onlyStarted: autoStart !== undefined && autoStart === liveInnerProvider,
              currentModel: model, providerInUse: activeProvider !== "echo" && candidates.some(({ vendor }) => vendor === activeProvider) ? activeProvider : liveInnerProvider?.route?.providerId,
              ...(explicitBackend !== undefined ? { pinnedVendor: explicitBackend } : {}),
              ...(escalation !== undefined ? {
                minimumTier: escalation.minimumTier,
                ...(escalation.excludeModel !== undefined ? { excludeModel: escalation.excludeModel } : {}),
              } : {}),
            });
            if (autoPick.noneLeft === true) sayDefaultModelLine(noModelLeftLine(autoPick.vendor));
            let finalAutoPick = autoPick;
            if ((autoPick.switched || permitted === undefined || goesOnElsewhere(autoPick, liveInnerProvider)) && !signal.aborted && ownsTurn()) {
              const switchRes = await switchLiveModel(autoPick.vendor, autoPick.model, "auto model", {
                automatic: true, saved: own.saved.has(autoPick.vendor),
                autoChoice: { before: autoPick.before, notice: sayDefaultModelLine, refused: () => autoModelRefusals.add(autoPick.vendor, autoPick.model) },
                beforeApply: ownsTurn,
              });
              if (!switchRes.ok) {
                finalAutoPick = {
                  ...autoPick,
                  vendor: activeProvider,
                  model,
                  switched: false,
                  reason: `${autoPick.reason} (kept ${model}: ${switchRes.reason})`,
                };
              } else {
                model = switchRes.model;
                activeProvider = switchRes.vendor;
                activeBackend = switchRes.vendor;
                activeProviderId = switchRes.providerId;
                committedLiveProvider = liveProvider;
              }
            }
            autoModelSelection = finalAutoPick;
            autoModelOutcomes.noteSelection(finalAutoPick);
            if (!signal.aborted && ownsTurn()) {
              h.onMessage({
                id: `auto-model-${turn + 1}-${createIdentifierSuffix()}`,
                role: "system",
                text: formatAutoModelTurnReceipt(finalAutoPick) + signedOutProviders.leftOutNote(left),
              });
            }
          }
          await lookForDeletion(turnRow); if (memoryStore !== undefined) memoryWorkBegins(memoryStore); if (!history.includes(turnRow)) { turnRow = { ...turnRow }; appendHistory(turnRow); } const instructionFilesChanged = await instructionFileEvents.beginTurn(currentSessionId());
          if (instructionFilesChanged || liveInstructionTrustChanged()) {
            reloadLiveProjectInstructions?.();
          } else {
            // Files can change between turns without being touched by a tool. Re-read them before
            // every model request so a long session never carries a stale instruction block forward.
            refreshLiveProjectInstructionsIfChanged?.();
          }
          await summaryModelNote.check(); await refreshLiveMemoryBlockSection?.(openingOf(liveHistoryContext(history.slice(0, -1)))); await liveMemoryUpgrade; await liveLearnedSkillsReload; await refreshLiveLearnedSkills?.().catch(() => undefined); // this turn sends the blocks as stored at its start
          let modelInput = submittedImageInput.refs.length > 0 ? submittedImageInput.cleanedText : text;
          let unseenFiles = ""; // What the model is told about the files of this message that it does not take.
          const shellNotice = shellCommandTypedInChatNotice(text);
          if (shellNotice !== undefined) h.onMessage({ id: `shell-cmd-${createIdentifierSuffix()}`, role: "system", text: shellNotice });
          let directContinuationHistory: Message[] | undefined;
          let directContinuationNoTools = false;
          let directContinuationAllowedToolNames: ReadonlySet<string> | undefined;
          let directContinuationInitialToolChoice: ModelToolChoice | undefined;
          let responseScopeFidelityAuditUsed = false;
          let postAnswerContractAuditUsed = false;
          // An ordinary chat gets its answer and nothing after it. The checks below read `checkedTask`, which is empty
          // unless this turn checks its answer (answer-checks.ts). What can take an answer back (the typed evidence receipt,
          // the withheld draft) stays with benchmarks, and so do the checks' own words.
          const answerChecks = answerChecksFor({
            task: routeText,
            benchmark: benchmarkChat,
            configured: configuredAnswerChecks,
            env: options.io.env ?? process.env,
          });
          const checkedTask = answerChecks === "off" ? "" : routeText;
          const sayCheck = (message: TuiMessage, always = false): void => {
            if (always || answerChecks === "measured") h.onMessage({ ...message, verboseOnly: true });
          };
          const turnAnswerContractShape: AnswerContractTaskShape = answerContractTaskShape(checkedTask);
          let turnCandidateReconciliation: SocietyCandidateReconciliationReceipt | undefined;
          let turnCandidateResolution: SocietyCandidateResolutionReceipt | undefined;
          // Once a high-risk pending authority is written, every terminal replacement — including a
          // structured handoff that clears answer authority — must cross the same strict durable
          // boundary before presentation. Otherwise a failed best-effort write can leave durable
          // state saying "candidate resolution pending" after the UI has accepted a handoff.
          let candidateResolutionAuthorityOpened = false;
          const candidateResolutionEnabled = answerChecks === "measured"
            && (options.io.env ?? process.env).OMEGA_CANDIDATE_RESOLUTION_GATE !== "0";
          let candidateResolutionRequired = candidateResolutionEnabled && turnAnswerContractShape.required;
          candidateResolutionStreamBoundaryActive = candidateResolutionRequired;
          // Attachment input: detect media/file refs FIRST (so `@file.pdf` isn't treated as TEXT by
          // @-mention resolution below), strip them out of the prompt text, and carry loaded binary parts
          // for the run input. A file that cannot be sent stays in the question by its name, and one line says why.
          let imageParts: ChatContentPart[] = [];
          let textWithUnseenNames: string | undefined, namesOfFiles: readonly Message[] = [];
          // Only this turn's files stay uploadable: every turn drops the earlier ones first, whether or not it
          // attaches a file and even if loading the files is aborted. The files are registered below.
          browserUploadAttachments?.clear();
          let turnUploadFiles: ChatUploadAttachmentInput[] = [];
          if (submittedImageInput.refs.length > 0) {
            // A model never gets a kind of file that it does not declare, nor one that is too large or cannot be read: the
            // question goes on with the name, the person reads why, and the model is told that it has not seen the content.
            const takes: Parameters<typeof filesForModel>[2] = (kind) => liveProvider === undefined || liveProvider.supports.includes(kind);
            const stays = await askAboutFarFiles?.(farFiles, submittedImageInput.refs.filter(({ modality }) => takes(modality ?? "image")), signal); const attached = await attachedFiles(submittedImageInput.refs, { signal, takes, ...(stays === undefined ? {} : { stays }) });
            const files = filesForModel(attached, model, takes);
            const sent = attached.filter(({ kind, part }) => part !== undefined && takes(kind));
            imageParts = [...files.parts];
            namesOfFiles = namesOfSentFiles(sent);
            turnUploadFiles = localFilesOf(sent); // Uploads mirror the parts that the model gets, never a file it did not get.
            // The message was saved before its files were read.
            const saved = attachmentHistoryText(submittedImageInput.cleanedText, sent.length, attached.length - sent.length), at = history.lastIndexOf(turnRow);
            if (at >= 0 && saved !== turnRow.content) {
              savedWithUnsentFiles.set(text, saved); // Sent again, it is found by this text.
              turnRow = { ...turnRow, content: saved };
              history[at] = turnRow;
              historyCharCount.replace(history);
            }
            if (sent.length < attached.length) {
              attached.filter((file) => !sent.includes(file)).forEach(({ kind }, at) => {
                const line = `${files.notSent[at]}${takes(kind) ? "" : " /model chooses another model."}`;
                h.onMessage({ id: `img-${createIdentifierSuffix()}`, role: "system", text: line });
              });
              textWithUnseenNames = detectAttachmentRefs(text, ({ value }) => sent.some(({ path: name }) => name === value)).cleanedText;
              unseenFiles = files.forModel;
            }
          }
          // `@file` mention parity (Gemini CLI / Claude Code): expand @paths into governed file context
          // the model sees, before the turn. Anti-leak enforced by the sandbox. Runs on `modelInput` (image
          // refs already stripped) so an `@image.png` isn't double-handled as a text file.
          if (mentionSandbox !== undefined && /(?:^|\s)@[^\s@]+/.test(modelInput)) {
            // A slow read must not outlive an Esc: stop WAITING the moment the turn is cancelled (the
            // disowned turn then unwinds at the model call instead of after the read finishes).
            // `@selection` comes from the connected editor bridge, not the file sandbox.
            const selectionRead = await awaitUnlessStopped(
              resolveEditorSelectionMention(modelInput, options.workspaceRoot, options.io.env ?? process.env, options.io.fetch ?? fetch),
              { signal, timeoutMs: 5_000 }
            );
            if (selectionRead.kind !== "aborted") {
              const editorSelection = selectionRead.kind === "value" ? selectionRead.value : { error: "editor bridge did not answer in time" };
              const mentions = await awaitUnlessStopped(
                resolveFileMentions(modelInput, mentionSandbox, editorSelection !== undefined ? { editorSelection } : {}),
                { signal }
              );
              if (mentions.kind === "value") {
                modelInput = mentions.value.input;
                for (const notice of mentions.value.notices) {
                  h.onMessage({ id: `mention-${createIdentifierSuffix()}`, role: "system", text: notice });
                }
              }
            }
          }
          // The names come back only here: above, an `@report.pdf` would be read as a text file.
          if (textWithUnseenNames !== undefined) modelInput = `${textWithUnseenNames}${modelInput.slice(submittedImageInput.cleanedText.length)}`;
          // Keep /add and /read-only parity with line mode: pinned files are transient model input,
          // while the durable user turn remains the clean text above. This must happen after @mentions
          // so a pin never gets lost when the TUI takes its separate turn path.
          if (mentionSandbox !== undefined && pinnedContexts.length > 0) {
            const pinned = await awaitUnlessStopped(applyPinnedContext(modelInput, pinnedContexts, mentionSandbox), { signal });
            if (pinned.kind === "value") {
              modelInput = pinned.value.input;
              for (const notice of pinned.value.notices) {
                h.onMessage({ id: `pinned-${createIdentifierSuffix()}`, role: "system", text: notice });
              }
            }
          }
          // PERSISTENT-MEMORY RECALL: the chat runtime's contextManager assembles only the transcript, NOT the
          // memory store — so remembered facts (the `remember` tool, prior sessions) would never resurface without
          // this. Prepend relevant workspace facts and this agent's own failed-tool cautions to THIS turn's model input only (transient; the stored
          // user message stays clean). Applies to normal AND society turns. Best-effort — never breaks a turn.
          const leftOutLimit = outputLimit.note(outputLimitInUse()); if (leftOutLimit !== undefined) h.onMessage({ id: `output-limit-${createIdentifierSuffix()}`, role: "system", text: leftOutLimit }); turnRecalledFactCount = 0;
          turnRecalledPlaybooks = []; liveTurnFront = liveTurnSearchFront = ""; const asWritten = modelInput, isOwn = options.headless !== true /* a message to `omega gateway` stays as it was written */, fewSaved = isOwn ? savedFacts?.all() ?? [] : [], wishes = isOwn ? lastingWishesBlock(liveMemoryBlockSection) : ""; const inView = liveHistoryContext(history); // what a team is sent too: the chat's own run can be sent more (conversationToSend)
          wordsOfChats.turnBegins(operatorTurn && !sentByPrograms.delete(text) && !pastedMessages.has(text) ? typedParts.get(text) ?? typedParts.get(typedForTurn) ?? typedForTurn : undefined);
          const saidOn = liveRoute();
          if (saidOn !== undefined && sessionStore !== undefined && sessionRecordId !== undefined) await saveWhereItIsSaid(sessionStore, resolveLiveChatSessionRecordId(sessionStore, sessionRecordId), saidOn, runningChatEnvironment(options.workspaceRoot, options.io), wordsOfChats.goesTo());
          if (memoryStore !== undefined && !isTrivialChatPrompt(modelInput, { hasPriorAssistantTurn: turn > 0 })) {
            try {
              emitLifecycle("memory.recall.start"); const remembered = memoryStore;
              // Best-effort by design, so it is also BOUNDED: a slow memory backend costs this turn
              // its recalled facts, never the user minutes of shimmer before the model is asked.
              const { recall, caution } = await wordsOfChats.forAWholeTurn(() => recallWithOperationalLessons(
                searchFactsOfTurn((text) => remembered.search(userId !== undefined
                  ? { text, scopes: ["workspace", "user"], workspaceId, ownerId: userId }
                  : { text, scopes: ["workspace"], workspaceId }), modelInput, inView, memoryResultIsUserFact),
                memoryStore!,
                { text: modelInput, workspaceId, agentId: CHAT_AGENT_ID, ...(userId !== undefined ? { ownerId: userId } : {}), signal, timeoutMs: TUI_MEMORY_RECALL_TIMEOUT_MS },
              ));
              emitLifecycle(recall.kind === "value" ? "memory.recall.done" : `memory.recall.${recall.kind}`);
              const hits = recall.kind === "value" ? recall.value : [];
              // ONLY deliberate facts (the `remember` tool's "user-fact" tag). Surfacing raw conversation memory
              // (old prompts) made the agent treat past instructions as current tasks → derailed answers.
              const facts = (hits as unknown[]).filter(memoryResultIsUserFact).map(memoryResultContent).filter((c) => c.length > 0).slice(0, isOwn && asksAboutThePerson(asWritten) ? FACTS_ABOUT_THE_PERSON : FACTS_BEFORE_A_MESSAGE);
              const besideBlock = facts.filter((fact) => savedFacts?.has(fact) !== true), atMessage = [...new Set([...fewSaved, ...(fewSaved.length > 0 ? besideBlock : facts)])]; // the few stand here too, whole, whatever the message says: a model keeps to them here
              const factsInFront = `${wishes}${atMessage.length === 0 ? "" : recalledFactsBlock(atMessage)}`;
              modelInput = `${factsInFront}${modelInput}`; turnRecalledMemoryChars += factsInFront.length;
              if (facts.length > 0) {
                turnRecalledFactCount = facts.length;
                // Once for each set of facts, for the list of steps (run-rows.ts): which ones the answer could draw on.
                const sig = facts.join("|");
                if (sig !== lastRecallSig) {
                  lastRecallSig = sig;
                  h.onMessage({ id: `mem-${turn}`, role: "system", text: `Remembered for this: ${facts.map((fact) => safeTuiDetailText(fact)).join(" · ")}` });
                }
              }
              const recalledPlaybooks = selectRecalledPlaybooks(hits as unknown[]);
              if (recalledPlaybooks.length > 0) {
                turnRecalledPlaybooks = recalledPlaybooks.map(({ recordId, playbook }) => ({
                  recordId,
                  name: playbook.slug
                }));
                const playbookHints = recalledPlaybooks.map(({ playbook }) => {
                  const title = redactSensitiveText(playbook.title).replace(/\s+/gu, " ").trim();
                  const description = redactSensitiveText(playbook.description).replace(/\s+/gu, " ").trim();
                  return `- ${title}: ${description}`;
                });
                modelInput = `${PLAYBOOKS_HEADING}\n${playbookHints.join("\n")}\n\n${modelInput}`;
              }
              if (caution.length > 0) {
                turnRecalledMemoryChars += caution.length;
                modelInput = caution + modelInput;
              }
              liveTurnFront = modelInput.slice(0, modelInput.length - asWritten.length);
              liveTurnSearchFront = factsInFront === "" ? liveTurnFront : liveTurnFront.replace(factsInFront, () => (besideBlock.length === 0 ? "" : recalledFactsBlock(besideBlock)));
              const recalledCount = turnRecalledFactCount + turnRecalledPlaybooks.length;
              if (recalledCount > 0) {
                liveLivingMemory?.recordRecall(recalledCount, turnRecalledPlaybooks.map(({ recordId }) => recordId));
              }
            } catch { /* recall is best-effort */ }
          }
          if (modelInput === asWritten && (wishes !== "" || fewSaved.length > 0)) { liveTurnFront = `${wishes}${fewSaved.length === 0 ? "" : recalledFactsBlock(fewSaved)}`; modelInput = `${liveTurnFront}${asWritten}`; } // "Thanks!" is not searched for, and a search can fail
          if (history.every((message) => message === turnRow)) filesRead.clear();
          const changedFiles = isOwn ? filesRead.changedRow(options.workspaceRoot) : ""; // the last of these rows, right before the message
          if (changedFiles !== "") { liveTurnFront = `${modelInput.slice(0, modelInput.length - asWritten.length)}${changedFiles}`; modelInput = `${liveTurnFront}${asWritten}`; }
          liveChatBefore = strictTaskToolCap ? undefined : await chatBefore.lineFor(currentSessionId(), history.every((message) => message === turnRow), wordsOfChats, options.io.env ?? process.env, listSessionsFn);
          // Closed-loop pre-turn trajectory recall (TrajectDB / local JSONL store, bounded <= 1,500 chars).
          // Injected as turn system instructions (never mutating user prompt text or history).
          liveTurnPriorTrajectoriesHint = undefined; liveTurnCostFacts = liveSessionCost === undefined ? undefined : costFactsForQuestion(routeText, { cost: liveSessionCost, model: activeProviderId, ...(liveProvider?.route !== undefined ? { route: liveProvider.route } : {}) });
          if (options.headless !== true /* what the owner typed elsewhere is not for a bot */ && liveTrajectDb !== undefined && liveSelfAwarenessLearningFn() && liveTrajectDb.isRecallEnabled() && liveTrajectDb.getStatus().totalTrajectories > 0) {
            try {
              const recalledTraj = await awaitUnlessStopped(
                wordsOfChats.forAWholeTurn(() => liveTrajectDb!.recallForPrompt(routeText, { workspace: options.workspaceRoot })),
                { signal }
              );
              if (recalledTraj.kind === "value" && recalledTraj.value.hits.length > 0) {
                const actionableHits = turnsNotIn(inView, recalledTraj.value.hits).filter((hit) =>
                  hit.record.toolsUsed.length > 0
                  || hit.record.filesChanged.length > 0
                  || hit.record.lessons.length > 0
                  || hit.record.status === "failed"
                );
                const hint = actionableHits.length > 0
                  ? formatPriorTrajectoriesHint(actionableHits)
                  : undefined;
                if (hint !== undefined) {
                  liveTurnPriorTrajectoriesHint = hint;
                  liveLivingMemory?.recordRecall(actionableHits.length);
                }
              }
            } catch { /* trajectory recall is best-effort */ }
          }
          // The attachment ids reach the model after recall, so they are not part of the memory search text. A turn
          // that was interrupted or superseded while its files loaded registers nothing and clears nothing.
          modelInput = registerTurnUploadAttachments(`${modelInput}${unseenFiles}`, turnUploadFiles, browserUploadAttachments, () => !signal.aborted && ownsTurn());
          // D3 — apply the operator control plane exactly as line mode does (chat-command.ts:1281). Without
          // this, `/personality`, `/output-style`, the `/agent <lane>` preference and `/goal` side-notes
          // printed success receipts but NEVER reached the model in the TUI. Wraps the fully-assembled
          // input (after @-mentions + memory recall) so both the single-agent turn and society members
          // inherit the posture. A no-op string passthrough when nothing is set (default posture).
          modelInput = applyOperatorFrameFn(modelInput); const reportedWork = operatorTurn ? settledLanes.forModel(currentSessionId(), wordsOfChats.admitsHelper) : undefined; const endedWork = operatorTurn ? jobsForModel.forModel(sessionShellJobs.list(), reportedWork, currentSessionId()) : undefined; // outside text for the model: nothing below may judge it
          // Society routing (Phase F): run the turn through the multi-agent society + live tree and settle the
          // ONE final answer through the SAME stream path (onStreamDelta → onStreamEnd) as a normal turn —
          // single in, single out. Members are still text-only (no tool execution), but both fixed and elastic
          // society turns share the same brain recall/writeback and execution-verifier memory gate.
          // When governed member TOOLS are wired, the non-interactive auto-deny must apply.
          // Society members are text-only (v1), so a turn carrying images goes to the single vision-capable
          // turn below rather than the society. (Society image support is a documented follow-up.)
          // L4 dual-process gate: explicit `on` always engages; `auto` lets the (free, heuristic) gate decide per
          // turn — trivial/familiar turns take the fast single-agent path, complex/novel ones escalate to the society.
          // (Novelty-via-brain-recall is available in the gate but not wired here to keep the decision a synchronous,
          // zero-cost text heuristic; complexity/decomposition signals carry the routing.)
          const societyEligible = liveProvider !== undefined && imageParts.length === 0;
          // preferInProcessSocietyLane is computed at submit (workflow auto + `/society-mode elastic`).
          const societyTaskTreeEntry = preferInProcessSocietyLane
            ? undefined
            : resolveTuiWorkflowTaskTreeEntry({
                route: workflowTurnRoute,
                choice: workflowChoice,
                multimodalInput: imageParts.length > 0,
                ...(workflowTurnRoute.routeMode === "organism"
                  ? { preferredOrganismTaskTreeRoute: preferredOrganismTaskTreeRoute(workflowTurnRoute) }
                  : {}),
              });
          // Task-tree turns end in runtime control state, not a terminal factual candidate. They are
          // intentionally excluded from the pre-execution answer contract below, so exclude them from
          // the matching final receipt boundary as well; otherwise a valid task-tree handoff is replaced
          // with an unsupported-answer fallback that the planner was never instructed to satisfy.
          candidateResolutionRequired = candidateResolutionRequired && societyTaskTreeEntry === undefined;
          candidateResolutionStreamBoundaryActive = candidateResolutionRequired;
          if (societyTaskTreeEntry !== undefined) {
            h.onStatus({
              // Plain verb, not the entry's internal "workflow: <route> task-tree route" narration.
              statusLabel: "breaking this into tasks",
              workflow: societyTaskTreeEntry.workflow,
            });
          }
          // DEFECT A — ONE fan-out authority. Every route (operator `/society`, `/route elastic`, the
          // sticky society flags, and auto) is now a CEILING and an engine preference, never a bypass:
          // the plan decides WHETHER the turn fans out and HOW WIDE, and the conversational floor holds
          // against all of them. `plan.reason` is printed, so the decision is inspectable either way.
          const operatorWantsSocietyRoute = workflowRouteMode === "society"
            || workflowRouteMode === "elastic"
            || preferInProcessSocietyLane
            || (workflowRouteMode === "auto" && societyModeOn);
          const fanOutPlan = societyFanOutPlan({
            text: modelInput,
            // What the operator typed (a /goal iteration: its objective) — never the expanded @-mention
            // bodies in modelInput. The read-only team floor reads this.
            requestText: workflowRouteText,
            ...(operatorWantsSocietyRoute ? { operatorRequested: true } : {}), ...(societyMemberCopies && workflowRouteMode !== "elastic" && !societyElasticMode ? { memberCopies: true } : {}),
          });
          const deterministicSynthesisRequired = deterministicSynthesisCapacityRequired(checkedTask);
          let engageSociety = false;
          let societyRoute: "fixed" | "elastic" = "fixed";
          let autoReason: string | undefined;
          let fanOutDeniedNotice: string | undefined;
          if (societyTaskTreeEntry === undefined && societyEligible) {
            const operatorWantsSociety = operatorWantsSocietyRoute;
            const autoWantsSociety = workflowRouteMode === "auto" && societyAutoMode;
            if (operatorWantsSociety || autoWantsSociety) {
              engageSociety = fanOutPlan.engage;
              // The operator's route still picks the ENGINE when the plan says fan out.
              societyRoute = workflowRouteMode === "society"
                ? "fixed"
                : workflowRouteMode === "elastic" || societyElasticMode
                  ? "elastic"
                  : societyRouteFromDecision(fanOutPlan.route);
              autoReason = fanOutPlan.reason;
              if (operatorWantsSociety && !fanOutPlan.engage) {
                // Legible, never silent: an operator route that asked for the team and did not get it says so.
                fanOutDeniedNotice = fanOutPlan.floored
                  ? `answered directly — ${fanOutPlan.reason}. Say "use the team" to fan this one out anyway.`
                  : `answered directly — ${fanOutPlan.reason}.`;
              }
            }
          }
          if (fanOutDeniedNotice !== undefined) {
            h.onMessage({ id: `fanout-${epoch}`, role: "system", text: fanOutDeniedNotice });
          }
          // A post-answer semantic audit cannot recover source coverage or a coherent computation
          // receipt that the initial plan never gathered. Detect only generic task shapes after all
          // routing/fan-out decisions, then give the same operational contract to the direct agent
          // and every society context before the first provider call. This transient briefing does
          // not alter stored user history or routing text, supplies no answer, and shares the existing
          // answer-contract kill switch.
          const preExecutionContractGuidance: string[] = [];
          if (
            societyTaskTreeEntry === undefined
            && (options.io.env ?? process.env).OMEGA_ANSWER_CONTRACT_AUDIT !== "0"
          ) {
            const taskGuidance = answerContractTaskGuidance(turnAnswerContractShape);
            if (taskGuidance.length > 0) preExecutionContractGuidance.push(taskGuidance);
          }
          if (societyTaskTreeEntry === undefined && candidateResolutionRequired) {
            preExecutionContractGuidance.push(candidateResolutionInstruction({
              contract: turnAnswerContractShape,
              taskText: routeText,
              includeFinalEnvelope: !engageSociety,
            }));
          }
          if (preExecutionContractGuidance.length > 0) {
            modelInput = `${preExecutionContractGuidance.join("\n\n")}\n\n${modelInput}`;
          }
          if (candidateResolutionRequired) {
            if (signal.aborted || !ownsTurn()) return;
            candidateResolutionAuthorityOpened = true;
            turnCandidateResolution = pendingCandidateResolutionReceipt(turnAnswerContractShape);
            const pendingWorkflowReceipt = buildChatWorkflowTurnReceipt({
              choice: workflowChoice,
              route: workflowTurnRoute,
              run: { toolResults: [] },
              candidateResolution: turnCandidateResolution,
            });
            // Replace any previous turn's supported authority before the first provider call. A
            // terminal answer may replace this receipt only through the strict durable-write path.
            lastWorkflowReceipt = pendingWorkflowReceipt;
            h.onStatus({ workflowReceipt: pendingWorkflowReceipt });
            if (sessionStore !== undefined && turnWorkflowReceiptRecordId !== undefined) {
              turnTranscriptCheckpointAllowed = false;
              await persistWorkflowReceipt(
                sessionStore,
                turnWorkflowReceiptRecordId,
                pendingWorkflowReceipt,
                { failClosed: true, isCurrent: ownsTurn },
              );
              turnTranscriptCheckpointAllowed = true;
              if (signal.aborted || !ownsTurn()) return;
            }
          }
          if (engageSociety && liveProvider !== undefined) {
            // Benchmark route witness: a society-routed turn never reaches the canonical `runTurn`
            // dispatch (which attests the route there), so attest the SAME active route here,
            // before the society's first provider call. The sealed-run reader requires this
            // artifact for acceptance; the write is a no-op outside a benchmark campaign.
            writeTuiRuntimeRouteWitness({
              env: options.io.env ?? process.env,
              backend: routeWitnessBackend,
              provider: activeProvider,
              providerId: activeProviderId,
              model,
              reasoningEffort: effortFn(),
              providerSource: activeProviderSource,
              authRoute: activeOpenAiAuthRoute,
              state: routeWitnessState,
            });
            executionCompositionSequence += 1;
            await observeAndPersistExecutionCompositionAttestation(
              createNonCanonicalOmegaExecutionCompositionAttestation({
                executionId: `${currentSessionId()}:${epoch}:${executionCompositionSequence}`,
                surface: LOCAL_TUI_DIRECT_RUNTIME_EXECUTION_COMPOSITION_SURFACE,
                bypass: {
                  kind: "direct-runtime",
                  reason: "TUI society routing executes provider/member runtimes outside the canonical controller."
                }
              })
            );
            foregroundSocietyEpoch = epoch;
            const societyControl = createSocietyTreeControl({ actor: "user" });
            activeSocietyControl = societyRoute === "fixed" ? societyControl : undefined;
            const teamOver = announceTeam((event) => h.onTeamWatch?.(event), teamForming(societyRoute === "elastic", societyMemberCopies));
            const onSocietyStreamEvent = (event: SocietyTreeStreamEvent): void => {
              if ((signal.aborted || !ownsTurn()) && event.kind === "agent.task.delegated") return; // no new task after the stop; how the others ended is told
              h.onSocietyBoardEvent?.(event as unknown as SocietyBoardEvent);
            };
            const onElasticStreamEvent = elasticStreamEvents(onSocietyStreamEvent);
            const depthForRun = societyDepth ?? 2;
            // Honest expectation-setting in plain words (no ELASTIC/fork–join/depth-N router-speak):
            // a multi-call wait before the live tree appears must not read as "stuck".
            h.onStatus({
              // X-6 (d) — this label is emitted BEFORE the decomposer returns, so it cannot know
              // whether the plan will earn more than one member; "splitting into parallel tasks" was
              // a claim about execution made before any execution existed.
              statusLabel: societyRoute === "elastic"
                ? "Team starting — breaking the task down"
                : "assembling a team — agents appear below as they start",
              workflow: societyWorkflowStatus({ route: societyRoute, ...(autoReason !== undefined ? { autoReason } : {}), choice: workflowChoice }),
            });
            if (societyRoute === "elastic") {
              // Visible before the decomposer returns — a silent wait looks like a stuck task-tree.
              h.onMessage({ id: `soc-plan-start-${epoch}`, role: "system", text: planHeadline(routeText) });
            }
            // Thread prior turns in (same as the normal path's `history.slice(0,-1)`) so a society follow-up
            // has the conversation context — it returns "like a normal chat", not a fresh amnesiac run.
            const priorTurns = liveHistoryContext(history.slice(0, -1)).map(withoutTurnWork).map((m) => { const content = textOf(m.content); return { ...withTurnOrigin({ role: m.role, content, ...(m.metadata !== undefined ? { metadata: m.metadata } : {}) }), content }; });
            // THROTTLE live-tree updates: Phase M streams a tree per member TOKEN (hundreds/sec) — re-rendering the
            // live region that fast floods the terminal (Ink can't clear in time). Cap to ~8/sec. The cap
            // keeps the LATEST tree (trailing flush): a leading-edge-only cap dropped the burst's
            // agent.start tree, and Society Watch read "0 members" while a member worked (sweep f0016).
            const societyTreeThrottle = createSocietyTreeThrottle((tree) => {
              if (signal.aborted) { return; }
              h.onSocietyTree?.(tree);
              const progress = societyLiveProgressLabel(tree);
              if (progress !== undefined) { h.onStatus({ statusLabel: progress }); }
            });
            const onSocietyTreeThrottled = (fold: SocietyTreeFold): void => {
              if (signal.aborted) { societyTreeThrottle.cancel(); return; }
              societyTreeThrottle.push(fold);
            };
            // D16 — conversational narration of the run alongside the live tree (a real-time "watch the
            // team work" feed). Guarded by ownsTurn/abort so a stale run can't write into a newer turn.
            // The headline is the operator's request (never modelInput's @-mention bodies), and the
            // elastic lane has already posted it above — so the root plan event adds no second copy.
            const societyNarrator = createSocietyTurnNarrator(h, {
              rootHeadline: routeText,
              rootHeadlinePosted: societyRoute === "elastic",
            });
            // X-6 (d) — count what the engine ACTUALLY reported so the closing line can state it.
            // Separate from the narrator: the narrator's line cap must never change the counts.
            const societyRunObserver = createSocietyRunObserver();
            const onSocietyEvent = (event: SocietyEvent): void => {
              if (signal.aborted || !ownsTurn()) { return; }
              societyRunObserver.observe(event);
              societyNarrator(event);
            };
            // A society may stop unaccepted or need source finalization. Keep a bounded fraction of
            // the same strict turn ledger for that terminal phase; member denials still increment the
            // outer witness, and an accepted evidence-complete society simply leaves the reserve unused.
            const societyToolReserve = activeTurnToolCallBudget === undefined
              ? 0
              : societyFinalizationToolReserve(activeTurnToolCallBudget.limit, routeText);
            const societyMemberToolCallBudget = activeTurnToolCallBudget?.withReservedRemaining(societyToolReserve);
            const plannedElasticMembers = societyBudget?.maxAgents !== undefined
              ? Math.min(fanOutPlan.members, societyBudget.maxAgents)
              : fanOutPlan.members;
            const elasticMaxMembers = strictEvidenceSocietyMaxMembers({
              strictTaskToolCap,
              plannedMembers: plannedElasticMembers,
              toolNames: new Set(liveTools.map((tool) => tool.name)),
            });
            const elasticMemberRunner = createElasticMemberRunner?.({ runId: onElasticStreamEvent.runId,
              ...(strictTaskToolCap && activeTurnToolCallBudget !== undefined
                ? {
                    toolCallBudgetForLane: (memberInput: ElasticMemberRunnerInput) =>
                      activeTurnToolCallBudget?.withReservedRemainingAndAdmissionLimit(
                        societyToolReserve,
                        societyLaneToolAdmissionLimit({
                          limit: activeTurnToolCallBudget.limit,
                          reservedRemaining: societyToolReserve,
                          memberCount: elasticMaxMembers,
                          laneRole: memberInput.laneRole ?? "primary",
                        }),
                      ),
                  }
                : societyMemberToolCallBudget !== undefined
                  ? { toolCallBudget: societyMemberToolCallBudget }
                  : {}),
              onToolCall: (event) => {
                if (signal.aborted || !ownsTurn()) { return; }
                recordCandidateResolutionToolCall({
                  resultId: elasticMemberToolEventId(event),
                  name: event.call.name,
                  arguments: event.call.arguments,
                });
                evidenceLedger.noteToolCall({
                  id: elasticMemberToolEventId(event),
                  name: event.call.name,
                  ...(event.call.arguments !== undefined ? { args: event.call.arguments } : {}),
                });
              },
              onToolResult: (event) => {
                if (signal.aborted || !ownsTurn()) { return; }
                evidenceLedger.noteToolResult({
                  id: elasticMemberToolEventId(event),
                  name: event.result.name,
                  ok: event.result.ok,
                  content: event.result.content,
                });
                emitElasticMemberToolResult(h, event);
                // W2-02 — society steering: `/talk <role>: …` (or `/steer`) mid-run folds into the
                // society's shared context at a member's tool boundary. Whole-turn steers registered
                // during a society run land here too (they never reach the normal-turn boundary).
                deliverSteersToHistory([
                  ...steerRegistry.deliverMemberBoundary(epoch),
                  ...drainTurnBoundarySteers(epoch)
                ]);
              },
            });
            const societyMemberRunner = createSocietyMemberRunner?.({
              ...(societyMemberToolCallBudget !== undefined ? { toolCallBudget: societyMemberToolCallBudget } : {}),
              onToolCall: (event) => {
                if (signal.aborted || !ownsTurn()) { return; }
                recordCandidateResolutionToolCall({
                  resultId: societyMemberToolEventId(event),
                  name: event.call.name,
                  arguments: event.call.arguments,
                });
                evidenceLedger.noteToolCall({
                  id: societyMemberToolEventId(event),
                  name: event.call.name,
                  ...(event.call.arguments !== undefined ? { args: event.call.arguments } : {}),
                });
              },
              onToolResult: (event) => {
                if (signal.aborted || !ownsTurn()) { return; }
                evidenceLedger.noteToolResult({
                  id: societyMemberToolEventId(event),
                  name: event.result.name,
                  ok: event.result.ok,
                  content: event.result.content,
                });
                emitSocietyMemberToolResult(h, event);
                deliverSteersToHistory([
                  ...steerRegistry.deliverMemberBoundary(epoch),
                  ...drainTurnBoundarySteers(epoch)
                ]);
              },
            });
            // Lead ruling 108: the members read why the last turn's FORGED_TOOL markers were refused.
            const forgeRefusals = strictTaskToolCap ? [] : forgedToolStore.takeRefused();
            const forgeFeedback = forgeRefusals.length > 0 ? forgedToolRefusalFeedback(forgeRefusals) : undefined;
            const society = societyRoute === "elastic"
              ? await runElasticSocietyChatTurn({
                  text: modelInput, ...(endedWork !== undefined ? { reported: endedWork } : {}),
                  provider: liveProvider,
                  signal,
                  ...(forgeFeedback !== undefined ? { forgeFeedback } : {}),
                  ...(priorTurns.length > 0 ? { history: priorTurns } : {}),
                  ...(brain !== undefined ? { brain } : {}),
                  sessionId: currentSessionId(),
                  ...(mentionSandbox !== undefined ? { verifyNode: createExecutionVerifier(mentionSandbox, { env: options.io.env ?? process.env }) } : {}),
                  // A — width scales with complexity. The plan supplies the number of agents the work
                  // earned (2-3 / 4-6 / 8-12 by tier, past the old flat 6 cap); the operator's budget
                  // remains the HARD ceiling and is never raised by the plan.
                  maxMembers: elasticMaxMembers,
                  // Let decomposition determine physical width. The engine still exposes an explicit
                  // independent-lane primitive to callers that need it, but forcing a skeptical duplicate
                  // on every live turn spends the shared tool budget before evidence can be opened.
                  minimumIndependentMembers: 1,
                  ...(elasticMemberRunner !== undefined ? { memberRunner: elasticMemberRunner } : {}),
                  ...(sessionSpendFn() !== undefined ? { spend: sessionSpendFn()!.society({ live: true, childPrefix: `foreground:${turn}` }) } : {}),
                  onTreeModel: onSocietyTreeThrottled,
                  onEvent: (event) => { onElasticStreamEvent(event); onSocietyEvent(event); }, onTasks: (tasks) => h.onTeamWatch?.({ kind: "tasks", at: Date.now(), runId: onElasticStreamEvent.runId, tasks }),
                }).finally(() => { teamOver();
                  if (foregroundSocietyEpoch === epoch) foregroundSocietyEpoch = undefined;
                  // The run settled (or threw): a held tree must never land after the settled one below.
                  societyTreeThrottle.cancel();
                })
              : await runSocietyChatTurn({
              text: modelInput, ...(endedWork !== undefined ? { reported: endedWork } : {}),
              provider: liveProvider,
              signal,
              depth: depthForRun,
              ...(forgeFeedback !== undefined ? { forgeFeedback } : {}),
              ...(priorTurns.length > 0 ? { history: priorTurns } : {}),
              ...(brain !== undefined ? { brain } : {}),
              sessionId: currentSessionId(),
              ...(addressee !== undefined ? { address: addressee } : {}),
              // Phase N-FLEET slice 1 — execution-grounded verify (real exit code, no model opinion): what runs, and
              // where, is execution-verifier.ts's. A runnable artifact that fails becomes a struggle signal.
              ...(mentionSandbox !== undefined ? { verifyNode: createExecutionVerifier(mentionSandbox, { env: options.io.env ?? process.env }) } : {}),
              ...(societyMemberRunner !== undefined ? { workerExecutor: societyMemberRunner } : {}),
              ...(societyBudget !== undefined ? { budget: societyBudget } : {}), ...(societyMemberCopies ? { memberCopies: true, workspaceRoot: options.workspaceRoot, ...(scheduleMonitorConfirm !== undefined ? { confirmMemberCopies: refusedTeamChanges.watch(scheduleMonitorConfirm) } : {}) } : {}),
              ...(sessionSpendFn() !== undefined ? { spend: sessionSpendFn()!.society({ live: true, childPrefix: `foreground:${turn}` }) } : {}),
              control: societyControl,
              onStreamEvent: onSocietyStreamEvent,
              // v2/L2 cost opt-out — `OMEGA_SOCIETY_ROSTER_SEED=0` or `--no-society-roster-seed` disables the roster
              // recall/derive+persist (engine default staffing; skips the +1 derive call on first-of-a-kind turns).
              ...(((options.io.env ?? process.env)["OMEGA_SOCIETY_ROSTER_SEED"] === "0" || options.args.includes("--no-society-roster-seed")) ? { rosterSeed: false } : {}),
              // v2/L4 epsilon-greedy EXPLORE: re-derive a competing roster on a fraction of SOFT-roster recalls so the
              // L3 verified-preference can re-select over runs (breaks the recall-first lock-in). Verified rosters are
              // always reused. Rate tunable via OMEGA_SOCIETY_ROSTER_EXPLORE (default 0.2; 0 = pure exploit).
              exploreRoster: () => Math.random() < societyRosterExploreRate,
              onTreeModel: onSocietyTreeThrottled,
              onEvent: onSocietyEvent,
            }).finally(() => { teamOver();
              if (foregroundSocietyEpoch === epoch) foregroundSocietyEpoch = undefined;
              // The settled run's controls must not answer for it: Society Watch then says controls are not available.
              if (activeSocietyControl === societyControl) activeSocietyControl = undefined;
              // The run settled (or threw): a held tree must never land after the settled one below.
              societyTreeThrottle.cancel();
            });
            if (signal.aborted || !ownsTurn()) return;
            if (!signal.aborted) {
              turnCandidateReconciliation = society.candidateReconciliation;
              candidateResolutionRequired = candidateResolutionEnabled && (
                turnAnswerContractShape.required || society.candidateReconciliation?.required === true
              );
              candidateResolutionStreamBoundaryActive = candidateResolutionRequired;
              if (candidateResolutionRequired) {
                candidateResolutionAuthorityOpened = true;
                turnCandidateResolution = pendingCandidateResolutionReceipt(turnAnswerContractShape);
              }
              // Always show the FINAL folded tree (the throttle may have dropped the last/structural update).
              h.onSocietyTree?.(society.tree);
              turnAgentCount = society.tree.totalAgents; // W2-17 — the worked-for separator's agent count
              // X-6 (d) — CLOSE WITH THE TRUTH. "Team starting…" opened the turn; this states what the
              // engine's own event stream showed actually running — including "1 agent ran (no fan-out)"
              // and "no member lane reported running", the two outcomes the old copy hid behind a
              // team-shaped panel. Quotes the settled tree only when it disagrees with the live stream.
              h.onMessage({
                id: `soc-truth-${epoch}`,
                role: "system",
                text: formatSocietyRunTruthLine(societyRunObserver.truth(), society.tree.totalAgents),
              });
              const workflowReceipt = buildChatWorkflowSocietyTurnReceipt({
                choice: workflowChoice,
                route: workflowTurnRoute,
                societyRoute,
                ...(autoReason !== undefined ? { autoReason } : {}),
                tree: society.tree,
                text: society.text,
                usage: society.usage,
                ...(society.members !== undefined ? { members: society.members } : {}),
                memberToolResults,
                ...(society.candidateReconciliation !== undefined
                  ? { candidateReconciliation: society.candidateReconciliation }
                  : {}),
                ...(turnCandidateResolution !== undefined
                  ? { candidateResolution: turnCandidateResolution }
                  : {}),
              });
              lastWorkflowReceipt = workflowReceipt;
              h.onStatus({ workflowReceipt });
              if (sessionStore !== undefined && turnWorkflowReceiptRecordId !== undefined) {
                turnTranscriptCheckpointAllowed = false;
                await persistWorkflowReceipt(
                  sessionStore,
                  turnWorkflowReceiptRecordId,
                  workflowReceipt,
                  { failClosed: candidateResolutionRequired, isCurrent: ownsTurn },
                );
                turnTranscriptCheckpointAllowed = true;
                if (signal.aborted || !ownsTurn()) return;
              }
            }
            // A society run only SETTLES the turn when it produced a real deliverable. The engine's
            // honest-close text ("I stopped before producing an answer: …", the working-notes close)
            // is a receipt, not an answer — shipping it as the final assistant message graded as a
            // non-answer (GAIA lane-19: 36/46 tasks failed exactly this way after a provider
            // brownout failed every member). `deliverable === false` marks those exits; an empty
            // text is the older merge-pending no-fold case.
            const societyHasCandidate = society.text.trim().length > 0, stoppedParts = (society.unfinished ?? []).filter((part) => part.stopped !== undefined);
            const societyHasDeliverable = societyHasCandidate && society.deliverable !== false;
            const societyDiversityGate = sourceDiversityGate(evidenceLedger, society.text);
            const societyNeedsEvidenceFinalization =
              societyHasCandidate
              && answerChecks !== "off"
              && (options.io.env ?? process.env).OMEGA_SOURCE_DIVERSITY_GATE !== "0"
              && societyDiversityGate.singleSource;
            const societyContainsAdmissibleForgedToolProposal =
              !strictTaskToolCap && parseForgedTools(society.text).length > 0;
            const societyNeedsDeterministicFinalization =
              !societyContainsAdmissibleForgedToolProposal
              && deterministicSynthesisRequired
              && !evidenceLedger.snapshot().computeObserved;
            const societyResponseScopeGate = societyHasCandidate
              && (options.io.env ?? process.env).OMEGA_RESPONSE_SCOPE_FIDELITY_GATE !== "0"
              ? responseScopeFidelityGate(checkedTask, society.text)
              : undefined;
            const societyNeedsResponseScopeFinalization = societyResponseScopeGate?.mismatch === true;
            const societyAnswerContractGate = answerContractAuditGate(checkedTask, society.text);
            const societyNeedsAnswerContractFinalization = societyHasCandidate
              && (options.io.env ?? process.env).OMEGA_ANSWER_CONTRACT_AUDIT !== "0"
              && societyAnswerContractGate.required;
            const societyNeedsCandidateReconciliation =
              societyHasCandidate
              && answerChecks !== "off"
              && society.candidateReconciliation?.required === true;
            const societyDelivered =
              societyHasDeliverable
              && !societyNeedsEvidenceFinalization
              && !societyNeedsResponseScopeFinalization
              && !societyNeedsAnswerContractFinalization
              && !societyNeedsCandidateReconciliation
              && !societyNeedsDeterministicFinalization
              && !candidateResolutionRequired;
            // S2-spend-b: a society the session budget stopped ships its finished work as the partial answer, with no direct
            // synthesis pass (a tool-capable lead call past the budget can spend more); so does a team whose changes the person refused.
            const societySpendStopped = society.spendStop !== undefined, societyChangesRefused = refusedTeamChanges.refused() && society.memberCopies?.approved === false;
            if (!signal.aborted && (societyDelivered || societySpendStopped || societyChangesRefused)) {
              const presented = presentSocietyFinalAnswer(society.text);
              // Ship the answer as a MESSAGE, never a bare stream delta: the recap/forge system
              // messages below clear the reducer's unresolved stream buffer, so a streamed answer
              // was wiped before onStreamEnd could fold it (the lane-19 transcripts showed the
              // recap but no answer). This mirrors the normal turn's `a-final` ship path.
              h.onMessage({ id: `a-final-${turn}-${createIdentifierSuffix()}`, role: "assistant", text: presented, ...settledReasoning() });
              dropAnsweredTurnWork(history, text, onlyReads); appendHistory(answerRow(presented, stepRows(stepsOfTurn()), onlyReads));
              turnAnswerCommitted = true;
              lastAssistantMessage = presented;
              showEvidence(presented, memberToolResults);
              turn += 1;
              turnCompleted = true;
              // Phase N-FLEET forge — a member may have emitted a reusable tool AND ITS TESTS as TEXT (FORGED_TOOL: …).
              // Extract + admit, ask the session once per tool as a call would (headless: refused), then RUN its tests
              // in the forge sandbox with the network denied, each test counting against the turn's tool-call budget,
              // at most 4 tools a turn; only a tool whose every test passed is persisted (it loads at the next start).
              // A refused marker saves nothing; the transcript and the lifecycle record say why, and the next society
              // turn's members read it (lead rulings 108 and 116). Members stay text-only.
              const forged = strictTaskToolCap ? [] : parseForgedTools(society.text);
              if (forged.length > 0) {
                const { saved, refused } = await forgedToolStore.add(forged, forgeSandbox, {
                  approve: approveForgedToolTestsImpl ?? (async () => ({ approved: false, reason: "the approval gate was not built yet, so its tests did not run" })),
                  ...(activeTurnToolCallBudget !== undefined ? { budget: activeTurnToolCallBudget } : {}),
                  signal,
                  onTestsStarted: (name, tests) => emitLifecycle("forge.tests.started", `${name}: ${tests} test(s)`)
                });
                if (saved.length > 0) {
                  h.onMessage({ id: `forge-${turn}`, role: "system", text: forgedToolsSavedNotice(saved) });
                }
                for (const r of refused) emitLifecycle("forge.tests.refused", `${r.name}: ${r.reason}`);
                if (refused.length > 0) {
                  h.onMessage({ id: `forge-refused-${turn}`, role: "system", text: forgedToolsRefusedNotice(refused) });
                }
              }
              // R19 — the live tree clears at turn end, so persist a compact DURABLE recap of what the society did
              // (teams + members + elapsed) into the transcript. None of the alternatives leave a multi-agent trace.
              const recap = withSocietyUsageRecap(summarizeSocietyRun(society.tree, "mesh" in society ? society.mesh : undefined), society.members);
              if (recap !== undefined) {
                h.onMessage({ id: `soc-recap-${turn}`, role: "system", text: recap });
              }
            } else if (!signal.aborted) {
              // A partial/non-deliverable society close and an accepted but under-sourced research
              // answer are both CANDIDATES, not terminal answers. Fall through to one bounded direct
              // synthesis pass so completed member evidence remains useful and the normal finalize
              // gates still apply.
              const recap = withSocietyUsageRecap(summarizeSocietyRun(society.tree, "mesh" in society ? society.mesh : undefined), society.members);
              const finalizationReceipts = [
                ...(societyNeedsResponseScopeFinalization
                  ? [responseScopeFidelityGateReceipt()]
                  : []),
                ...(societyNeedsEvidenceFinalization
                  ? [sourceDiversityGateReceipt(societyDiversityGate)]
                  : []),
                ...(societyNeedsAnswerContractFinalization
                  ? [answerContractAuditReceipt()]
                  : []),
                ...(societyNeedsCandidateReconciliation
                  ? [societyCandidateReconciliationVisibleReceipt()]
                  : []),
                ...(candidateResolutionRequired
                  ? [candidateResolutionVisibleReceipt()]
                  : []),
              ];
              const note = finalizationReceipts.length > 0
                ? "The team stopped before an accepted integrated deliverable — answering directly from its completed work."
                : society.text.trim().length > 0
                  ? "The team stopped before an accepted integrated deliverable (see the recap above) — synthesizing its completed work directly instead."
                  : "The society finished its members but didn't fold a single final answer (the run stopped at merge-pending — common in a non-git workspace). Synthesizing the completed work directly instead.";
              const stoppedInstruction = societyStoppedInstruction(stoppedParts), stoppedNote = societyStoppedNote(stoppedParts); h.onMessage({ id: `soc-nofinal-${turn}`, role: "system", text: [recap, note, stoppedNote].filter((line) => line !== undefined).join("\n\n") });
              if (finalizationReceipts.length > 0) {
                // The gate receipts (source diversity, response scope, answer contract, candidate
                // reconciliation/resolution) are the controller's notes to the model: /verbose-only,
                // like the direct route's.
                sayCheck({
                  id: `soc-nofinal-receipts-${turn}`,
                  role: "system",
                  text: `${finalizationReceipts.join(" ")} Answering directly with the completed team evidence before finalizing.`,
                });
              }
              const societyContinuationInstruction = [
                ...(societyNeedsResponseScopeFinalization
                  ? [responseScopeFidelityRevisionInstruction()]
                  : []),
                ...(societyNeedsEvidenceFinalization
                  ? [sourceDiversityRevisionInstruction(societyDiversityGate)]
                  : []),
                ...(societyNeedsAnswerContractFinalization
                  ? [answerContractAuditInstruction(societyAnswerContractGate)]
                  : []),
                ...(societyNeedsCandidateReconciliation && society.candidateReconciliation !== undefined
                  ? [societyCandidateReconciliationInstruction(society.candidateReconciliation)]
                  : []),
                ...(candidateResolutionRequired
                  ? [candidateResolutionInstruction({
                      contract: turnAnswerContractShape,
                      taskText: routeText,
                      ...(society.candidateReconciliation !== undefined
                        ? { reconciliation: society.candidateReconciliation }
                        : {}),
                      blockers: candidateResolutionBlockers(memberToolResults, turnAnswerContractShape),
                      evidenceCatalog: candidateResolutionEvidenceCatalog(
                        memberToolResults,
                        candidateResolutionToolCalls,
                        routeText,
                      ),
                    })]
                  : []),
                ...(stoppedInstruction !== undefined ? [stoppedInstruction] : []), finalizationReceipts.length > 0
                  ? "Use the completed society work as a bounded candidate, resolve conflicts, and return one complete integrated answer."
                  : "Use the completed society work as a bounded candidate. Resolve conflicts and missing links, use remaining tools only for genuinely unresolved evidence, and return one complete integrated answer.",
              ].join("\n");
              const continuationContext = buildAutomaticContinuationContext({
                originalTask: askedInTurn(`${routeText}${unseenFiles}`, typedInTurn),
                candidateAnswer: society.text,
                continuationInstruction: [
                  societyContinuationInstruction,
                  ...(deterministicSynthesisRequired
                    ? [DETERMINISTIC_SYNTHESIS_CONTINUATION_INSTRUCTION]
                    : []),
                ].join("\n"),
                settledHistory: priorTurns,
                toolResults: memberToolResults,
              });
              modelInput = continuationContext.input;
              directContinuationHistory = continuationContext.history;
              if (societyNeedsResponseScopeFinalization) {
                // The society result is still a candidate, not a shipped answer. This direct handoff
                // consumes the turn's sole response-scope audit and cannot reacquire tools; the normal
                // post-answer gate below must not open a second scope pass if the revision is imperfect.
                responseScopeFidelityAuditUsed = true;
                directContinuationNoTools = true;
              } else if (societyNeedsDeterministicFinalization && !societyNeedsEvidenceFinalization) {
                // A numerical society without successful local-executor evidence has only a
                // candidate, even if its joiner emitted a polished final marker. Require the first
                // direct request to invoke one of the executor schemas; the shell can read/filter
                // saved artifacts itself. Evidence-diversity correction remains on the full web
                // surface because it may genuinely need another origin before computation.
                directContinuationAllowedToolNames = DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES;
                directContinuationInitialToolChoice = "required";
              }
            }
            // Phase Z: move the HUD cost/tokens for a society turn too (summed across all member + synthesis calls).
            if (society.usage.inputTokens > 0 || society.usage.outputTokens > 0 || societySpendStopped) {
              // Live society spend has already been attributed to its planner/member/synthesizer lanes.
              // Feed only the pending lane usage to the sentinel; passing society.usage again would double-count it.
              const societyUsage = sessionSpendFn() === undefined ? society.usage : undefined;
              // GATE-CMP-008 — a DELIVERED society turn settles via the finally and never reaches the
              // direct lane's sentinel observe below, so its (usually much larger) member+synthesis
              // spend has to count against the launch cap here or the cap would under-count the
              // surface's most expensive turn. Spend is the assertion: the signature is deliberately
              // empty (a lane is not a repeatable single action) and the lane is credited with
              // progress, so this never fabricates a loop/stall streak.
              const societyBudgetCard = observeSentinelTurnFn({
                turn,
                usage: societyUsage,
                actionSignature: "",
                progressed: true,
              });
              if (societyBudgetCard !== undefined && !signal.aborted && ownsTurn()) {
                h.onMessage({
                  id: `sentinel-budget-society-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: societyBudgetCard,
                });
              }
            }
            // An interrupted turn settles via the finally, and so does a delivered or spend-stopped one;
            // only a society run WITHOUT a deliverable for another reason falls through to the direct lane below.
            if (signal.aborted || societyDelivered || societySpendStopped || societyChangesRefused) {
              return; // settle via the finally (onStreamEnd folds the reply into a message + clears the tree)
            }
            h.onStatus({ statusLabel: "answering directly" });
          }
          // Phase Q: when images loaded, send a multimodal `ContentPart[]` (text part + image parts) — else the
          // plain string. `RunInput.input` is `string | ContentPart[]`; the provider maps image parts to a real
          // vision block (Opus base64 / OpenAI data-url), so the image round-trips to the model.
          let turnInput: RunInput["input"] = modelInput;
          if (imageParts.length > 0) {
            const parts: ChatContentPart[] = [];
            if (modelInput.trim().length > 0) { parts.push({ type: "text", text: modelInput }); }
            parts.push(...imageParts);
            turnInput = parts;
          }
          const priorHistory = [...(directContinuationHistory ?? historyWithTurnWork(conversationToSend(h), roomFor(text, isResumed || isAgain, charsForSteps(history, model)), wordsOfChats.admitsHelper)), ...(endedWork !== undefined ? [settledResultsRow(endedWork, reportedWork !== undefined)] : [])];
          const routeControl = resolveTuiWorkflowRouteControl({
            route: workflowTurnRoute,
            choice: workflowChoice,
            taskTreeEntry: societyTaskTreeEntry,
            text: routeText, workspaceRoot: options.workspaceRoot,
          });
          const statusControl = resolveTuiWorkflowStatusControl({
            routeControl,
            // Words such as "running", "current" or "failed" stand in ordinary requests: they start this note only where the person let words choose the way.
            ...(wordsMayRoute ? { text: routeText } : {}),
          });
          const turnHistory = routeControl !== undefined ? [...priorHistory, routeControl] : priorHistory;
          const controlledHistory = [...turnHistory, ...(statusControl !== undefined ? [statusControl] : []), ...namesOfFiles, ...(isResumed && hasSteps(history, wordsOfChats.admitsHelper) ? [GOES_ON] : [])];
          const liveReceiptSession = sessionStore === undefined ? undefined : liveChatSessionRef(sessionStore);
          const runInput: RunInput = {
            input: turnInput, sessionId: liveReceiptSession?.sessionId ?? activeSessionId, workspaceId,
            ...(userId !== undefined ? { userId } : {}),
            ...(controlledHistory.length > 0 ? { history: controlledHistory.map((message) => withTurnOrigin(message)) } : {}), ...turnOriginRunFields(textWithUnseenNames === undefined ? turnRow : { ...turnRow, content: textWithUnseenNames }, turnInput),
          };
          // Include transient recall before the first provider call. Subsequent load_skill results
          // refresh the same counts from onToolResult before the runtime asks the model again.
          contextHudFields();
          const taskTreeReceiptOrigin = liveReceiptSession === undefined
            ? undefined
            : {
                sessionId: liveReceiptSession.sessionId,
                durableRunRecordId: liveReceiptSession.recordId,
                controllerRunId: `tui-controller-${epoch}-${randomUUID()}`,
              };
          // Stamp lanes opened by THIS turn with THIS turn's identity, so a lane still traces to the
          // turn that opened it after `/resume` moves the session on.
          societyLaneOrigin = taskTreeReceiptOrigin;
          const captureProviderRoute = () => ({
            model, activeModelRoute, activeCredentialVendor, activeCredentialSnapshot, liveInnerProvider, // the key check before a turn asks for the provider in use
            activeProviderId,
            activeBackend,
            activeProvider,
            activeProviderSource,
            activeOpenAiAuthRoute: { ...activeOpenAiAuthRoute },
            keylessFallback,
            liveProvider,
            committedLiveProvider,
            liveTools: [...liveTools],
            agent: agent === undefined
              ? undefined
              : {
                  ...agent,
                  spec: {
                    ...agent.spec,
                    ...(agent.spec.tools !== undefined ? { tools: [...agent.spec.tools] } : {}),
                  },
                  tools: [...agent.tools],
                },
            liveMemberBaseAgentSpec: liveMemberBaseAgentSpec === undefined
              ? undefined
              : {
                  ...liveMemberBaseAgentSpec,
                  ...(liveMemberBaseAgentSpec.tools !== undefined
                    ? { tools: [...liveMemberBaseAgentSpec.tools] }
                    : {}),
                },
          });
          type ProviderRouteSnapshot = ReturnType<typeof captureProviderRoute>;
          const restoreProviderRoute = (snapshot: ProviderRouteSnapshot, statusLabel: string): void => {
            model = snapshot.model; activeModelRoute = snapshot.activeModelRoute; ({ activeCredentialVendor, activeCredentialSnapshot, liveInnerProvider } = snapshot);
            activeProviderId = snapshot.activeProviderId;
            activeBackend = snapshot.activeBackend;
            activeProvider = snapshot.activeProvider;
            activeProviderSource = snapshot.activeProviderSource;
            activeOpenAiAuthRoute = snapshot.activeOpenAiAuthRoute;
            keylessFallback = snapshot.keylessFallback;
            liveProvider = snapshot.liveProvider;
            committedLiveProvider = snapshot.committedLiveProvider;
            if (setLiveTools !== undefined) setLiveTools(snapshot.liveTools);
            else liveTools = snapshot.liveTools;
            agent = snapshot.agent;
            liveMemberBaseAgentSpec = snapshot.liveMemberBaseAgentSpec;
            if (snapshot.liveProvider !== undefined) registerLiveProvider?.(snapshot.liveProvider);
            if (snapshot.agent !== undefined) registerExactLiveAgent?.(snapshot.agent);
            providerBindingRevision += 1;
            h.onStatus({
              model: snapshot.model,
              providerId: snapshot.activeProviderId,
              vendor: snapshot.activeProvider,
              keylessFallback: snapshot.keylessFallback,
              statusLabel,
              mode: modeFn(),
              ...effortStatusFn(),
            });
          };
          const runProviderPass = async (
            passInput: RunInput,
            statusLabel: string,
            baselineAcc: number,
            baselineTools: number,
            recoveryReadOnly = false,
            passAllowedToolNames?: ReadonlySet<string>,
            initialToolChoice?: ModelToolChoice,
            passToolCallBudget?: RuntimeToolCallBudget,
            initialReasoningEffort?: string,
          ): Promise<RunOutput | void> => {
            const originalRoute = captureProviderRoute();
            let failoverTransaction: ActiveAutomaticFailover | undefined;
            const rollbackFailover = (
              transaction: ActiveAutomaticFailover,
              emitReceipt = true,
            ): boolean => {
              if (activeAutomaticFailover !== transaction) return false;
              const restored = rollbackActiveAutomaticFailover(emitReceipt);
              if (failoverTransaction === transaction) failoverTransaction = undefined;
              return restored;
            };
            const commitFailover = (transaction: ActiveAutomaticFailover): void => {
              if (
                activeAutomaticFailover === transaction
                && transaction.appliedRevision !== undefined
                && providerBindingRevision === transaction.appliedRevision
              ) {
                committedLiveProvider = liveProvider;
                activeAutomaticFailover = undefined;
                emitLifecycle(
                  "provider.failover.commit",
                  `${transaction.targetVendor};tx=${transaction.id};ms=${Math.max(0, Date.now() - transaction.startedAtMs)}`,
                );
              }
              if (failoverTransaction === transaction) { failoverTransaction = undefined; standIn = activeProvider; }
            };
            const quarantineRejectedFailoverCredential = (
              transaction: ActiveAutomaticFailover,
              error: unknown,
            ): void => {
              const failureText = withoutStreamCounts(error instanceof Error ? error.message : String(error)); transaction.failureReason = describeFailoverFailure(error);
              if (!isAuthError(failureText) && !/\b403\b|\bforbidden\b/iu.test(failureText)) return;
              const vendor = transaction.targetVendor.trim().toLowerCase();
              const newlyQuarantined = !quarantinedAutomaticFailoverVendors.has(vendor);
              quarantinedAutomaticFailoverVendors.add(vendor);
              if (newlyQuarantined) {
                emitLifecycle(
                  "provider.failover.quarantine",
                  `${vendor};tx=${transaction.id};class=authentication`,
                );
              }
            };
            let passOut: RunOutput | void;
            try {
              const candidateBoundaryToolNames = candidateResolutionRequired
                ? new Set([
                    ...candidateResolutionEvidenceToolNames(
                      liveTools.map((tool) => tool.name),
                    ),
                    ...CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES,
                  ])
                : undefined;
              // No word of the message takes a tool away: only a pass that Omega adds behind an answer is narrower.
              const allowedToolNames = intersectToolNameAllowlists(passAllowedToolNames, candidateBoundaryToolNames);
              // Nobody asks for the provider that takes over, so a key variable the person said no to does not pay there.
              const { refused } = await personAutoChoice(options.io.env ?? process.env, typedBackend(valueAfter(options.args, "--backend")));
              const pickOtherVendor = (left: ReadonlySet<string> = signedOutProviders.among(providersWithKeys(), activeProvider)) => {
                // OMEGA_BENCH_FAILOVER chain first (ordered provider:model pairs); when the
                // chain is unset or exhausted, the registry pick keeps its existing behavior.
                const effectiveEnv = options.io.env ?? process.env;
                const optionsForFailover = signInAllowedCandidates(modelOptions(), effectiveEnv, activeProvider); // the change would be refused after this vendor was given up
                // A route with an endpoint in it (`openai/api/<model>`) leaves the name at "echo", which counts as a local one.
                const inUse = vendorNow();
                const currentOption = optionsForFailover.find((option) => option.vendor.trim().toLowerCase() === inUse);
                const managedAllowed = (vendor: string): boolean =>
                  activeManagedAllowedProviders === undefined
                  || activeManagedAllowedProviders.some((pattern) => matchesPolicyPattern(pattern, vendor));
                const failoverPolicy = {
                  env: effectiveEnv,
                  ...(currentOption !== undefined ? { currentOption } : {}),
                  allowRemoteFailover: remoteFailoverAllowed(effectiveEnv),
                  isProviderAllowed: managedAllowed,
                } as const;
                const chainCandidate = benchFailoverChain.length === 0
                  ? undefined
                  : pickFailoverChainCandidate({
                      chain: benchFailoverChain.filter((entry) => namedModelRefusal(effectiveEnv, entry.model, entry.vendor) === undefined),
                      options: optionsForFailover.filter(({ vendor }) => !left.has(vendor.trim().toLowerCase())),
                      currentVendor: activeProvider,
                      currentModel: model,
                      currentContextTokens: contextLedger.snapshot().used,
                      tried: failoverTriedVendors,
                      quarantined: new Set([...quarantinedAutomaticFailoverVendors, ...left]),
                      ...failoverPolicy,
                    });
                // A chain pick pins its model on a configured vendor; the registry pick keeps
                // its option shape. Both flow through the same failover decision + receipt.
                const chainOption: TuiModelOption | undefined = chainCandidate === undefined
                  ? undefined
                  : {
                      vendor: chainCandidate.vendor,
                      label: `${chainCandidate.vendor} (${chainCandidate.model})`,
                      defaultModel: chainCandidate.model,
                      configured: true,
                      via: "env",
                    };
                // Who reads the messages and who is paid is the person's choice: only a model on this computer, or a provider they agreed to, takes over unasked. One with a key variable may be for elsewhere, so it is asked about.
                const stays = staysHere();
                const isChosen = stays === undefined ? () => true : (option: TuiModelOption) => (option.via === "local" && option.credential !== "local-cli") || agreedOthers.has(agreement(option.vendor));
                const failoverProvider = chainOption ?? pickFailoverProvider({
                  options: optionsForFailover.filter((option) => !refused.has(option.vendor) && isChosen(option) && (!option.configured || managedModelRefusal(effectiveEnv, option.defaultModel, option.vendor) === undefined)),
                  currentVendor: inUse,
                  currentContextTokens: contextLedger.snapshot().used,
                  tried: new Set([
                    ...failoverTriedVendors,
                    ...quarantinedAutomaticFailoverVendors, ...left,
                  ]),
                  ...failoverPolicy, ...(stays === undefined ? {} : { allowRemoteFailover: true }), // `isChosen` has left only these
                });
                // Another one could take over, and a person is there to say so: the turn leaves this provider just as early, and ends with the question.
                const offered = failoverProvider !== undefined || stays === undefined || !canAskAccess() || !isPersonsTurn() || (patientPrompt !== undefined && patientPrompt === activeTurnInput) ? [] : goesOnWith();
                const asksFor = optionsForFailover.find(({ vendor }) => offered.includes(vendor));
                if (asksFor !== undefined) return { chainCandidate, chainOption, failoverProvider: asksFor, wayBack: modelSwitchCommand(inUse, activeModelRoute?.modelId ?? model), isOwnDefault: false, dearerThan: undefined, mustAsk: true };
                // The last way when `--model <provider>/<model>` started the chat: the default model of that provider, on the same key.
                const named = activeModelRoute?.modelId;
                const ownDefault = failoverProvider !== undefined || named === undefined || currentOption === undefined || refused.has(currentOption.vendor)
                  ? undefined
                  : pickFailoverChainCandidate({
                      chain: [{ vendor: currentOption.vendor, model: currentOption.defaultModel }].filter((entry) => namedModelRefusal(effectiveEnv, entry.model, entry.vendor) === undefined),
                      options: optionsForFailover,
                      currentVendor: inUse,
                      currentModel: named,
                      currentContextTokens: contextLedger.snapshot().used,
                      tried: failoverTriedVendors,
                      quarantined: new Set([...quarantinedAutomaticFailoverVendors, ...left]),
                      ...failoverPolicy,
                    });
                const wayBack = modelSwitchCommand(inUse, named ?? model);
                if (ownDefault === undefined) return { chainCandidate, chainOption, failoverProvider, wayBack, isOwnDefault: false, dearerThan: undefined, mustAsk: false };
                const ownOption: TuiModelOption = { ...currentOption!, label: `${currentOption!.label} (${ownDefault.model})`, defaultModel: ownDefault.model };
                return { chainCandidate: ownDefault, chainOption: ownOption, failoverProvider: ownOption, wayBack, isOwnDefault: true, dearerThan: costsMore(ownDefault.vendor, ownDefault.model, named!) ? named : undefined, mustAsk: false };
              };
              const meteredPermissionTo = (target: TuiModelOption) => {
                const billingBoundary = crossesPlanToMeteredFailover({
                  sourceBilling: routeBilling(liveProvider?.route) === "plan" ? "plan" : undefined,
                  target,
                });
                const meteredPermission = meteredFailoverPermission({
                  crossesBillingBoundary: billingBoundary,
                  explicitOptIn: allowMeteredFailover,
                  headless: options.headless === true,
                  canAsk: confirmMeteredFailover !== undefined,
                });
                return { billingBoundary, meteredPermission };
              };
              // With `--max-retries` the last request goes to the other vendor when this one is in trouble, whatever the
              // trouble is. So with `--max-retries 1` a single 503 changes vendor: a vendor that stays down would use up
              // both requests, and the message would end without an answer.
              const keepsLastForOther = (error: unknown): boolean => {
                const trouble = vendorTroubleOf(error, vendorSaid);
                if (failoverTransaction !== undefined || signal.aborted || !isVendorBrownout(trouble)) return false;
                if (turnAcc.length !== baselineAcc || turnToolCalls !== baselineTools) return false;
                const { failoverProvider } = pickOtherVendor();
                return failoverProvider !== undefined && meteredPermissionTo(failoverProvider).meteredPermission !== "deny";
              };
              // Asked at the start of each request, when nothing of this pass may be on the screen or have run.
              const leavesForOther = () => {
                const isClean = () => failoverTransaction === undefined && turnToolCalls === baselineTools && !candidateResolutionStreamBoundaryActive;
                if (turnAcc.length !== baselineAcc || !isClean()) return undefined;
                return (error: unknown, shown: boolean): boolean => {
                  // The own default model has the same key and the same limit: it only comes when the named model has used up its requests.
                  const { failoverProvider, isOwnDefault } = pickOtherVendor(), permission = failoverProvider === undefined || isOwnDefault ? "deny" : meteredPermissionTo(failoverProvider).meteredPermission;
                  const leaves = vendorTrouble.leaves(error, shown, permission === "ask", providerRetryMaxRetries === undefined);
                  return leaves && permission !== "deny" && !signal.aborted && isClean() && typedRetryCount.leftForOther() > 0;
                };
              };
              typedRetryCount.beginCall();
              passOut = await runTurnWithRetry({
                run: () => { vendorSaid = lastAsked = undefined; vendorTrouble = new VendorTrouble(); otherVendorNext = keepsLastForOther; leavesVendor = leavesForOther; typedRetryCount.beginPass(); return runTurn!(
                  passInput,
                  signal,
                  epoch,
                  taskTreeReceiptTurn,
                  recoveryReadOnly,
                  taskTreeReceiptOrigin,
                  allowedToolNames,
                  initialToolChoice,
                  passToolCallBudget,
                  candidateResolutionRequired,
                  initialReasoningEffort,
                ).catch((error: unknown) => { lastAsked = askedModel(liveInnerProvider, { model, provider: activeProvider }, options.io.env ?? process.env); throw error; }); }, // before a failover is undone
                maxRetries: turnMaxRetries, isFree: typedRetryCount.isGivenBack,
                retryWindowMs: turnRetryWindowMs,
                signal,
                attemptLeftNoTrace: () => turnAcc.length === baselineAcc && turnToolCalls === baselineTools,
                planRecovery: async ({ error, retry, attemptLeftNoTrace }) => {
                  if (failoverTransaction !== undefined) {
                    quarantineRejectedFailoverCredential(failoverTransaction, error);
                    const restored = rollbackFailover(failoverTransaction);
                    // The alternate left no visible trace, so a bounded retry can return to the
                    // known route. A traced alternate is restored for future turns but not replayed.
                    const again = restored && attemptLeftNoTrace && !signal.aborted && ownsTurn() && typedRetryCount.left() > 0;
                    if (again) typedRetryCount.goOn();
                    return { retry: again };
                  }
                  // The person is asked for another model of this provider before another company gets the message, unless a setting names that one.
                  if (benchFailoverChain.length === 0 && !remoteFailoverAllowed(options.io.env ?? process.env) && await refusedDefaultOf(error) !== undefined) return { retry: false };
                  const { chainCandidate, chainOption, failoverProvider, wayBack, dearerThan, mustAsk } = pickOtherVendor();
                  const decide = (other: TuiModelOption | undefined) => decideTurnRecovery({
                    error: vendorTroubleOf(error, vendorSaid),
                    // A vendor brownout (incl. quota/usage-limit exhaustion) is failover-eligible
                    // even when the transport classifier would not call it transient — switching
                    // vendor is precisely the recovery a same-vendor retry cannot provide.
                    isTransient: (candidate) => isTransientChatError(candidate)
                      || isVendorBrownout(candidate)
                      || isModelFamilyFailure(candidate),
                    aborted: signal.aborted,
                    budgetExhausted: false,
                    visibleTrace: turnAcc.length > baselineAcc,
                    toolsStarted: Math.max(0, turnToolCalls - baselineTools),
                    checkpointCount: 0,
                    resumeReplaySafe: false,
                    ...(other !== undefined ? { failoverProvider: other } : {}),
                  }), decision = decide(typedRetryCount.leftForOther() > 0 ? failoverProvider : undefined), leftOut = failoverProvider === undefined && !saidSignedOut && turnAcc.length === baselineAcc && turnToolCalls === baselineTools ? pickOtherVendor(new Set()).failoverProvider : undefined; if (leftOut !== undefined && decide(leftOut).kind === "failover") { saidSignedOut = true; const about = signedOutProviders.about(leftOut.vendor); h.onMessage({ id: `failover-signed-out-${turn}-${retry}-${createIdentifierSuffix()}`, role: "system", text: `${formatFailoverSkippedReceipt({ target: leftOut.label, kept: model, reason: about.reason })} — ${about.model} goes there, /login ${about.signIn} signs in again` }); }
                  if (
                    decision.kind === "failover"
                    && turnAcc.length === baselineAcc
                    && turnToolCalls === baselineTools
                  ) {
                    if (mustAsk) return { retry: false }; // the question comes at the end of the turn
                    const { billingBoundary, meteredPermission } = meteredPermissionTo(decision.provider);
                    if (meteredPermission === "deny") {
                      h.onMessage({
                        id: `failover-metered-denied-${turn}-${retry}-${createIdentifierSuffix()}`,
                        role: "system",
                        text: "↯ automatic failover stopped — the subscription route reached its limit; no metered API-key route was used (rerun with --allow-metered-failover to opt in)",
                      });
                      emitLifecycle("provider.failover.blocked", "subscription-to-metered requires explicit opt-in");
                      return { retry: false };
                    }
                    if (meteredPermission === "ask") {
                      paidRouteAsked = true;
                      const approved = await confirmMeteredFailover!({
                        command: `Move this chat to ${decision.provider.label}?`,
                        detail: paidRouteCardDetail(decision.provider.label, wayBack),
                        risk: "high", kind: "paid-route",
                        factor: "metered billing",
                        grants: [],
                        signal,
                      });
                      if (!approved) {
                        h.onMessage({
                          id: `failover-metered-declined-${turn}-${retry}-${createIdentifierSuffix()}`,
                          role: "system",
                          text: "↯ metered failover declined — the turn stayed on the subscription route",
                        });
                        emitLifecycle("provider.failover.blocked", "operator declined subscription-to-metered switch");
                        return { retry: false };
                      }
                    }
                    // Chain entries are keyed vendor+model so a second model on the same vendor
                    // stays reachable; registry picks keep the vendor-level no-ping-pong key.
                    if (chainCandidate !== undefined && decision.provider === chainOption) {
                      failoverTriedVendors.add(failoverChainEntryKey(chainCandidate));
                    } else {
                      failoverTriedVendors.add(decision.provider.vendor);
                    }
                    const fromModel = model, switchBack = billingBoundary ? wayBack : undefined;
                    const transaction: ActiveAutomaticFailover = {
                      id: ++automaticFailoverSequence,
                      ownerEpoch: epoch,
                      originRevision: providerBindingRevision,
                      targetVendor: decision.provider.vendor,
                      startedAtMs: Date.now(),
                      rollback: (emitReceipt) => {
                        if (
                          transaction.appliedRevision === undefined
                          || providerBindingRevision !== transaction.appliedRevision
                        ) {
                          return false;
                        }
                        restoreProviderRoute(originalRoute, statusLabel);
                        // The restored route differs from the witness's latest entry when the
                        // failed alternate already dispatched; attest it so the retry on the
                        // original route is recorded as a failover hop, not a route change.
                        attestCurrentRouteForFailoverWitness();
                        emitLifecycle(
                          "provider.failover.rollback",
                          `${decision.provider.vendor};tx=${transaction.id};ms=${Math.max(0, Date.now() - transaction.startedAtMs)}`,
                        );
                        if (emitReceipt) {
                          h.onMessage({
                            id: `failover-rollback-${turn}-${retry}-${createIdentifierSuffix()}`,
                            role: "system",
                            text: formatFailoverRollbackReceipt({
                              target: decision.provider.label,
                              restored: originalRoute.model, ...(transaction.failureReason !== undefined ? { reason: transaction.failureReason } : {}),
                            }),
                          });
                        }
                        return true;
                      },
                    };
                    activeAutomaticFailover = transaction;
                    failoverTransaction = transaction;
                    emitLifecycle(
                      "provider.failover.attempt",
                      `${decision.provider.vendor};tx=${transaction.id}`,
                    );
                    const stillOwnsBinding = (): boolean =>
                      activeAutomaticFailover === transaction
                      && transaction.ownerEpoch === turnEpoch
                      && ownsTurn()
                      && !signal.aborted
                      && providerBindingRevision === transaction.originRevision;
                    const switched = await switchLiveModel(
                      decision.provider.vendor,
                      // A chain pick pins its configured model; a registry pick keeps the
                      // vendor default (`modelId ?? opt.defaultModel` resolves to the same).
                      decision.provider.defaultModel,
                      "failing over",
                      {
                        automatic: true,
                        beforeApply: stillOwnsBinding,
                        afterApply: () => {
                          transaction.appliedRevision = providerBindingRevision;
                          // Attest the freshly bound route BEFORE the retried pass dispatches on
                          // it, so the witness records the failover hop instead of throwing.
                          attestCurrentRouteForFailoverWitness();
                        },
                      },
                    )
                      .catch((e) => ({ ok: false as const, reason: e instanceof Error ? e.message : String(e) }));
                    if (!switched.ok) {
                      if (activeAutomaticFailover === transaction) activeAutomaticFailover = undefined; const skipped = describeFailoverSwitchFailure(switched.reason); if (skipped !== undefined) h.onMessage({ id: `failover-skipped-${turn}-${retry}-${createIdentifierSuffix()}`, role: "system", text: formatFailoverSkippedReceipt({ target: decision.provider.label, kept: fromModel, reason: skipped }) });
                      if (failoverTransaction === transaction) failoverTransaction = undefined;
                      return { retry: false };
                    }
                    turnUsage.source = "failover";
                    emitLifecycle(
                      "provider.failover.bound",
                      `${decision.provider.vendor};tx=${transaction.id}`,
                    );
                    typedRetryCount.goOn();
                    h.onMessage({
                      id: `failover-${turn}-${retry}-${createIdentifierSuffix()}`,
                      role: "system",
                      text: formatFailoverReceipt({
                        from: fromModel,
                        to: decision.provider.label, ...(switchBack !== undefined ? { switchBack } : {}), ...(dearerThan !== undefined ? { dearerThan } : {}),
                        reason: decision.reason,
                        targetContextWindow: failoverContextWindow(decision.provider),
                        currentContextWindow: contextLedger.snapshot().max,
                      }),
                    });
                    return { retry: true };
                  }
                  // Same-provider retries stay inside the physical-provider wrapper. This outer loop
                  // only repeats a trace-free pass after a successful route failover. When every
                  // configured failover candidate is exhausted, an explicit retry window keeps this
                  // in-memory turn pending without replaying output or tools.
                  return {
                    retry: false,
                    ...(shouldUseTuiRetryWindow({
                      error,
                      retryWindowMs: turnRetryWindowMs,
                      failoverProviderPresent: failoverProvider !== undefined,
                      attemptLeftNoTrace,
                    }) ? { retryWindow: true } : {}),
                  };
                },
                onRetryWait: (retryWait) => {
                  settleOutstandingForegroundToolCalls(
                    "Tool was not executed because the provider failed before execution; retrying the turn.",
                  );
                  h.onStatus({ statusLabel: formatTurnRetryStatus(retryWait) });
                },
                onRetryResume: () => { turnUsage.source = turnUsage.source ?? "recovery"; h.onStatus({ statusLabel }); },
              });
            } catch (error) {
              if (candidateResolutionStreamBoundaryActive) {
                // A failed provider pass cannot safely publish a marker-prefix tail. A later
                // recovery pass starts from a clean hidden-envelope boundary.
                candidateResolutionStreamTail = "";
                candidateResolutionStreamHidden = false;
              }
              if (failoverTransaction !== undefined) {
                // The retry loop intentionally stops before consulting its recovery hook once the
                // budget is exhausted. Classify that final alternate failure here so a deterministic
                // bad credential is still quarantined for later turns before the route is restored.
                quarantineRejectedFailoverCredential(failoverTransaction, error);
                rollbackFailover(failoverTransaction);
              }
              throw error;
            }
            if (failoverTransaction !== undefined) commitFailover(failoverTransaction);
            if (passOut !== undefined) {
              await recoverTaskTreeReceipts(
                passOut.toolResults,
                taskTreeReceiptTurn,
                "provider-pass-settle",
                taskTreeReceiptOrigin,
              );
            }
            // `controller.run` may contain several model/tool subturns. Keep the marker-length
            // tail across all of them so a provider cannot expose a runtime-only envelope by
            // splitting its marker around a tool call or model completion. Only the completed
            // outer provider pass is a safe flush boundary.
            if (candidateResolutionStreamBoundaryActive) flushCandidateResolutionStreamTail(h);
            return passOut;
          };

          let providerRecoveryFailed = false;
          let suppressAutomaticContinuations = false;
          const toolCallCapReached = (): boolean => {
            const budget = activeTurnToolCallBudget;
            if (maxToolCallsPerTurn === undefined || budget === undefined || signal.aborted) return false;
            const snapshot = budget.snapshot();
            return snapshot.remaining === 0 && snapshot.admitted > turnToolBudgetStartAdmitted;
          };
          // Verified task retry (OMEGA_VERIFIED_RETRY): both flags are turn-scoped, so the retry
          // is structurally bounded to ONE fresh sub-context pass per turn, strictly after the
          // source-diversity gate's own bounce.
          let diversityBounceRan = false;
          let verifiedRetryUsed = false;
          // One tools-off reconciliation may surface an internal contradiction between a settled
          // exact-answer marker and a successful local executor marker. The executor remains
          // untrusted; this flag bounds only the model audit, never a host-side rewrite.
          let executionResultReconciliationAuditUsed = false;
          // Candidate verification (OMEGA_CANDIDATE_VERIFY): one pass per turn, like the retry above.
          let candidateVerifyUsed = false;
          const candidateFinalizationToolReserve = strictTaskToolCap
            && candidateResolutionRequired
            && activeTurnToolCallBudget !== undefined
            ? candidateResolutionFinalizationToolReserve(activeTurnToolCallBudget.limit)
            : 0;
          const initialEvidenceToolCallBudget = candidateFinalizationToolReserve > 0
            ? activeTurnToolCallBudget?.withReservedRemaining(candidateFinalizationToolReserve)
            : undefined;
          emitLifecycle("runtime.run.start");
          try {
            out = await runProviderPass(
              runInput,
              plainWorkingLabelForRoute(workflowRouteMode, workflowChoice.route),
              0,
              0,
              directContinuationNoTools,
              directContinuationAllowedToolNames,
              directContinuationInitialToolChoice,
              initialEvidenceToolCallBudget,
              activeAutomaticTurnEffort,
            );
          } catch (error) {
            if (candidateResolutionStreamBoundaryActive) {
              candidateResolutionStreamTail = "";
              candidateResolutionStreamHidden = false;
            }
            const deadlineRecovery = canRecoverModelProviderOperationDeadline({
              error,
              toolsStarted: turnToolCalls,
              toolsSettled: turnToolTraceResults.length,
              activeEpoch: ownsTurn(),
              userAborted: signal.aborted,
            });
            const settledToolRecovery = canContinueFromSettledToolCheckpoint({
              error,
              toolsStarted: turnToolCalls,
              toolsSettled: turnToolTraceResults.length,
              activeEpoch: ownsTurn(),
              userAborted: signal.aborted,
            });
            if (turnMaxRetries === 0 || (!deadlineRecovery && !settledToolRecovery)) throw error; // `--max-retries 0`: nothing is asked again
            if (deadlineRecovery) suppressAutomaticContinuations = true;

            let recoveryError: unknown = error;
            let recoveryCycle = 0;
            const maxRecoveryCycles = Math.max(1, turnMaxRetries + 1);
            while (true) {
              recoveryCycle += 1;
              const recoveredToolResults = [...turnToolTraceResults];
              const recoveryStartTools = turnToolCalls;
              const recoveryStartAcc = turnAcc.length;
              const recoveryVisibleText = turnAcc;
              h.onMessage({
                id: `provider-recovery-${turn}-${recoveryCycle}-${createIdentifierSuffix()}`,
                role: "system",
                text: isModelProviderOperationDeadlineError(recoveryError)
                  ? recoveryVisibleText.trim().length > 0
                    ? "Provider operation reached its deadline after tools; continuing from completed tool results and the partial reply already shown."
                    : "Provider operation reached its deadline after tools; continuing from completed tool results."
                  : recoveryVisibleText.trim().length > 0
                    ? "Provider connection dropped after tools; recovering from completed tool results and the partial reply already shown."
                    : "Provider connection dropped after tools; recovering from completed tool results.",
              });
              h.onStatus({ statusLabel: "recovering after provider error" });
              try {
                const recoveryInput = [
                    toolTraceFailureContinuationPrompt(`${routeText}${unseenFiles}`, recoveryError, recoveryVisibleText, recoveredToolResults),
                    ...(candidateResolutionRequired ? [candidateResolutionInstruction({
                      contract: turnAnswerContractShape,
                      taskText: routeText,
                      evidenceCatalog: candidateResolutionEvidenceCatalog(
                        [...memberToolResults, ...recoveredToolResults],
                        candidateResolutionToolCalls,
                        routeText,
                      ),
                    })] : []),
                  ].join("\n\n"); const continuationOut = await runProviderPass({
                  input: recoveryInput,
                  sessionId: currentSessionId(),
                  workspaceId,
                  ...(userId !== undefined ? { userId } : {}), ...turnOriginRunFields(turnRow, recoveryInput),
                  history: settledRecoveryHistory(runInput.history ?? []),
                }, "recovering after provider error", recoveryStartAcc, recoveryStartTools, true);
                out = continuationOut === undefined
                  ? continuationOut
                  : runOutputWithRecoveredToolTrace(continuationOut, recoveredToolResults);
                break;
              } catch (nextError) {
                if (signal.aborted || !ownsTurn()) throw nextError;
                const newToolsStarted = Math.max(0, turnToolCalls - recoveryStartTools);
                const newToolsSettled = Math.max(0, turnToolTraceResults.length - recoveredToolResults.length);
                if (isModelProviderOperationDeadlineError(nextError)) suppressAutomaticContinuations = true;
                const completedAnotherCheckpoint = newToolsSettled > 0 && newToolsSettled === newToolsStarted;
                if (
                  recoveryCycle < maxRecoveryCycles
                  && completedAnotherCheckpoint
                  && isPostToolProviderContinuationError(nextError)
                ) {
                  recoveryError = nextError;
                  continue;
                }
                const recoveryFailureText = providerRecoveryFailureText(nextError, turnToolTraceResults.length);
                providerRecoveryFailed = true;
                h.onMessage({
                  id: `provider-recovery-failed-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: recoveryFailureText,
                });
                turnAcc = turnAcc.trim().length > 0
                  ? `${turnAcc.trimEnd()}\n\n${recoveryFailureText}`
                  : recoveryFailureText;
                const recoveryTraceMessages = (turnCommittedToolTrace.messages.length > 0
                  ? turnCommittedToolTrace.messages
                  : turnToolTraceMessages).map(boundedRecoveryMessage);
                out = providerRecoveryFailureRunOutput({
                  sessionId: currentSessionId(),
                  content: turnAcc,
                  messages: recoveryTraceMessages,
                });
                break;
              }
            }
          }
          emitLifecycle("runtime.run.done");
          // A run that settles AFTER an interrupt (or a successor turn) already lost the shared turn
          // state: interrupt salvaged the partial into history itself, so settling here would
          // double-push it and re-stamp receipts over the successor's (findings 3/21/30).
          if (signal.aborted || !ownsTurn()) { return; }

          // A structured handoff is authoritative control state. Core may preserve a short routing
          // narration beside it, but the TUI must never promote that co-returned text into a factual
          // answer or let it inherit through a later continuation merge.
          if (out?.handoff !== undefined) {
            out = handoffControlOutput(out);
            suppressAutomaticContinuations = true;
            // A structured handoff is control state, not a factual terminal candidate. Replace the
            // pre-execution pending boundary with the ordinary handoff receipt below. Discard the
            // withheld stream before lowering the boundary so an interrupt during durable handoff
            // persistence cannot salvage provisional candidate/control text into the transcript.
            turnAcc = "";
            candidateResolutionStreamTail = "";
            candidateResolutionStreamHidden = false;
            candidateResolutionRequired = false;
            candidateResolutionStreamBoundaryActive = false;
            turnCandidateResolution = undefined;
          }

          // This budget belongs only to post-answer audit gates in this submitted turn. Provider
          // recovery already has its own retry policy, and explicit `/continue` submits a new turn.
          // A quick task gets one automatic audit pass at most; typed candidate resolution keeps the
          // existing two-call envelope because its retry is part of the correctness boundary.
          const configuredAuditCalls = resolveSubmittedTurnPostAnswerAuditMaxModelCalls(
            options.io.env ?? process.env,
          );
          const submittedTurnPostAnswerAuditBudget = createSubmittedTurnPostAnswerAuditBudget({
            maxModelCalls: candidateResolutionRequired
              ? configuredAuditCalls
              : Math.min(configuredAuditCalls, taskEffortPlan.maxAutomaticAuditCalls),
          });
          let submittedTurnPostAnswerAuditBudgetReceiptPublished = false;
          type CandidateResolutionAuditPhase = "remediation" | "typed";
          interface AutomaticContinuationOptions {
            readonly id: string;
            readonly statusLabel: string;
            readonly visibleReceipt: string;
            readonly modelInstruction: string;
            readonly failureLabel: string;
            readonly noTools?: boolean;
            readonly allowedToolNames?: ReadonlySet<string>;
            readonly initialToolChoice?: ModelToolChoice;
            readonly finalCandidateResolution?: boolean;
            readonly suppressInitialReasoningEffort?: boolean;
            readonly candidateResolutionPhase?: CandidateResolutionAuditPhase;
            readonly reserveFutureCandidateAudit?: boolean;
            /**
             * the answer already on screen is a coding turn's interim result ("Fixed … all tests pass"):
             * settle it and label it as progress. Off for gates whose draft the host may still withhold (an exact
             * answer without executor evidence), which must never settle (turn-failure-disposition.ts).
             */
            readonly labelShownAnswerAsProgress?: boolean;
            /** Normal goal continuation is an operator-facing bounded-pass receipt, not a verbose audit detail. */
            readonly showVisibleReceipt?: boolean;
          }
          interface AutomaticContinuationDispatch {
            readonly ran: boolean;
            readonly firstOut?: RunOutput;
            readonly continuationOut?: RunOutput;
            readonly settledToolResults?: readonly ToolResult[];
            readonly failed?: boolean;
          }
          // This is a reservation inside the existing monotonic two-call budget, not another
          // allowance. Readiness may raise it to two before unrelated quality gates run.
          let candidateResolutionReservedAuditSlots = candidateResolutionRequired ? 1 : 0;
          const dispatchAutomaticContinuation = async (
            options: AutomaticContinuationOptions,
          ): Promise<AutomaticContinuationDispatch> => {
            // A coding turn's audit and an open goal finish the work that was asked for; every other pass checks a finished answer.
            const finishesWork = options.labelShownAnswerAsProgress === true;
            if (out === undefined || (answerChecks === "off" && !finishesWork)) return { ran: false };
            const auditSnapshot = submittedTurnPostAnswerAuditBudget.snapshot();
            const remainingAuditCalls = auditSnapshot.maxModelCalls - auditSnapshot.modelCalls;
            if (
              candidateResolutionRequired
              && options.candidateResolutionPhase === undefined
              && remainingAuditCalls <= candidateResolutionReservedAuditSlots
            ) {
              // Candidate-required turns reserve the scheduler's remaining remediation/typed
              // slots before narrower polish gates. The reservation is monotonic and cannot make
              // more calls than the submitted-turn budget already permits.
              return { ran: false };
            }
            const firstOut = out;
            const continuationStartAcc = turnAcc.length;
            const continuationStartTools = turnToolCalls;
            const continuationStartSettledTools = turnToolTraceResults.length;
            const typedSubmissionReserve = candidateResolutionRequired
              && options.candidateResolutionPhase !== "typed"
              && activeTurnToolCallBudget !== undefined
              ? Math.min(candidateResolutionReservedAuditSlots, activeTurnToolCallBudget.limit)
              : 0;
            const continuationNoTools = options.noTools === true
              || (activeTurnToolCallBudget?.snapshot().remaining ?? 1) <= typedSubmissionReserve;
            const continuationToolCallBudget = typedSubmissionReserve > 0
              ? activeTurnToolCallBudget?.withReservedRemaining(typedSubmissionReserve)
              : options.finalCandidateResolution === true
                ? activeTurnToolCallBudget?.withReservedRemainingAndAdmissionLimit(
                    options.reserveFutureCandidateAudit === true ? 1 : 0,
                    1,
                  )
                : undefined;
            const continuationContext = buildAutomaticContinuationContext({
              originalTask: askedInTurn(`${routeText}${unseenFiles}`, typedInTurn),
              candidateAnswer: textOf(firstOut.content),
              continuationInstruction: options.modelInstruction,
              settledHistory: runInput.history ?? [],
              toolResults: [...memberToolResults, ...firstOut.toolResults],
            });
            const admission = submittedTurnPostAnswerAuditBudget.admit(
              continuationContext,
              options.reserveFutureCandidateAudit === true
                || (
                  candidateResolutionRequired
                  && options.candidateResolutionPhase === undefined
                  && candidateResolutionReservedAuditSlots > 0
                )
                ? { reserveContextChars: auditSnapshot.maxContextChars }
                : undefined,
            );
            if (!admission.admitted) {
              if (!submittedTurnPostAnswerAuditBudgetReceiptPublished) {
                submittedTurnPostAnswerAuditBudgetReceiptPublished = true;
                sayCheck({
                  id: `post-answer-audit-budget-exhausted-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: submittedTurnPostAnswerAuditBudgetExhaustedReceipt(admission.snapshot),
                }, finishesWork);
              }
              return { ran: false };
            }
            const statusLabel = finishesWork || answerChecks === "measured" ? options.statusLabel : "checking the answer";
            h.onStatus({ statusLabel });
            const receipt = { id: `${options.id}-${turn}-${createIdentifierSuffix()}`, role: "system" as const, text: options.visibleReceipt };
            if (options.showVisibleReceipt === true) h.onMessage(receipt);
            else sayCheck(receipt, finishesWork);
            // an answer already on screen ("Fixed … all tests pass") is not the turn's result once the
            // completion audit runs after it: settle it as its own block and label it as progress, so the final
            // answer and its verdict read as the result.
            const pendingAnswer = turnAcc.slice(uiSettledLen);
            const answerShown = turnAcc.slice(progressLabelledLen).trim().length > 0;
            if (
              options.labelShownAnswerAsProgress === true
              && answerShown
              && !candidateResolutionStreamBoundaryActive
              && (pendingAnswer.trim().length === 0 || splitStreamForRender(pendingAnswer).pending.length === 0)
            ) {
              if (pendingAnswer.trim().length > 0) {
                h.onMessage({ id: `a-seg-${turn}-${uiSettledLen}-${createIdentifierSuffix()}`, role: "assistant", text: pendingAnswer });
                uiSettledLen = turnAcc.length;
              }
              progressLabelledLen = turnAcc.length;
              h.onMessage({
                id: `progress-label-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: AUTOMATIC_CONTINUATION_PROGRESS_LABEL
              });
            }
            if (turnAcc.trim().length > 0) {
              turnAcc = `${turnAcc.trimEnd()}\n\n`;
              h.onStreamDelta("\n\n");
              if (progressLabelledLen > 0) progressLabelledLen = turnAcc.length;
              if (uiSettledLen > turnAcc.length) uiSettledLen = turnAcc.length;
            }
            try {
              const continuationRunInput = bindExecutedVerifierEligibilityGoal({
                input: continuationContext.input,
                sessionId: currentSessionId(),
                workspaceId,
                ...(userId !== undefined ? { userId } : {}), ...turnOriginRunFields(turnRow, continuationContext.input),
                history: continuationContext.history,
              }, routeText);
              const continuationOut = await runProviderPass(
                continuationRunInput,
                statusLabel,
                continuationStartAcc,
                continuationStartTools,
                continuationNoTools,
                options.allowedToolNames,
                options.initialToolChoice,
                continuationToolCallBudget,
                options.suppressInitialReasoningEffort === true ? "" : activeAutomaticTurnEffort,
              );
              if (signal.aborted || !ownsTurn()) return { ran: false };
              return {
                ran: true,
                firstOut,
                ...(continuationOut !== undefined ? { continuationOut } : {}),
                settledToolResults: turnToolTraceResults.slice(continuationStartSettledTools),
              };
            } catch (error) {
              if (signal.aborted || !ownsTurn()) return { ran: false };
              if (isModelProviderOperationDeadlineError(error)) suppressAutomaticContinuations = true;
              sayCheck({
                id: `${options.id}-failed-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                // Typed-boundary provider failures can echo the opaque generation token in their
                // error text. Keep that private capability out of messages/transcripts while
                // preserving detailed diagnostics for ordinary and remediation continuations.
                text: `${options.failureLabel}: ${options.candidateResolutionPhase === "typed"
                  ? "typed provider failure"
                  : errorSummary(error) || "unknown provider failure"}. Completed work was preserved.`,
              }, finishesWork);
              return {
                ran: true,
                firstOut,
                settledToolResults: turnToolTraceResults.slice(continuationStartSettledTools),
                failed: true,
              };
            }
          };
          const runAutomaticContinuation = async (
            options: AutomaticContinuationOptions,
          ): Promise<boolean> => {
            const dispatch = await dispatchAutomaticContinuation(options);
            if (!dispatch.ran || dispatch.firstOut === undefined) return false;
            out = dispatch.failed === true
              ? runOutputWithRecoveredToolTrace(dispatch.firstOut, turnToolTraceResults)
              : mergeAutomaticContinuationOutput(dispatch.firstOut, dispatch.continuationOut);
            return true;
          };

          const submissionToolNameSet = new Set<string>(CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES);
          const candidateEvidenceResults = (candidateOut: RunOutput | void = out): ToolResult[] => [
            ...memberToolResults,
            ...(candidateOut?.toolResults ?? []).filter((result) => !submissionToolNameSet.has(result.name)),
          ];
          const candidateEvidenceCalls = (): CandidateResolutionToolCall[] => (
            candidateResolutionToolCalls.filter((call) => !submissionToolNameSet.has(call.name))
          );
          const validateCandidateOutput = (
            output: string,
            evidenceResults = candidateEvidenceResults(),
            evidenceCalls = candidateEvidenceCalls(),
          ) => validateCandidateResolution({
            output,
            contract: turnAnswerContractShape,
            ...(turnCandidateReconciliation !== undefined
              ? { reconciliation: turnCandidateReconciliation }
              : {}),
            toolResults: evidenceResults,
            toolCalls: evidenceCalls,
            hasSourceQuote: (quote) => evidenceLedger.hasSourceQuote(quote),
            taskText: routeText,
          });
          const validateCurrentCandidateResolution = () => validateCandidateOutput(
            textOf(out?.content),
          );
          const currentCandidateResolutionReadiness = (): CandidateResolutionEvidenceReadiness => (
            candidateResolutionEvidenceReadiness({
              contract: turnAnswerContractShape,
              taskText: routeText,
              toolResults: candidateEvidenceResults(),
              toolCalls: candidateEvidenceCalls(),
              reconciliationRequired: turnCandidateReconciliation?.required === true,
            })
          );
          let initialCandidateResolutionReadiness: CandidateResolutionEvidenceReadiness | undefined;
          let terminalCandidateResolutionReadiness: CandidateResolutionEvidenceReadiness | undefined;
          let candidateResolutionRemediationAttempted = false;

          // Spend the first bounded audit on one complete host-ordered remediation plan. This runs
          // before narrower polish/diversity gates, so source/vintage and exact coverage obligations
          // cannot be discovered only after computation has consumed the finalization reserve.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && candidateResolutionRequired
          ) {
            const initialResolution = validateCurrentCandidateResolution();
            const initialReadiness = currentCandidateResolutionReadiness();
            initialCandidateResolutionReadiness = initialReadiness;
            const availableAuditCalls = submittedTurnPostAnswerAuditBudget.snapshot().maxModelCalls
              - submittedTurnPostAnswerAuditBudget.snapshot().modelCalls;
            const availableCandidateToolCalls = activeTurnToolCallBudget?.snapshot().remaining ?? 2;
            candidateResolutionReservedAuditSlots = Math.min(
              initialReadiness.disposition === "ready" ? 2 : 1,
              availableAuditCalls,
            );
            if (
              !initialResolution.accepted
              && initialReadiness.disposition === "remediable"
              && availableAuditCalls >= 2
              && availableCandidateToolCalls >= 2
            ) {
              const settledCandidateEvidence = [
                ...memberToolResults,
                ...(out.toolResults ?? []),
              ];
              const mandatoryAxisCoverage = candidateResolutionMandatoryAxisCoverage({
                contract: turnAnswerContractShape,
                taskText: routeText,
                toolResults: settledCandidateEvidence,
                toolCalls: candidateResolutionToolCalls,
              });
              const remediationPlan = candidateResolutionRemediationPlan({
                contract: turnAnswerContractShape,
                blockers: initialResolution.blockers,
                validationReasons: initialResolution.reasons,
                ...(mandatoryAxisCoverage !== undefined ? { mandatoryAxisCoverage } : {}),
              });
              const remediationRan = await runAutomaticContinuation({
                id: "candidate-resolution-remediation",
                statusLabel: "completing the evidence plan",
                visibleReceipt: "Candidate remediation: completing source, coverage, computation, and receipt obligations in host order.",
                modelInstruction: [
                  `Runtime-owned remediation plan: ${remediationPlan}. Complete phases in order; do not repeat a settled phase, and do not embed or compare against a proposed terminal candidate inside executable source.`,
                  candidateResolutionInstruction({
                    contract: turnAnswerContractShape,
                    taskText: routeText,
                    ...(turnCandidateReconciliation !== undefined
                      ? { reconciliation: turnCandidateReconciliation }
                      : {}),
                    blockers: initialResolution.blockers,
                    validationReasons: initialResolution.reasons,
                    ...(mandatoryAxisCoverage !== undefined ? { mandatoryAxisCoverage } : {}),
                    evidenceCatalog: candidateResolutionEvidenceCatalog(
                      settledCandidateEvidence,
                      candidateResolutionToolCalls,
                      routeText,
                    ),
                  }),
                ].join("\n\n"),
                failureLabel: "Candidate-remediation audit could not continue",
                allowedToolNames: candidateResolutionEvidenceToolNames(
                  liveTools.map((tool) => tool.name),
                ),
                candidateResolutionPhase: "remediation",
                reserveFutureCandidateAudit: true,
              });
              candidateResolutionRemediationAttempted = remediationRan;
              // Remediation consumed (or attempted to consume) the optional first slot. Fresh
              // evidence is rescored at the final boundary, but no third audit can be created.
              candidateResolutionReservedAuditSlots = Math.min(
                1,
                submittedTurnPostAnswerAuditBudget.snapshot().maxModelCalls
                  - submittedTurnPostAnswerAuditBudget.snapshot().modelCalls,
              );
            }
          }

          // A benchmark wants a calculation it can recognise; a person who asked for code is content with any command whose
          // box says that it ended well. `ok` alone is not that: a command that exits with 3 did run.
          const commandsRun = (): readonly ToolResult[] => (answerChecks !== "asked" ? [] : turnToolTraceResults.filter((result) => (
            result.ok && DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES.has(result.name)
          )));
          const answerComputed = (): boolean => (commandsRun().length === 0
            ? evidenceLedger.snapshot().computeObserved
            : commandsRun().some((result) => deriveToolResultState(result) === "ok"));
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && !engageSociety
            && workflowChoice.route === "direct"
            && deterministicSynthesisRequired
            && !answerComputed()
            // M10K-004 — a coding/refactoring turn that already wrote workspace files must never be
            // killed with HostRejectedAnswerError for lacking a local-executor arithmetic pass.
            && structuredEditUndoStack.at(-1)?.reply !== editReply
            && extractChangedFilesFromToolResults(out.toolResults, options.workspaceRoot).length === 0
            // "Send all 26 and double-check it. Tell me how many you sent": the number is one of its own steps, and no command knows it. Nor one that waits for a yes.
            && !(answerChecks === "asked" && (waitsForAYes(textOf(out.content)) || out.toolResults.some(({ ok, name }) => ok && !DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES.has(name) && !onlyLooks({ name, readOnly: ownField(ownField(liveTools.find((tool) => tool.name === name) ?? {}, "annotations") ?? {}, "readOnly") === true }))))
          ) {
            const draft = out.content;
            // Whoever refused a command in this turn is not asked for another one, and a command that ended with an error is not sent again.
            const tried = commandsRun().length > 0 || (answerChecks === "asked"
              && out.toolResults.some((result) => typeof result.error === "string" && result.error.includes(APPROVAL_CHOSE_DENY_MARK)));
            const deterministicContinuationRan = !tried && await runAutomaticContinuation({
              id: "deterministic-execution-evidence-gate",
              statusLabel: "computing the exact answer locally",
              visibleReceipt: "The exact-answer draft has no successful local-executor evidence; recomputing it once before finalization.",
              modelInstruction: DETERMINISTIC_SYNTHESIS_CONTINUATION_INSTRUCTION,
              failureLabel: "Deterministic execution-evidence pass could not continue",
              allowedToolNames: DETERMINISTIC_SYNTHESIS_CONTINUATION_TOOL_NAMES,
              initialToolChoice: "required",
            });
            if (!deterministicContinuationRan || !answerComputed()) {
              sayCheck({
                id: `deterministic-execution-evidence-unresolved-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: "The exact answer remains unresolved because no successful local executor produced its numerical evidence.",
              });
              if (answerChecks === "measured") throw exactAnswerWithheldError(evidenceLedger);
              // Stopped during the check: the stop has kept the answer, on the screen and in the history. Settling here would add it again.
              if (signal.aborted || !ownsTurn()) return;
              // A person keeps the answer they have seen, and reads that it is not the computed one they asked for.
              out = { ...out, content: draft };
              h.onMessage({ id: `not-computed-${turn}-${createIdentifierSuffix()}`, role: "system", text: "Not computed: no command for this answer ran without an error." });
            }
          }

          // Red→green is said to satisfy the audit only when the skeptic actually JUDGED the run (its receipt says
          // `verified` or `refuted`), and saw the workspace diff: without it (no git work tree, a failed or timed-out
          // diff) the skeptic read transcript excerpts, which a tampered test can scroll out of.
          const skepticJudged = out
            ? chatSkepticJudgedRun(out) && (implementationProgressGuard.redGreenEvidence() === undefined || turnDiffReviewed)
            : false;
          const completionContinuation = out !== undefined
            ? implementationProgressGuard.completionContinuation(textOf(out.content))
            : undefined;
          const redGreenEvidence = out !== undefined ? implementationProgressGuard.redGreenEvidence() : undefined;
          if (
            completionContinuation === undefined &&
            redGreenEvidence !== undefined &&
            skepticJudged &&
            (out ? formatVerificationCaveat(out) : undefined) === undefined
          ) {
            // The receipt for what was NOT spent: the turn's reproducer went red→green, so the gates
            // did not run; the skeptic reviewed the diff once and
            // accepted it. A refuted turn shows its caveat instead — never both.
            h.onMessage({
              id: `completion-red-green-${turn}-${createIdentifierSuffix()}`,
              role: "system",
              verboseOnly: true,
              text: formatRedGreenCompletionReceipt(redGreenEvidence),
            });
          }
          if (completionContinuation !== undefined) {
            if (!providerRecoveryFailed && !suppressAutomaticContinuations) await runAutomaticContinuation({
              id: "implementation-completion-continuation",
              statusLabel: "auditing completion evidence",
              visibleReceipt: completionContinuation.visibleReceipt,
              modelInstruction: completionContinuation.modelInstruction,
              failureLabel: "Completion audit could not continue",
              labelShownAnswerAsProgress: true,
            });
          }
          turnRepairsCode = implementationProgressGuard.isTestedRepair();

          const browserCompletionContinuation = out !== undefined && !providerRecoveryFailed && !suppressAutomaticContinuations
            ? browserCompletionGuard.completionContinuation(textOf(out.content))
            : undefined;
          if (browserCompletionContinuation !== undefined) {
            await runAutomaticContinuation({
              id: "browser-completion-continuation",
              statusLabel: "auditing browser completeness",
              visibleReceipt: browserCompletionContinuation.visibleReceipt,
              modelInstruction: browserCompletionContinuation.modelInstruction,
              failureLabel: "Browser completeness audit could not continue",
            });
          }

          const browserEvidenceContinuation = out !== undefined && !providerRecoveryFailed && !suppressAutomaticContinuations
            ? browserCompletionGuard.evidenceContinuation(textOf(out.content))
            : undefined;
          if (browserEvidenceContinuation !== undefined) {
            await runAutomaticContinuation({
              id: "browser-evidence-continuation",
              statusLabel: "collecting required browser evidence",
              visibleReceipt: browserEvidenceContinuation.visibleReceipt,
              modelInstruction: browserEvidenceContinuation.modelInstruction,
              failureLabel: "Required browser evidence pass could not continue",
            });
          }

          if (
            out !== undefined
            && turnBrowserToolResults > 0
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && (options.io.env ?? process.env).OMEGA_BROWSER_GROUNDING_GATE !== "0"
          ) {
            const draftAnswer = textOf(out.content);
            const gate = groundingGate(browserGroundingLedger, draftAnswer);
            if (gate.ungrounded.length > 0) {
              const groundingContinuationRan = await runAutomaticContinuation({
                id: "browser-grounding-gate",
                statusLabel: "verifying answer grounding",
                visibleReceipt: groundingGateReceipt(gate.ungrounded),
                modelInstruction: groundingRevisionInstruction(gate.ungrounded),
                failureLabel: "Answer grounding revision could not continue",
              });
              if (groundingContinuationRan) {
                const revisedGate = groundingGate(browserGroundingLedger, textOf(out.content));
                if (revisedGate.ungrounded.length > 0) {
                  sayCheck({
                    id: `browser-grounding-unresolved-${turn}-${createIdentifierSuffix()}`,
                    role: "system",
                    text: groundingUnresolvedReceipt(revisedGate.ungrounded),
                  });
                }
              }
            }
          }

          // Combined evidence-finalization gate (evidence-ledger.ts). Source diversity and
          // spreadsheet row coverage share ONE continuation instead of opening independent model
          // passes. Row coverage applies only to a conservative partial-match shape: a completed
          // multi-row XLSX set where at least one, but not every, uniquely identifiable row appeared
          // in successfully opened page content. Search snippets never count. The continuation and
          // its re-check stay inside this outer turn's tool-call budget.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
          ) {
            const evidenceEnv = options.io.env ?? process.env;
            const diversityEnabled = evidenceEnv.OMEGA_SOURCE_DIVERSITY_GATE !== "0";
            const rowEvidenceEnabled = evidenceEnv.OMEGA_STRUCTURED_ROW_EVIDENCE_GATE !== "0";
            const draftAnswer = textOf(out.content);
            const diversityGate = sourceDiversityGate(evidenceLedger, draftAnswer);
            const rowGate = structuredRowEvidenceGate(evidenceLedger, draftAnswer);
            const diversityRequired = diversityEnabled && diversityGate.singleSource;
            const rowCoverageAuditRequired = rowEvidenceEnabled && rowGate.requiresAudit;
            const rowMappingAuditRequired = rowEvidenceEnabled && rowGate.requiresMappingAudit;
            const rowAuditRequired = rowCoverageAuditRequired || rowMappingAuditRequired;
            const evidencePolicy = sourceDiversityContinuationPolicy(
              diversityRequired || rowAuditRequired,
              turnRetrievalDeadlineReached,
            );
            const unresolvedReceipt = (): string => [
              ...(rowCoverageAuditRequired ? [structuredRowEvidenceUnresolvedReceipt(rowGate)] : []),
              ...(diversityRequired ? [sourceDiversityUnresolvedReceipt(diversityGate)] : []),
            ].join(" ");
            const emitRevisedEvidenceReceipts = (): void => {
              const revisedAnswer = textOf(out?.content);
              const revisedDiversityGate = sourceDiversityGate(evidenceLedger, revisedAnswer);
              const revisedRowGate = structuredRowEvidenceGate(evidenceLedger, revisedAnswer);
              const revisedReceipts = [
                ...(rowEvidenceEnabled && revisedRowGate.requiresAudit
                  ? [structuredRowEvidenceUnresolvedReceipt(revisedRowGate)]
                  : []),
                ...(rowEvidenceEnabled && revisedRowGate.requiresMappingAudit
                  ? [structuredRowMappingUnresolvedReceipt(revisedRowGate)]
                  : []),
                ...(diversityEnabled && revisedDiversityGate.singleSource
                  ? [sourceDiversityUnresolvedReceipt(revisedDiversityGate)]
                  : []),
              ];
              if (revisedReceipts.length > 0) {
                sayCheck({
                  id: `evidence-finalization-unresolved-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: revisedReceipts.join(" "),
                });
              }
            };
            if (evidencePolicy === "warn" && rowMappingAuditRequired) {
              const deadlineMappingInstruction = structuredRowDeadlineAuditInstruction(
                evidenceLedger.snapshot(),
              ) ?? structuredRowMappingRevisionInstruction(rowGate);
              const mappingContinuationRan = await runAutomaticContinuation({
                id: "structured-row-mapping-deadline",
                statusLabel: "auditing spreadsheet row mapping",
                visibleReceipt: [
                  structuredRowMappingAuditReceipt(rowGate),
                  ...(rowCoverageAuditRequired ? [structuredRowEvidenceUnresolvedReceipt(rowGate)] : []),
                  ...(diversityRequired ? [sourceDiversityUnresolvedReceipt(diversityGate)] : []),
                ].join(" "),
                modelInstruction: deadlineMappingInstruction,
                failureLabel: "Structured row mapping audit could not continue",
                noTools: true,
              });
              if (mappingContinuationRan) emitRevisedEvidenceReceipts();
            } else if (evidencePolicy === "warn") {
              sayCheck({
                id: `evidence-finalization-deadline-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: `${unresolvedReceipt()} The retrieval deadline was reached, so no tools-enabled continuation was opened and the best-effort response was preserved.`,
              });
            } else if (evidencePolicy === "continue") {
              const evidenceContinuationRan = await runAutomaticContinuation({
                id: "evidence-finalization-gate",
                statusLabel: rowCoverageAuditRequired
                  ? "auditing spreadsheet row evidence"
                  : rowMappingAuditRequired
                    ? "auditing spreadsheet row mapping"
                    : "checking source diversity",
                visibleReceipt: [
                  ...(rowCoverageAuditRequired ? [structuredRowEvidenceGateReceipt(rowGate)] : []),
                  ...(rowMappingAuditRequired ? [structuredRowMappingAuditReceipt(rowGate)] : []),
                  ...(diversityRequired ? [sourceDiversityGateReceipt(diversityGate)] : []),
                ].join(" "),
                modelInstruction: [
                  ...(rowCoverageAuditRequired ? [structuredRowEvidenceRevisionInstruction(rowGate)] : []),
                  ...(rowMappingAuditRequired ? [structuredRowMappingRevisionInstruction(rowGate)] : []),
                  ...(diversityRequired ? [sourceDiversityRevisionInstruction(diversityGate)] : []),
                ].join(" "),
                failureLabel: "Evidence finalization audit could not continue",
                noTools: !rowCoverageAuditRequired && !diversityRequired,
              });
              // The verified retry (below) is the SECOND rung: it may fire only after the
              // diversity gate's own bounce actually ran its bounded confirmation pass.
              if (evidenceContinuationRan && diversityRequired) diversityBounceRan = true;
              if (evidenceContinuationRan) emitRevisedEvidenceReceipts();
            }
          }

          // Verified task retry (OMEGA_VERIFIED_RETRY=1): when the post-bounce answer STILL
          // cannot be verified — a research turn whose ledger shows <2 distinct origins and no
          // recompute evidence — run ONE more bounded continuation from a fresh sub-context that
          // instructs re-research from DIFFERENT sources, then settle with what it finds.
          const verifiedRetryGate = out !== undefined && !providerRecoveryFailed && !suppressAutomaticContinuations
            ? sourceDiversityGate(evidenceLedger, textOf(out.content))
            : undefined;
          if (
            verifiedRetryGate !== undefined
            && shouldRunVerifiedRetry({
              enabled: verifiedRetryEnabled(options.io.env ?? process.env),
              singleSource: verifiedRetryGate.singleSource,
              diversityBounceRan,
              alreadyRetried: verifiedRetryUsed,
              toolsAvailable: activeTurnToolCallBudget === undefined
                || activeTurnToolCallBudget.snapshot().remaining > 0,
            })
          ) {
            verifiedRetryUsed = true;
            const verifiedRetryRan = await runAutomaticContinuation({
              id: "verified-answer-retry",
              statusLabel: "re-researching from different sources",
              visibleReceipt: verifiedRetryReceipt(verifiedRetryGate),
              modelInstruction: verifiedRetryInstruction(verifiedRetryGate),
              failureLabel: "Verified-answer retry could not continue",
            });
            if (verifiedRetryRan) {
              const retriedGate = sourceDiversityGate(evidenceLedger, textOf(out?.content));
              if (retriedGate.singleSource) {
                sayCheck({
                  id: `verified-answer-retry-unresolved-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: sourceDiversityUnresolvedReceipt(retriedGate),
                });
              }
            }
          }

          // A model-authored script is not a canonical-answer authority, but silently shipping a
          // different value than its latest explicit successful result is an observable internal
          // contradiction. Reconcile it once, tools-off, before source-quote candidate selection.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && deterministicSynthesisRequired
            && !executionResultReconciliationAuditUsed
          ) {
            const reconciliationGate = executionResultReconciliationGate({
              draft: textOf(out.content),
              toolResults: out.toolResults,
            });
            if (reconciliationGate.mismatch) {
              executionResultReconciliationAuditUsed = true;
              const reconciliationRan = await runAutomaticContinuation({
                id: "execution-result-reconciliation",
                statusLabel: "reconciling the computed result",
                visibleReceipt: executionResultReconciliationReceipt(),
                modelInstruction: executionResultReconciliationInstruction(reconciliationGate),
                failureLabel: "Execution-result reconciliation could not continue",
                noTools: true,
              });
              const revisedGate = reconciliationRan && out !== undefined
                ? executionResultReconciliationGate({
                    draft: textOf(out.content),
                    toolResults: out.toolResults,
                  })
                : reconciliationGate;
              if (revisedGate.mismatch) {
                sayCheck({
                  id: `execution-result-reconciliation-unresolved-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: executionResultReconciliationUnresolvedReceipt(),
                });
              }
            }
          }

          // Some exact-answer shapes can be internally consistent while using the wrong semantic
          // basis: substituting a raw series for a named source's display, accepting an entity that
          // lacks one requested period, or mixing group and per-unit ratio inputs. The detector is
          // task-shape-only and never supplies an answer. A society handoff consumes this turn's
          // opportunity above; otherwise one tools-off reconsideration uses the existing audit
          // budget before candidate quote selection.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && societyTaskTreeEntry === undefined
            && !postAnswerContractAuditUsed
            && (options.io.env ?? process.env).OMEGA_ANSWER_CONTRACT_AUDIT !== "0"
          ) {
            const contractGate = answerContractAuditGate(checkedTask, textOf(out.content));
            if (contractGate.required) {
              postAnswerContractAuditUsed = true;
              const settledResults = [...memberToolResults, ...out.toolResults];
              await runAutomaticContinuation({
                id: "answer-contract-audit",
                statusLabel: "checking the answer contract",
                visibleReceipt: answerContractAuditReceipt(),
                modelInstruction: [
                  answerContractAuditInstruction(contractGate),
                  ...(candidateResolutionRequired
                    ? [candidateResolutionInstruction({
                        contract: turnAnswerContractShape,
                        taskText: routeText,
                        ...(turnCandidateReconciliation !== undefined
                          ? { reconciliation: turnCandidateReconciliation }
                          : {}),
                        blockers: candidateResolutionBlockers(settledResults, turnAnswerContractShape),
                        evidenceCatalog: candidateResolutionEvidenceCatalog(
                          settledResults,
                          candidateResolutionToolCalls,
                          routeText,
                        ),
                      })]
                    : []),
                ].join("\n"),
                failureLabel: "Answer-contract audit could not continue",
                noTools: !contractGate.sourceRepresentation
                  && !contractGate.completePeriodPanel
                  && !contractGate.collectionCardinality,
              });
            }
          }

          // Candidate verification at finalize (OMEGA_CANDIDATE_VERIFY=1) — the
          // Deep-Research-class consistency pass (candidate-verify.ts). A research turn's settled
          // answer gets ONE tools-off audit: the model restates its evidence quote and offers up
          // to two alternatives from the SAME collected evidence; the deterministic selector
          // ships the first candidate whose quote is verbatim-present in the opened sources
          // (evidence-ledger). No verified quote → the best-evidence draft ships unchanged. The
          // audit block the model emits is never the answer: `out.content` is replaced with the
          // selected candidate (or the restored draft) immediately after the pass.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && !candidateResolutionRequired
            && shouldRunCandidateVerification({
              enabled: candidateVerifyEnabled(options.io.env ?? process.env),
              researchTurn: candidateVerifyResearchTurn(evidenceLedger),
              answerEmpty: textOf(out.content).trim().length === 0,
              truncated: evidenceLedger.truncated,
              alreadyRan: candidateVerifyUsed,
            })
          ) {
            candidateVerifyUsed = true;
            const draftForVerification = textOf(out.content).trim();
            const candidateVerifyRan = await runAutomaticContinuation({
              id: "candidate-verify",
              statusLabel: "verifying the answer against collected evidence",
              visibleReceipt: candidateVerifyReceipt(),
              modelInstruction: candidateVerifyInstruction(),
              failureLabel: "Candidate verification could not continue",
              noTools: true,
            });
            if (candidateVerifyRan && out !== undefined) {
              const selection = selectVerifiedCandidate({
                draft: draftForVerification,
                candidates: parseCandidateVerifyResponse(textOf(out.content)),
                hasQuote: (quote) => evidenceLedger.hasSourceQuote(quote),
              });
              out = { ...out, content: selection.answer };
              sayCheck({
                id: `candidate-verify-resolved-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: candidateVerifyResolvedReceipt(selection),
              });
            }
          }

          // Complete-transformation response-scope gate. A tools-off audit is warranted only when
          // the response itself states a longer decoded/transcribed/translated utterance and then
          // narrows its required terminal marker to a contained fragment. The detector neither
          // performs the transformation nor consults reference knowledge.
          if (
            out !== undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && !responseScopeFidelityAuditUsed
            && (options.io.env ?? process.env).OMEGA_RESPONSE_SCOPE_FIDELITY_GATE !== "0"
          ) {
            const scopeGate = responseScopeFidelityGate(checkedTask, textOf(out.content));
            if (scopeGate.mismatch) {
              await runAutomaticContinuation({
                id: "response-scope-fidelity-gate",
                statusLabel: "preserving complete response scope",
                visibleReceipt: responseScopeFidelityGateReceipt(),
                modelInstruction: responseScopeFidelityRevisionInstruction(),
                failureLabel: "Response scope audit could not continue",
                noTools: true,
              });
            }
          }

          // Ordinary turns should not silently stop with their own answer admitting unfinished
          // work. This is deliberately conservative and host-detected: only an actionable request
          // plus an explicit open step/plan/todo gets one bounded continuation. Explicit `/goal`
          // iterations already have their own cap and settlement receipts.
          if (
            out !== undefined
            && out.handoff === undefined
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && goalLoop.workflowRouteTextFor(text) === undefined
            && societyTaskTreeEntry === undefined
          ) {
            const assessment = assessNormalTurnContinuation(routeText, textOf(out.content));
            if (assessment.shouldContinue && assessment.reason !== undefined) {
              if (!normalTurnContinuationOn) {
                h.onMessage({
                  id: `normal-turn-goal-open-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: formatNormalTurnContinuationHint(),
                });
              } else {
                const pass = 1;
                const cap = NORMAL_TURN_CONTINUATION_MAX_PASSES;
                const continuation = await dispatchAutomaticContinuation({
                id: "normal-turn-goal-continuation",
                statusLabel: "continuing toward the goal",
                visibleReceipt: formatNormalTurnContinuationStart({ pass, cap, reason: assessment.reason }),
                modelInstruction: normalTurnContinuationInstruction({
                  task: askedInTurn(routeText, typedInTurn),
                  candidate: textOf(out.content),
                  assessment,
                  pass,
                  cap,
                }),
                failureLabel: "Goal continuation could not continue",
                labelShownAnswerAsProgress: true,
                showVisibleReceipt: true,
              });
                if (continuation.ran && continuation.firstOut !== undefined) {
                  // A failed pass keeps the first answer; its receipt says the pass failed, not "goal met".
                  const failed = continuation.failed === true;
                  const settledOut = failed
                    ? runOutputWithRecoveredToolTrace(continuation.firstOut, turnToolTraceResults)
                    : mergeAutomaticContinuationOutput(continuation.firstOut, continuation.continuationOut);
                  const settled = settleNormalTurnContinuation({ answer: textOf(settledOut.content), pass, cap, failed });
                  out = { ...settledOut, content: settled.answer };
                  h.onMessage({
                    id: `normal-turn-goal-stop-${turn}-${createIdentifierSuffix()}`,
                    role: "system",
                    text: settled.receipt,
                  });
                }
              }
            }
          }

          let rawFinalText = out === undefined || providerRecoveryFailed ? "" : textOf(out.content).trim();
          let workflowReceipt: ChatWorkflowTurnReceipt | undefined;
          let finalText = rawFinalText;
          const resolveFinalPresentation = (): void => {
            const providerText = out === undefined || providerRecoveryFailed ? "" : textOf(out.content).trim();
            rawFinalText = candidateResolutionRequired
              ? parseCandidateResolutionOutput(providerText).answerText
              : providerText;
            finalText = rawFinalText;
            workflowReceipt = undefined;
            const settledOut = out;
            if (settledOut === undefined || providerRecoveryFailed) return;
            const receiptRun = memberToolResults.length > 0
              ? { ...settledOut, toolResults: [...memberToolResults, ...settledOut.toolResults] }
              : settledOut;
            workflowReceipt = buildChatWorkflowTurnReceipt({
              choice: workflowChoice,
              route: workflowTurnRoute,
              ...(routeControl !== undefined ? { routeControl } : {}),
              run: receiptRun,
              ...(turnCandidateReconciliation !== undefined
                ? { candidateReconciliation: turnCandidateReconciliation }
                : {}),
              ...(turnCandidateResolution !== undefined
                ? { candidateResolution: turnCandidateResolution }
                : {}),
            });
            // Parity with line-mode (chat-command.ts): an unsettled task-tree turn must never present
            // mid-deliberation reasoning as the answer.
            finalText = guardTaskTreeTurnFinalAnswer(rawFinalText, {
              expected: workflowReceipt.execution.taskTree.expected,
              engaged: workflowReceipt.execution.taskTree.toolCalled,
              ...(workflowReceipt.execution.taskTree.driveComplete !== undefined
                ? { driveComplete: workflowReceipt.execution.taskTree.driveComplete }
                : {}),
            });
          };
          resolveFinalPresentation();

          // Computed-result fidelity gate (computed-result-fidelity.ts; kill-switch
          // OMEGA_COMPUTED_RESULT_FIDELITY_GATE=0). It runs after every other automatic
          // continuation and after final-answer transformation. Enforcement is limited to direct
          // terminal answers; task-tree control copy is deliberately left untouched.
          if (
            out !== undefined
            && answerChecks === "measured"
            && !providerRecoveryFailed
            && !suppressAutomaticContinuations
            && finalText === rawFinalText
            && (options.io.env ?? process.env).OMEGA_COMPUTED_RESULT_FIDELITY_GATE !== "0"
          ) {
            const fidelityGate = computedResultFidelityGate(computedResultFidelityLedger, finalText);
            if (fidelityGate.mismatch) {
              const correctionStartToolCalls = turnToolCalls;
              const fidelityContinuationRan = await runAutomaticContinuation({
                id: "computed-result-fidelity-gate",
                statusLabel: "preserving computed result labels",
                visibleReceipt: computedResultFidelityGateReceipt(),
                modelInstruction: computedResultFidelityRevisionInstruction(fidelityGate, finalText),
                failureLabel: "Computed-result fidelity revision could not continue",
                noTools: true,
              });
              if (fidelityContinuationRan) resolveFinalPresentation();
              const revisedFidelityGate = fidelityContinuationRan
                ? computedResultFidelityGate(computedResultFidelityLedger, finalText)
                : fidelityGate;
              const fidelityFailure = computedResultFidelityCorrectionFailure({
                correctionAdmitted: fidelityContinuationRan,
                attemptedAnotherToolCall: turnToolCalls !== correctionStartToolCalls,
                mismatch: revisedFidelityGate.mismatch,
              });
              if (fidelityFailure !== undefined) {
                sayCheck({
                  id: `computed-result-fidelity-unresolved-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: computedResultFidelityUnresolvedReceipt(),
                });
                throw new HostRejectedAnswerError(fidelityFailure);
              }
            }
          }
          // Durable candidate-resolution postcondition. Society candidates may be partial, conflicting,
          // or replaced by a later direct/audit pass, so the host validates the FINAL terminal value only
          // after every other continuation. A model-authored envelope is evidence routing, not authority:
          // selected value, source quote, tool ids, artifact digests, collection coverage, and explicit
          // supersession are checked against this turn's settled runtime records. Missing or invalid links
          // fail closed to the unresolved form and the structured outcome is retained in the workflow receipt.
          if (
            out !== undefined
            && out.handoff === undefined
            && !providerRecoveryFailed
            && candidateResolutionRequired
          ) {
            let resolution = validateCurrentCandidateResolution();
            let typedSubmissionRecorded = false;
            if (!suppressAutomaticContinuations) {
              const runtimeContract: SocietyCandidateResolutionReceipt["contract"] = {
                sourceRepresentation: turnAnswerContractShape.sourceRepresentation,
                completePeriodPanel: turnAnswerContractShape.completePeriodPanel,
                collectionCardinality: turnAnswerContractShape.collectionCardinality,
                ...(turnAnswerContractShape.collectionOutputMode !== undefined
                  ? { collectionOutputMode: turnAnswerContractShape.collectionOutputMode }
                  : {}),
                coherentRatioGranularity: turnAnswerContractShape.coherentRatioGranularity,
                ...(turnAnswerContractShape.expectedCollectionArity !== undefined
                  ? { expectedCollectionArity: turnAnswerContractShape.expectedCollectionArity }
                  : {}),
                ...(turnAnswerContractShape.expectedPeriodCount !== undefined
                  ? { expectedPeriodCount: turnAnswerContractShape.expectedPeriodCount }
                  : {}),
              };
              const baseOut = out;
              const frozenEvidenceResults = candidateEvidenceResults(baseOut);
              const frozenEvidenceCalls = candidateEvidenceCalls();
              terminalCandidateResolutionReadiness = candidateResolutionEvidenceReadiness({
                contract: turnAnswerContractShape,
                taskText: routeText,
                toolResults: frozenEvidenceResults,
                toolCalls: frozenEvidenceCalls,
                reconciliationRequired: turnCandidateReconciliation?.required === true,
              });
              const runtimeUnresolvedPresentation = CANONICAL_TYPED_UNRESOLVED_ANSWER;
              interface TypedCandidateResolutionAttempt {
                readonly dispatched: boolean;
                readonly continuationOut?: RunOutput;
                readonly transportValid: boolean;
                readonly acceptedReceipt?: SocietyCandidateResolutionReceipt;
                readonly providerAnswer: string;
                readonly markedOutput: string;
                readonly resolution: ReturnType<typeof validateCandidateOutput>;
                readonly issueClasses: ReturnType<typeof candidateResolutionValidatorReasonClasses>;
              }
              const typedAttemptOutputs: (Pick<RunOutput, "toolResults" | "usage"> | void)[] = [];
              const issuedCandidateResolutionGenerationTokens: string[] = [];
              const runTypedCandidateResolutionAttempt = async (options: {
                readonly index: 1 | 2;
                readonly hostResolution: ReturnType<typeof validateCandidateOutput>;
                readonly reserveRetry: boolean;
                readonly priorIssueClasses?: ReturnType<typeof candidateResolutionValidatorReasonClasses>;
              }): Promise<TypedCandidateResolutionAttempt> => {
                // Each attempt owns a fresh opaque token, write-once sink, tool map, and observation.
                // The broker's `isCurrent` fence makes retained attempt-one bindings stale as soon as
                // this map is deactivated or replaced by attempt two.
                const generationToken = randomUUID();
                issuedCandidateResolutionGenerationTokens.push(generationToken);
                const submissionSink: CandidateResolutionSubmissionSink = {};
                let boundSubmissionTools: ReadonlyMap<string, ToolDefinition> | undefined;
                const submissionTools = createCandidateResolutionSubmissionTools({
                  generationToken,
                  runtimeContract,
                  sink: submissionSink,
                  isCurrent: () => ownsTurn()
                    && activeCandidateResolutionSubmissionTools === boundSubmissionTools,
                });
                const submissionToolsByName = new Map<string, ToolDefinition>([
                  [submissionTools.candidate.name, submissionTools.candidate],
                  [submissionTools.unresolved.name, submissionTools.unresolved],
                ]);
                const acceptedSupportedCandidate = options.hostResolution.accepted
                  && options.hostResolution.receipt.status === "supported";
                const outstandingCandidateBlockers = options.index === 2 || acceptedSupportedCandidate
                  ? []
                  : options.hostResolution.blockers;
                boundSubmissionTools = submissionToolsByName;
                activeCandidateResolutionSubmissionTools = submissionToolsByName;
                const submissionObservation = { planned: 0, executed: 0 };
                activeCandidateResolutionSubmissionObservation = submissionObservation;
                let dispatch: AutomaticContinuationDispatch = { ran: false };
                try {
                  dispatch = await dispatchAutomaticContinuation({
                    id: `candidate-resolution-gate-${options.index}`,
                    statusLabel: options.index === 1
                      ? "binding the final answer to a typed evidence receipt"
                      : "correcting the typed evidence receipt",
                    visibleReceipt: candidateResolutionVisibleReceipt(),
                    modelInstruction: [
                      `[runtime-owned typed candidate-resolution boundary] This is bounded typed attempt ${options.index} of at most two. The original task, current candidate, and settled tool receipts are already in context; do not repeat acquisition or computation.`,
                      ...(options.index === 2
                        ? [
                            "The prior clean typed proposal did not settle. This is a fresh isolated submission boundary; do not repeat, quote, or refer to the prior candidate, provider response, token, arguments, call identity, or acknowledgement.",
                            `Prior host issue classes: ${JSON.stringify(options.priorIssueClasses ?? [])}.`,
                          ]
                        : []),
                      // `Generation token:` is intentionally avoided: the shared credential
                      // redactor treats that assignment-shaped label as a secret and would remove
                      // the private capability before the provider could call the typed tool.
                      `Host-owned runtime contract: ${JSON.stringify(runtimeContract)}. Opaque submission generation: ${JSON.stringify(generationToken)}.`,
                      `Society reconciliation: ${JSON.stringify(turnCandidateReconciliation ?? null)}.`,
                      `Fresh host evidence readiness: ${JSON.stringify(terminalCandidateResolutionReadiness)}.`,
                      `Host validation outcome: ${acceptedSupportedCandidate
                        ? "supported candidate accepted"
                        : options.hostResolution.accepted
                          ? "unresolved receipt accepted; no supported candidate is validated"
                          : "candidate rejected"}.`,
                      `Host outstanding proof-closure or mandatory-axis blockers: ${JSON.stringify(outstandingCandidateBlockers.map(({ resultId, toolName, kind }) => ({ resultId, toolName, kind })))}.`,
                      ...(acceptedSupportedCandidate && options.hostResolution.blockers.length > 0
                        ? [`The host already superseded ${options.hostResolution.blockers.length} prior closure failure(s); they are closed history, not outstanding, and must not trigger the unresolved branch.`]
                        : []),
                      `Host validation reasons: ${JSON.stringify(
                        options.index === 2
                          ? options.priorIssueClasses ?? []
                          : options.hostResolution.reasons,
                      )}.`,
                      `Runtime evidence catalog: ${candidateResolutionEvidenceCatalog(
                        frozenEvidenceResults,
                        frozenEvidenceCalls,
                        routeText,
                      )}.`,
                      `Call exactly one terminal tool exactly once with this generation token. Use ${CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME} with only generationToken, selectedCandidate, and support when the terminal candidate is fully bound to settled evidence. Otherwise use ${UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME} with only generationToken and one reasonCode from ${JSON.stringify(CANDIDATE_RESOLUTION_UNRESOLVED_REASON_CODES)}. The host derives protocol, status, contract, normalization, and unresolved reason text. Do not submit a receipt. A tool acknowledgement records a proposal only and never approves it.`,
                      `If you call ${CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME}, then after the tool call return only the complete user-facing answer with exactly one FINAL ANSWER candidate; that candidate must exactly match selectedCandidate. If you call ${UNRESOLVED_CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAME}, then after the tool call return exactly ${CANONICAL_TYPED_UNRESOLVED_ANSWER} as the required transport sentinel and nothing else. The sentinel is not presentation authority: the host discards provider text and alone presents its own canonical unresolved answer. Do not emit or request a handoff in either branch. Do not emit ${SOCIETY_CANDIDATE_RESOLUTION_MARKER}, JSON, a receipt, or tool arguments in assistant text.`,
                    ].join("\n"),
                    failureLabel: "Typed candidate-resolution audit could not continue",
                    noTools: false,
                    allowedToolNames: new Set(CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES),
                    initialToolChoice: "required",
                    finalCandidateResolution: true,
                    suppressInitialReasoningEffort: true,
                    candidateResolutionPhase: "typed",
                    reserveFutureCandidateAudit: options.reserveRetry,
                  });
                } finally {
                  if (activeCandidateResolutionSubmissionTools === submissionToolsByName) {
                    activeCandidateResolutionSubmissionTools = undefined;
                  }
                  if (activeCandidateResolutionSubmissionObservation === submissionObservation) {
                    activeCandidateResolutionSubmissionObservation = undefined;
                  }
                }
                typedAttemptOutputs.push(dispatch.continuationOut ?? (
                  dispatch.failed === true && (dispatch.settledToolResults?.length ?? 0) > 0
                    ? { toolResults: [...dispatch.settledToolResults!] }
                    : undefined
                ));

                // Validate only this attempt's own response. Neither the generic continuation merger
                // nor a previous typed attempt may supply fallback prose, evidence, or authority.
                const terminalProviderText = dispatch.continuationOut === undefined
                  ? ""
                  : textOf(dispatch.continuationOut.content).trim();
                const providerAnswer = parseCandidateResolutionOutput(terminalProviderText).answerText;
                const normalizedTerminalProviderText = normalizedRuntimeControlText(
                  terminalProviderText,
                );
                const finalAnswerCandidateCount = countFinalAnswerLabels(normalizedTerminalProviderText);
                const providerAnswerExposesRuntimeControl = issuedCandidateResolutionGenerationTokens.some(
                  (token) => normalizedTerminalProviderText.includes(normalizedRuntimeControlText(token)),
                )
                  || normalizedTerminalProviderText.includes(
                    normalizedRuntimeControlText(SOCIETY_CANDIDATE_RESOLUTION_MARKER),
                  )
                  || CANDIDATE_RESOLUTION_SUBMISSION_TOOL_NAMES.some((name) => (
                    normalizedTerminalProviderText.includes(normalizedRuntimeControlText(name))
                  ))
                  || normalizedTerminalProviderText.includes(
                    normalizedRuntimeControlText(SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL),
                  )
                  || textContainsReservedRuntimeArgumentKey(terminalProviderText);
                const acceptedReceipt = submissionSink.accepted?.receipt;
                const unresolvedSubmission = acceptedReceipt?.status === "unresolved";
                const unresolvedSubmissionMatchesSentinel = unresolvedSubmission
                  && terminalProviderText === runtimeUnresolvedPresentation;
                const candidateSubmissionMatchesAnswer = acceptedReceipt?.status === "supported"
                  && finalAnswerCandidateCount === 1
                  && candidateResolutionMatchesPresentedAnswer(acceptedReceipt, providerAnswer);
                const transportValid = dispatch.ran
                  && dispatch.failed !== true
                  && dispatch.continuationOut !== undefined
                  && submissionObservation.planned === 1
                  && submissionObservation.executed === 1
                  && acceptedReceipt !== undefined
                  && dispatch.continuationOut.handoff === undefined
                  && (
                    unresolvedSubmissionMatchesSentinel
                    || (!providerAnswerExposesRuntimeControl && candidateSubmissionMatchesAnswer)
                  );
                const markedOutput = transportValid && acceptedReceipt !== undefined
                  ? appendHiddenCandidateResolutionMarker(
                      unresolvedSubmission ? runtimeUnresolvedPresentation : providerAnswer,
                      acceptedReceipt,
                    )
                  : "";
                const attemptResolution = validateCandidateOutput(
                  markedOutput,
                  frozenEvidenceResults,
                  frozenEvidenceCalls,
                );
                return {
                  dispatched: dispatch.ran,
                  ...(dispatch.continuationOut !== undefined
                    ? { continuationOut: dispatch.continuationOut }
                    : {}),
                  transportValid,
                  ...(acceptedReceipt !== undefined ? { acceptedReceipt } : {}),
                  providerAnswer,
                  markedOutput,
                  resolution: attemptResolution,
                  issueClasses: candidateResolutionValidatorReasonClasses(attemptResolution.reasons),
                };
              };

              const auditSnapshot = submittedTurnPostAnswerAuditBudget.snapshot();
              const remainingAuditCalls = auditSnapshot.maxModelCalls - auditSnapshot.modelCalls;
              const remainingSubmissionToolCalls = activeTurnToolCallBudget?.snapshot().remaining ?? 2;
              const retryEnvelopeAvailable = terminalCandidateResolutionReadiness.disposition === "ready"
                && !candidateResolutionRemediationAttempted
                && remainingAuditCalls >= 2
                && remainingSubmissionToolCalls >= 2;
              const firstAttempt = await runTypedCandidateResolutionAttempt({
                index: 1,
                hostResolution: resolution,
                reserveRetry: retryEnvelopeAvailable,
              });
              const retryTrigger = firstAttempt.transportValid
                && firstAttempt.acceptedReceipt?.status === "unresolved"
                ? "unresolved" as const
                : firstAttempt.transportValid
                  && firstAttempt.acceptedReceipt?.status === "supported"
                  && !firstAttempt.resolution.accepted
                    ? "semantic-rejection" as const
                    : "none" as const;
              const secondAttempt = retryEnvelopeAvailable && retryTrigger !== "none"
                ? await runTypedCandidateResolutionAttempt({
                    index: 2,
                    hostResolution: firstAttempt.resolution,
                    reserveRetry: false,
                    priorIssueClasses: firstAttempt.issueClasses,
                  })
                : undefined;
              // If a corrective dispatch itself is malformed or unavailable, retain the earlier
              // clean typed receipt (normally unresolved) as the last valid fail-closed authority.
              const chosenAttempt = secondAttempt?.transportValid === true
                ? secondAttempt
                : firstAttempt;
              const chosenAttemptIndex = chosenAttempt === secondAttempt ? 2 : 1;
              typedSubmissionRecorded = chosenAttempt.transportValid;
              out = mergeCandidateResolutionAttemptAccounting(baseOut, typedAttemptOutputs);
              const accountedTypedToolResultCount = Math.max(
                0,
                out.toolResults.length - baseOut.toolResults.length,
              );
              const { handoff: _discardedTypedHandoff, ...terminalOut } = out;
              out = {
                ...terminalOut,
                content: typedSubmissionRecorded ? chosenAttempt.markedOutput : "",
              };
              resolution = typedSubmissionRecorded
                ? chosenAttempt.resolution
                : validateCandidateOutput("", frozenEvidenceResults, frozenEvidenceCalls);
              sayCheck({
                id: `candidate-resolution-audit-receipt-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: `Candidate resolution audit: ${JSON.stringify({
                  protocol: "omega-candidate-resolution-terminal-audit/v1",
                  initialReadiness: initialCandidateResolutionReadiness?.disposition
                    ?? terminalCandidateResolutionReadiness.disposition,
                  finalReadiness: terminalCandidateResolutionReadiness.disposition,
                  initialReadinessCounts: candidateResolutionReadinessAuditProjection(
                    initialCandidateResolutionReadiness ?? terminalCandidateResolutionReadiness,
                  ),
                  finalReadinessCounts: candidateResolutionReadinessAuditProjection(
                    terminalCandidateResolutionReadiness,
                  ),
                  remediationAttempted: candidateResolutionRemediationAttempted,
                  typedAttempts: [firstAttempt, secondAttempt]
                    .filter((attempt) => attempt?.dispatched === true).length,
                  accountedTypedToolResultCount,
                  acceptedAttemptIndex: typedSubmissionRecorded && resolution.accepted
                    ? chosenAttemptIndex
                    : null,
                  retryTrigger,
                  finalDisposition: resolution.accepted ? resolution.receipt.status : "rejected",
                  issueClasses: candidateResolutionValidatorReasonClasses(resolution.reasons),
                })}`,
              });
            }
            if (!typedSubmissionRecorded && out !== undefined) {
              // A legacy/free-form marker can inform the audit, but it is never terminal authority.
              // Removing it makes a denied, failed, stale, duplicate-only, or tools-exhausted typed
              // pass fail closed through the same semantic validator as every other rejection.
              out = {
                ...out,
                content: parseCandidateResolutionOutput(textOf(out.content)).answerText,
              };
              resolveFinalPresentation();
              resolution = validateCurrentCandidateResolution();
            }
            turnCandidateResolution = resolution.receipt;
            if (resolution.accepted) {
              finalText = resolution.answerText;
              rawFinalText = resolution.answerText;
            } else {
              const unresolved = CANONICAL_TYPED_UNRESOLVED_ANSWER;
              out = { ...out, content: unresolved };
              finalText = unresolved;
              rawFinalText = unresolved;
              sayCheck({
                id: `candidate-resolution-unresolved-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: `Candidate resolution remained unsupported and was disarmed (${candidateResolutionValidatorReasonClasses(
                  resolution.reasons,
                ).join(", ") || "missing durable support"}).`,
              });
            }
            // Rebuild the final receipt after the resolution outcome is known. This merges the society
            // reconciliation record into the direct receipt instead of erasing it at the last write.
            resolveFinalPresentation();
            if (
              resolution.accepted
              && !candidateResolutionMatchesPresentedAnswer(resolution.receipt, finalText)
            ) {
              const reason = "post-validation presentation changed the terminal candidate";
              turnCandidateResolution = {
                protocol: resolution.receipt.protocol,
                status: "unresolved",
                contract: resolution.receipt.contract,
                reason,
              };
              const unresolved = CANONICAL_TYPED_UNRESOLVED_ANSWER;
              out = { ...out, content: unresolved };
              finalText = unresolved;
              rawFinalText = unresolved;
              sayCheck({
                id: `candidate-resolution-presentation-mismatch-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: `Candidate resolution was disarmed because ${reason}.`,
              });
              resolveFinalPresentation();
            }
          }
          if (
            !providerRecoveryFailed
            && (out === undefined || (finalText.length === 0 && out.handoff === undefined))
          ) {
            throw new HostRejectedAnswerError("Omega runtime completed without an accepted final answer.");
          }
          let workflowReceiptPersistedBeforePresentation = false;
          if (
            workflowReceipt !== undefined
            && (
              workflowReceipt.execution.candidateResolution !== undefined
              || candidateResolutionAuthorityOpened
            )
            && sessionStore !== undefined
            && turnWorkflowReceiptRecordId !== undefined
          ) {
            if (signal.aborted || !ownsTurn()) return;
            // A candidate-resolution receipt is the authority for a high-risk terminal answer, and
            // removing a pending receipt is the authority for a high-risk handoff. Make either
            // transition durable before exposing it or marking the turn complete.
            await persistWorkflowReceipt(
              sessionStore,
              turnWorkflowReceiptRecordId,
              workflowReceipt,
              { failClosed: true, isCurrent: ownsTurn },
            );
            if (signal.aborted || !ownsTurn()) return;
            workflowReceiptPersistedBeforePresentation = true;
          }
          const terminalCandidateMemoryAuthority = workflowReceipt?.execution.candidateResolution;
          appendHistory(...refusedAnswers.takeRows());
          const capStopped = toolCallCapReached(), circled = !capStopped && !signal.aborted && noProgress.stopped();
          if (capStopped || circled) {
            const capReceipt = circled ? noProgressReceipt(noProgress.inARow()) : toolCallCapStopReceipt(maxToolCallsPerTurn!);
            // Keep the original task resumable after a normal settle. `/continue` consumes this
            // input and starts a new submitted turn, which creates a fresh non-strict budget.
            lastInterruptedInput = activeTurnInput;
            appendHistory({
              role: "system",
              content: circled ? `[the previous turn stopped because its last ${noProgress.inARow()} steps ${noProgress.foundNothing() ? "found nothing" : "repeated earlier ones and brought nothing new"}; /continue goes on, in another way]` : "[the previous turn reached its tool-call limit; /continue resumes the task with a fresh tool budget]",
            }); if (finalText.length === 0) { const row = endedTurnRow(TURN_AT_LIMIT, stepsOfTurn()); if (row !== undefined) appendHistory(row); } interruptedRows = lastTurnRows(history);
            h.onMessage({
              id: circled ? `no-progress-${turn}-${createIdentifierSuffix()}` : `tool-call-cap-${turn}-${createIdentifierSuffix()}`,
              role: "system",
              text: capReceipt,
            });
          }
          if (finalText.length > 0) {
            if (permissionModeFn() === "plan") {
              const planFile = await saveChatPlanProposal(finalText, routeText, currentSessionId(), options.workspaceRoot);
              if (planFile !== undefined) ensureChatPlanContext(history, currentSessionId(), options.workspaceRoot);
            }
            // The truncation notice is presentation only: subsequent turns and /copy must retain
            // the model's answer, while the workflow receipt retains the structured outcome.
            if (capStopped || circled) { appendHistory(withTurnSteps({ role: "assistant", content: finalText }, stepsOfTurn())); interruptedRows = lastTurnRows(history); }
            else { dropAnsweredTurnWork(history, text, onlyReads); appendHistory(answerRow(finalText, stepRows(stepsOfTurn()), onlyReads)); }
            turnAnswerCommitted = true;
            lastAssistantMessage = finalText;
            // Replace the live stream buffer with the accepted runtime output. `onMessage` clears any
            // unresolved pre-tool stream in the reducer, and the following `onStreamEnd` therefore
            // cannot accidentally promote narration or a draft response into the final answer.
            const ownStop = ownStopWords(perTurnTraceSink(liveRuntimeTrace, turnTraceStart, { anchor: turnTraceAnchor, ...(out?.traceId !== undefined ? { traceId: out.traceId } : {}) }).events, out?.traceId);
            h.onMessage({ id: `a-final-${turn}-${createIdentifierSuffix()}`, role: "assistant", text: withOutputTruncationNotice(finalText, out || undefined), ...(ownStop !== undefined ? { ownStop } : {}), ...(saysStillOpen(out || undefined) ? { stillOpen: true as const } : {}), ...settledReasoning() });
            if (out !== undefined) {
              const completionFileReceipt = chatCompletionFileCheck(
                out,
                options.workspaceRoot,
                writtenFilesFromToolResults(out.toolResults, options.workspaceRoot, turnStartedAtMs),
              );
              if (completionFileReceipt?.notice !== undefined) {
                for (const line of completionFileReceipt.notice.split("\n")) {
                  h.onMessage({ id: `completion-file-check-${turn}-${createIdentifierSuffix()}`, role: "system", text: line });
                }
              }
            }
            showEvidence(finalText, [...(out?.toolResults ?? []), ...memberToolResults]);
            // M10K-012 — once the final answer lands in scrollback, switch away from "thinking" so
            // post-turn verify/trajectdb/memory hooks do not flash `⠋ thinking 0s · esc to interrupt`.
            h.onStatus({ statusLabel: "finalizing" });
            // TUI-RR F14 — an answer the interactive verifier could not confirm is DELIVERED with one
            // caveat line (its `refuted` receipt, or an `abstained` one whose skeptic call failed), never
            // replaced by "Message failed" after the work already happened. Operator-facing only:
            // history keeps the answer as the model wrote it.
            // Reconcile any verification caveat with the fast-verify gate below so the user sees one
            // coherent final verdict rather than a contradictory warning alongside a PASS line.
          } else if (out?.handoff !== undefined) {
            // A handoff is an accepted terminal outcome without an assistant answer. Surface it as
            // control state so any unresolved narration is cleared rather than finalized. The
            // provider's free-form reason is retained in structured runtime state but is not trusted
            // as terminal UI copy (it may itself contain answer markers or untrusted prose).
            const handoffAgent = safeHandoffAgentId(out.handoff.toAgentId);
            h.onMessage({
              id: `handoff-${turn}-${createIdentifierSuffix()}`,
              role: "system",
              text: `Handed off to ${handoffAgent}.`,
              liveStream: "discard",
            });
          }
          if (
            candidateResolutionAuthorityOpened
            && agent !== undefined
            && memoryStore !== undefined
            && liveRuntimeTrace !== undefined
            && out !== undefined
            && (
              out.handoff !== undefined
              || terminalCandidateMemoryAuthority?.status === "supported"
              || terminalCandidateMemoryAuthority?.status === "unresolved"
            )
          ) {
            // Provider and member passes behind this boundary disabled automatic conversation
            // writes so provisional candidates and control receipts could not become memory. The
            // accepted answer or handoff is committed to the presentation surface first: even an
            // asynchronous store can therefore never expose a model candidate that this turn did
            // not present. Then promote the original user turn and marker-free presentation once.
            let acceptedMemories: MemoryRecord[];
            try {
              acceptedMemories = await persistAcceptedConversationMemory({
                memory: memoryStore,
                trace: liveRuntimeTrace,
                agent: agent.spec,
                sessionId: currentSessionId(),
                ...(userId !== undefined ? { ownerId: userId } : {}),
                userText: routeText,
                ...(finalText.length > 0 ? { assistantText: finalText } : {}),
                runId: out.id,
                traceId: out.traceId,
                isCurrent: () => !signal.aborted && ownsTurn(),
              });
            } catch (error) {
              // A held credential or refused memory-gate write is never promoted to memory; the answer
              // was already delivered, so the turn stays successful and only the automatic write is skipped.
              if (!isSkippableAcceptedMemoryWriteError(error)) throw error;
              acceptedMemories = [];
            }
            if (signal.aborted || !ownsTurn()) {
              for (const record of [...acceptedMemories].reverse()) {
                await retractAutomaticConversationMemoryRecord({
                  memory: memoryStore,
                  trace: liveRuntimeTrace,
                  traceId: out.traceId,
                  runId: out.id,
                  record,
                  reason: "acceptance ownership changed before promoted memory was accounted",
                });
              }
              return;
            }
            out = withHostMemoryWrites(out, acceptedMemories);
          }
          // "Remember that ..." is an order to Omega: what the model did not save in this turn is saved here, so it holds with every model.
          const told = operatorTurn && options.headless !== true && memoryStore !== undefined && liveSelfAwarenessLearningFn() && !signal.aborted && ownsTurn() && isAllTyped(wordsOfChats.typedNow()) && !decidedByModel(out?.toolResults ?? []) ? toldToRemember(routeText) : undefined;
          if (told !== undefined) {
            const inPlanMode = permissionModeFn() === "plan";
            const held = inPlanMode ? undefined : await heldChatFact({ memory: memoryStore!, workspaceId }, userId, told);
            const line = inPlanMode ? PLAN_MODE_KEEPS_NOTHING
              : held !== undefined ? rememberedLine({ ok: true, content: told }, { wasSaved: true })
              : savedLine(await controller.rememberUserFact!(told), { isFirst: !saidWhereFactsStand });
            if (!inPlanMode) saidWhereFactsStand = true;
            h.onMessage({ id: `told-${turn}-${createIdentifierSuffix()}`, role: "system", text: line });
          }
          // What of this turn was not saved, in plain words and never a value: the automatic writes, the accepted ones above,
          // and the facts the chat's `remember` tool stored, which its results report.
          if (out !== undefined) out = withMaskedMemoryWrites(out, []);
          // What Omega saves by itself is no news in the chat: it stands in the list of steps (run-rows.ts). A fact that was asked for is.
          const factLeftOut = leftOutOfFacts(out?.toolResults ?? []);
          const leftOut = leftOutOfTurn(out?.memoriesMasked);
          if (factLeftOut !== undefined) h.onMessage({ id: `memory-masked-${turn}-${createIdentifierSuffix()}`, role: "system", text: factLeftOut });
          else if (leftOut !== undefined) h.onMessage({ id: `memory-left-out-${turn}-${createIdentifierSuffix()}`, role: "system", text: leftOut });
          const rememberSecretsNotice = savedInTurn(out?.toolResults ?? []);
          if (rememberSecretsNotice !== undefined) h.onMessage({ id: `memory-secrets-${turn}-${createIdentifierSuffix()}`, role: "system", text: rememberSecretsNotice }); const helperNotice = takeHelperNotice(); if (helperNotice !== undefined) h.onMessage({ id: `helper-${turn}-${createIdentifierSuffix()}`, role: "system", text: helperNotice });
          const searchedSessions = sessionSearchRecall(out?.toolResults ?? []);
          // The recall line is emitted after verification below so a playbook can report whether it helped or failed.
          // A remember fact that held masked spans still gets its own notice above.
          turn += 1;
          const turnShellWrites = extractShellWrittenFilesFromToolResults(out?.toolResults, options.workspaceRoot);
          if (turnShellWrites.length > 0) {
            shellWriteTurns.push({ turn, paths: turnShellWrites, reply: editReply, depth: structuredEditUndoStack.length });
          }
          turnCompleted = true;
          // OMEGA-QA-046 — `/why` needs the turn's RunOutput AND that turn's trace window. The TUI
          // read both and reset both but never assigned either, so `/why` said "run a turn first"
          // after every turn the operator had just watched finish. Additive: nothing else changes.
          lastRunOutput = out !== undefined && out !== null ? (out as RunOutput) : lastRunOutput;
          lastTraceSink = perTurnTraceSink(liveRuntimeTrace, turnTraceStart, {
            anchor: turnTraceAnchor,
            ...(lastRunOutput?.traceId !== undefined ? { traceId: lastRunOutput.traceId } : {})
          });
          publishTurnRequests();
          if (!signal.aborted && ownsTurn()) {
            for (const [index, text] of formatContextRecoveryNotices(lastTraceSink.events).entries()) {
              h.onMessage({
                id: `context-recovery-${turn}-${index}-${createIdentifierSuffix()}`,
                role: "system",
                text
              });
            }
          }
          if (workflowReceipt !== undefined) {
            lastWorkflowReceipt = workflowReceipt;
            if (
              !workflowReceiptPersistedBeforePresentation
              && sessionStore !== undefined
              && turnWorkflowReceiptRecordId !== undefined
            ) {
              if (signal.aborted || !ownsTurn()) return;
              await persistWorkflowReceipt(
                sessionStore,
                turnWorkflowReceiptRecordId,
                workflowReceipt,
                { isCurrent: ownsTurn },
              );
              if (signal.aborted || !ownsTurn()) return;
            }
            h.onStatus({
              workflowReceipt,
            });
            // The runtime may omit or delay `onToolResult` even though its settled RunOutput carries
            // the result. Re-ingest every settled result with the same dispatch identity used by the
            // callback path; member-lane results use that identity too. The receipt helper then makes
            // callback-first, settle-first, and callback-absent delivery exactly-once.
            await recoverTaskTreeReceipts(
              [...(out?.toolResults ?? []), ...memberToolResults],
              taskTreeReceiptTurn,
              "turn-settle",
              taskTreeReceiptOrigin,
            );
          }
          // B4: emit REAL token usage, the sum of the turn's own calls. No fabrication: with none reported, nothing moves.
          const settledCalls = settleTurnCalls();
          if (settledCalls !== undefined) {
            const { usage } = settledCalls;
            // A recovered continuation's RunOutput covers only its own pass, and a verified one leaves out the check. Give
            // every later reader the whole turn.
            if (out !== undefined) out = { ...out, usage };
            contextLedger.reconcile(
              (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
              turnCalls.calls.length || (out?.toolResults.length ?? turnToolTraceResults.length) + 1
            );
          }
          // GATE-CMP-008 — feed the settled turn to the spend sentinel so a launch budget engages on
          // THIS surface, and TELL the user the turn their cap was crossed. Posted every turn the
          // session is over budget (line mode renders the same card per turn) — a cap that announces
          // itself once and then goes quiet while the spend keeps climbing is not a cap.
          if (out !== undefined && out !== null) {
            const settledRun = out as RunOutput;
            const sentinelBudgetCard = observeSentinelTurnFn({
              turn,
              usage: settledCalls?.usage,
              ...(settledCalls !== undefined ? { cost: settledCalls.cost } : {}),
              // RunOutput carries settled results, not the stream's call records: derive the
              // signature from the results (the same helper's documented fallback).
              actionSignature: turnActionSignature([], settledRun.toolResults),
              progressed: turnMadeProgress(settledRun, finalText),
            });
            if (sentinelBudgetCard !== undefined && !signal.aborted && ownsTurn()) {
              h.onMessage({
                id: `sentinel-budget-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: sentinelBudgetCard,
              });
            }
            const turnFilesChanged = extractChangedFilesFromToolResults(settledRun.toolResults, options.workspaceRoot);
            const turnToolsUsed = [...new Set(settledRun.toolResults.map((r) => r.name))];
            const verifyReceipt = liveVerifyTree !== undefined && liveVerifyTree.getMode() !== "off"
              ? await liveVerifyTree.evaluateTurn({
                  workspaceRoot: options.workspaceRoot,
                  goal: routeText,
                  assistantText: finalText,
                  filesChanged: turnFilesChanged,
                  toolResults: settledRun.toolResults,
                  baselines: turnBaselines
                }).catch(() => undefined)
              : undefined;
            turnVerifyVerdict = verifyReceipt?.verdict;
            // One final verdict: the independent check's caveat (refuted / abstained) leads and is never contradicted
            // by a fast-verify PASS line; a fast WARN/FAIL agrees with it and follows as detail (/verbose-only unless it failed).
            const failedTest = implementationProgressGuard.failedTest();
            const checkLines = benchmarkChat
              ? [formatVerificationCaveat(settledRun) ?? []].flat()
              : [turnCheckCaveat(settledRun, turnRepairsCode, asksForALook(routeText) ? "asked" : goalLoop.isActive() ? "goal" : undefined) ?? [], failedTest === undefined ? [] : failedTestLine(failedTest)].flat();
            if (!signal.aborted && ownsTurn()) {
              for (const text of unseenPages) h.onMessage({ id: `page-unseen-${turn}-${createIdentifierSuffix()}`, role: "system", text });
              unseenPages.clear();
              for (const line of reconcileTurnVerdict(checkLines.length > 0 ? checkLines.join("\n") : undefined, failedTest !== undefined && onlyATestFailed(verifyReceipt) ? undefined : verifyReceipt)) {
                h.onMessage({
                  id: `${line.kind === "caveat" ? "verify-caveat" : "verify-tree"}-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  ...(line.kind === "verify" && verifyReceipt !== undefined ? verifyTreeReceiptMessage(verifyReceipt, options.io.env ?? process.env) : { text: line.text })
                });
              }
              const keptFiles = keptLine(settledRun.id); if (keptFiles !== undefined) h.onMessage({ id: `kept-files-${turn}-${createIdentifierSuffix()}`, role: "system", text: keptFiles });
              if (stoppedInACircle(settledRun.id)) h.onMessage({ id: `verify-caveat-${turn}-circle-${createIdentifierSuffix()}`, role: "system", text: `${STOPPED_IN_A_CIRCLE} ${GO_ON}` });
            }
            // M10K-009 — record the actual active model (never the generic provider id "gateway") and
            // compute real turn USD cost consistent with /cost (marking unpriced when gateway omits cost).
            const recordedModel = model || activeProviderId;
            const trajTurnCost = settledCalls?.cost;
            const recordedTraj = liveTrajectDb !== undefined
              ? await liveTrajectDb.recordTurn({
                  workspace: options.workspaceRoot,
                  goal: routeText,
                  model: recordedModel,
                  toolsUsed: turnToolsUsed,
                  filesChanged: turnFilesChanged,
                  verifyVerdict: verifyReceipt?.verdict ?? "unverified",
                  status: "completed",
                  lessons: verifyReceipt !== undefined && verifyReceipt.findings.length > 0
                    ? verifyReceipt.findings.slice(0, 3).map((f) => `${f.code}: ${f.message}`)
                    : [],
                  tokens: {
                    input: settledRun.usage?.inputTokens ?? 0,
                    output: settledRun.usage?.outputTokens ?? 0
                  },
                  ...(trajTurnCost?.usd !== undefined ? { costUsd: trajTurnCost.usd, costPriced: true } : { costPriced: false }),
                  durationMs: Math.max(0, Date.now() - turnStartedAtMs),
                  sessionId: currentSessionId()
                }).catch(() => undefined)
              : undefined;
            if (liveLivingMemory !== undefined) {
              const episodeResult = await liveLivingMemory.captureTaskEpisode({
                goal: routeText,
                status: "completed",
                verifyVerdict: verifyReceipt?.verdict ?? "unverified",
                toolsUsed: turnToolsUsed,
                filesChanged: turnFilesChanged,
                lessons: verifyReceipt !== undefined && verifyReceipt.findings.length > 0
                  ? verifyReceipt.findings.slice(0, 2).map((f) => f.message)
                  : [],
                ...(turnRecalledPlaybooks.length > 0
                  ? { recalledPlaybookIds: turnRecalledPlaybooks.map(({ recordId }) => recordId) }
                  : {}),
                ...(recordedTraj !== undefined ? { trajectoryId: recordedTraj.id } : {}),
                sessionId: currentSessionId(),
                runId: settledRun.id
              }).catch((): CaptureTaskEpisodeResult => ({ captured: false }));
              if (episodeResult.dreamNotice !== undefined && !signal.aborted && ownsTurn()) {
                h.onMessage({
                  id: `dream-ready-${turn}-${createIdentifierSuffix()}`,
                  role: "system",
                  text: episodeResult.dreamNotice
                });
              }
            }
            // Facts alone never add this line: they are recalled on every turn, and the chip above already names a changed set.
            if ((searchedSessions !== undefined || turnRecalledPlaybooks.length > 0) && !signal.aborted && ownsTurn()) {
              const outcome = verifyReceipt?.verdict === "pass"
                ? "helped" as const
                : verifyReceipt?.verdict === "fail"
                  ? "failed" as const
                  : undefined;
              h.onMessage({
                id: `mem-search-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: formatTuiRecallSourcesLine(
                  turnRecalledFactCount,
                  searchedSessions,
                  turnRecalledPlaybooks.map((playbook) => ({
                    ...playbook,
                    ...(outcome !== undefined ? { outcome } : {})
                  }))
                )
              });
            }
          }
          finalizeReleaseRuntimeWitness?.();
        } catch (err) {
          turnError = err; // W1-04 — the settle hook below notifies "turn failed" instead of "done"
          lastProviderUsageStatus = providerUsageStatusFromError(err);
          // The request that replaced a cut answer failed too: the longer of the two parts goes back on screen and is kept.
          if (!turnAnswerCommitted && !candidateResolutionStreamBoundaryActive && !signal.aborted && ownsTurn())
            turnAcc = putBackCutAnswer(turnAcc, uiSettledLen, withdrawnCutAnswer, h);
          const disposition = turnFailureDisposition({
            error: err,
            streamedText: turnAcc,
            answerCommitted: turnAnswerCommitted,
            streamHidden: candidateResolutionStreamBoundaryActive,
          });
          failedTurnDispositionResult = disposition; failedTurnSteps = turnToolTraceResults.length > 0 ? stepsOfTurn() : undefined;
          failedTurnRecordPromise = createFailedTurnRecord({
            assistantContent: disposition.salvagedReply,
            error: err, model,
            toolCalls: turnToolTraceMessages.flatMap((message) => message.toolCalls ?? []).map((call) => toToolCallRecord(call)),
            toolResults: [...turnToolTraceResults],
          }).catch(() => undefined);
          emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(err));
          if (!signal.aborted) {
            const tuiTel = getTelemetryClient({ env: options.io.env ?? process.env, workspaceRoot: options.workspaceRoot, isTty: true });
            const errHttpStatus = telemetryHttpStatus(err);
            tuiTel.capture("tui_provider_error", {
              ...(activeProvider ? { provider: activeProvider } : {}),
              ...(model ? { model } : {}),
              error_class: classifyTelemetryErrorClass(err),
              ...(errHttpStatus !== undefined ? { http_status: errHttpStatus } : {}),
              surface: "tui"
            });
          }
          // A turn that failed or was stopped is billed for the calls it made: settle those, unless the turn settled first.
          const failedCalls = settleTurnCalls();
          if (failedCalls !== undefined) {
            // Route this settlement through the same sentinel exactly once, as the success path does.
            observeSentinelTurnFn({
              turn,
              usage: failedCalls.usage,
              cost: failedCalls.cost,
              actionSignature: turnActionSignature([], out?.toolResults ?? []),
              progressed: out !== undefined ? turnMadeProgress(out, turnAcc) : turnAcc.trim().length > 0,
            });
          }
          const failedUsage = turnCalls.usage();
          if (liveTrajectDb !== undefined && !signal.aborted) {
            const failedModel = model || activeProviderId;
            const failedCost = failedUsage !== undefined ? priceModelCalls(turnCalls.calls) : undefined;
            void liveTrajectDb.recordTurn({
              workspace: options.workspaceRoot,
              goal: routeText,
              model: failedModel,
              toolsUsed: [...new Set(turnToolTraceResults.map((r) => r.name))],
              filesChanged: [],
              verifyVerdict: "skipped",
              status: "failed",
              lessons: [safeTuiLifecycleErrorDetail(err).slice(0, 200)],
              ...(failedUsage !== undefined ? {
                tokens: {
                  input: failedUsage.inputTokens ?? 0,
                  output: failedUsage.outputTokens ?? 0
                }
              } : {}),
              ...(failedCost?.usd !== undefined ? { costUsd: failedCost.usd, costPriced: true } : { costPriced: false }),
              durationMs: Math.max(0, Date.now() - turnStartedAtMs),
              sessionId: currentSessionId()
            }).catch(() => undefined);
          }
          if (!signal.aborted && ownsTurn()) {
            settleOutstandingForegroundToolCalls(
              "Tool did not produce a result because the provider turn failed.",
            );
          }
          // FIX.4 — a raw 401 from a subscription-OAuth login is confusing; decorate auth failures with the
          // concrete next step (switch this provider to an API key via /login).
          // A deliberate Esc/Ctrl-C abort is NOT an error to report: the W1-10 salvage receipt already
          // covers it (finding 13), and a stale turn must not post into a successor's transcript (finding 3).
          const askedNow = askedModel(liveInnerProvider, { model, provider: activeProvider }, options.io.env ?? process.env), asked = lastAsked ?? askedNow;
          const hostText = controllerHeldAdmissionRefusal()?.message ?? hostOriginatedTurnFailureCard(err);
          // Not when the refusal is that of a provider the chat only went to by itself and has left again.
          const sent = hostText !== undefined || !canAskAccess() || asked.provider !== askedNow.provider ? undefined : providerCredential(liveInnerProvider), ended = endedAccess(err, sent, asked);
          // The person signed in again meanwhile, in another window say. For one message the chat changes over once.
          const refusedDefault = hostText === undefined && ended === undefined && asked.provider === askedNow.provider && ownsTurn() ? await refusedDefaultOf(err, asked) : undefined, question = ended ?? refusedDefault;
          const hasNewer = ended !== undefined && newerTakenFor !== text && (await sent?.hasNewer?.().catch(() => false)) === true;
          if (!signal.aborted && ownsTurn()) {
            // A provider/transport failure `fold`s: the partial reply the operator already watched
            // settles ABOVE the error card, and — findings 21/30, as interrupt() does — the same text
            // joins model history with a cut-off marker, so UI and model context agree (the finally
            // below persists `history`). A draft the HOST refused is `discard`ed: it never settles as
            // an answer anywhere. See turn-failure-disposition.ts.
            appendHistory(...refusedAnswers.takeRows());
            if (disposition.salvagedReply.length > 0) {
              appendHistory({ role: "assistant", content: disposition.salvagedReply }, { role: "system", content: TURN_FAILED_CUT_OFF_MARKER });
              lastAssistantMessage = disposition.salvagedReply;
            } else if (disposition.liveStream === "discard") {
              turnAcc = "";
              candidateResolutionStreamTail = "";
              candidateResolutionStreamHidden = false;
            }
            const isUntouched = operatorTurn && turnToolCalls === 0 && turnToolTraceResults.length === 0 && turnAcc.trim().length === 0;
            // Nobody answered, and nobody has taken over: another provider could, and who that is the person says.
            const stays = hostText !== undefined || question !== undefined || asked.provider !== askedNow.provider || (canAskAccess() && !operatorTurn) ? undefined : staysHere();
            const noAnswer = stays === undefined ? undefined : noAnswerFrom(vendorTroubleOf(err, vendorSaid), vendorInUse(), stays.server);
            const down = noAnswer !== undefined && accessChoices(noAnswer, sent, modelOptions(), options.io.env ?? process.env).some(({ kind }) => kind === "go-on") ? noAnswer : undefined;
            const refused = (question ?? down) !== undefined && isUntouched ? text : undefined; const givesBack = /* without a question the message goes back into the box; of a command, the command */ refused === undefined && isUntouched && h.onTextReturned !== undefined && options.headless !== true ? typedForTurn : undefined;
            const kept = refused !== undefined ? keptWords(1 + ownWaiting().length).trim() : "The chat is kept.";
            const details = withNext(hostText ?? formatTuiTurnFailure(err, { elapsedMs: Date.now() - turnStartedAtMs, retries: stallRetries }, disposition.salvagedReply.length > 0, asked), nextWithFewerSteps(history, turnToolTraceResults.length > 0, err instanceof Error ? err.message : String(err), "type /continue"));
            const wayOn = ended === undefined || hasNewer || sent === undefined || paidRouteAsked ? undefined : onlyWayOn(ended, sent, accessChoices(ended, sent, modelOptions(), asked.env), asked.env);
            const plain = down !== undefined ? (canAskAccess() && !isLocalServerVendor(down.vendor) ? `${down.sentence} ${kept}` : undefined) // of a local server the details say how to start it
              : question === undefined ? renewalUnanswered(err, sent)
              : hasNewer ? newerAccessText(sent!, refused !== undefined)
              : wayOn !== undefined ? `${question.sentence} ${wayOn}${backWords((refused === undefined ? 0 : 1) + ownWaiting().length)}`
              : `${question.sentence} ${kept}`;
            // Where nobody can answer the failure keeps its headline: `omega gateway` shows a chat only that.
            const failureCardText = `${plain ?? (down === undefined ? details : `${details}\n${down.sentence} No other provider was asked.`)}${givesBack === undefined ? "" : `\n${backWords(1).trim()}`}`;
            if (down !== undefined) {
              if (canAskAccess()) askAccess(down, refused);
            } else if (hasNewer) {
              sentWithNewer = newerTakenFor = refused;
            } else if (question !== undefined) {
              noteAccessEnded(sent, ended?.mark);
              if (wayOn !== undefined) { accessQuestion = { refused, forNow: false }; controller.dismissAccessQuestion?.(); } // nothing to choose: the messages go back
              else if (!paidRouteAsked) askAccess(question, refused);
              else if (refused !== undefined) h.onTextReturned?.(refused); // the "no" to the paid route was "not now"
            }
            const liveStream = disposition.liveStream;
            if (plain !== undefined) h.onMessage({ id: `access-details-${createIdentifierSuffix()}`, role: "system", text: details, liveStream, verboseOnly: true });
            h.onMessage({ id: `sys-${history.length}`, role: "system", text: failureCardText, liveStream, ...(plain !== undefined ? { failed: (question ?? down)?.short ?? NOT_RENEWED } : {}) }); if (givesBack !== undefined) h.onTextReturned?.(givesBack);
            if (givesBack !== undefined && asked.provider === askedNow.provider && details.startsWith(CLASSIFIED_TURN_FAILURE_HEADLINES.model)) h.onModelRefused?.({ vendor: activeProvider, model: asked.model });
            // Reserve this turn's position before the async redaction finishes. The same object is
            // later upgraded to the bounded failure card, so a successor cannot checkpoint a
            // transcript that silently drops the failure while its evidence is still being built.
            failedTurnHistoryMessage = { role: "assistant", content: failureCardText };
            if (failedTurnSteps !== undefined) failedTurnHistoryMessage = withTurnSteps(failedTurnHistoryMessage, failedTurnSteps);
            appendHistory(failedTurnHistoryMessage);
          }
        } finally {
          // Calls of a turn that ended before it could settle them (superseded, interrupted, or answered by a society).
          if (!turnUsageRecorded) {
            turnUsageRecorded = true;
            addUnsettledTurn(sessionSpendFn(), turnCalls, turnUsage.source);
            if (turnCalls.calls.length > 0) publishTurnRequests();
          }
          // Turn ownership (finding 3): a stale finally — the turn was interrupted, or a successor
          // claimed the shared state — must NOT finalize the successor's stream, flip the HUD to
          // ready, or emit the settle frame that drains the queue. The catch above swallowed any
          // error, so standing down here discards nothing. What it cost is saved: the save at the stop came before the sum.
          if (!ownsTurn()) { checkpointUsageFn(); return; }
          if (autoModelSelection !== undefined && !signal.aborted && rulesRefusedErrorIn(turnError) === undefined) { // not sent: no answer to judge
            const outcome = classifyAutoModelOutcome({
              ...(turnVerifyVerdict !== undefined ? { verifyVerdict: turnVerifyVerdict } : {}),
              toolResults: turnToolTraceResults,
              turnFailed: turnError !== undefined,
            });
            const { vendor: autoVendor, model: autoModel, before } = autoModelSelection;
            if (turnError !== undefined && model === autoModel && namesModelRefusal(turnError instanceof Error ? turnError.message : String(turnError)))
              autoModelRefusals.add(autoVendor, autoModel);
            const wentOnWith = before !== undefined && autoModelRefusals.all().has(`${autoVendor}:${autoModel}`) ? before : autoModel;
            autoModelOutcomes.record({ selection: { ...autoModelSelection, model: wentOnWith }, outcome });
            if (outcome !== "success") {
              h.onMessage({
                id: `auto-model-feedback-${turn}-${createIdentifierSuffix()}`,
                role: "system",
                text: autoModelCanEscalate(autoModelSelection.tier)
                  ? `auto model: ${outcome} — the next turn will try a stronger route when one is configured.`
                  : `auto model: ${outcome} — already on the strongest route; the next turn stays on it.`,
              });
            }
          }
          // ── SETTLE LANE · the settle frame is unconditional ─────────────────────────────────────
          //
          // This block used to AWAIT the background-merge receipt write, the transcript checkpoint,
          // governed RSI and the 70/90% auto-compaction stage BEFORE the busy:false frame, with
          // `modelTurnActive` already false. So Esc/Ctrl-C hit interrupt()'s early return while the
          // composer still said "Esc to interrupt", and a rejection from the receipt write or the
          // fold (a provider 429 mid-summary) escaped this `finally` before the frame: busy stayed
          // true forever, the queue never drained, and only /exit got out.
          //
          // Now everything between here and the frame is synchronous and wrapped in a try whose
          // `finally` emits the frame no matter what. The slow or fallible work is captured as
          // post-turn steps (./post-turn-settle.ts) that run AFTER the frame, each caught, in
          // order.
          //
          // The frame ends the busy period only when nothing else still holds it. A command the
          // user ran mid-turn (`/compact`, `/plan`) may still be running, and the 90% auto-fold
          // claims the period in this same block: the frame then shows THAT owner's label, and
          // whichever owner finishes last emits the one `settledTurn` frame that drains the queue
          // (emitOwnerFinished). The turn itself is settled either way (`turn.settled`).
          let strictTaskFinalityProven = true;
          let contextFields: Partial<TuiStatus> = {};
          let compactionAction: AutoCompactionAction | undefined;
          let foldTicket: PostTurnFoldTicket | undefined;
          let turnFrameEndedPeriod = false;
          const postTurnSteps: PostTurnStep[] = [];
          try {
            restoreTaskPermissionMode();
            if (outstandingForegroundToolCalls.size > 0) {
              settleOutstandingForegroundToolCalls(
                signal.aborted
                  ? "Tool was interrupted before it produced a result."
                  : "Tool did not produce a result before the turn ended.",
              );
            }
            emitLifecycle("turn.settling");
            // X-6 (b) — close this turn in the model-readable run ledger with what ACTUALLY happened:
            // aborted → interrupted, thrown → failed (carrying the redacted cause), otherwise settled.
            outcomes[signal.aborted ? "interrupted" : turnError !== undefined ? "failed" : "completed"] += 1;
            runActivityLedger.settleTurn({
              state: signal.aborted ? "interrupted" : turnError !== undefined ? "failed" : "settled",
              ...(turnError !== undefined ? { error: safeTuiLifecycleErrorDetail(turnError) } : {}),
              ...(turnAgentCount > 0 ? { agents: turnAgentCount } : {}),
            });
            queueUndeliveredSteers(epoch, "settled");
            modelTurnActive = false; void unfinishedTurn.end(); keepWhatWaited();
            activeAutomaticTurnEffort = undefined;
            // Child lanes already captured this ledger object; clear only the controller pointer so
            // work after settlement cannot borrow from a completed outer turn.
            if (!strictTaskToolCap) activeTurnToolCallBudget = undefined;
            activeMemberToolResults = previousMemberToolResults;
            activeCandidateResolutionToolCalls = previousCandidateResolutionToolCalls;
            const completedBackgroundMerge = turnBackgroundMerge ?? pendingBackgroundMerge;
            pendingBackgroundMerge = undefined;
            // Post-turn inputs are captured NOW (the next turn may start the moment the frame lands
            // and would otherwise move `turn`, the edit stack, history, or the trace under them).
            if (turnCompleted && completedBackgroundMerge !== undefined) {
              const mergeRuntime = backgroundRuntime;
              const mergeTurn = turn;
              const mergeDeltas = mergedEdits(structuredEditUndoStack, completedBackgroundMerge.editStackStart);
              postTurnSteps.push({
                name: "the background-merge receipt",
                run: async () => {
                  const receiptArtifact = await recordChatBackgroundMergeReceipt({
                    runtime: mergeRuntime,
                    merge: completedBackgroundMerge,
                    turn: mergeTurn,
                    deltas: mergeDeltas
                  });
                  const notice = formatChatBackgroundMergeReceiptNotice(receiptArtifact);
                  if (notice !== undefined && !stopped) {
                    h.onMessage({ id: `merge-${createIdentifierSuffix()}`, role: "system", text: notice });
                  }
                },
              });
            }
            // Phase H: checkpoint the transcript so the session is resumable (society + normal turns
            // alike). The user message is already in `history`, so even an aborted/failed turn
            // persists the question. Ordinary IO stays best-effort; a late admission refusal must reach the post-turn reporter.
            if (turnTranscriptCheckpointAllowed && sessionStore !== undefined && sessionRecordId !== undefined) {
              const checkpointStore = sessionStore;
              // The record THIS turn ran in, resolved now: the write lands after the frame, and a
              // `/resume` or `/fork` made meanwhile must not receive this conversation.
              const checkpointRecordId = resolveLiveChatSessionRecordId(sessionStore, sessionRecordId);
              const checkpointHistory = [...history];
              const checkpointUsage = currentUsageAccountingFn();
              const checkpointFailedTurnRecord = failedTurnRecordPromise;
              const checkpointFailedTurnMessage = failedTurnHistoryMessage, checkpointFailedTurnSteps = failedTurnSteps;
              postTurnSteps.push({
                name: "the transcript checkpoint",
                run: async () => {
                  if (checkpointFailedTurnRecord !== undefined) {
                    const failedTurn = await checkpointFailedTurnRecord;
                    if (failedTurn !== undefined && checkpointFailedTurnMessage !== undefined) {
                      // A folded transport failure already has its partial reply and cut-off marker
                      // in history. Keep the partial text in the card metadata for evidence, but do
                      // not print it a second time in the assistant row.
                      Object.assign(checkpointFailedTurnMessage, failedTurnMessage(failedTurn, {
                        includePartialText: failedTurnDispositionResult?.salvagedReply.length === 0, steps: checkpointFailedTurnSteps,
                      }));
                      historyCharCount.replace(history);
                    }
                  }
                  await saveTranscript(checkpointStore, checkpointRecordId, checkpointHistory, checkpointUsage);
                  assertControllerHeldAdmission();
                },
              });
            }
            if (
              turnCompleted &&
              turnError === undefined &&
              liveRsiEnabled &&
              liveMemberBaseAgentSpec !== undefined &&
              sessionStore !== undefined &&
              sessionRecordId !== undefined
            ) {
              const rsiAgent = agent!;
              const project = getLiveProjectInstructionText();
              const clean = refreshInstructionSpec(liveMemberBaseAgentSpec, project, undefined, renderLiveProjectPrompt);
              const rsiInput = {
                agent: { ...rsiAgent, spec: clean },
                memberBaseAgentSpec: clean,
                traceEvents: lastTraceSink?.events ?? (liveRuntimeTrace?.events.slice(turnTraceStart) ?? []),
                store: sessionStore,
                recordId: resolveLiveChatSessionRecordId(sessionStore, sessionRecordId), availableTools: (liveLearnedSkills?.tools.length ?? 0) === 0 ? rsiAgent.tools.filter((tool) => tool.name !== LOAD_SKILL_TOOL_NAME) : rsiAgent.tools
              };
              const rsiTurn = turn;
              postTurnSteps.push({
                name: "self-improvement",
                run: async () => {
                  try {
                    const rsi = await applyGovernedChatRsiTurn(rsiInput);
                    let summary = rsi.summary;
                    if (rsi.applied) {
                      // Adopt only onto the agent this turn ran with, and only between turns: a
                      // model switch or a new turn since the settle must not be overwritten by it.
                      if (agent === rsiAgent && !modelTurnActive) {
                        const spec = refreshInstructionSpec(rsi.memberBaseAgentSpec, undefined, project, renderLiveProjectPrompt);
                        const improved = { ...rsi.improvedAgent, spec };
                        agent = adoptLiveAgent(improved);
                        registerLiveAgent?.(improved);
                      } else {
                        summary = `${summary}\n(not swapped in live — the agent changed while it was computed; it is saved to this session and applies on resume)`;
                      }
                    }
                    if (!stopped) { h.onMessage({ id: `rsi-${rsiTurn}-${createIdentifierSuffix()}`, role: "system", text: summary }); }
                  } catch {
                    if (!stopped) {
                      h.onMessage({ id: `rsi-error-${rsiTurn}-${createIdentifierSuffix()}`, role: "system", text: "[RSI] improved: none (self-improvement failed)" });
                    }
                  }
                },
              });
            }
            if (liveRuntimeTrace !== undefined && liveRuntimeTrace.events.length > CHAT_TRACE_SINK_MAX_EVENTS) {
              liveRuntimeTrace.events.splice(0, liveRuntimeTrace.events.length - CHAT_TRACE_SINK_MAX_EVENTS);
            }
            h.onStreamEnd();
            // W2-01 — decided HERE (synchronous ledger arithmetic) but acted on after the frame.
            compactionAction = turnError === undefined ? decideAutoCompaction() : undefined; // a failed turn starts no fold and leaves the crossing for the next turn
            // W1-01 — settle-frame context refresh (history just changed) + the one-shot 80%/95%
            // pressure line when this turn crossed a threshold (fields first: the warning reads the
            // refreshed ledger). Copy is real: /compact and /compact --dry-run both execute here.
            // An auto-run fold starting in this same tick already says what it is doing about it.
            turnRecalledMemoryChars = 0;
            turnLoadedSkillChars = 0;
            contextFields = contextHudFields();
            const contextWarning = contextLedger.takeThresholdWarning();
            if (contextWarning !== undefined && compactionAction?.kind !== "auto-run") {
              h.onMessage({ id: `ctx-warn-${createIdentifierSuffix()}`, role: "system", text: contextWarning });
            }
            try {
              persistStrictTaskToolCapWitness(() => {
                if (strictTaskToolCap && backgroundRuntime?.tasks.some((task) => task.status === "running")) {
                  throw new Error("The strict task tool-cap witness requires every shared-budget consumer to settle.");
                }
              });
            } catch (error) {
              strictTaskFinalityProven = false;
              turnError = error;
              emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(error));
              h.onMessage({
                id: `strict-task-tool-cap-witness-${createIdentifierSuffix()}`,
                role: "system",
                text: "The strict task tool-cap witness could not be persisted.",
              });
            }
          } catch (settleError) {
            // A defect in the bookkeeping above must cost at most a line in the lifecycle log —
            // never the frame below. The turn's own outcome is already decided — except the strict
            // (sim/bench) finality witness: if the throw came before it was written, the turn has
            // NOT proven finality and must not report `ready` + `settledTurn`.
            strictTaskFinalityProven = !strictTaskToolCap || strictTaskToolCapWitnessWritten;
            emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(settleError));
          } finally {
            {
              const durationMs = Math.max(0, Date.now() - turnStartedAtMs);
              try {
                const { used, max, pct, estimated } = contextLedger.snapshot();
                recordDiagnosticEvent({
                  workspaceRoot: options.workspaceRoot,
                  kind: "latency",
                  summary: "TUI turn settled",
                  latencyMs: durationMs,
                  perf: {
                    version: cliVersion(),
                    durationMs,
                    toolCount: turnToolTraceResults.length,
                    toolTimeMs: turnToolTimeMs,
                    context: { used, max, pct, estimated },
                    ...(turnFirstStreamAtMs !== undefined ? { ttftMs: Math.max(0, turnFirstStreamAtMs - turnStartedAtMs) } : {})
                  },
                  sessionId: currentSessionId(),
                  env: options.io.env ?? process.env,
                });
              } catch {
                // Opt-in diagnostics are best-effort and must never change turn settlement.
              }
              const tuiTelEnv = options.io.env ?? process.env;
              const tuiTel = getTelemetryClient({ env: tuiTelEnv, workspaceRoot: options.workspaceRoot, isTty: true });
              const lastCost = sessionSpendFn()?.cost;
              const cumIn = lastCost?.inputTokens ?? tuiTelemetryInputTokens;
              const cumOut = lastCost?.outputTokens ?? tuiTelemetryOutputTokens;
              const cumUsd = lastCost?.usd ?? tuiTelemetryCostUsd;
              const turnInTok = Math.max(0, cumIn - tuiTelemetryInputTokens);
              const turnOutTok = Math.max(0, cumOut - tuiTelemetryOutputTokens);
              const turnCost = Math.max(0, cumUsd - tuiTelemetryCostUsd);
              tuiTelemetryInputTokens = cumIn;
              tuiTelemetryOutputTokens = cumOut;
              tuiTelemetryCostUsd = cumUsd;
              tuiTelemetryTurns += 1;
              tuiTel.capture("tui_turn_completed", {
                ...(activeProvider ? { provider: activeProvider } : {}),
                ...(model ? { model } : {}),
                endpoint_kind: classifyEndpointKind(tuiTelEnv["OMEGA_BASE_URL"] ?? tuiTelEnv["AGENTCC_BASE_URL"]),
                duration_ms: durationMs,
                duration_bucket: bucketDurationMs(durationMs), ...firstPieces.take(out?.traceId),
                input_tokens: turnInTok,
                output_tokens: turnOutTok,
                cost_usd: turnCost,
                tool_call_count: turnToolTraceResults.length,
                tool_names: [...new Set(turnToolTraceResults.map((r) => r.name))].slice(0, 20),
                approvals_asked: tuiTurnApprovalsAsked,
                approvals_granted: tuiTurnApprovalsGranted,
                approvals_denied: tuiTurnApprovalsDenied,
                stop_reason: signal.aborted ? "interrupted" : turnError !== undefined ? "error" : "end_turn",
                interrupted: signal.aborted,
                permission_mode: modeFn(),
                is_streamed: true,
                surface: "tui"
              });
              tuiTurnApprovalsAsked = 0;
              tuiTurnApprovalsGranted = 0;
              tuiTurnApprovalsDenied = 0;
            }
            modelTurnActive = false; void unfinishedTurn.end(); keepWhatWaited();
            // `settledTurn` marks this frame as a GENUINE completion — the only trigger the App's
            // queue drain accepts (findings 9/29: interrupt and mid-turn slash frames never carry it).
            const operatorFields = { mode: modeFn(), ...effortStatusFn(), statusline: statuslineFn() };
            if (options.labelsDemo === true && !keylessFallback && activeProviderId === "echo" && !signal.aborted) {
              h.onMessage({ id: `sys-demo-${createIdentifierSuffix()}`, role: "system", text: DEMO_ANSWER_LINE });
            }
            if (strictTaskFinalityProven && turnError === undefined && !signal.aborted) {
              patientPrompt = undefined; if (standIn !== activeProvider) { const env = runningChatEnvironment(options.workspaceRoot, options.io); const route = liveRoute(), isAuto = autoModelMode; if (!onItsOwnRoute) void rememberChatVendor(env, activeProvider).then(() => isAuto || route === undefined ? undefined : rememberPayer(env, route)); if (route !== undefined && !autoModelMode && sessionStore !== undefined && sessionRecordId !== undefined) void saveSessionRoute(sessionStore, resolveLiveChatSessionRecordId(sessionStore, sessionRecordId), route, env, wordsOfChats.goesTo()); } newerTakenFor = undefined; const startsOn = defaultModelWayOut.answered(askedModel(liveInnerProvider, { model, provider: activeProvider }, options.io.env ?? process.env)); if (startsOn !== undefined) h.onMessage({ id: `sys-starts-on-${createIdentifierSuffix()}`, role: "system", text: startsOn }); // it answered
              if (endedCredential !== undefined && endedCredential === providerCredential(liveInnerProvider)) { void endedCredential.markEnded?.(undefined).catch(() => false); endedCredential = undefined; }
            }
            const turnEnd = signal.aborted ? {} : { turnEnd: strictTaskFinalityProven && turnError === undefined ? "done" as const : "failed" as const };
            if (strictTaskFinalityProven) {
              // The 90% auto-fold claims the busy period BEFORE this frame, so the frame already
              // says so: no settle for the fold to take back in the same tick.
              if (compactionAction?.kind === "auto-run") { foldTicket = postTurnFold.begin(); }
              const holder = busyPeriodHolderLabel();
              if (holder !== undefined) {
                h.onStatus({ busy: true, statusLabel: holder, ...turnEnd, ...operatorFields, ...contextFields });
              } else {
                h.onStatus({ busy: false, statusLabel: "ready", ...(accessQuestion === undefined && sentWithNewer === undefined ? { settledTurn: true } : {}), ...turnEnd, ...operatorFields, ...contextFields });
                turnFrameEndedPeriod = true;
              }
              emitLifecycle("turn.settled");
            } else {
              h.onStatus({ busy: false, statusLabel: "failed", ...turnEnd, ...operatorFields, ...contextFields });
            }
            activeTurnOrigin = undefined; settleScheduledRuns();
            scheduledTurnCycleNoticeShown = false;
          }
          if (sentWithNewer !== undefined) goOnAfterAccessEnded(sentWithNewer);
          // ── after the frame: nothing below can hold the composer ────────────────────────────────
          // Queue the captured bookkeeping FIRST, so an auto-run fold started below waits behind it.
          if (postTurnSteps.length > 0) {
            void postTurnWork.run(() => runPostTurnSteps(postTurnSteps, (name, error) => {
              if (stopped) { return; }
              h.onMessage({
                id: `post-turn-failed-${createIdentifierSuffix()}`,
                role: "system",
                text: controllerHeldAdmissionRefusal()?.message ?? `${safeTuiError("TUI-SETTLE-001", `Recording ${name}`, error)}\nThe turn itself completed; only the record kept after it is affected.`,
              });
            }));
          }
          try {
            const turnElapsedMs = Date.now() - turnStartedMs;
            const turnToolsUsed = turnToolCalls + memberToolResults.length;
            // W2-17 — a settled LONG (or multi-agent) turn closes with a worked-for separator citing
            // the real elapsed/tools/agents, right after the reply. A FAILED turn stays silent (its
            // classified error already spoke; "worked" would be a lie). The pure formatter (turn-
            // summary.ts) decides the threshold + copy; `/verbose` unfolds the receipt it points to.
            if (turnError === undefined) {
              const workedSeparator = formatWorkedSeparator({ elapsedMs: turnElapsedMs, tools: turnToolsUsed, agents: turnAgentCount, ...(turnScriptRunId !== undefined ? { inspectPointer: orchestrationScriptInspectPointer(turnScriptRunId) } : {}) });
              if (workedSeparator !== undefined) {
                h.onMessage({ id: `worked-${turn}-${createIdentifierSuffix()}`, role: "system", text: workedSeparator });
              }
            }
            if (operatorTurn && turnError === undefined && !signal.aborted) { settledLanes.delivered(currentSessionId()); jobsForModel.delivered(); besideChat.known(); } else besideChat.keep(); turnToolCalls = 0; // finding 11 — a settled turn's tool tally must not leak into a later salvage note
            inFlightShellCommands.clear(); // W2-05 — a settled turn's shell hints must not leak into a later Esc
            // W4-04 — a standing `/goal` loop advances on the same genuine settle the queue drain keys
            // on (this whole block is `ownsTurn()`-guarded, and an interrupted turn never reaches it
            // — interrupt() disowns the epoch and stops the loop directly). The just-settled iteration's
            // reply drives objective-met / blocked detection; a failed turn stops the loop rather than
            // re-fail into the budget. If it continues, the next iteration submits as a fresh real turn
            // — AFTER an auto-run fold hands the HUD back, never under a fold rewriting history.
            // The same words as in the round before are an answer too.
            const goalReply = lastAssistantMessage === replyBeforeTurn ? (goalLoop.isActive() && turnError === undefined && out ? textOf(out.content) : "") : lastAssistantMessage;
            const turnFailedForGoal = turnError !== undefined;
            const advanceGoal = (): void => {
              if (!ownsTurn()) { return; }
              advanceGoalLoopOnSettle(h, { assistantText: goalReply, turnFailed: turnFailedForGoal, toolCalls: turnToolsUsed }, out || undefined);
            };
            goalAdvanceAtPeriodEnd = undefined; // this newer settle carries the loop from here
            // The work is really done only when the busy period is: under the 90% fold (a model
            // call rewriting the history) the machine must stay awake and the "done" ping waits.
            const turnReplyPreview = lastAssistantMessage === replyBeforeTurn ? "" : lastAssistantMessage;
            const turnHeadline = turnError === undefined ? undefined : turnFailureHeadline(controllerHeldAdmissionRefusal()?.message ?? formatTuiTurnFailure(turnError, undefined, false, lastAsked ?? askedModel(liveInnerProvider, { model, provider: activeProvider }, options.io.env ?? process.env)));
            const turnAborted = signal.aborted;
            const afterWorkDone = (): void => {
              // W4-09 — release the sleep hold unless a background lane (or a fold) still runs
              // (refresh reads the live roster; onTaskSettled releases when the last lane drains).
              refreshSleepInhibitor();
              // W1-04 — turn-completion notification (task-loop G9): a long (≥10s) or tool-using turn
              // that settles or fails while you're tabbed away pings the terminal (OSC-9 + title; the
              // policy is pure — notify-policy.ts). An interrupted turn stays silent: Esc/Ctrl-C means
              // you're at the keyboard. The "✶ Omega — done" title is reset by the next input
              // (resetNotifiedTitle). W2-15: delivered through the router, so toggles + argv hook +
              // Telegram sink apply.
              const turnNotification = turnAborted || stopped ? undefined : notifyRouter(
                turnHeadline === undefined
                  ? {
                      kind: "turn-complete",
                      elapsedMs: turnElapsedMs,
                      toolCalls: turnToolsUsed,
                      // Reply preview only when THIS turn produced it (normal turns set it from turnAcc,
                      // society turns from society.text; unchanged = no text this turn, never a stale reply).
                      replyPreview: turnReplyPreview
                    }
                  : {
                      kind: "turn-failed",
                      elapsedMs: turnElapsedMs,
                      toolCalls: turnToolsUsed,
                      headline: turnHeadline
                    }
              );
              if (turnNotification !== undefined) {
                // The router already delivered it (terminal + configured sinks); keep the title bookkeeping.
                notifiedTitlePending = turnNotification.title !== undefined;
              }
            };
            // W2-01 — the auto-compaction stage, acted on now that the frame has landed. The auto-run
            // fold already holds the period (its slot was claimed before the frame); the /goal loop's
            // next iteration waits for it to hand the HUD back.
            void clearedBrowserNotice?.().then((text) => { if (text !== undefined && !stopped) { h.onMessage({ id: `browser-profile-${createIdentifierSuffix()}`, role: "system", text }); } }); if (foldTicket !== undefined && compactionAction !== undefined) {
              const ticket = foldTicket;
              foldTicket = undefined; // started: the fold owns the slot now and always ends it
              startAutoCompactionFold(h, ticket, compactionAction.pct, afterWorkDone, advanceGoal);
            } else {
              if (strictTaskFinalityProven && compactionAction !== undefined) { runAutoCompactionNotice(h, compactionAction); }
              afterWorkDone();
              // A command the user ran mid-turn still holds the period: the loop must not submit its
              // next iteration beside it — it advances when that command ends the period.
              if (turnFrameEndedPeriod || !strictTaskFinalityProven) {
                advanceGoal();
              } else {
                goalAdvanceAtPeriodEnd = advanceGoal;
              }
            }
          } catch (tailError) {
            // The frame already landed; a failure here must not become an unhandled rejection.
            emitLifecycle("turn.error", safeTuiLifecycleErrorDetail(tailError));
            // A fold slot the frame announced ("compacting context") but that never started must
            // not hold the busy period forever: give it back and end the period.
            if (foldTicket !== undefined && postTurnFold.end(foldTicket) !== undefined) { emitOwnerFinished(h); }
          }
        }
      });
    },

    rewindPoints(): readonly RewindPoint[] | undefined {
      if (dispatchSlashImpl === undefined) return undefined;
      return messageRows().flatMap(({ message, text, answer }, index) => syntheticTurnTag(message) !== undefined ? []
        : [{ turn: index + 1, text, files: filesOfAnswer({ undoStack: structuredEditUndoStack }, options.workspaceRoot, answer) }]);
    },

    rewindFiles(point: RewindPoint): RewindFiles {
      return planRewindFiles({ undoStack: structuredEditUndoStack }, rewindOptions(point));
    },

    async rewindTo(point: RewindPoint, files?: RewindFiles) {
      if (stopped || modelTurnActive || busyPeriodHolderLabel() !== undefined || postTurnFold.inFlight()) return { ok: false, reason: "Omega still works, so nothing was taken back. Stop it with Esc, then send /rewind again." };
      const where = rewindOptions(point);
      if (messageRows()[point.turn - 1]?.text !== point.text || (files !== undefined && JSON.stringify(files) !== JSON.stringify(planRewindFiles({ undoStack: structuredEditUndoStack }, where)))) return { ok: false, reason: REWIND_FILES_CHANGED };
      const turnBefore = turn;
      // The chat first: when it cannot be kept and cut, no file is touched.
      const edited = await controller.editTranscriptTurn!(point.turn).catch(() => undefined);
      if (edited?.ok !== true) return { ok: false, reason: "The chat could not be saved, so nothing was taken back." };
      rewindCheckpoints?.dropRecentTurns(turnBefore - turn);
      contextLedger.invalidateReportedPromptTokens();
      lastWorkflowReceipt = undefined;
      lastMessage = undefined;
      const did = files === undefined ? undefined
        : rewindFiles({ undoStack: structuredEditUndoStack, redoStack: structuredEditRedoStack }, where, { turn, asked: point.text, nth: where.since });
      if (did !== undefined) shellWriteTurns.splice(0, shellWriteTurns.length, ...shellWriteTurns.filter(({ reply }) => (reply.nth ?? 0) < where.since));
      handlers?.onStatus({ workflowReceipt: undefined, ...contextHudFields() });
      return { ...edited, note: rewoundLine(point.text, did) };
    },

    async editTranscriptTurn(requestedTurn: number): Promise<TuiTranscriptEditResult> {
      if (!Number.isSafeInteger(requestedTurn) || requestedTurn < 1) {
        return { ok: false, reason: "that is not a valid conversation turn." };
      }
      if (stopped || modelTurnActive) {
        return { ok: false, reason: "a turn is running — stop it first, then edit a prior message." };
      }
      const candidate = messageRows()[requestedTurn - 1];
      if (candidate === undefined) {
        return { ok: false, reason: `there is no user message at turn ${requestedTurn}.` };
      }
      const store = sessionStore;
      const live = store === undefined ? undefined : liveChatSessionRef(store);
      if (store === undefined || live === undefined || activeProjectId === undefined || agent === undefined) {
        return { ok: false, reason: "editing an earlier message needs a saved local session." };
      }
      const fork = await createForkedSession(
        store,
        agent.spec,
        live.sessionId,
        activeProjectId,
        history,
        "",
        userId,
        currentUsageAccountingFn()
      );
      if (!fork.ok || fork.durableRunId === undefined) {
        return { ok: false, reason: fork.reason ?? "couldn't preserve the original branch; the conversation was unchanged." };
      }
      const originalHistory = [...history];
      const { text } = candidate;
      history.splice(candidate.index);
      historyCharCount.replace(history);
      turn = countTurns(history);
      const assistant = [...history].reverse().find((message) => message.role === "assistant");
      lastAssistantMessage = assistant === undefined ? "" : textOf(assistant.content);
      const persisted = await persistTranscriptToRecord(store, fork.durableRunId, history, currentUsageAccountingFn());
      if (!persisted.saved) {
        history.splice(0, history.length, ...originalHistory);
        historyCharCount.replace(history);
        turn = countTurns(history);
        return { ok: false, reason: persisted.warning ?? "the edited branch could not be saved; the original branch is still intact." };
      }
      switchLiveChatSession(store, { sessionId: fork.sessionId, recordId: fork.durableRunId }); chatAnswersFn(fork.durableRunId);
      handlers?.onTranscriptLoad?.(resumedTranscriptMessages(history));
      handlers?.onStatus({ turn });
      return { ok: true, text };
    },

    answersSlash: (token: string) => answersSlashImpl?.(token) === true,

    dispatchSlash(line: string): void | Promise<void> {
      if (stopped) { return; }
      const trimmedSlash = line.trim();
      if (trimmedSlash === "/send-held" || (trimmedSlash === "/continue" && !keylessFallback && heldKeylessTasks.length > 0)) {
        if (!controller.resumeInterrupted?.()) {
          handlers?.onMessage({
            id: `sys-no-held-${createIdentifierSuffix()}`,
            role: "system",
            text: keylessFallback
              ? "No model yet: /login. Your message is kept until then."
              : "No held task is waiting to be sent."
          });
        }
        return;
      }
      resetNotifiedTitle(); // W1-04 — user input: a "done" notification title is stale now
      const h = handlers;
      if (h === undefined) { return; }
      const slashToken = line.trim().split(/\s+/)[0]?.toLowerCase();
      if (connectorSetup !== undefined) {
        h.onMessage({ id: `connect-busy-${createIdentifierSuffix()}`, role: "system", text: "Finish or cancel connector setup first." });
        return;
      }
      // Only an exact catalog ID opts into setup; the bare/read-only guide and its aliases stay unchanged.
      const connectorId = /^\/connect\s+([a-z][a-z0-9-]*)\s*$/iu.exec(line.trim())?.[1];
      if (connectorId !== undefined && connectorById(connectorId) !== undefined) {
        void Promise.resolve(controller.addConnector!(connectorId)).then((result) => {
          if (!stopped) h.onMessage({ id: `connect-${createIdentifierSuffix()}`, role: "system",
            text: result.ok ? `Saved ${connectorId}. Run /mcp reconnect ${connectorId} to load its tools.${result.note ? ` ${result.note}` : ""}` : result.note ?? "Connector setup was not saved." });
        });
        return;
      }
      if (slashToken === "/new" || slashToken === "/reset") {
        lastInterruptedInput = undefined;
        activeTurnInput = undefined;
      }
      if (dispatchSlashImpl === undefined) {
        const failure = startupFailure;
        if (failure !== undefined) {
          // X-7 — "try again in a moment" never comes true after a failed start: `dispatchSlashImpl` is
          // assigned deep inside the successful branch of start(), so a dead session answered EVERY slash
          // command with that line, including the very commands its own guidance told the operator to run.
          // The backend bridge does not need this session — it dispatches through a fresh command-only
          // pass — so the recovery commands stay reachable. It resolves against the offline `echo` backend,
          // which is stated rather than hidden: a `/model` receipt from here reports echo, not the backend
          // that failed, and an operator must not read that as a silent model switch.
          // A command whose offline answer would contradict the failure (`/retry-start` → "startup
          // already succeeded") gets the truth instead; a slow one says it is working, and every one
          // answers or times out (backend-bridge.ts) rather than vanishing.
          if (slashToken === "/retry-start" || slashToken === "/restart-chat") {
            h.onMessage({ id: `sys-retry-start-${createIdentifierSuffix()}`, role: "system", text: "retrying session startup…" });
            void controller.retryStart?.().then((res) => {
              if (res.ok) {
                h.onMessage({ id: `sys-retry-ok-${createIdentifierSuffix()}`, role: "system", text: "✓ session started — ready for prompts." });
              } else {
                h.onMessage({ id: `sys-retry-fail-${createIdentifierSuffix()}`, role: "system", text: res.reason ?? "Startup still failed — check credentials or run /login." });
              }
            });
            return;
          }
          const offlineRefusal = offlineSlashRefusal(line);
          if (offlineRefusal !== undefined) {
            h.onMessage({ id: `sys-noboot-refuse-${createIdentifierSuffix()}`, role: "system", text: `${offlineRefusal}\n${formatStartupFailureCard(failure)}` });
            return;
          }
          const bridgeAbort = new AbortController();
          offlineBridgeControllers.add(bridgeAbort);
          void dispatchBackendSlashCommand(line, {
            workspaceRoot: options.workspaceRoot,
            ...(options.io.env !== undefined ? { env: options.io.env } : {}),
            signal: bridgeAbort.signal,
            onSlow: () => h.onMessage({ id: `sys-noboot-slow-${createIdentifierSuffix()}`, role: "system", text: `⋯ ${slashToken ?? "command"} is still running offline (no backend) — its answer, or a time-out notice, appears here.` }),
            onLateResult: (output) => h.onMessage({
              id: `sys-noboot-late-${createIdentifierSuffix()}`,
              role: "system",
              text: `⚠ ${slashToken ?? "command"} finished after its time-out (ran offline — no backend):\n${output}`
            })
          })
            .then((output) => {
              h.onMessage({
                id: `sys-noboot-${createIdentifierSuffix()}`,
                role: "system",
                text: `⚠ no backend — ran offline, so any model/provider shown below is the offline fallback, not yours.\n${output}`
              });
            })
            .catch(() => {
              h.onMessage({
                id: `sys-noboot-err-${createIdentifierSuffix()}`,
                role: "system",
                text: `That command needs a started session, and this one never started.\n${formatStartupFailureCard(failure)}`
              });
            })
            .finally(() => {
              offlineBridgeControllers.delete(bridgeAbort);
            });
          return;
        }
        // T8 parity with submit(): the command was already echoed, so "try again in a moment" +
        // dropping it leaves a visible command that never ran. Hold it; the ready drain runs it.
        if (startupPermissions.hold(line)) { return; } const answer = holdSlashCommand(turnQueue, line, startupPermissions.isChoice);
        h.onMessage({ id: `sys-hold-${createIdentifierSuffix()}`, role: "system", text: answer });
        return new Promise(() => undefined); // it runs once the session is ready
      } const fromQueue = turnQueue.claimDrained(line); if (fromQueue && startupPermissions.run(line)) { return; } if (!fromQueue) { startupPermissions.typed(line); } const permissionsUnchanged = fromQueue ? startupPermissions.watch() : undefined; // a permission command that waited is done here, at once
      // W4-04 — intercept ONLY the standing-loop verbs (`/goal run|start|loop …`, `/goal stop`) before
      // the registry: they drive real turns + are Esc-abortable, so they belong to this controller, not
      // a pure backend surface. Bare `/goal` and `/goal <text>` parse to undefined and fall through to
      // the existing operator `/goal` (passive session-goal set) untouched.
      const goalCommand = parseGoalLoopCommand(line);
      // `/goal status|show` with no loop running is a question about the passive session goal: it
      // falls through to the registry's `/goal`, which reads it (never sets it to "status").
      const passiveGoalRead = goalCommand?.kind === "status" && goalCommand.passive === true && !goalLoop.isActive();
      if (goalCommand !== undefined && !passiveGoalRead) {
        handleGoalLoopCommand(h, goalCommand);
        return;
      }
      // Command-busy is NOT model-turn-busy (findings 1/9): a slash dispatched while a turn streams
      // (/queue, /status, …) runs quietly beside it — claiming the HUD here (and settling busy:false
      // below) would flip the HUD mid-turn and drain the queue into a CONCURRENT turn. The fold's
      // "compacting context" stays up too: it is what the user is waiting on.
      //
      // Every dispatch is CANCELLABLE: one AbortController (the ticket) that interrupt() aborts, handed
      // to the command through its scope. A stopped command is disowned at once — its late settle
      // posts no output, runs no pending turn, and never flips the HUD over what the user does next.
      // Every dispatch also holds a share of the busy period (`holdsHud`), whether it claims the HUD
      // now or inherits it when the turn it runs beside settles first.
      const ticket = slashDispatches.begin(line, { holdsHud: true }); if (!modelTurnActive) editReply = beginReply(turn + 1, line, true);
      const claimsHud = !modelTurnActive && !postTurnFold.holdsHud();
      if (claimsHud) {
        h.onStatus({ busy: true, statusLabel: `running ${ticket.command}` });
      }
      const scope = newCommandScope(ticket.signal, claimsHud ? slashProgressReporter(h, ticket) : undefined);
      let pendingTurnInput: string | undefined;
      const settlement = commandScopes.run(scope, async () => {
        // A trust answer that changed since the instructions were built (another chat, `omega permissions trust-directory`,
        // a log that stopped verifying) rebuilds them before the command runs: a command can run the live agent (/compact). A permission command cannot, and it must be in force before the next key is read.
        if (!startupPermissions.isChoice(line) && !modelTurnActive && (await instructionFileEvents.beginTurn(currentSessionId()) || liveInstructionTrustChanged())) reloadLiveProjectInstructions?.();
        if (!ticket.signal.aborted) return dispatchSlashImpl!(line);
        return undefined;
      });
      slashDispatches.attach(ticket, settlement);
      return settlement
        .then((nextTurnInput) => {
          // Posted exactly once: settling closes the scope, so work this command started (which
          // inherits its async context) can neither add to it nor re-post it before an approval.
          const out = commandScopes.settle(scope);
          if (!slashDispatches.owns(ticket)) {
            // Stopped, but it resolved anyway (it wound down on the stop, or ignored it and finished):
            // its final output is the honest record. The model turn it may have asked for never runs.
            if (!stopped) {
              h.onMessage({ id: `cmd-late-${createIdentifierSuffix()}`, role: "system", text: formatSlashLateResult(ticket.command, out, detachedSlashTickets.has(ticket.id)) });
            }
            return;
          }
          pendingTurnInput = nextTurnInput;
          // Everything already went out before an approval, and nothing followed: nothing to add.
          if (out.length === 0 && scope.flushed) { return; }
          // X-6 (a) — a registered command that printed nothing must say so in words, not show the
          // same "(no output)" a dropped command used to show. OMEGA-QA-015 — unless the command
          // DECLARED another result surface or returned an actual pending model turn. Point at the
          // observed result channel instead of contradicting it with an error card.
          h.onMessage({
            id: `cmd-${createIdentifierSuffix()}`,
            role: "system",
            text: out.length > 0
              ? out
              : slashSilentReceiptFor(line, resolveSlashResultChannel?.(line), formatSlashCommandSilentReceipt, pendingTurnInput)
          });
        })
        .catch((err: unknown) => {
          commandScopes.settle(scope);
          // A stopped command's rejection is reported by interrupt()'s verification: "stopped /x"
          // when it is the stop taking effect, the real failure card when it is not.
          if (!slashDispatches.owns(ticket)) { return; }
          h.onMessage({ id: `cmd-err-${createIdentifierSuffix()}`, role: "system", text: formatSlashCommandFailure(line, err, activeLocale()) });
        })
        // Re-emit mode + effort so commands that mutate operator state (`/effort`, `/model`, approvals)
        // update the bottom bar immediately.
        .finally(() => {
          const owned = slashDispatches.owns(ticket);
          slashDispatches.end(ticket);
          detachedSlashTickets.delete(ticket.id);
          // A stopped command stopped owning the busy period when interrupt() released the HUD: its
          // late settle must not end a period, flip the HUD, run its turn or drain the queue.
          if (!owned || stopped) { return; } permissionsUnchanged?.();
          // Re-checked at settle time: only the LAST owner of the busy period may end it ("ready" +
          // the settle frame that drains one queued item) — see emitOwnerFinished. Mid-turn, the
          // turn keeps the HUD and only the operator-state refresh (`/effort`, `/model`, approvals)
          // lands; beside another command or the fold, the HUD goes back to that owner's label —
          // `/cost` finishing beside a running `/delegate` must not declare the session ready and
          // drain the queue into a turn under it.
          const outcome = emitOwnerFinished(h, { workflowReceipt: lastWorkflowReceipt }); if (pendingChatRelaunch() !== undefined) { controller.stop(); return; } // /cd restarts the chat in its new folder
          if (pendingTurnInput !== undefined && pendingTurnInput.trim().length === 0) {
            // `/load` of an empty file (or any command that produced an empty prompt): a blank model
            // turn is never what was meant — say so instead of sending nothing to the model.
            h.onMessage({ id: `cmd-empty-turn-${createIdentifierSuffix()}`, role: "system", text: `${ticket.command} produced an empty prompt, so nothing was sent to the model.` });
            pendingTurnInput = undefined;
          }
          if (pendingTurnInput !== undefined) {
            if (outcome !== "ended" || modelTurnActive) {
              // A slash that converts into a model turn while something else still owns the busy
              // period (a streaming turn, another command, the fold — landing or not): queue the
              // follow-up like any other busy-time input (the App drains it on the real settle)
              // instead of firing a CONCURRENT turn into the shared turn state.
              const queued = turnQueue.add(pendingTurnInput);
              if (!queued.accepted) {
                h.onMessage({ id: `queue-limit-${createIdentifierSuffix()}`, role: "system", text: formatTuiTurnQueueAddRefusal(queued) });
              }
            } else {
              pendingSubmittedTurnRouteText = line;
              controller.submit(pendingTurnInput);
            }
          }
        });
    },

    runShell(cmd: string) {
      if (stopped) { return; }
      resetNotifiedTitle(); // W1-04 — user input: a "done" notification title is stale now
      const h = handlers;
      if (h === undefined) { return; }
      if (runShellImpl === undefined) {
        const failure = startupFailure;
        if (failure !== undefined) {
          h.onMessage({
            id: `sys-shell-noboot-${createIdentifierSuffix()}`,
            role: "system",
            text: `Cannot run \`!${cmd}\`: this session never started.\n${formatStartupFailureCard(failure)}`
          });
          return;
        }
        // T8 parity: the `!cmd` was echoed the moment it was submitted — hold it instead of dropping it.
        const held = turnQueue.add(`!${cmd}`, `!${cmd}`, { echoOnDrain: false, run: "shell" });
        h.onMessage({ id: `sys-hold-${createIdentifierSuffix()}`, role: "system", text: held.accepted ? "still starting up — holding your shell command; it runs as soon as the session is ready." : formatTuiTurnQueueAddRefusal(held) });
        return;
      }
      // Same command-busy separation as dispatchSlash (finding 1): a `!cmd` fired mid-turn must not
      // claim the HUD, and its completion must not emit the busy:false settle frame under the turn.
      // The fold's "compacting context" stays up too, as for a slash.
      if (!modelTurnActive && !postTurnFold.holdsHud()) {
        h.onStatus({ busy: true, statusLabel: quickShellHudLabel(cmd) });
      }
      // T5 — register this `!cmd` as a CANCELLABLE lane BEFORE it starts. The HUD says
      // "working… Esc or Ctrl-C to interrupt" for a quick shell exactly as it does for a model turn,
      // so Esc must actually reach it (see interrupt()). The ticket carries the abort signal the
      // sandbox turns into a process-group kill, and the epoch that DISOWNS a cancelled run: its
      // late settle must never post output, an error, or a "ready" frame over the user's next turn.
      const ticket = quickShellCancel.begin(cmd); let noResult: QuickShellNoResult | undefined;
      // Its own output scope: a `!cmd` beside a slash command (or another `!cmd`) keeps its output.
      // Its live ticket is also its share of the busy period (busyPeriodCommands()).
      const shellScope = newCommandScope(ticket.signal);
      let quickShellSettlement: Promise<void>;
      quickShellSettlement = commandScopes.run(shellScope, () => runShellImpl!(cmd, ticket.signal, (how) => { noResult = how; }))
        .then(() => {
          const out = commandScopes.settle(shellScope);
          if (stopped || !quickShellCancel.owns(ticket)) { return; }
          // X-6 (a) — a silent shell exit is the command's own result; say that rather than "(no output)".
          h.onMessage({ id: `sh-${createIdentifierSuffix()}`, role: "system", text: out.length > 0 ? out : formatQuickShellSilentReceipt(cmd) });
        })
        .catch(() => {
          noResult ??= "command failed"; commandScopes.settle(shellScope);
          if (!stopped && quickShellCancel.owns(ticket)) {
            h.onMessage({ id: `sh-err-${createIdentifierSuffix()}`, role: "system", text: safeTuiError("TUI-SHELL-001", "The shell command") });
          }
        })
        .finally(() => {
          quickShellSettlements.delete(quickShellSettlement);
          // Idempotent: a cancelled run already left the registry at the cancel (interrupt()).
          quickShellCancel.end(ticket, noResult);
          // A cancelled run was already settled by interrupt(); emitting again would clobber whatever
          // the user started next. Like a slash, only the last owner of the period ends it.
          if (quickShellCancel.owns(ticket)) { emitOwnerFinished(h, noResult !== undefined ? { statusLabel: noResult } : {}); }
        });
      // The settlement is the EVIDENCE a cancel actually took (interrupt() waits on it before it is
      // allowed to keep claiming the command stopped).
      quickShellCancel.attach(ticket, quickShellSettlement);
      quickShellSettlements.add(quickShellSettlement);
    },

    interrupt() {
      connectorSetup?.abort();
      for (const ac of offlineBridgeControllers) {
        ac.abort();
      }
      offlineBridgeControllers.clear();
      // W1-04 — Esc/Ctrl-C is user input: clear a notification title, including a pending approval's
      // "● action required" (its prompt dies with this turn).
      if (pendingApprovals.size > 0) { notifiedTitlePending = true; }
      resetNotifiedTitle(); const unrun = dropWaitingCommands(turnQueue, { keepFirst: !ready }); if (unrun !== undefined) { handlers?.onMessage({ id: `queue-stop-${createIdentifierSuffix()}`, role: "system", text: unrun }); }
      // An approval belongs to the owning turn; it is not a durable capability. Resolve every
      // parked prompt as denied before aborting/disowning the turn so a stale late click cannot
      // revive an interrupted action into physical execution.
      if (pendingApprovals.size > 0) {
        const interruptedApprovals = [...pendingApprovals];
        pendingApprovals.clear();
        for (const [id, pending] of interruptedApprovals) {
          emitLifecycle("approval.resolved", "deny");
          pending.resolve(false, "interrupted");
          handlers?.onApprovalResolved?.(id);
        }
      }
      // W4-04 — Esc stops a standing `/goal` loop ENTIRELY (not just the current iteration): a visible,
      // honest halt. Placed before the model-turn guard below so it fires even in the (vanishingly
      // rare) between-iterations window; the in-flight iteration turn is then aborted by the normal
      // salvage path, and its disowned settle can no longer advance the now-inactive loop.
      if (goalLoop.isActive()) {
        const stopped = goalLoop.stop("interrupted");
        if (stopped !== undefined) {
          handlers?.onMessage({ id: `goal-esc-${createIdentifierSuffix()}`, role: "system", text: formatGoalLoopStop(stopped) });
        }
      }
      // ── T5 · CANCEL A RUNNING `!` SHELL ───────────────────────────────────────────────────────
      //
      // A `!cmd` turn sets the HUD busy and the composer promises "working… Esc or Ctrl-C to
      // interrupt", but Esc used to fall straight through the model-turn guard below and do
      // NOTHING: no kill, no salvage line, no status change, not even an acknowledgement. Measured
      // with `!sleep 60` and Esc at t≈26 s — the `sleep` was still alive 27 s later and the turn
      // only ended when the 30 s tool timeout fired. The kill-tree machinery already existed; this
      // path simply never reached it.
      //
      // Cancel now means cancel here too. The abort travels the path the command itself took —
      // `sandbox.run` SIGTERMs the spawned child's whole process GROUP the instant it fires, and
      // SIGKILLs the stragglers after its own grace — so the cancel is deterministic rather than a
      // hunt through `ps`, and it also covers the two edges a sweep cannot: a command still sitting
      // in its risk confirmation (never spawned) and a child the OS has not forked yet.
      //
      // The receipt then has to STAY true: `verifyQuickShellCancel` waits on the run's real
      // settlement, falls back to the kill-tree sweep if the sandbox ignored the abort, and only if
      // the command is STILL running does the user get told the cancel did not take.
      const { result: cancelledQuickShells, commands: stoppedQuickShells } = stopping(() => !stopped && quickShellCancel.liveCommands().length > 0
        ? quickShellCancel.cancelAll()
        : undefined);
      if (cancelledQuickShells !== undefined) {
        void cancelledQuickShells.settled.then(() => endLeftBehind(stoppedQuickShells)).catch(() => undefined);
        // Settle lane — a cancelled run no longer holds the busy period, from THIS moment (cancelAll
        // dropped it from the registry): its process may take seconds to die and its disowned
        // settle emits nothing, so a run that still counted meant a command finishing meanwhile
        // could never end the period.
        handlers?.onMessage({
          id: `sh-esc-${createIdentifierSuffix()}`,
          role: "system",
          text: formatQuickShellCancelNote(cancelledQuickShells.commands)
        });
        void verifyQuickShellCancel({
          settled: cancelledQuickShells.settled,
          hints: cancelledQuickShells.commands,
          killTree: (hints) => killGovernedShellTree({ rootPid: process.pid, commandHints: hints }),
          wait: waitUnref,
        })
          .then((verdict) => {
            if (verdict.stopped || stopped) { return; }
            handlers?.onMessage({
              id: `sh-esc-unstopped-${createIdentifierSuffix()}`,
              role: "system",
              text: formatQuickShellCancelUnstopped(cancelledQuickShells.commands)
            });
          })
          .catch(() => undefined);
      }
      // ── STOP A RUNNING BACKEND SLASH COMMAND ───────────────────────────────────────────────
      //
      // `/compact`, `/plan`, `/delegate`, `/task-tree run`, `/run`, `/doctor`, `/mcp add` … claim the
      // same HUD ("running /x" + "esc to interrupt") but used to fall straight through the model-turn
      // guard below: every stop key was a silent no-op for the whole command. Now each dispatch owns
      // an AbortController: abort it, disown it (its late settle touches nothing), release the HUD
      // NOW, and let a short verification say what really happened — stopped, or ignored the stop
      // and left running ("stopped waiting for /x — it may still finish in the background"). A
      // command that cannot be aborted is thereby detached instead of holding the session. A wizard
      // parked on a question is cancelled too, so it unwinds through its own decline path. The
      // post-turn fold's own `/compact` is aborted here as well; the fold reports itself.
      const cancelledSlashes = stopped ? undefined : slashDispatches.cancelAll();
      if (cancelledSlashes !== undefined) {
        for (const ticket of cancelledSlashes.tickets) {
          if (!ticket.holdsHud) { continue; } // the fold's / forecast's run: not a command the user typed
          void settleSlashCancel({ settled: slashDispatches.settlementOf(ticket), signal: ticket.signal, wait: waitUnref })
            .then((verdict) => {
              if (verdict.outcome === "detached") { detachedSlashTickets.add(ticket.id); }
              // A command that failed for a REAL reason just after the stop (a network error, a bad
              // config) shows that failure; only the stop itself reads "stopped /x".
              const note = verdict.outcome === "failed"
                ? formatSlashCommandFailure(ticket.line, verdict.error, activeLocale())
                : formatSlashCancelNote(ticket.command, verdict.outcome);
              if (note !== undefined && !stopped) {
                handlers?.onMessage({ id: `cmd-stop-${ticket.id}-${createIdentifierSuffix()}`, role: "system", text: note });
              }
            })
            .catch(() => undefined);
        }
      }
      // Settle lane — the same Esc releases the post-turn 90% context fold (one key, everything it
      // can stop): the turn already settled, and the fold holds the HUD ("compacting context"). Its
      // summary call was aborted just above; a fold already saving the folded transcript finishes
      // and posts an honest "landed" receipt, and submit() holds new input until it has, so it can
      // never fold that input away.
      const releasedFold = releaseFoldHud();
      if (!modelTurnActive && (cancelledQuickShells !== undefined || cancelledSlashes?.releasedHud === true || releasedFold)) {
        // Esc HOLDS the queue exactly as it does for a model turn (finding 29) — no `settledTurn`,
        // because the App's Esc handler has already restored held work into the composer and a
        // drain here would run it a second time. Every owner of the busy period was just stopped or
        // released, so this ends the period (a stopped command's late settle emits nothing).
        handlers?.onStatus(interruptedFrame());
        // A command is its own turn; with no model turn also in flight there is nothing further to
        // abort, so stop here rather than printing a second, model-turn salvage line.
        return;
      }
      // Finding 11 — interrupt is a no-op unless a MODEL turn is actually in flight: the /processes
      // fall-through (any non-cancellable row) or a stray Esc while idle must not print a phantom
      // "⊘ interrupted — kept N…" line, flip the HUD, or abort an already-settled controller.
      if (stopped || !modelTurnActive || abort === undefined) { return; } if (activeAutomaticFailover !== undefined && activeAutomaticFailover.failureReason === undefined) activeAutomaticFailover.failureReason = FAILOVER_FAILURE_REASONS.interrupted; // an interrupted failover names why
      // Roll back while this turn still owns the UI and before the epoch is disowned. Its later
      // asynchronous catch sees the retired transaction and cannot emit a duplicate receipt.
      rollbackActiveAutomaticFailover(true);
      // W1-10 — honest salvage receipt from BOTH boundaries. A physical result can paint its card
      // before ordered onToolResult commits it to the transcript. Interrupting in that gap keeps the
      // accurate terminal card, but the result is completed-but-uncommitted — never claimed as kept.
      const outstandingCalls = [...outstandingForegroundToolCalls.values()];
      const unsettledOutstandingCalls = outstandingCalls.filter((call) => !call.physicallySettled);
      const completedUncommittedCalls = outstandingCalls.filter((call) => call.physicallySettled);
      const physicallyStartedOutstandingCalls = outstandingCalls
        .filter((call) => call.physicallyStarted).length;
      const stoppedSteps: EndedTurnSteps = { ...stepsOfTurn(), notBegun: notBegunCalls() };
      const salvage = formatInterruptSalvageNote({
        keptToolResults: Math.max(0, turnToolCalls - physicallyStartedOutstandingCalls),
        discardedInFlightCalls: unsettledOutstandingCalls.length,
        discardedCompletedCalls: completedUncommittedCalls.length,
      });
      // W2-05 — kill-tree, launched HERE while this call still owns the epoch and BEFORE the abort below:
      // the abort ends this turn's shells, and a child that left its shell's process group cannot be found
      // once the shell is gone. So the process table is read at once and SIGTERM lands synchronously inside
      // the call; the grace→SIGKILL sweep + receipt resolve just after. Hints were captured at tool-call time
      // (inFlightShellCommands), so only THIS turn's children are targeted, never a background lane's.
      const shellKillHints = [...inFlightShellCommands.values()];
      inFlightShellCommands.clear();
      settleOutstandingForegroundToolCalls(
        "Tool was interrupted before it produced a result.",
      );
      toolStart.clear(); forgetPrinted();
      toolSettledAt.clear();
      const killSweep = shellKillHints.length > 0
        ? killGovernedShellTree({ rootPid: process.pid, commandHints: shellKillHints, io: { listProcessTable: readProcessTable, graceMs: COMMAND_STOP_GRACE_MS, abortable: new Set([...activeGovernedCommandLifecycles.values()].flatMap((one) => one.group !== undefined && !one.ended && one.signal?.aborted === false ? [one.group] : [])) } })
        : undefined;
      const turnAbort = abort;
      const { commands: stoppedCommands } = stopping(() => { turnAbort.abort(); });
      void Promise.resolve(killSweep).catch(() => undefined).then(() => endLeftBehind(stoppedCommands)).catch(() => undefined);
      restoreTaskPermissionMode();
      lastInterruptedInput = activeTurnInput;
      activeTurnInput = undefined;
      // Findings 21/30 — UI and model context must AGREE: onStreamEnd below settles the partial
      // streamed reply into the visible transcript, so the same text joins model history (with an
      // interrupted marker the model can see) and the persisted transcript. Without this, "your next
      // message steers from here" is false for anything referencing the visible half-reply.
      // Stopped while the answer that replaces a cut one was on its way: the longer part goes back on screen first.
      if (handlers !== undefined && !candidateResolutionStreamBoundaryActive) turnAcc = putBackCutAnswer(turnAcc, uiSettledLen, withdrawnCutAnswer, handlers, "The longer part of the two answers is shown.");
      const interruptSafeAssistantText = candidateResolutionStreamBoundaryActive ? "" : turnAcc;
      appendHistory(...refusedAnswers.takeRows());
      if (interruptSafeAssistantText.length > 0) {
        appendHistory({ role: "assistant", content: interruptSafeAssistantText }, { role: "system", content: "[the assistant reply above was cut off — the user interrupted the turn before it finished]" });
        lastAssistantMessage = interruptSafeAssistantText;
      } else if (candidateResolutionStreamBoundaryActive) {
        // The UI never displayed this provisional high-risk buffer, so neither history nor durable
        // transcript may recover it behind the host's typed validation boundary.
        turnAcc = "";
        candidateResolutionStreamTail = "";
        candidateResolutionStreamHidden = false;
      }
      // What had run is not in the conversation otherwise, and "go on" would do it again.
      const stoppedRow = endedTurnRow(TURN_STOPPED, stoppedSteps);
      if (stoppedRow !== undefined) appendHistory(stoppedRow);
      interruptedRows = lastTurnRows(history);
      // Settle lane — through the post-turn lane, behind any checkpoint an earlier turn still has
      // in flight: written directly, a slower earlier checkpoint landed AFTER it and erased this
      // interrupted turn (its question and salvage).
      void queueTranscriptSave();
      // Finding 3 — DISOWN the in-flight turn: its late-settling finally must not finalize a
      // successor's stream, post its abort error, flip the HUD back to "ready", or emit the settle
      // frame. No `settledTurn` here either — Esc HOLDS the queue (finding 29).
      turnEpoch += 1;
      modelTurnActive = false; void unfinishedTurn.end(); keepWhatWaited();
      activeAutomaticTurnEffort = undefined;
      activeTurnOrigin = undefined; settleScheduledRuns();
      scheduledTurnCycleNoticeShown = false;
      if (!strictTaskToolCap) activeTurnToolCallBudget = undefined;
      turnToolCalls = 0;
      // X-6 (b) — the disowned turn's `finally` stands down before the settle hook, so record the
      // interruption HERE: asked "status" right after Esc, the model must say the turn was
      // interrupted, never that it is still running.
      outcomes.interrupted += 1;
      runActivityLedger.settleTurn({ state: "interrupted" });
      refreshSleepInhibitor(); // W4-09 — Esc/Ctrl-C: drop the sleep hold (unless a lane still runs)
      handlers?.onStreamEnd();
      // RESUME-AFTER-CANCEL: tell the user how to pick the cancelled work back up (only when there IS a
      // captured input to resume). The hint rides on the salvage receipt so it's discoverable in place.
      const resumeHint = lastInterruptedInput !== undefined ? "\n↺ type /continue to pick this back up." : "";
      // W2-05 — the salvage line stays TRUE: with a kill sweep in flight, the receipt waits for the
      // sweep's REAL count ("killed 2 processes · kept 1 finished tool result · …"); without one,
      // the line posts immediately exactly as before (W1-10).
      if (killSweep === undefined) {
        handlers?.onMessage({ id: `interrupt-${createIdentifierSuffix()}`, role: "system", text: `${salvage}${resumeHint}` });
      } else {
        void killSweep
          .then((sweep) => {
            handlers?.onMessage({ id: `interrupt-${createIdentifierSuffix()}`, role: "system", text: `${withKilledProcesses(salvage, sweep.killedProcesses)}${resumeHint}` });
          })
          .catch(() => {
            handlers?.onMessage({ id: `interrupt-${createIdentifierSuffix()}`, role: "system", text: `${salvage}${resumeHint}` });
          });
      }
      const keptFiles = keptLine(); if (keptFiles !== undefined) handlers?.onMessage({ id: `kept-files-${createIdentifierSuffix()}`, role: "system", text: keptFiles });
      handlers?.onStatus(interruptedFrame());
    },

    // TUI-B08 (X15) — the trust card or `/trust` just changed this directory's posture: rebuild the instructions now
    // and say what that did to its instruction files. Undefined before the runtime assembled them (startup reads the
    // decision itself then).
    applyDirectoryTrust(): readonly string[] | undefined {
      liveMemoryUpgrade = upgradeLiveMemory?.(); /* an older plain memory file is upgraded once the folder is trusted */ if (reloadLiveProjectInstructions === undefined) { return undefined; }
      const status = reloadLiveProjectInstructions(); handlers?.onStatus({}); // the level at the bottom names a folder that is not trusted
      if (refreshLiveLearnedSkills !== undefined) liveLearnedSkillsReload = refreshLiveLearnedSkills().catch(() => undefined); // the skill index and load_skill follow the decision
      const withheld = directoryTrustWithheldFiles(status);
      const loaded = status.sources.filter((source) => source.kind === "file" && source.included).map((source) => source.title);
      const line = withheldSentence(withheld, "/trust")[0]
        ?? (loaded.length > 0 ? directoryTrustUsedLine(loaded) : undefined);
      if (line !== undefined) {
        handlers?.onMessage({ id: `trust-applied-${createIdentifierSuffix()}`, role: "system", text: line });
      }
      return withheld;
    },

    // Goes on with the turn that was stopped, or that the chat ended in the middle of; false when there is none, and the
    // caller opens the list of chats.
    resumeInterrupted(): boolean {
      // Guard readiness BEFORE consuming, so a not-yet-ready controller keeps the resumable for a retry.
      if (stopped || !ready || runTurn === undefined) { return false; }
      const input = resumableInput();
      if (input !== undefined) {
        lastInterruptedInput = undefined;
        // A cap stop is a completed submitted turn, but /continue is an explicit new attempt. Do
        // not carry a strict benchmark ledger into that attempt: the user-facing contract promises
        // a fresh tool budget while the normal strict-turn sharing rules remain unchanged elsewhere.
        activeTurnToolCallBudget = undefined;
        handlers?.onMessage({ id: `resume-${createIdentifierSuffix()}`, role: "system", text: "↺ resuming the cancelled work — continuing from where it stopped…" });
        resumingInterruptedTurn = true; sentAgainPrompt = input;
        try {
          controller.submit(input);
        } finally {
          resumingInterruptedTurn = false;
        }
        return true;
      }
      if (!keylessFallback && heldKeylessTasks.length > 0) {
        const held = heldKeylessTasks.shift()!;
        handlers?.onMessage({ id: `resume-held-${createIdentifierSuffix()}`, role: "system", text: "Sending your message…" });
        controller.submit(held);
        return true;
      }
      return false;
    },

    /** RESUME-AFTER-CANCEL (or held keyless task after model bind): is there work `/continue` can run? */
    hasInterruptedTurn(): boolean {
      return resumableInput() !== undefined || (!keylessFallback && heldKeylessTasks.length > 0);
    },

    agreeToOther(vendor: string): void {
      // The way back is no yes for a server of the person's own: there it is asked about on its own card.
      agreedOthers.add(agreement(vendor)).add(agreement(vendorInUse(), vendor, ""));
    },

    repeatAfterAccessQuestion(): void {
      if (accessQuestion === undefined) return;
      patientPrompt = accessQuestion.refused;
      goOnAfterAccessEnded(accessQuestion.refused);
    },

    dismissAccessQuestion(): void {
      const queued = ownWaiting();
      const texts = [accessQuestion?.refused, ...queued.map(({ input }) => input), ...heldKeylessTasks.splice(0)].filter((text) => text !== undefined);
      for (const { id } of queued) turnQueue.remove(id);
      accessQuestion = undefined;
      handlers?.onAccessQuestion?.(undefined);
      for (const text of texts) handlers?.onTextReturned?.(text);
    },

    clearInterruptedTurn(): void {
      lastInterruptedInput = undefined;
      heldKeylessTasks.length = 0;
    },

    resolveApproval(id: string, decision: TuiApprovalDecision, cause?: TuiApprovalDenyCause, words?: string) {
      const pending = pendingApprovals.get(id);
      if (pending === undefined || pending.request.signal?.aborted === true || (pending.request.refusalReason !== undefined && decision !== "deny")) { return; }
      pendingApprovals.delete(id);
      emitLifecycle("approval.resolved", decision);
      // W1-04 — answering the approval is user input; the "● Omega — action required" title (set when
      // the prompt arrived, K7 above) is stale the moment you decide. Hand the title back.
      resetTerminalTitle();
      // Phase Y2 fix: honor session/always — register the command for auto-approval so the NEXT matching
      // action does NOT re-prompt (the bug: this scope used to be thrown away, collapsing to allow-once).
      if (decision === "session" || decision === "always") {
        void pending.request.onApprovalScope?.(decision);
      }
      // The answer for the chat on an edit card is kept with its folder by the gate (`onApprovalScope` above); the mode
      // stays what the person picked. After a refused team change it lets edits run again until the next message.
      if (decision === "session" && pending.request.origin === undefined && pending.request.kind === "file_edit") refusedTeamChanges.allowEdits();
      // A deny the person chose is `denied`; one the App sent for them (Ctrl-C at the card, the
      // unattended auto-deny timer) carries its own cause, so the model hears "no answer".
      pending.resolve(decision !== "deny", decision === "deny" ? (cause ?? "denied") : undefined, words);
    },

    selectModel(vendor: string) {
      void switchLiveModel(vendor, undefined, "model switched")
        .then((result) => {
          if (!result.ok) {
            // Keep the real refusal ("… is not configured; log in before switching to it.") — the
            // bare generic line used to throw it away, leaving the operator with no next step.
            handlers?.onMessage({ id: `model-switch-${createIdentifierSuffix()}`, role: "system", text: safeTuiError("TUI-PROVIDER-001", "Model switch", result.reason) });
          }
        })
        .catch((error: unknown) => {
          handlers?.onMessage({
            id: `model-switch-${createIdentifierSuffix()}`,
            role: "system",
            text: safeTuiError("TUI-PROVIDER-001", "Model switch", error),
          });
        });
    },

    switchModel(vendor: string, modelId?: string, requestedName?: string): Promise<TuiModelSwitchResult> {
      // A chat whose start was refused starts now, with this model.
      if (startupFailure?.code === TUI_STARTUP_REFUSED_CODE)
        return controller.retryStart!(vendor, modelId).then((started) =>
          started.ok ? { ok: true, vendor, model, providerId: activeProviderId } : { ok: false, reason: started.reason ?? "The chat did not start.", isWhole: true });
      autoModelMode = false;
      handlers?.onStatus({ autoModel: false });
      // `/model anthropic fable` passes the shorthand as the id, so the id given is also the name typed.
      const typed = requestedName ?? modelId;
      return switchLiveModel(vendor, modelId, "model switched", typed !== undefined ? { requestedName: typed } : {});
    },
    setAutoModel(enabled: boolean): void {
      autoModelMode = enabled;
      handlers?.onStatus({
        autoModel: autoModelMode,
        statusLabel: autoModelMode ? "auto model on" : "auto model off",
      });
      handlers?.onMessage({
        id: `auto-model-toggle-${createIdentifierSuffix()}`,
        role: "system",
        text: autoModelMode
          ? "auto model: ON — each turn selects the best configured model automatically (zero side effects) and shows which model it picked and why."
          : `auto model: OFF — staying on ${model}.`,
      });
    },

    modelOptionsNow: modelOptions,

    // TUI-B06 (FR-02): the App asks when /model or the first-run chooser opens.
    refreshModelOptions(): void {
      handlers?.onModelOptions(modelOptions());
      void refreshLocalServerOptions();
      if (modelOptions().some(({ vendor, configured }) => vendor === "github-copilot" && configured)) void askCopilotModels().catch(() => undefined);
    },

    async completeOnboarding(vendor: string, modelId?: string): Promise<TuiOnboardingCompletion> {
      if (modelTurnActive) {
        return {
          ok: false,
          reason: "a turn is in progress; interrupt or let it finish before changing providers.",
        };
      }
      rollbackActiveAutomaticFailover(true, FAILOVER_FAILURE_REASONS.routeChanged);
      const opt = modelOptions().find((m) => m.vendor === vendor);
      if (opt === undefined || opt.waiting === true) {
        return { ok: false, reason: overlayBackendUnavailable(vendor, options.io.env ?? process.env) ?? `unknown onboarding provider: ${vendor}` };
      }
      // TUI-B06 (FR-02): a keyless local server completes setup once it answers, on an installed model.
      const earlyManaged = loadManagedSettings(options.io.env ?? process.env); if (earlyManaged.failClosed === true) return { ok: false, reason: "Provider setup is blocked because managed settings failed closed." }; const named = modelId ?? modelNamedForSetup(vendor), local = await localServerPick(opt, named);
      if (local !== undefined && !local.ok) {
        return { ok: false, reason: local.reason };
      }
      if (local === undefined && opt.credential !== "local-cli" && !opt.configured) { const earlyPolicy = checkManagedModelPolicy(earlyManaged.settings, named ?? opt.defaultModel, vendor); if (!earlyPolicy.allowed) return { ok: false, reason: earlyPolicy.reason };
        const effectiveEnv = options.io.env ?? process.env;
        const customDef = loadCustomProviders(effectiveEnv)
          .find((provider) => provider.id.toLowerCase() === opt.vendor.toLowerCase());
        if (customDef !== undefined) {
          return { ok: false, reason: `${customDef.label} is not configured; set ${customDef.apiKeyEnv} before completing onboarding.` };
        }
        if (opt.vendor === "vertex" || opt.vendor === "vertex-maas") {
          return { ok: false, reason: `${opt.label} is not configured; set OMEGA_VERTEX_CREDS or GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON key file.` };
        }
        return { ok: false, reason: `${opt.label} is not configured; log in before completing onboarding.` };
      }
      try {
        // The rebind resolve sits INSIDE the try: a thrown network/credential failure used to escape
        // as a rejected promise (floating past every caller's .then), now it is the same honest
        // { ok: false } the resolve's own refusal already returns.
        chooseKeyHomeAgain(vendor);
        const resolve = () => resolveTuiProviderRebind({
          vendor, ...(activeModelRoute !== undefined && activeModelRoute.modelId === named && activeCredentialVendor === vendor ? { modelRoute: activeModelRoute } : {}),
          model: local?.model ?? named ?? opt.defaultModel,
          ...(named === undefined ? { onUnnamedNotice: sayDefaultModelLine } : {}),
          workspaceRoot: options.workspaceRoot,
          env: options.io.env ?? process.env,
          cwd: options.workspaceRoot,
          ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}), maxRetries: providerRetryMaxRetries,
        }); let resolved = await resolve();
        if (!resolved.ok) {
          return { ok: false, reason: /\bmanaged (?:model )?policy\b|\bmanaged settings\b/i.test(resolved.reason) ? resolved.reason : safeTuiError("TUI-PROVIDER-002", "Provider setup") };
        }
        // Setup saves and binds a model, so it takes the policy check `switchLiveModel` makes, before either.
        const refusal = permittedRebind(resolved.rebind, "Provider setup");
        if (refusal !== undefined) return { ok: false, reason: refusal };
        const { vendor: backend, model: chosenModel } = resolved.rebind;
        const save = () => persistOnboardingProviderChoice({
          workspaceRoot: options.workspaceRoot,
          backend,
          model: chosenModel, modelNamed: modelId === undefined && named !== undefined,
        });
        // Setup is complete when the chat runs: one that did not start is started now, with what was chosen here.
        if (startupFailure !== undefined) {
          const askedArgs = activeBootArgs, restartable = startupFailure.code === TUI_STARTUP_REFUSED_CODE;
          if (!restartable) save(); // the next start uses it
          const started = await controller.retryStart!(vendor, modelId);
          if (!started.ok) {
            activeBootArgs = askedArgs;
            handlers?.onModelOptions(modelOptions());
            return { ok: false, reason: `${restartable ? "" : `${opt.label} is saved for this project. `}${started.reason ?? "The chat could not start."}` };
          }
          resolved = await resolve();
          if (!resolved.ok) return { ok: false, reason: safeTuiError("TUI-PROVIDER-002", "Provider setup") };
        }
        const persisted = save();
        const liveRebound = await bindLiveProviderRebind(resolved.rebind);
        handlers?.onStatus({
          model: persisted.model,
          providerId: resolved.rebind.providerId,
          vendor: resolved.rebind.vendor,
          keylessFallback: false,
          statusLabel: "setup complete",
          mode: modeFn(),
          ...effortStatusFn(),
        });
        return {
          ok: true,
          backend: persisted.backend,
          model: persisted.model,
          completedAt: persisted.completedAt,
          providerId: resolved.rebind.providerId,
          liveRebound,
        };
      } catch {
        return { ok: false, reason: safeTuiError("TUI-PROVIDER-002", "Provider setup") };
      }
    },

    // Phase AUTH — REAL in-TUI auth (not just guidance). Both persist a Connect credential then refresh the model
    // picker so the vendor shows configured. Same-session USE is still the `/model` rebind path.
    async loginReuse(vendors) {
      const store = keyStore();
      const out = await reuseExistingLogin({ setCredential: (c) => store.setCredential(c) }, vendors);
      if (out.ok) { if (out.vendor !== undefined) loggedInHere(out.vendor); handlers?.onModelOptions(modelOptions()); }
      const models = out.vendor !== "github-copilot" ? undefined : await askCopilotModels();
      return models === undefined ? out : { ...out, models };
    },

    // F-L04-03: the Anthropic choice opens the Console's API-keys page; the key is pasted into the
    // API-key overlay. Omega never signs in to a Claude plan.
    async openAnthropicConsole() {
      try {
        defaultOpenBrowser(ANTHROPIC_CONSOLE_API_KEYS_URL);
      } catch {
        // The address is shown in the transcript as the fallback.
      }
      return { url: ANTHROPIC_CONSOLE_API_KEYS_URL };
    },

    async loginApiKey(vendor: string, pasted: string, wait?: { readonly stop: string; readonly onWaiting: (line: string) => void }) {
      const env = options.io.env ?? process.env;
      dropKeyCheck(vendor);
      const checked = vendor.trim().toLowerCase(), stops = new AbortController();
      keyChecks.set(checked, stops);
      const whileNew = wait === undefined ? {} : { whileNew: { stop: wait.stop, signal: stops.signal, say: (line: string) => { newKeyWait = stops; wait.onWaiting(line); } } };
      const key = pastedApiKey(pasted), refused = incompleteApiKeyNotice(vendor, key) ?? await apiKeyRefusalNotice(vendor, key, { env, ...whileNew, ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {}) });
      if (newKeyWait === stops) newKeyWait = undefined;
      if (stops.signal.reason === KEY_CHECK_REPLACED) return { ok: false, vendor, replaced: true as const };
      if (keyChecks.get(checked) === stops) keyChecks.delete(checked);
      if (refused !== undefined) return { ok: false, vendor, notice: refused, keyRefused: true as const };
      const store = keyStore();
      const out = await storeProviderApiKey({ setCredential: (c) => store.setCredential(c), storedCredential: async (v) => (await store.load()).credentials[v] }, vendor, key);
      if (out.ok) {
        if (key.length >= 8) {
          try { registerHeldSecretValues([key]); } catch { /* admission enforced on save/turn */ }
        }
        await knownSecretValues(env).catch(() => undefined);
        const targetVendor = vendor.trim().toLowerCase(); loggedInHere(targetVendor);
        if (activeProvider.trim().toLowerCase() === targetVendor || activeCredentialVendor.trim().toLowerCase() === targetVendor) {
          activeCredentialInvalidatedReason = undefined;
        }
        await dropRefusedEnvKeys(env);
        handlers?.onModelOptions(modelOptions());
      }
      const notInUse = out.ok ? await savedKeyNotInUseLine(vendor, key, env, store.dir) : undefined;
      const notChecked = out.ok ? keyNotCheckedNote(vendor) : undefined;
      const models = out.ok ? await modelsOfKey(vendor, key, env, options.io.fetch) : undefined;
      return { ...out, ...(notInUse !== undefined ? { notInUse } : {}), ...(notChecked !== undefined ? { notChecked } : {}), ...(models !== undefined ? { models } : {}) };
    },

    // Phase IMPORT.2 — copy provider API keys from another agent CLI's `.env` into Omega's governed connect store
    // (the same store login writes to). Reads secret VALUES but NEVER echoes/logs them — returns vendor NAMES only.
    async importProviderKeys(tool: string) {
      const env = options.io.env ?? process.env;
      const source = detectImportSources(env).find((s) => s.tool === tool.toLowerCase());
      if (source === undefined || !source.found) return { imported: [], note: `no ${tool} config found` };
      const creds = mapProviderCredentials(readEnv(importEnvPath(source.home)));
      if (creds.length === 0) return { imported: [], note: `${tool} has no importable provider keys` };
      const store = keyStore();
      const imported: string[] = [];
      const notices: string[] = [];
      for (const { vendor, value } of creds) {
        const out = await storeProviderApiKey({ setCredential: (c) => store.setCredential(c), storedCredential: async (v) => (await store.load()).credentials[v] }, vendor, value);
        if (out.ok) { imported.push(vendor); chooseKeyHomeAgain(vendor); signedOutProviders.signIn(vendor); }
        else if (out.notice !== undefined) notices.push(out.notice);
      }
      if (imported.length > 0) {
        await knownSecretValues(env).catch(() => undefined);
        handlers?.onModelOptions(modelOptions());
      }
      return { imported, note: importedProviderKeysNote(tool, imported, notices) };
    },

    // W3-07 — world import: land another agent CLI's world as RESUMABLE session records +
    // governed project memory (.omega/instructions.md) + consented MCP servers (probe-first, W2-06),
    // every write receipted in a hash-chained journal so `/import undo <id>` reverses the whole run.
    // Pure orchestration lives in world-import.ts; this composes the REAL sinks from the live store,
    // the project-instructions file, and the MCP config writer.
    async importWorld(rawTool: string | undefined): Promise<{ text: string }> {
      const env = options.io.env ?? process.env;
      const workspaceRoot = options.workspaceRoot;
      const buildIo = (): WorldImportIo => {
        const cmdIo = { env, cwd: workspaceRoot };
        const instrPath = path.join(workspaceRoot, ".omega", "instructions.md");
        const marker = (ref: string) => ({ start: `<!-- omega:world-import ${ref} START -->`, end: `<!-- omega:world-import ${ref} END -->` });
        const sessions: WorldImportSessionSink = {
          async add(s) {
            if (sessionStore === undefined) throw new Error("session store not ready");
            const activeAgent = agent;
            if (activeAgent === undefined) throw new Error("agent not ready");
            const projectId = activeProjectId ?? "tui-project";
            const sessionId = `chat-import-${s.foreignId.replace(/[^A-Za-z0-9._-]+/g, "-")}-${createIdentifierSuffix()}`;
            const record = await sessionStore.create({
              agent: activeAgent.spec,
              input: { input: "", sessionId, workspaceId: projectId },
              metadata: {
                chatSessionId: sessionId,
                transcript: s.messages.map((m) => ({ role: m.role, content: m.content })),
                chatSessionProtocol: "omega-chat-session-transcript/v0",
                projectId,
                ...(userId !== undefined ? { [CHAT_SESSION_USER_METADATA_KEY]: userId } : {}),
                ...(s.title !== undefined ? { sessionTitle: s.title } : {})
              }
            });
            return { recordId: record.id, sessionId };
          },
          async remove(recordId) {
            if (sessionStore === undefined) throw new Error("session store not ready");
            // Soft-delete: drop the record's chat identity so it leaves the /resume picker (kept on disk).
            await sessionStore.update(recordId, { status: "cancelled", metadata: { chatSessionId: null } });
          }
        };
        const instructions: WorldImportInstructionSink = {
          async add({ receiptId, tool: t, instruction }) {
            const ref = `${receiptId}:${instruction.name}`;
            const m = marker(ref);
            const block = `\n${m.start}\n# Imported from ${t}: ${instruction.name}\n\n${instruction.content.trim()}\n${m.end}\n`;
            const existing = existsSync(instrPath) ? readFileSync(instrPath, "utf8") : "";
            mkdirSync(path.dirname(instrPath), { recursive: true });
            writeFileSync(instrPath, existing + block, { mode: 0o600 });
            return { ref };
          },
          async remove(ref) {
            if (!existsSync(instrPath)) return;
            const m = marker(ref);
            const content = readFileSync(instrPath, "utf8");
            const si = content.indexOf(m.start);
            const ei = content.indexOf(m.end);
            if (si === -1 || ei === -1) return;
            const before = content.slice(0, si).replace(/\n+$/, "\n");
            const after = content.slice(ei + m.end.length).replace(/^\n+/, "");
            writeFileSync(instrPath, `${before}${after}`, { mode: 0o600 });
          }
        };
        const servers: WorldImportServerSink = {
          async add(server: WorldImportServer) {
            const probe = await probeMcpServer(server, { env });
            const connected = probe.connected;
            const existing = (() => { try { return configuredServerNames("user", cmdIo); } catch { return [] as readonly string[]; } })();
            if (!existing.some((n) => n.toLowerCase() === server.name.toLowerCase())) {
              const entry: McpServerEntry = {
                name: server.name, trusted: false, enabled: connected,
                ...(server.command !== undefined ? { command: server.command } : {}),
                ...(server.args !== undefined ? { args: [...server.args] } : {}),
                ...(server.env !== undefined ? { env: server.env } : {}),
                ...(server.url !== undefined ? { url: server.url } : {}),
                ...(server.authTokenEnv !== undefined ? { authTokenEnv: server.authTokenEnv } : {}),
                ...(server.headers !== undefined ? { headers: server.headers } : {})
              };
              addMcpServer(entry, "user", cmdIo);
            }
            const note = connected
              ? `connected (${probe.latencyMs}ms) · ${probe.toolCount} tool${probe.toolCount === 1 ? "" : "s"} · /mcp reconnect ${server.name} to load them`
              : probe.headline;
            return { connected, note };
          },
          async remove(name) {
            try { writeMcpServerEnabled(name, false, "user", cmdIo); } catch { /* config already gone */ }
          }
        };
        return { workspaceRoot, env, sessions, instructions, servers };
      };
      const tokens = (rawTool ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
      const head = tokens[0]?.toLowerCase();
      if (head === "undo") {
        const id = tokens[1];
        if (id === undefined) {
          const { receipts, chainOk } = listWorldImportReceipts(workspaceRoot, env);
          if (receipts.length === 0) return { text: "no imports to undo yet — /import hermes or /import openclaw first." };
          const list = receipts.slice(0, 8)
            .map((r) => `  ${r.id} · ${r.tool} · ${r.items.filter((i) => i.reversed !== true).length} live item(s)${chainOk ? "" : " · ⚠ unverified"}`)
            .join("\n");
          return { text: `undo which import? /import undo <id>\n${list}` };
        }
        return { text: formatWorldImportUndo(await undoWorldImport(id, buildIo())) };
      }
      if (head !== "hermes" && head !== "openclaw") {
        return { text: "import from which tool? /import hermes · /import openclaw · then /import <tool> apply to land it · /import undo <id> to reverse · /import <tool> keys copies provider API keys. Chat history from other coding-agent CLIs: omega sessions import --from claude-code|codex." };
      }
      const tool: ImportToolId = head;
      const io = buildIo();
      if (tokens[1]?.toLowerCase() === "apply") {
        if (sessionStore === undefined) return { text: "import isn't available yet (still starting up)." };
        return { text: formatWorldImportApply(await applyWorldImport(tool, io)) };
      }
      return { text: formatWorldImportPreview(previewWorldImport(tool, io)) };
    },

    // Import from REAL locally-installed agent CLIs (Claude Code, Codex, Gemini, Cursor). `/import agents`
    // SCANS the machine (read-only, names/counts only) and shows what's importable; `/import agents apply`
    // lands their MCP servers (probe-first, trusted:false — never auto-spawned) and custom instructions (a
    // reversible marker block in .omega/instructions.md). Logins and model preference are DETECTED and
    // surfaced but not auto-applied — the shared menu rule supplies login guidance; pick a model via /model —
    // so the import stays additive, reversible, and free of credential/model surprises.
    async importLocalAgents(rawArgs: string | undefined): Promise<{ text: string }> {
      const env = options.io.env ?? process.env;
      const workspaceRoot = options.workspaceRoot;
      const verb = (rawArgs ?? "").trim().split(/\s+/).filter((t) => t.length > 0)[0]?.toLowerCase();
      const scan = scanLocalAgents({ env, workspaceRoot });
      const installed = scan.agents.filter((a) => a.installed);
      if (verb === undefined || verb === "scan" || verb === "list") {
        // Every login line follows the full-screen menu rule; supported shell routes remain distinct.
        return { text: importAgentsScanText(installed, env) };
      }
      if (verb !== "apply") {
        return { text: "`/import agents` shows what's importable · `/import agents apply` brings it in." };
      }
      const bundles = collectLocalAgentImportables({ env, workspaceRoot });
      const selections = {
        agents: bundles
          .filter((b) => b.installed)
          .map((b) => ({ id: b.id, credentials: false as const, mcpServers: true as const, instructions: true as const, modelPref: false as const })),
      };
      const plan = buildImportPlan(bundles, selections);
      const instrPath = path.join(workspaceRoot, ".omega", "instructions.md");
      const cmdIo = { env, cwd: workspaceRoot };
      const broughtIn: ImportedMcpServer[] = [];
      const sinks: ImportApplySinks = {
        async addMcpServer(server) {
          const existing = (() => { try { return configuredServerNames("user", cmdIo); } catch { return [] as readonly string[]; } })();
          if (existing.some((n) => n.toLowerCase() === server.name.toLowerCase())) {
            return { added: false, note: "already configured" };
          }
          // A server that is off in the other tool is not started, not even to test it.
          if (server.enabled === false) {
            addMcpServer(mcpSettingsEntry(server), "user", cmdIo);
            broughtIn.push(server);
            return { added: true, note: `off, as in the other tool · /mcp enable ${server.name}` };
          }
          const probe = await probeMcpServer(mcpSettingsEntry(server), { env });
          addMcpServer(mcpSettingsEntry(server, probe.connected), "user", cmdIo);
          broughtIn.push(server);
          return {
            added: true,
            note: probe.connected
              ? `connected (${probe.latencyMs}ms) · /mcp reconnect ${server.name} to load its tools`
              : probe.headline,
          };
        },
        async appendInstruction(instruction, agentId) {
          const ref = `local:${agentId}:${instruction.name}`;
          const start = `<!-- omega:local-import ${ref} START -->`;
          const end = `<!-- omega:local-import ${ref} END -->`;
          const existing = existsSync(instrPath) ? readFileSync(instrPath, "utf8") : "";
          if (existing.includes(start)) { return { ref }; } // idempotent — already imported
          mkdirSync(path.dirname(instrPath), { recursive: true });
          writeFileSync(instrPath, `${existing}\n${start}\n# Imported from ${agentId}: ${instruction.name}\n\n${instruction.content.trim()}\n${end}\n`, { mode: 0o600 });
          return { ref };
        },
        async reuseCredential() { return { ok: false, note: "reuse a login via /login (choose “reuse”)" }; },
        async setModelPref() { return { ok: false, note: "pick it with /model once its provider is connected" }; },
      };
      const result = await applyImportPlan(plan, sinks);
      const notes = importedServerNotes(broughtIn, scopeFile("user", cmdIo));
      const unread = bundles.flatMap((bundle) => bundle.warnings);
      return { text: [formatImportApplyResult(result), ...notes, ...unread.map((line) => `⚠ ${line}`)].join("\n") };
    },
    showDiff(argv: readonly string[], view) {
      // UI-G4 — render the working-tree (or staged/base/commit) diff into the transcript via the clean ST12 card.
      const parsed = parseReviewScope(argv.join(" "));
      const scope = parsed.mode === "freeform" ? { ...parsed, mode: "uncommitted" as const } : parsed;
      const label = scope.mode === "uncommitted" ? "working tree" : scope.mode === "staged" ? "staged" : scope.ref ?? scope.mode;
      const id = `diff-${createIdentifierSuffix()}`;
      // P2 — git runs off the event loop; the card lands when the diff does, and the UI keeps
      // rendering and reading keys meanwhile (execFileSync froze it for every diff and probe).
      void computeReviewDiff(options.workspaceRoot, scope).then((result) => {
        if (!result.ok) {
          // OMEGA-QA-008 — "not a git repository" is not a connection/configuration problem, and the
          // generic TUI-FILE-002 tail never mentioned git. git-diff-failure.ts names the actual cause.
          handlers?.onMessage({ id, role: "system", text: formatReviewDiffFailure(result, options.workspaceRoot) });
          return;
        }
        const diff = result.diff ?? "";
        if (diff.trim().length === 0) {
          handlers?.onMessage({ id, role: "system", text: result.leftOut ?? `no ${label} changes` });
          return;
        }
        // A tool card renders the diff with the ST12 file-state summary + gutter body (reuses the edit-card path).
        if (view?.(safeTuiText(diff), label) !== true) handlers?.onTool(saveLongToolOutput({ id, name: "diff", state: "ok", detail: label, output: diff, ...(view !== undefined ? { shownWhole: true as const } : {}) }, diff)); if (result.leftOut !== undefined) handlers?.onMessage({ id: `${id}-left-out`, role: "system", text: result.leftOut });
      }, (error: unknown) => {
        handlers?.onMessage({ id, role: "system", text: `/diff could not run: ${error instanceof Error ? error.message : String(error)}` });
      });
    },
    undoPlan(): UndoPlan | undefined {
      if (turnOfCommandsOnly() !== undefined) return undefined;
      return planUndo({ undoStack: structuredEditUndoStack }, { workspaceRoot: options.workspaceRoot, lastMessage, byCommands: (reply) => filesOfCommands(reply).flatMap((entry) => entry.paths) });
    },
    undoEdits(force = false, plan?: UndoPlan) {
      const say = (text: string): void => handlers?.onMessage({ id: `undo-${createIdentifierSuffix()}`, role: "system", text });
      if (plan !== undefined && !isSameUndoPlan(plan, this.undoPlan?.())) { say(UNDO_PLAN_CHANGED); return; }
      // The last message wrote files only with commands: say so and change nothing, never an older message in its place. The next /undo goes past it.
      const commandsOnly = turnOfCommandsOnly();
      if (commandsOnly !== undefined) {
        shellWriteTurns.pop();
        say(`Nothing was taken back: your last message changed ${onOneLine(named(commandsOnly.paths))} with a command, and /undo takes back only what Omega's own file tools did. /rewind --files shows these files and asks, or use git. The next /undo goes to the message before.`);
        return;
      }
      const step = stepEditHistory("undo", { undoStack: structuredEditUndoStack, redoStack: structuredEditRedoStack }, { workspaceRoot: options.workspaceRoot, wholeReply: true, force });
      // GATE-RW-205 — an empty stack still owes a next step (empty-state-next-steps.ts).
      if (step === undefined) { say(formatChatEmptyStateReceipt("undo")); return; }
      const byShell = filesOfCommands(step.reply);
      for (const entry of byShell) entry.named = true;
      say(onOneLine([describeEditStep("undo", step, plan !== undefined), ...(plan !== undefined ? [] : notesOnCommands(step, byShell.flatMap((entry) => entry.paths)))].join(" · ")));
    },
    redoEdits(force = false) {
      const say = (text: string): void => handlers?.onMessage({ id: `redo-${createIdentifierSuffix()}`, role: "system", text });
      const step = stepEditHistory("redo", { undoStack: structuredEditUndoStack, redoStack: structuredEditRedoStack }, { workspaceRoot: options.workspaceRoot, wholeReply: true, force });
      if (step !== undefined) { say(onOneLine(describeEditStep("redo", step))); return; }
      const rewound = rewindCheckpoints?.hasRestoreToRedo?.() === true ? rewindCheckpoints.redoLastRestore?.() : undefined;
      // GATE-RW-205 — with no /rewind to take back either, /redo's next step is /undo.
      if (rewound === undefined) { say(formatChatEmptyStateReceipt("redo")); return; }
      void rewound.catch((error: unknown): RewindRestoreResult => ({
        applied: false, dryRun: false, reason: "error", error: error instanceof Error ? error.message : String(error)
      })).then((result) => {
        const text = result.applied ? `↪ put back as before /rewind: ${result.diff?.entries.map((file) => file.path).join(", ") ?? "files"}`
          : `couldn't redo /rewind: ${result.error ?? result.reason ?? "unknown error"}`;
        say(text);
      });
    },

    // Browser OAuth login (the ChatGPT subscription; Anthropic is refused, F-L04-03): opens the system browser, waits for the callback, persists
    // the token. The flow's own lines — above all "If it doesn't open, paste this URL: …", the only way to finish
    // over SSH or in a container — are relayed to the transcript as system messages (never written raw to the
    // Ink screen). One browser login waits at a time: a second would race the first for the pinned callback port.
    // X03: the subscription terms are asked on the TUI's terms card (`hooks.confirmTerms`, a prompt with
    // isTty), and `hooks.onProceed` fires only once they are acknowledged, before the browser step starts.
    // The waiting step is visible and stoppable: `hooks.onWaiting` starts the TUI's status line, and
    // `cancelOAuthLogin` (Esc or `/login cancel`) aborts the flow, which closes its callback listener (or stops
    // polling) and stores nothing. A cancelled or timed-out login gives one line of its own; the flow's generic
    // "OAuth login failed" line is not relayed after it.
    async loginAzureCli() {
      const env = options.io.env ?? process.env;
      const result = await readAzureCliCredential({ env });
      if (!result.ok || result.credential === undefined) {
        return { ok: false, reason: result.reason ?? "Azure CLI sign-in did not complete." };
      }
      const store = keyStore();
      await store.setCredential(result.credential); loggedInHere("azure");
      persistDefaultUserChatBackend(keyHomesAtStart.base, "azure", defaultModelForVendor("azure", "oauth"), { onlyIfUnset: true });
      handlers?.onModelOptions(modelOptions());
      return { ok: true, vendor: "azure" };
    },

    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginWaitHooks) {
      const v = vendor.trim().toLowerCase() as ConnectVendor;
      const refusal = oauthLoginGate.begin(v);
      if (refusal !== undefined) {
        return { ok: false, reason: refusal };
      }
      const env = options.io.env ?? process.env;
      const waiting = oauthLoginWaitInfo(v, env);
      const signal = oauthLoginGate.signal();
      let failure: OAuthLoginFailure | undefined;
      const store = keyStore();
      let relayed = 0;
      const onProceed = hooks?.onProceed;
      const onWaiting = hooks?.onWaiting;
      const login = createTuiOAuthLoginIo({
        vendor: v,
        hooks: {
          ...(hooks?.confirmTerms !== undefined ? { confirmTerms: hooks.confirmTerms } : {}),
          onProceed: () => {
            onProceed?.();
            try { if (oauthLoginCanWait(v, env)) onWaiting?.(waiting); } catch { /* the status line must never fail the login */ }
          },
        },
        emit: (line) => {
          // After a cancel or a timeout the TUI says what happened in one line of its own.
          if (signal?.aborted === true || failure?.kind === "cancelled" || failure?.kind === "timeout" || failure?.words !== undefined) { return; }
          relayed += 1;
          handlers?.onMessage({ id: `oauth-login-${createIdentifierSuffix()}-${relayed}`, role: "system", text: line });
        }
      });
      const cancelledResult = () => ({ ok: false, cancelled: true, reason: formatLoginCancelledLine(waiting) });
      try {
        // Acknowledged earlier for THIS vendor: no question will be asked, so the OAuth step starts now.
        if (isTosAcknowledgedForVendor(await store.load(), v)) { login.proceed(); }
        // The opener is passed explicitly (the same default), so the browser step is this module's import.
        const code = await loginViaOAuth(
          store,
          v,
          { ...login.io, env, openBrowser: defaultOpenBrowser },
          {
            ...(signal !== undefined ? { signal } : {}),
            ...(v === "vertex" ? { forceAdc: true } : {}),
            ...(waiting.flow === "browser" ? { timeoutMs: OAUTH_BROWSER_LOGIN_TIMEOUT_MS } : {}),
            onFailure: (reported) => { failure = reported; },
          }
        );
        if (code === 0) { loggedInHere(v);
          await knownSecretValues(env).catch(() => undefined);
          if (activeProvider.trim().toLowerCase() === v || activeCredentialVendor.trim().toLowerCase() === v) {
            activeCredentialInvalidatedReason = undefined;
          }
          handlers?.onModelOptions(modelOptions());
          const models = v !== "github-copilot" ? undefined : await askCopilotModels();
          return { ok: true, vendor: v, ...(models !== undefined ? { models } : {}) };
        }
        if (signal?.aborted === true || failure?.kind === "cancelled") {
          return cancelledResult();
        }
        if (login.declined()) {
          return { ok: false, declined: true, reason: TERMS_DECLINED_LINE };
        }
        if (failure?.kind === "timeout") {
          return {
            ok: false,
            timedOut: true,
            reason: formatLoginTimedOutLine(waiting, waiting.flow === "browser" ? OAUTH_BROWSER_LOGIN_TIMEOUT_MS : undefined),
          };
        }
        return { ok: false, reason: failure?.words !== undefined ? signInFailureLine(waiting.label, failure.words) : safeTuiError("TUI-AUTH-001", "Browser login") };
      } catch {
        if (signal?.aborted === true) {
          return cancelledResult();
        }
        return { ok: false, reason: safeTuiError("TUI-AUTH-001", "Browser login") };
      } finally {
        oauthLoginGate.end();
      }
    },

    cancelOAuthLogin() {
      if (newKeyWait !== undefined) { newKeyWait.abort(); newKeyWait = undefined; return { cancelled: true }; }
      const vendor = oauthLoginGate.cancel();
      return vendor === undefined ? { cancelled: false } : { cancelled: true, vendor };
    },

    async loginClaudeCode() {
      const effectiveEnv = options.io.env ?? process.env;
      const status = await probeClaudeCodeAuthStatus({ env: effectiveEnv });
      claudeCodeAuthProbed = status;
      handlers?.onModelOptions(modelOptions());
      if (!status.installed) {
        return { ok: false, reason: status.reason ?? "Claude Code (`claude`) was not found on PATH." };
      }
      if (!status.loggedIn) {
        return {
          ok: false,
          reason:
            `Claude Code is installed at ${status.binaryPath}, but not signed in yet. ` +
            "Run `claude auth login --claudeai` (or `omega login --reuse`) in a terminal, then pick Claude Code again."
        };
      }
      const store = new OmegaConnectStore({ env: effectiveEnv });
      const replaceQuarantinedAnthropic = await hasOnlyQuarantinedAnthropicCredential(store, effectiveEnv);
      persistDefaultUserChatBackend(
        store.dir,
        CLAUDE_CODE_BACKEND,
        CLAUDE_CODE_DEFAULT_MODEL,
        { onlyIfUnset: true, ...(replaceQuarantinedAnthropic ? { replaceIfBackend: "anthropic" } : {}) }
      );
      handlers?.onModelOptions(modelOptions());
      return { ok: true, vendor: CLAUDE_CODE_BACKEND };
    },

    setSocietyMode(on: boolean) {
      workflowRouteState.reset();
      societyModeOn = on;
      societyElasticMode = false; // switching to the fixed-roster path clears elastic routing
      societyAutoMode = false; // explicit on/off and auto are mutually exclusive
    },

    setSocietyAuto(on: boolean) {
      workflowRouteState.reset();
      societyAutoMode = on;
      societyElasticMode = false;
      if (on) { societyModeOn = false; }
    },

    // Phase ELASTIC / EL1 — route turns through the elastic fork–join. Implies society routing is ON (so the gate
    // engages) and not auto; `setSocietyMode`/`setSocietyAuto` clear it again.
    setSocietyElastic(on: boolean) {
      workflowRouteState.reset();
      societyElasticMode = on;
      societyModeOn = on;
      if (on) { societyAutoMode = false; }
    },

    societyMode() {
      return societyModeOn || societyAutoMode || societyElasticMode; // "is society routing active at all" (back-compat boolean)
    },

    societyRoutingMode() {
      return describeSocietyRoutingMode(societyModeOn, societyAutoMode, societyElasticMode);
    },

    workflowMode() {
      return resolveChatWorkflowRouteMode({
        override: workflowRouteState.getMode(),
        societyModeOn,
        societyAutoMode,
        societyElasticMode,
      });
    },

    setWorkflowMode(mode: ChatWorkflowRouteOverride) {
      workflowRouteState.setMode(mode);
    },

    // R17 — see/set the society depth + agent budget live (`/society-config`), closing the launch-args-only gap.
    societyConfig() {
      return {
        depth: societyDepth ?? 2, // runSocietyChatTurn's default when unset
        ...(societyBudget?.maxAgents !== undefined ? { maxAgents: societyBudget.maxAgents } : {}),
        ...(societyBudget?.maxDepth !== undefined ? { maxDepth: societyBudget.maxDepth } : {}),
        ...(societyMemberCopies ? { memberCopies: true } : {}),
      };
    },

    // The opt-in member copies (`/society-config member-copies on|off`): members of the next society turn work in
    // their own copies, and one approval card guards the workspace at the end of the turn.
    setSocietyMemberCopies(on: boolean) {
      societyMemberCopies = on;
      return societyMemberCopies;
    },

    setSocietyDepth(n: number) {
      // Any depth of at least 0 (Infinity for unlimited): the run's member limit and budgets bound a deep tree.
      const clamped = Math.max(0, Math.floor(n));
      societyDepth = clamped;
      return clamped;
    },

    setSocietyAgents(n: number) {
      const clamped = Math.max(1, Math.floor(n));
      societyBudget = { ...(societyBudget ?? {}), maxAgents: clamped };
      return clamped;
    },

    // Phase Y — named permission mode get/set + Shift+Tab cycle (Phase W).
    permissionMode() {
      return permissionModeFn();
    },

    setPermissionMode(mode: ChatPermissionMode) {
      if (startupFailure !== undefined) return;
      dropTaskPermissionScope(); if (!ready) { startupPermissions.hold(`/mode ${mode}`); return; } startupPermissions.supersede(["mode"]);
      refusedTeamChanges.lift(); setPermissionModeImpl(mode); if (mode === "default") endEditAnswersFn(); // chosen on purpose: every edit asks again
    },

    setTaskPermissionMode() {
      if (startupFailure !== undefined) return { ok: false, reason: "permission mode requires an active session." };
      return beginOperatorTaskPermissionMode();
    },

    skillsNotUsed: () => (liveLearnedSkills === undefined ? undefined : skillsNotUsed(liveLearnedSkills)),
    standingYeses: () => { const state = answersFn(); return state === undefined ? [] : standingYeses({ workspaceRoot: options.workspaceRoot, state }); },
    takeBackYes(yes) {
      const state = answersFn(); if (state === undefined) return "";
      const says = endStandingYes({ workspaceRoot: options.workspaceRoot, state }, yes);
      handlers?.onStatus({}); // the row at the bottom counts what stands
      return says;
    },
    permissionModePending: () => !ready && startupFailure === undefined, cyclePermissionMode(): ChatPermissionMode | undefined {
      const current = ready ? permissionModeFn() : startupPermissions.mode();
      if (startupFailure !== undefined) return current;
      const idx = CHAT_PERMISSION_CYCLE.indexOf(current);
      // From full-access (not in the cycle) or an unknown state, land on the first cycle entry; else step forward.
      const next = idx < 0 ? CHAT_PERMISSION_CYCLE[0]! : CHAT_PERMISSION_CYCLE[(idx + 1) % CHAT_PERMISSION_CYCLE.length]!;
      dropTaskPermissionScope(); if (!ready) { startupPermissions.hold(`/mode ${next}`); return undefined; } startupPermissions.supersede(["mode"]);
      refusedTeamChanges.lift(); setPermissionModeImpl(next); if (next === "default") endEditAnswersFn();
      return next;
    },

    browserAutonomy(): "auto" | "approve" {
      return ready ? browserAutonomyFn() : startupPermissions.browser();
    },

    setBrowserAutonomy(mode: "auto" | "approve") {
      if (startupFailure !== undefined) return; if (!ready) { startupPermissions.hold(`/browser ${mode}`); return; } startupPermissions.supersede(["browser"]);
      setBrowserAutonomyImpl(mode);
    },

    askedAtStart: () => startAsked(startupFailure, activeBootArgs), hasStartupFailure(): boolean {
      return startupFailure !== undefined;
    },

    awaitsModelChoice,

    // With the automatic choice the message may still go to another model, which is asked about then.
    modelRuleRefusal: () => autoModelMode ? undefined : rulesInUse.refusal(liveInnerProvider),

    keyHomeInUse: (vendor) => signedOutVendors.has(keyHomeId(vendor)) ? undefined : keyHomeInUse(vendor).keyHome, // kept: after the sign-out the chat still looks there

    async invalidateCredentials(removedVendors: readonly string[]) {
      for (const vendor of removedVendors.includes("all") ? [...keyChecks.keys()] : removedVendors) dropKeyCheck(vendor);
      for (const vendor of removedVendors) { signedOutVendors.add(keyHomeId(vendor)); loginsHere.delete(keyHomeId(vendor)); } if (removedVendors.includes("all")) loginsHere.clear(); signedOutProviders.signOut(removedVendors.includes("all") ? [...removedVendors, ...providersWithKeys()] : removedVendors); // the next /logout is for the key that is left
      const controllerEnv = options.io.env ?? process.env;
      const before = providerCredential(liveInnerProvider), answering = modelTurnActive;
      await signedOutGate.recheck(); // stops what still sends a removed key: the answer, helpers, background work, the memory
      const clearActive = async (): Promise<{ invalidatedActive: boolean; note?: string }> => {
      handlers?.onModelOptions(modelOptions());
      const normalizedRemoved = new Set(removedVendors.map((v) => v.trim().toLowerCase()).filter((v) => v.length > 0));
      const activeLower = activeProvider.trim().toLowerCase();
      const credVendorLower = activeCredentialVendor.trim().toLowerCase();
      const backendLower = activeBackend.trim().toLowerCase();
      const affectsActive =
        normalizedRemoved.has("all") ||
        normalizedRemoved.has(activeLower) ||
        normalizedRemoved.has(credVendorLower) ||
        normalizedRemoved.has(backendLower) ||
        ((activeLower === "gateway" || credVendorLower === "gateway" || backendLower === "gateway") && (normalizedRemoved.has("gateway") || normalizedRemoved.has("future-agi")));
      if (!affectsActive || sessionUsesInjectedProvider || !isCredentialCheckedVendor(activeCredentialVendor)) {
        return { invalidatedActive: false };
      }
      const nextSnap = await resolveLiveCredentialSnapshot(activeCredentialVendor, controllerEnv).catch(() => undefined);
      if (nextSnap === undefined || !nextSnap.present) {
        liveProvider = undefined;
        committedLiveProvider = undefined;
        activeCredentialSnapshot = undefined;
        activeCredentialInvalidatedReason = `Credentials for "${activeCredentialVendor}" were signed out or removed. Run /login ${activeCredentialVendor} or /model to choose another configured provider.`;
        handlers?.onStatus({ statusLabel: "signed out — /login to reconnect" });
        return {
          invalidatedActive: true,
          note: "active session credentials cleared — use /login or /model to connect a provider."
        };
      }
      if (activeCredentialSnapshot === undefined || nextSnap.fingerprint !== activeCredentialSnapshot.fingerprint) {
        const rebound = await resolveTuiProviderRebind({
          vendor: activeCredentialVendor,
          model, modelRoute: activeModelRoute,
          env: controllerEnv,
          workspaceRoot: options.workspaceRoot,
          ...(options.io.fetch !== undefined ? { fetch: options.io.fetch } : {})
        });
        if (rebound.ok) {
          const policyRefusal = permittedRebind(rebound.rebind, "Model rebind") ?? await otherCredentialRefusal(rebound.rebind);
          if (policyRefusal !== undefined) {
            liveProvider = undefined;
            committedLiveProvider = undefined;
            activeCredentialSnapshot = undefined;
            activeCredentialInvalidatedReason = policyRefusal;
            handlers?.onStatus({ statusLabel: awaitsModelChoice() ? "signed out — /login to reconnect" : "blocked by managed policy" });
            return {
              invalidatedActive: true,
              note: `active session credentials cleared — ${policyRefusal}`
            };
          }
          await bindLiveProviderRebind(rebound.rebind);
          activeCredentialSnapshot = nextSnap;
          return {
            invalidatedActive: true,
            note: "removed key cleared from the active session (switched to remaining credential)."
          };
        }
        liveProvider = undefined;
        committedLiveProvider = undefined;
        activeCredentialSnapshot = undefined;
        activeCredentialInvalidatedReason = rebound.reason;
        handlers?.onStatus({ statusLabel: "signed out — /login to reconnect" });
        return {
          invalidatedActive: true,
          note: "active session credentials cleared — use /login or /model to connect a provider."
        };
      }
      return { invalidatedActive: false };
      };
      const cleared = await clearActive();
      const stopped = answering && before !== undefined && !(await signedOutGate.allows(before));
      const now = liveProvider === undefined ? undefined : providerCredential(liveInnerProvider);
      const vendors = new Set([...removedVendors, ...(removedVendors.includes("all") && now !== undefined ? [now.vendor] : [])]
        .filter((vendor) => vendor !== "all").map((vendor) => vendorForBackend(vendor) ?? vendor));
      const left = [...vendors].flatMap((vendor) => {
        const variable = environmentKeyName(vendor, controllerEnv);
        if (variable === undefined || (cleared.invalidatedActive && liveProvider === undefined)) return [];
        return now?.vendor === vendor && now.source === "env"
          ? [`This chat still uses ${variable} from the environment; unset it and start omega again to stop that.`]
          : [`${variable} is still set in the environment, so ${vendor} stays available here.`];
      });
      const files = (await Promise.all([...vendors].map(async (vendor) => (await providerKeyFiles(keyHomeInUse(vendor).keyHome ?? keyStore().dir, vendor, VENDOR_PROFILES[vendor as ConnectVendor]?.aliases ?? []))
        .map((file) => keyFileLeftNote(vendor, file, now?.vendor === vendor && now.source === "key-file", environmentKeyName(vendor, controllerEnv)))))).flat();
      const notes = [...(stopped ? ["The running answer stops here; its text so far is kept."] : []), ...(cleared.note !== undefined ? [cleared.note] : []), ...left, ...files];
      return { invalidatedActive: cleared.invalidatedActive, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
    },

    async retryStart(overrideVendor?: string, overrideModel?: string): Promise<{ ok: boolean; reason?: string }> {
      if (stopped) {
        return { ok: false, reason: "Session is stopping." };
      }
      if (retryInFlight) {
        return { ok: false, reason: "Session startup is already in progress." };
      }
      if (startupFailure === undefined) {
        return { ok: true };
      }
      // Only a REFUSED start (backend/model/credential) is safe to run again in process: it returns
      // before anything is built. A THROWN start may already have opened the society brain, MCP
      // bridges, the tool runtime or the browser; a second start() would reassign them without
      // closing them, so that session is restarted from the shell instead.
      if (startupFailure.code !== TUI_STARTUP_REFUSED_CODE) {
        return {
          ok: false,
          reason: "This session never finished starting and cannot be restarted in place. Restart: omega chat",
        };
      }
      const h = handlers;
      if (h === undefined) {
        return { ok: false, reason: "Controller has not been mounted yet." };
      }
      retryInFlight = true;
      try {
        if (overrideVendor !== undefined && overrideVendor.trim().length > 0) {
          const typed = overrideModel ?? (askedOf(overrideVendor, argsAsked(startupFailure, activeBootArgs))?.model === undefined ? undefined : valueAfter(activeBootArgs, "--model"));
          const cleaned: string[] = [];
          for (let i = 0; i < activeBootArgs.length; i += 1) {
            const a = activeBootArgs[i]!;
            if (a === "--backend" || a === "--model") {
              i += 1;
              continue;
            }
            if (a.startsWith("--backend=") || a.startsWith("--model=")) {
              continue;
            }
            cleaned.push(a);
          }
          activeBootArgs = [...cleaned, "--backend", overrideVendor.trim(), ...(typed !== undefined ? ["--model", typed] : [])];
        }
        startupFailure = undefined;
        await controller.start(h);
        const nextFailure = (): StartupFailureCard | undefined => startupFailure;
        const failedAgain = nextFailure();
        if (failedAgain !== undefined) {
          return { ok: false, reason: failedAgain.summary };
        }
        return { ok: true };
      } finally {
        retryInFlight = false;
      }
    },

    syncDisplayPreferences(prefs: TuiDisplayPreferences) {
      displayPreferences = prefs;
      applyDisplayPreferencesFn();
    },

    listProcesses(): readonly RunningProcess[] {
      return buildProcessSnapshot !== undefined ? aggregateProcesses(buildProcessSnapshot()) : [];
    },

    answerLinkWorkspaces(): readonly string[] {
      return backgroundRuntime?.tasks
        .slice()
        .reverse()
        .flatMap((task) => task.worktree?.path === undefined ? [] : [task.worktree.path]) ?? [];
    },

    async listProcessesAsync(): Promise<readonly RunningProcess[]> {
      return buildProcessSnapshotAsync !== undefined
        ? aggregateProcesses(await buildProcessSnapshotAsync())
        : [];
    },

    // R14 — deliberate user-facts only (overview chip / `/forget` selection). `/memory` uses
    // inspectProjectMemory so conventions and session notes do not look vanished.
    keptRules: chatRules(options.io.env ?? process.env, options.workspaceRoot, resolveChatUserId(options.args)),
    followFacts: async (facts) => makeRulesOf(memoryStore!, factScope(), controller.keptRules!, facts),
    async recallUserFacts(): Promise<readonly string[]> {
      if (memoryStore === undefined) return [];
      try {
        return userFactContents(await asThePerson(() => listProjectMemoryRecords(memoryStore!, {
          projectId: workspaceId,
          sessionId: currentSessionId(),
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {})
        })));
      } catch {
        return [];
      }
    },

    async inspectProjectMemory(): Promise<string> {
      if (memoryStore === undefined) await memoryOpened;
      if (memoryStore === undefined) return "💭 memory isn't available in this session.";
      try {
        const records = await asThePerson(() => listProjectMemoryRecords(memoryStore!, {
          projectId: workspaceId,
          sessionId: currentSessionId(),
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {})
        }));
        return formatTuiMemoryBoard(records, {
          ...(liveLivingMemory !== undefined ? { livingMemory: liveLivingMemory.telemetry() } : {})
        });
      } catch (error) {
        return `💭 ${memoryFileProblem(error)?.text ?? "couldn't read memory just now."}`;
      }
    },

    async searchProjectMemory(query: string): Promise<string> {
      if (memoryStore === undefined) await memoryOpened;
      if (memoryStore === undefined) return "💭 memory isn't available in this session.";
      const needle = query.trim();
      if (needle.length === 0) {
        return "◇ /recall <query> searches project memory. Example: /recall payment";
      }
      try {
        const hits = await asThePerson(() => searchProjectMemoryRecords(memoryStore!, needle, {
          projectId: workspaceId,
          sessionId: currentSessionId(),
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {})
        }));
        return formatTuiMemorySearch(needle, hits);
      } catch (error) {
        return `◇ ${memoryFileProblem(error)?.text ?? "couldn't search memory just now."}`;
      }
    },

    // D4 — first-class VERIFIABLE remember (`/remember <fact>`): write a deliberate user-fact directly to the
    // governed store (same record shape the model's `remember` tool uses) and READ IT BACK before reporting
    // success, so the receipt never lies over a lost write. Symmetric with `forgetUserFact`. Never throws.
    async rememberUserFact(fact: string): ReturnType<typeof rememberVerifiedUserFact> {
      if (memoryStore === undefined) await memoryOpened;
      if (memoryStore === undefined) return { ok: false, content: fact.trim() };
      const result = await rememberVerifiedUserFact(memoryStore, fact, {
        projectId: workspaceId,
        sessionId: currentSessionId(),
        agentId: CHAT_AGENT_ID,
        ...(userId !== undefined ? { userId } : {})
      }, "tui-remember");
      if (result.ok) {
        lastRecallSig = "";
      }
      return result;
    },

    // R16 — the continual-improvement differentiator, made visible (`/skills`): the tools the society has forged for
    // ITSELF and persisted (admission-gated, tests passed). They load at start + compound across sessions. `load()`
    // is already filtered to admitted tools that carry tests. Never throws.
    listForgedSkills(): readonly { readonly name: string; readonly description: string }[] {
      if (strictTaskToolCap || !omegaStoresTrusted()) return [];
      try {
        return forgedToolStore.load().map((t) => ({ name: t.name, description: t.description }));
      } catch {
        return [];
      }
    },
    listLearnedSkills: () => learnedSkillRows(liveLearnedSkills, true),
    listSkillMentionNames: () => [...new Set((liveLearnedSkills?.entries ?? [])
      .map((entry) => sanitizeSkillToken(entry.name))
      .filter((name): name is string => name !== undefined))],

    // R15 — first-class VERIFIABLE forget (`/forget <query>`): erase the user-facts matching the query and return a
    // proof (SHA-256 of the erased content, re-read-confirmed absent). Capped so a fuzzy query can't wipe the store.
    // Only deletes DELIBERATE user-facts (consistent with what `/memory` shows). A memory that cannot be read (e.g. a refused
    // read of a hard-linked document) rejects with a fixed value-free note, not an empty list: the facts may still be stored.
    async previewForgetUserFact(query: string): Promise<readonly { readonly content: string; readonly derived: boolean }[]> {
      if (memoryStore === undefined) await memoryOpened;
      if (memoryStore === undefined || query.trim().length === 0) return [];
      try {
        const plan = await asThePerson(() => planForgetTargets(memoryStore!, query, {
          projectId: workspaceId,
          sessionId: currentSessionId(),
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {})
        }));
        const derivedIds = new Set(plan.derived.map((r) => r.id));
        if (plan.all.length === 0) { await tellNamedUserMatches(query); await tellChatsWithWords(query); }
        return plan.all.map((r) => ({ content: r.content, derived: derivedIds.has(r.id) }));
      } catch (error) {
        throw memoryFileProblem(error) !== undefined ? error : new Error(FORGET_READ_FAILED_NOTE);
      }
    },

    async forgetUserFact(query: string, isWhole = false): Promise<readonly { readonly content: string; readonly proofSha256: string; readonly verified: boolean; readonly files?: readonly string[] }[]> {
      if (memoryStore === undefined) await memoryOpened;
      if (memoryStore === undefined || query.trim().length === 0) return [];
      try {
        const report = await asThePerson(() => forgetUserFactsReport(memoryStore!, query, {
          projectId: workspaceId,
          sessionId: currentSessionId(),
          agentId: CHAT_AGENT_ID,
          ...(userId !== undefined ? { userId } : {})
        }, { isWhole, brain, tell: (line) => handlers?.onMessage({ id: `forget-${createIdentifierSuffix()}`, role: "system", text: `◇  ${line}` }) }));
        if (report.snapshots !== undefined && report.snapshots.length > 0) {
          lastForgottenRecords = [...report.snapshots];
        }
        if (report.erased.length > 0) {
          lastRecallSig = ""; dropTurnWork(history); void queueTranscriptSave(); // the steps of a stopped turn can hold the fact, too
        }
        await tellNamedUserMatches(query);
        if (report.erased.length === 0 && report.failed.length === 0) await tellChatsWithWords(query);
        for (const one of report.failed) handlers?.onMessage({ id: `forget-failed-${createIdentifierSuffix()}`, role: "system", text: `◇  Not forgotten, still stored: ${one.content}. Why: ${one.reason}.` });
        if (report.erased.length === 0 && report.failed.length > 0) throw new Error(NOTHING_ERASED);
        const lines = [...(report.fileLines ?? []), ...(report.leftLines ?? [])];
        return lines.length === 0 ? report.erased : report.erased.map((item) => ({ ...item, files: lines }));
      } catch (error) {
        throw memoryFileProblem(error) !== undefined || (error instanceof Error && error.message === NOTHING_ERASED) ? error : new Error(FORGET_READ_FAILED_NOTE);
      }
    },

    async undoForgetUserFact(): Promise<readonly { readonly content: string; readonly id: string }[]> {
      if (memoryStore === undefined || lastForgottenRecords.length === 0) return [];
      const toRestore = [...lastForgottenRecords];
      const { restored, failed } = await asThePerson(() => restoreForgottenRecords(memoryStore!, toRestore, {
        projectId: workspaceId,
        sessionId: currentSessionId(),
        agentId: CHAT_AGENT_ID,
        ...(userId !== undefined ? { userId } : {})
      }));
      lastForgottenRecords = toRestore.filter(({ id }) => failed.some((one) => one.id === id)); // what is back is not put back twice
      if (restored.length > 0) lastRecallSig = "";
      for (const one of failed) handlers?.onMessage({ id: `forget-undo-${createIdentifierSuffix()}`, role: "system", text: `◇  Not put back: ${one.content}. Why: ${one.reason}.` });
      return restored;
    },

    setAddressee(solver: string | undefined) {
      addressee = solver !== undefined && solver.trim().length > 0 ? solver.trim() : undefined;
    },

    addressee() {
      return addressee;
    },

    listConnectors() {
      return listConnectors("user", { env: options.io.env ?? process.env, cwd: options.workspaceRoot });
    },

    async addConnector(id: string) {
      if (stopped || options.headless === true || connectorSetup !== undefined) {
        return { ok: false, note: "Finish or cancel the active operation before connector setup; nothing saved." };
      }
      const setup = new AbortController();
      connectorSetup = setup;
      try {
        return (await withTuiQuestionSession({ signal: setup.signal }, async (session) => {
          try {
            const res = await addConnectorWithPrompt(id, async (field) => session.readLine((origin) => {
              connectorSettingPrompt = `${origin} · ${field.label} (${field.name}, non-secret setting)${field.help ? `\n${field.help}` : ""}\nEnter a value to save this connector; Esc cancels without saving.`;
            }), "user", { env: options.io.env ?? process.env, cwd: options.workspaceRoot });
            return { ok: res.ok, ...(res.note !== undefined ? { note: res.note } : {}) };
          } finally {
            connectorSettingPrompt = undefined;
          }
        })) ?? { ok: false, note: "Connector setup cancelled; nothing saved." };
      } catch {
        return { ok: false, note: "Connector setup could not be saved. Check your config and try again." };
      } finally {
        connectorSetup = undefined;
      }
    },

    // Phase MCP slice 1: REAL in-chat add of an arbitrary MCP server. Mirrors addConnector — writes the SAME
    // ~/.omega/config.json the runtime loads, through the same `addMcpServer` writer `omega mcp add` uses.
    // Governance: forced `trusted:false` (gated) so the new server's tools require approval; this path is only
    // reachable from a human-typed slash (no model/tool path reaches slash dispatch — see DESIGN-MCP-add-server.md).
    // HONEST scope: the MCP bridge loads tools at startup, so the config is written live but the tools appear on
    // the next chat start (in-session `/mcp reconnect` is receipt-only) — the returned note says exactly that.
    addMcpServer(entry: McpServerEntry) {
      const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
      const name = entry.name.trim();
      if (name.length === 0) return { ok: false, note: "a server name is required" };
      const existing = (() => {
        try { return configuredServerNames("user", cmdIo); } catch { return [] as readonly string[]; }
      })();
      if (existing.some((n) => n.toLowerCase() === name.toLowerCase())) {
        return { ok: false, note: `an MCP server named "${name}" is already configured` };
      }
      const gated: McpServerEntry = { ...entry, name, trusted: false };
      addMcpServer(gated, "user", cmdIo);
      const target = gated.url ? `${gated.url} (http)` : `${gated.command ?? "?"}${gated.args && gated.args.length ? " " + gated.args.join(" ") : ""}`;
      return {
        ok: true,
        note: `added "${name}" → ${target} (gated). Run /mcp reconnect ${name} to load its tools now — no restart.`
      };
    },

    // W2-06 — probe-first `/mcp add`: connect + list the server's REAL tools BEFORE any config
    // write. Success saves the entry (gated) and returns the bridge-now offer the App renders
    // (`connected (Nms) · N tools — bridge now? [Y/n/select]`); failure saves it DISABLED
    // (`enabled:false`, config kept) so a broken server never half-loads at startup — the receipt
    // carries the classified fix plus the real recovery commands (`/mcp enable`, `omega mcp test`).
    // Same governance as `addMcpServer` above: human-typed slash only, forced `trusted:false`.
    async probeAddMcpServer(entry: McpServerEntry): Promise<McpAddProbeOutcome> {
      const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
      const name = entry.name.trim();
      if (name.length === 0) return { ok: false, connected: false, note: "a server name is required" };
      const existing = (() => {
        try { return configuredServerNames("user", cmdIo); } catch { return [] as readonly string[]; }
      })();
      if (existing.some((n) => n.toLowerCase() === name.toLowerCase())) {
        return { ok: false, connected: false, note: `an MCP server named "${name}" is already configured` };
      }
      const gated: McpServerEntry = { ...entry, name, trusted: false };
      const probe = await probeMcpServer(gated, {
        env: options.io.env ?? process.env,
        ...(options.io.mcpClientFactory !== undefined ? { mcpClientFactory: options.io.mcpClientFactory } : {})
      });
      if (!probe.connected) {
        addMcpServer({ ...gated, enabled: false }, "user", cmdIo);
        return { ok: true, connected: false, name, note: formatMcpAddProbeNote(name, probe) };
      }
      addMcpServer(gated, "user", cmdIo);
      return {
        ok: true,
        connected: true,
        name,
        toolCount: probe.toolCount,
        toolNames: probe.toolNames,
        latencyMs: probe.latencyMs,
        note: formatMcpAddProbeNote(name, probe)
      };
    },

    // MCP.4 — load a configured-but-not-yet-bridged server's tools into THIS running session (no restart). With no
    // target, connects every configured server not yet loaded. Returns an honest note (added N tools / already
    // connected / unavailable). The actual re-bridge runs in `applyMcpReconnect`, assigned once the session is ready.
    async reconnectMcp(target?: string): Promise<{ readonly ok: boolean; readonly note: string }> {
      return applyMcpReconnect === undefined
        ? { ok: false, note: "the chat session is still starting — try again in a moment" }
        : applyMcpReconnect(target);
    },

    async reauthMcp(target: string): Promise<{ readonly ok: boolean; readonly note: string }> {
      return applyMcpReauth === undefined
        ? { ok: false, note: "the chat session is still starting — try again in a moment" }
        : applyMcpReauth(target);
    },

    // Probe one configured server and return a risk-graded checklist for the TUI.
    async mcpToolSelection(target: string) {
      const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
      const server = configuredServers("user", cmdIo).find((candidate) => candidate.name.toLowerCase() === target.trim().toLowerCase());
      if (server === undefined) return { ok: false, note: `no configured MCP server named "${target}" — /mcp list shows what's configured` };
      const probe = await probeMcpServer(server, {
        env: options.io.env ?? process.env,
        ...(options.io.mcpClientFactory !== undefined ? { mcpClientFactory: options.io.mcpClientFactory } : {})
      });
      if (!probe.connected) return { ok: false, note: probe.headline, server: server.name };
      const selection: McpToolSelectionConfig = {
        ...(server.enabledTools !== undefined ? { enabledTools: server.enabledTools } : {}),
        ...(server.disabledTools !== undefined ? { disabledTools: server.disabledTools } : {})
      };
      return { ok: true, note: `loaded ${probe.toolCount} tools from "${server.name}"`, server: server.name, items: buildMcpToolChecklist(probe.toolNames, selection), selection };
    },

    // Persist only the per-tool fields and immediately re-bridge the named server.
    async setMcpToolSelection(target: string, selection: McpToolSelectionConfig) {
      const cmdIo = { env: options.io.env ?? process.env, cwd: options.workspaceRoot };
      const { setMcpServerToolSelection } = await import("../../mcp-command.js");
      const saved = setMcpServerToolSelection(target, selection, "user", cmdIo);
      if (!saved.found) return { ok: false, note: `no configured MCP server named "${target}" — /mcp list shows what's configured` };
      if (applyMcpReconnect === undefined) return { ok: true, note: `saved "${saved.name}" tool selection; it applies on the next chat start` };
      const reconnected = await applyMcpReconnect(saved.name);
      return { ok: reconnected.ok, note: reconnected.ok ? `✓ saved "${saved.name}" tool selection. ${reconnected.note}` : `saved "${saved.name}" tool selection, but live re-bridge failed: ${reconnected.note}` };
    },

    async trustMcpSurface(target: string): Promise<{ readonly ok: boolean; readonly note: string }> {
      return applyMcpTrust === undefined
        ? { ok: false, note: "the chat session is still starting — try again in a moment" }
        : applyMcpTrust(target);
    },

    async listSessions() {
      return listSessionsFn();
    },
    listOtherFolderChats: () => otherFolderChats({ workspaceRoot: options.workspaceRoot, env: options.io.env ?? process.env }),
    async openOtherFolderChat(chat) {
      if (stopped || modelTurnActive || busyPeriodHolderLabel() !== undefined || postTurnFold.inFlight()) return "Omega still works here. Stop it with Esc, or wait, then open the other chat.";
      if (turnQueue.snapshot().items.length > 0) return "Messages still wait to be sent here. Send them or take them out first, then open the other chat.";
      const reason = await openChatInItsFolder({ chat, launchArgs: options.args, io: options.io, env: options.io.env ?? process.env, mode: permissionModeFn() });
      if (reason !== undefined) return reason;
      if (runningShellJobs().length > 0) handlers?.onMessage({ id: `ends-${createIdentifierSuffix()}`, role: "system", text: "Ending what still runs here…" });
      await endShellJobs().catch(() => undefined);
      controller.stop(); // the other chat gets the terminal once this one is saved and gone
      return undefined;
    },
    currentSessionId: () => currentSessionId(), // the live view (`omega sessions --live`) names the session

    async loadSessionTranscript(id: string) {
      return loadTranscriptFn(id);
    },

    // I4: list a directory's entries (file/dir, sandbox-governed) for `@`-path mention completion. Uses the
    // SAME `mentionSandbox` that `resolveFileMentions` attaches from on submit, so a completed path always
    // round-trips to real file context. Excludes git-ignored paths by default so ignored artifacts are not
    // offered ahead of intended source files. Empty until startup wires the sandbox.
    findPaths: chatProjectFiles(options.workspaceRoot, () => mentionSandbox).find,
    async listPathEntries(dir: string) {
      if (mentionSandbox === undefined) {
        return [];
      }
      const sandbox = mentionSandbox;
      const entries = await listMentionPathEntries(dir, (rel) => sandbox.listFiles(rel));
      if (entries.length === 0) return entries;
      const normalizedDir = dir.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
      const relPaths = entries.map((e) => (normalizedDir === "" || normalizedDir === "." ? e.name : `${normalizedDir}/${e.name}`));
      const ignored = await gitCheckIgnoredPaths(options.workspaceRoot, relPaths);
      if (ignored.size === 0) return entries;
      return entries.filter((_entry, idx) => !ignored.has(relPaths[idx]!));
    },

    async previewInputCost(input: string) {
      if (mentionSandbox === undefined) return undefined;
      const routeVendor = liveProvider?.route?.providerId;
      const price = chatModelPrice(activeProviderId, routeVendor);
      return estimateInputPreview(input, mentionSandbox, price, price === undefined ? "price unknown for this model" : undefined);
    },

    sessionTitle() {
      return sessionTitleFn();
    },
    filesLeftAs(files) {
      return howFilesAreLeft({ undoStack: structuredEditUndoStack, redoStack: structuredEditRedoStack, reply: () => editReply }, options.workspaceRoot, files);
    },
    openChat() {
      return sessionRecordId === undefined ? undefined : { id: currentSessionId(), firstMessage: () => chatSessionFirstMessage(history) };
    }, noteViewCleared() { /* `/clear` tidies the screen: what the person allowed in this chat stays (it ends with `/clear context` and `/new`). */ },

    stop() {
      if (stopped) { return; }
      besideChat.keep(true); // before anything ends: what runs now ends with this window
      stopped = true;
      memorySettled();
      controlPrompts.close();
      rollbackActiveAutomaticFailover(false);
      const leftSteps: EndedTurnSteps = { ...stepsOfTurn(), notBegun: notBegunCalls() };
      settleOutstandingForegroundToolCalls(
        "Tool was cancelled because the chat session stopped.",
      );
      // Leaving is an interrupt too: the question of the running turn, and what the answer had so far, stay in the
      // session. Without this they were gone, although the exit text said "session saved".
      const cutTurn = modelTurnActive;
      if (cutTurn) {
        const roles = history.map((row) => row.role);
        const answered = roles.lastIndexOf("assistant") > roles.lastIndexOf("user");
        if (!answered) appendHistory(...refusedAnswers.takeRows());
        const leftRow = answered ? undefined : endedTurnRow(TURN_LOST, leftSteps);
        if (!answered && !candidateResolutionStreamBoundaryActive && turnAcc.length > 0) {
          // Only what the assistant said is saved: without a row of the steps its text has to say that it was cut.
          appendHistory({ role: "assistant", content: leftRow === undefined ? cutText(turnAcc) : turnAcc }, { role: "system", content: "[the assistant reply above was cut off — the user left the chat before it finished]" });
        }
        if (leftRow !== undefined) appendHistory(leftRow);
      }
      if (countTurns(history) > 0) {
        const writing = postTurnWork.busy(); // a finished turn's write can still be under way
        const now = !cutTurn && !writing && transcriptSave.saved(); if (cutTurn) keepWhatWaited();
        if (cutTurn || (!writing && !transcriptSave.saved())) void queueTranscriptSave();
        exitSave = { now, done: postTurnWork.idle().then(() => transcriptSave.saved()) };
      }
      // Disown the in-flight turn immediately so late stream/tool events cannot keep Ink alive after
      // `/exit`. interrupt() already does this; stop() used to leave ownsTurn() true until abort settled.
      turnEpoch += 1;
      modelTurnActive = false; void unfinishedTurn.end();
      activeTurnOrigin = undefined;
      scheduledTurnCycleNoticeShown = false;
      activeTurnToolCallBudget = undefined;
      lastInterruptedInput = undefined;
      heldKeylessTasks.length = 0;
      activeTurnInput = undefined;
      governedCommandShutdown.abort();
      abort?.abort();
      restoreTaskPermissionMode();
      // A running backend slash command (a /compact summary, a /delegate run) is stopped with the
      // session rather than left spending while the process exits; `stopped` mutes its late settle.
      slashDispatches.cancelAll();
      // EXIT CONTRACT — a lane still open when the process tears down is written `stale`, the same
      // terminal honesty a crashed background lane leaves behind. Written AFTER the abort because the
      // engine's own "canceled" settles are async and may never land once exit begins; `stale` then
      // sticks (a late settle cannot reopen a terminal lane). Unlike a background task a stale lane
      // carries NO resume affordance: a society member is only meaningful inside its parent run.
      societyLaneTree.markStaleForExit();
      // Society hang-on-exit (live audit case 2f): abort in-flight background lane TRANSPORT now,
      // without awaiting settle. shutdown() still runs for worktree/checkpoint cleanup (bounded).
      backgroundRuntime?.detachForExit();
      void stopBackgroundRuntime();
      void closeBrowser();
      void startGovernedChildShutdown();
      sleepInhibitor.release(); // W4-09 — teardown must never leave a caffeinate/systemd-inhibit child alive
      if (stopSchedules !== undefined) { stopSchedules(); stopSchedules = undefined; }
      if (elicitationPollTimer !== undefined) { clearInterval(elicitationPollTimer); elicitationPollTimer = undefined; } setMcpWarningSink(undefined);
      handlers?.onExit();
    },

    savedOnExit: () => exitSave,
    exitLimitMs: () => stopsOver() === undefined ? backgroundRuntime?.exitLimitMs() : Math.max(COMMAND_STOP_EXIT_LIMIT_MS, backgroundRuntime?.exitLimitMs() ?? 0),
    nameLanesLeft: () => backgroundRuntime?.nameLanesLeft(),
    shutdown() {
      queuePersistence.saveNow();
      controller.stop();
      if (shutdownPromise !== undefined) {
        return shutdownPromise;
      }
      const startup = startupSettled;
      const childSweep = startGovernedChildShutdown();
      // Settle lane — the transcript checkpoint (and merge receipt, RSI envelope) now lands AFTER
      // the settle frame, so "ready" no longer means "saved": exit right after a settle must wait
      // for it, and for a fold's own folded-transcript write. The steps do not check `stopped`
      // before writing, so they finish. stop() already cancelled a fold's summary call, so only a
      // fold that had landed is still saving. Awaited LAST (below): a slow write must not starve
      // the governed-process cleanup inside entry.tsx's bounded exit.
      if (sessionStore !== undefined) { const store = sessionStore; void postTurnWork.run(() => saveTranscriptsOnClose(store)); } const postTurnDurability = Promise.all([postTurnWork.idle(), activeFoldSettlement, queuePersistence.written()]).then(() => undefined, () => undefined);
      const shutdown = (async (): Promise<TuiShutdownResult> => {
        let cleanupCompleted = false;
        try {
          for (const ac of offlineBridgeControllers) { ac.abort(); }
          offlineBridgeControllers.clear();
          await Promise.all([stopBackgroundRuntime(), closeBrowser(), childSweep]);
          // If stop won a race with start(), start sees `stopped` and either returns before runtime
          // creation or closes the runtime it just made. Await it before taking the final teardown pass.
          await startup;
          // Admission closed in stop(). Resolve pending approvals, cancel every sandbox command, and
          // wait only a bounded period for every admitted shell operation before the final ownership snapshot.
          // A timed-out operation remains in the lifecycle map so the caller can retry cleanup later.
          if (!await awaitGovernedCommandShutdown()) {
            return {
              ok: false,
              code: "TUI-CLEANUP-DEADLINE",
              retryable: true,
              pendingGovernedCommands: governedCommandSettlements.size + quickShellSettlements.size,
            };
          }
          await stopBackgroundRuntime();
          cleanupCompleted = true;
          return { ok: true };
        } finally {
          if (cleanupCompleted) {
            // A command can cross the first process-table snapshot while startup or an approved tool is
            // yielding. Stop every controller-owned timer, then take one last ownership/process snapshot.
            finalizeGovernedCommandObservation();
            await stopBackgroundRuntime();
            await killGovernedChildren();
          }
          await postTurnDurability; await postTurnWork.idle(); // the message that was left saves its cost at its end, which can come only now
          if (!tuiSessionEndedEmitted) {
            tuiSessionEndedEmitted = true;
            const tuiTel = getTelemetryClient({ env: options.io.env ?? process.env, workspaceRoot: options.workspaceRoot, isTty: true });
            const durMs = Math.max(0, Date.now() - tuiTelemetryStartedAt);
            tuiTel.capture("tui_session_ended", {
              duration_ms: durMs,
              duration_bucket: bucketDurationMs(durMs),
              turn_count: tuiTelemetryTurns,
              total_input_tokens: tuiTelemetryInputTokens,
              total_output_tokens: tuiTelemetryOutputTokens,
              total_cost_usd: tuiTelemetryCostUsd,
              exit_reason: "normal",
              surface: "tui"
            });
            await tuiTel.flushDetached().catch(() => undefined);
          }
        }
      })();
      shutdownPromise = shutdown.then((result) => {
        if (!result.ok) {
          shutdownPromise = undefined;
        }
        return result;
      });
      return shutdownPromise;
    },

    // Phase V — scheduler surface. The App parses `/schedule …` and calls these; firing routes through
    // onScheduledFire → the App's queue → a real turn.
    scheduleTask(spec: { prompt: string; workflow?: ScheduledWorkflowTarget; trigger: ScheduleTrigger }) {
      return admitAndSchedule(spec, "operator");
    },
    listScheduledTasks() {
      return getScheduler().list();
    },
    cancelScheduledTask(id: string) {
      return getScheduler().cancel(id);
    },

    cancelBackgroundTask(id: string, onlyWhatIsLeft?: boolean) {
      cancelBackgroundTaskImpl?.(id, onlyWhatIsLeft);
    },

    // W2-05 — kill ONE governed shell child from `/processes` (`k` on its `pid-<n>` row):
    // SIGTERM its process group, verify after a short grace, SIGKILL stragglers. Only a pid that IS
    // a governed shell child of this session (direct child + own process group) qualifies — this
    // can never signal an arbitrary pid the operator didn't see as a row.
    async killProcess(id: string) {
      // f0000 — a `!` quick shell row: abort THAT run through its own signal (the path Esc uses; the
      // sandbox turns it into a process-group kill). The run then settles normally and its own output
      // says how it ended. Never a signal to a guessed pid.
      const quickShell = /^qs-(\d+)$/u.exec(id);
      if (quickShell !== null) {
        const command = quickShellCancel.abort(Number.parseInt(quickShell[1]!, 10));
        return command !== undefined
          ? { ok: true, note: `stopping ! ${command.replace(/\s+/gu, " ").slice(0, 60)} — its output shows how it ended.` }
          : { ok: false, note: "that ! command has already finished — nothing to stop." };
      }
      // A persistent shell job belongs to this chat session and can outlive the turn that started it.
      if (id.startsWith("job_")) {
        try {
          const stoppedJob = await sessionShellJobs.stop(id);
          const note = `✓ stopped ${stoppedJob.commandLine ?? stoppedJob.command}`;
          besideChat.stopped(id, note);
          return { ok: true, note };
        } catch {
          return { ok: false, note: `shell job ${id} has already finished — nothing to stop.` };
        }
      }
      // A shell tool call belongs to the running turn; Esc is its stop (it also kills what the turn spawned).
      if (id.startsWith("tool-")) {
        return { ok: false, note: "that command belongs to the running turn — Esc stops the turn and the commands it started." };
      }
      const pid = Number.parseInt(id.replace(/^pid-/, ""), 10);
      if (!Number.isInteger(pid) || pid <= 0) {
        return { ok: false, note: `no such process "${id}"` };
      }
      const child = (await ownedGovernedChildrenAsync()).find((row) => row.pid === pid);
      if (child === undefined) {
        return { ok: false, note: `process ${pid} is not a governed shell child of this session — nothing killed.` };
      }
      const result = await killOwnedGovernedProcessGroups(new Set([pid]));
      return result.killedProcesses > 0
        ? {
            ok: true,
            note: `✓ killed ${pid}${result.killedProcesses > 1 ? ` (+${result.killedProcesses - 1} in its tree)` : ""} — ${child.command.slice(0, 60)}`
          }
        : { ok: false, note: `process ${pid} had already exited — nothing to kill.` };
    },

    endScheduledRuns() {
      // A card without an answer is asked again by the next window, and a prompt that still waits its turn is named there.
      schedulerService?.settle((task) => (scheduledRun === "asking" && isScheduledTurn(task)) || isQueuedRun(task));
    },
    fireSchedulerEvent(name: string) {
      return getScheduler().fireEvent(name);
    },
    // Phase MCP 3b — persist an MCP server secret (keyed by env var) to the governed 0600 store. The value is
    // never echoed/logged here; it's injected into the matching server's spawn env on the next start.
    storeMcpSecret(envVarName: string, value: string) {
      setMcpSecret(envVarName, value, options.io.env ?? process.env);
    },
    addChatSecret(envVarName: string, value: string) {
      // A chat that waits for a model or a key has no shell yet: the start that builds one hands it over.
      chatSecrets.set(envVarName, value);
      return mentionSandbox === undefined ? "waiting" : giveChatSecret(mentionSandbox, envVarName, value) ? "given" : "refused";
    },
    onScheduledFire(cb: (prompt: string, origin: "scheduled", workflow?: ScheduledWorkflowTarget) => void) {
      scheduledFireHandler = cb;
    }
  };

  // W1-08 — expose the `/mcp enable|disable` toggle the same way (`tuiMcpToggleOf` narrows it back
  // out): flip `enabled` in the kept config, then unload (disable) or hot re-bridge (enable) in THIS
  // session. Before the session finishes starting there is nothing live to toggle — honest note.
  const setMcpServerEnabled = async (serverName: string, enabled: boolean): Promise<{ readonly ok: boolean; readonly note: string }> =>
    applyMcpSetEnabled === undefined
      ? { ok: false, note: "the chat session is still starting — try again in a moment" }
      : applyMcpSetEnabled(serverName, enabled);

  // W2-02 — expose the steering surface the same way (`tuiSteerOf` narrows it back out): register a
  // mid-turn steer that folds into the conversation at the next tool boundary; Esc flushes it back.
  const steerController: TuiSteerController = {
    steer: (text, display) => registerSteer({ kind: "turn" }, text, display),
    steerMember: (role, text, display) => registerSteer({ kind: "society", role: role.trim().toLowerCase() }, text, display),
    takePendingSteers: () => steerRegistry.flush().map((s) => s.text),
    // OMEGA-QA-003 — the same predicate `registerSteer` refuses on, exposed BEFORE the text is
    // consumed so the footer and the Ctrl-S handler can agree about what the key will do.
    canSteerNow: () => modelTurnActive,
  };

  // Each verb says whether a live society run took it: only the fixed route binds a control, and only while it runs.
  const withSocietyControl = (act: (control: SocietyTreeControl) => boolean | void): boolean =>
    activeSocietyControl !== undefined && act(activeSocietyControl) !== false;
  const societyControlSurface: TuiSocietyControl = {
    available: () => activeSocietyControl !== undefined,
    pause: (taskId) => withSocietyControl((control) => control.pause(taskId, "paused from Society Watch")),
    resume: (taskId) => withSocietyControl((control) => control.resume(taskId, "resumed from Society Watch")),
    stop: (taskId) => withSocietyControl((control) => control.stop(taskId, "stopped from Society Watch")),
    hold: () => withSocietyControl((control) => control.hold("held from Society Watch")),
    release: () => withSocietyControl((control) => control.release("released from Society Watch")),
    steer: (taskId, note) => activeSocietyControl?.steer(taskId, note) ?? Promise.resolve({ status: "unavailable" }),
  };

  // W1-03 — expose the turn queue on the controller instance so the App renders/drains the SAME
  // queue `/queue` manages (`tuiTurnQueueOf` narrows it back out; the interface stays unchanged).
  // W3-02 — `elicitation` is attached the same way (`tuiElicitationOf` narrows it back out): the App
  // registers its form surface + resolves answers; the MCP client seam calls `requestElicitation`.
  const { answer, cancel, onChange, pending } = slashQuestions;
  return Object.assign(controller, { turnQueue, goalLoop, setMcpServerEnabled, elicitation: elicitationController,
    slashQuestions: { answer, cancel, onChange, pending }, societyControl: societyControlSurface, teamLog, ...steerController });
}

// SOC-S2: the per-member token line of a society recap. Imported at the end so the lines the docs cite keep their numbers.
import { withSocietyUsageRecap } from "../../society/society-usage-ledger.js";

// NT03: capture the registry API at module load. No local latch, message, or reset path.
const assertControllerHeldAdmission = heldValueRegistry.assertHeldSecretAdmission;
const heldAdmissionApply = Reflect.apply;

// A refusal arriving during a turn must not be presented as a recoverable provider/configuration error.
function controllerHeldAdmissionRefusal(): Error | undefined {
  try { assertControllerHeldAdmission(); } catch (error) { return error as Error; }
  return undefined;
}

// Browser file uploads: imported last (imports are hoisted) so the line numbers the docs cite above are unchanged.
// A file the user attaches to a turn is added to the session's upload store and the model reads its id.
import { registerTurnUploadAttachments, withUploadApprovalPreview, type ChatUploadAttachmentInput, type ChatUploadAttachmentStore } from "../browser-upload-attachments.js";
// active route (S4): the full-screen chat sends the project memory blocks each turn, as line mode does; appended so no line above moves.
import { withChatMemoryBlockSection, type ChatMemoryBlockSendSetting } from "../memory-block-send.js"; import { standingSectionReader } from "../standing-section.js"; import { fewFacts, openingOf, withoutFactsInBlock, type FewFacts } from "../few-facts.js"; import { isAllTyped, withoutPasted } from "../typed-rule.js"; import { chatRules } from "../rules.js";   import { makeRulesOf } from "../old-rules.js"; import { resolveChatMemoryBlockSend } from "../memory-block-flag.js";
import { chatScopeMemoryBlockReader } from "../memory-transparency-surface.js";
// active route (creation-time turn author): appended so no line above moves.
import { dropWhatWasDeleted, saveTranscriptsOnClose, turnsRemovedNote, unreadMessagesNote, withChatTurnAuthor } from "../session-controls.js"; import { READS_THE_CONVERSATION, takeSharedSessionNotice } from "../shared-session.js"; import { sessionOpenElsewhereNote } from "../live-sessions.js"; import { createProjectSummaryModelNote, projectSummaryModelLine, summariesKeepChatModel } from "../project-model-notice.js";

import { opensTranscriptTurn, syntheticTurnTag, tagOfSentAgain, turnOriginRunFields, withTurnOrigin } from "../transcript-turns.js";
import { REWIND_FILES_CHANGED, type AnswerOfMessage, filesOfAnswer, placeOf, planRewindFiles, rewindFiles, rewoundLine, type RewindFiles, type RewindFilesOptions, type RewindPoint } from "../rewind-list.js";
import { createLivingMemoryCoordinator, selectRecalledPlaybooks, type CaptureTaskEpisodeResult, type LivingMemoryCoordinator } from "../living-memory-bridge.js";
import { chatSurfaceOperatorToolNames, computeMcpSmartRoutingPlan, type McpSmartRoutingPlan } from "../mcp-tool-selection.js";
import { requestTokens } from "../request-size.js";
import { createTrajectDbBridge, formatPriorTrajectoriesHint, type TrajectDbBridge } from "../trajectdb-bridge.js";
import { ownField } from "../../own-fields.js"; import { ChatTurnPrompts, keepsOneSystemPrompt } from "../stable-prompt.js"; import { ChatBefore } from "../chat-before.js";
import {
  createVerifyTreeController,
  extractChangedFilesFromToolResults,
  extractShellWrittenFilesFromToolResults,
  plannedWritePathsForToolCall,
  rememberTurnBaseline,
  resolveVerifyTreeMode,
  type VerifyTreeController
} from "../verify-tree.js"; import { chatSendRefusal } from "../chat-send-refusal.js";

/**
 * Best-effort check for git-ignored paths in `workspaceRoot` using `git check-ignore --stdin -z`.
 * Returns an empty set outside a git repository or on any git error so mention completion fails open.
 */
export async function gitCheckIgnoredPaths(
  workspaceRoot: string,
  relPaths: readonly string[]
): Promise<ReadonlySet<string>> {
  if (relPaths.length === 0) return new Set();
  return await new Promise<ReadonlySet<string>>((resolve) => {
    let settled = false;
    const finish = (result: ReadonlySet<string>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const child = spawn("git", [...NO_GIT_PROGRAMS, "check-ignore", "--stdin", "-z"], {
        cwd: workspaceRoot,
        env: { ...process.env, ...NO_GIT_FETCH },
        stdio: ["pipe", "pipe", "ignore"]
      });
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish(new Set());
      }, 1500);
      timer.unref?.();
      child.stdout?.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      child.on("error", () => {
        clearTimeout(timer);
        finish(new Set());
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        // git check-ignore exits 0 when at least one path is ignored, 1 when none are ignored, 128 outside git.
        if (code !== 0) {
          finish(new Set());
          return;
        }
        const out = Buffer.concat(chunks).toString("utf8");
        const ignored = new Set(out.split("\0").filter((p) => p.length > 0));
        finish(ignored);
      });
      // Outside a git repository git ends without reading its input. Its exit code is the answer.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(`${relPaths.join("\0")}\0`);
    } catch {
      finish(new Set());
    }
  });
}

/** A start with quick MCP servers says nothing about them; one that is still waiting after this long says so. */
const TUI_MCP_WAIT_NOTICE_AFTER_MS = 1_000;

/** Say once, while `loading` is still waiting for MCP servers, what the chat waits for and when it opens. `waitMs` undefined (a headless run): silent. */
async function sayWhenMcpWaitIsLong<T>(loading: Promise<T>, waitMs: number | undefined, handlers: TuiEventHandlers): Promise<T> {
  const notice = waitMs === undefined ? undefined : setTimeout(() => {
    handlers.onMessage({ id: "sys-mcp-wait", role: "system", text: `Waiting for MCP servers to answer. The chat opens within ${formatTuiStartupTimeout(waitMs)}, with or without them.` });
  }, TUI_MCP_WAIT_NOTICE_AFTER_MS);
  try {
    return await loading;
  } finally {
    clearTimeout(notice);
  }
}

async function closeMcpClients(clients: readonly McpClient[]): Promise<void> {
  await Promise.allSettled(clients.map(async (client) => client.close?.()));
}

// (appended so no line above moves): `/cd` asks the surface to end so the chat restarts in the new folder.
import { openChatInItsFolder, otherFolderChats } from "../other-folder-chats.js"; import { pendingChatRelaunch } from "../chat-relaunch.js"; import { nameUnlistedModels, overlayBackendUnavailable } from "../../connect/model-registry-providers.js"; import { waitingProviderOptions } from "../custom-providers/options.js"; import { CONFIRM_PROVIDER_FIX } from "../startup-runtime.js";
// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import type { OAuthLoginFailure } from "../../auth-command.js";
import { OAUTH_BROWSER_LOGIN_TIMEOUT_MS, oauthLoginCanWait, oauthLoginWaitInfo } from "./oauth-login-wait.js";
import { formatLoginCancelledLine, formatLoginTimedOutLine } from "./pending-login.js";
import type { TuiOAuthLoginWaitHooks } from "./types.js";
import {
  FAILOVER_FAILURE_REASONS,
  describeFailoverFailure,
  describeFailoverSwitchFailure,
  formatFailoverSkippedReceipt,
  type FailoverFailureReason,
} from "../durable-turn.js";
import type { McpClient } from "@omega/core";
import { createSocietyRetryWait } from "./society-retry-wait.js";
import { retrySocietyCalls } from "../../society/society-model-retry.js";

/** Extract `--org <value>` or `--org=<value>` from chat launch args. */
function launchOrgArgValue(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--org" && i + 1 < args.length) {
      const next = args[i + 1]?.trim();
      return next && !next.startsWith("-") ? next : undefined;
    }
    if (arg?.startsWith("--org=")) {
      const value = arg.slice("--org=".length).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/** Enforce both managed model policy and managed login policy (allowedProviders + login method + org) on credential rebind. */
function managedCredentialRebindRefusal(
  env: NodeJS.ProcessEnv,
  rebind: TuiResolvedProviderRebind,
  action?: string,
  args?: readonly string[],
  /** `typed`: the name of the model as it was asked for. `chatVendor`: whose credential the chat uses now. */
  { typed, chatVendor }: { readonly typed?: string | undefined; readonly chatVendor?: string | undefined } = {},
): string | undefined {
  const modelRefusal = managedModelRefusal(env, rebind.model, rebind.vendor, action, typed);
  if (modelRefusal !== undefined) return modelRefusal;
  const loaded = loadManagedSettings(env);
  if (loaded.failClosed === true) {
    return `${action ?? "Model selection"} is blocked because managed settings failed closed.`;
  }
  if (rebind.source === "claude-code") return commandSignInRefusal(env, rebind.vendor); // the same as where it is resolved
  const loginCheck = checkSignIn(loaded.settings, env, {
    provider: rebind.provider, asked: rebind.vendor, named: chatVendor !== rebind.vendor, method: rebind.loginMethod,
    org: args !== undefined ? launchOrgArgValue(args) : undefined,
  });
  return loginCheck.allowed ? undefined : loginCheck.reason;
}
import { createBedrockModelRow } from "../bedrock-backend.js";
import { longerCutAnswer, putBackCutAnswer, type WithdrawnCutAnswer } from "../cut-answer.js";
import { backgroundVerificationCommand } from "../package-scripts.js";

// Appended so no line above moves.
import { browserProfileClearedNotice } from "../browser-surface.js";

/** A line for the terminal after the full screen has closed. */
function writeAtProcessExit(text: string | undefined): void {
  if (text !== undefined) process.once("exit", () => { process.stderr.write(`${text}\n`); });
}
import { RulesInUse, rulesRefusedErrorIn } from "../rules-in-use.js"; import { beginsWithFile, opensNoTurn } from "../begins-with-file.js"; import { namesPrivateFile } from "../approval-gate.js";
import { pastedApiKey } from "../../auth/pasted-api-key.js";
import { DEMO_ANSWER_LINE, dropRefusedEnvKeys, personAutoChoice, refusedKeyInUseLine, rememberChatVendor, rememberPayer, storedChatChoiceLine, type StoredChatChoice } from "../unnamed-model.js";
import { setOwnSlashCommands } from "./slash-newer-commands.js";
import { keyFileLeftNote, keyHomeOf, keyHomes } from "../key-homes.js";
import type { ResolveTuiConnectProviderRebindOptions } from "./provider-rebind.js";
import { providerCredential, type ProviderCredential } from "../../connect/provider-credential.js";
import { vendorEnvApiKey, vendorForBackend } from "../../connect/vendor-metadata.js";
import type { ChatModelRoute } from "../backend-resolution.js";
import { savedKeyPlaces, SIGNED_OUT_OF_IT, SignedOutProviders } from "./signed-out-providers.js"; import { chooseWhatIsLeftLine, chosenByLogin, otherAccountLine, SignedOutError, SignedOutGate, signInAgainLine, takesItsPlace } from "./signed-out.js";

/** The environment variable that holds a key of `vendor`, if one is set. */
function environmentKeyName(vendor: string, env: NodeJS.ProcessEnv): string | undefined {
  if (vendor === "gateway" || vendor === "future-agi") {
    return ["OMEGA_MODEL_API_KEY", "AGENTCC_API_KEY"].find((name) => (env[name]?.trim() ?? "") !== "");
  }
  return vendorEnvApiKey(vendor as ConnectVendor, env)?.envVar;
}
import { modelNamedFor } from "../named-setup-model.js";

/** With a profile saved by `omega profiles use`: a provider whose key is in its home is configured, as the chat reads it first. */
function withKeysOfSavedProfile(found: readonly TuiModelOption[], env: NodeJS.ProcessEnv, homes: ReturnType<typeof keyHomes>): readonly TuiModelOption[] {
  const { own, base, profile } = homes; // as at the start of the chat, whatever `omega profiles use` saves in another window
  if (own === base) return found;
  const saved = detectAllProviderOptions({ ...env, OMEGA_PROFILE: profile }).filter((option) => option.via === "connect");
  return found.map((option) => saved.find(({ vendor }) => vendor === option.vendor) ?? option);
}

/** Said once in a chat whose scheduled-task file cannot be read; the scheduler goes on trying. */
function schedulesUnreadableText(error: unknown): string {
  const reason = safeTuiText(error instanceof Error ? error.message : String(error)).trim();
  return `⏰ ${reason.charAt(0).toUpperCase()}${reason.slice(1)}. None of the saved ones runs until Omega can read the file; it keeps trying.`;
}
import { type AskedModel, askedModel } from "../refused-model-advice.js"; // last, so no line above moves
import { providerKeyFiles } from "../../connect/key-file.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import { sayMapServersOnce } from "./map-servers-notice.js";
import { freeSearchNoticeOnce } from "../free-search-notice.js";

/** Hands a `/secret` value to the chat's shell. `false`: this shell takes none, as in a run in a container of its own. */
function giveChatSecret(shell: LocalSandbox, name: string, value: string): boolean {
  const taking = shell as LocalSandbox & { setChatSecret?: (name: string, value: string) => void };
  if (taking.setChatSecret === undefined) return false;
  taking.setChatSecret(name, value);
  return true;
}
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "../git-programs.js";
// Imported last (imports are hoisted) so the lines above do not move.
import { societyStoppedInstruction, societyStoppedNote } from "../../society/unfinished-parts.js";

const modelUnavailable = (failure: StartupFailureCard | undefined): boolean =>
  failure !== undefined && /^model ".*" is not available on /u.test(failure.summary);

/** What the start was asked for, without a model its provider does not have or that cannot run: setup does not ask for that one again. */
function argsAsked(failure: StartupFailureCard | undefined, args: readonly string[]): readonly string[] {
  return modelUnavailable(failure) || failure?.needsOtherModel === true ? args.filter((arg, index) => arg !== "--model" && !arg.startsWith("--model=") && args[index - 1] !== "--model") : args;
}

/** `options`, with what `args` ask of each. A name can come from the settings of the folder, so it is shown as text only. */
function withAsked(args: readonly string[], options: readonly TuiModelOption[]): readonly TuiModelOption[] {
  if (valueAfter(args, "--model") === undefined && valueAfter(args, "--backend") === undefined) return options;
  return options.map((option) => {
    const asked = option.vendor === "echo" ? undefined : askedOf(option.vendor, args);
    if (asked === undefined) return option;
    return { ...option, asked: { ...asked, ...(asked.model !== undefined ? { model: safeTuiText(asked.model) } : {}) } };
  });
}

/** What a chat that did not start was asked for, for the start screen. */
function startAsked(failure: StartupFailureCard | undefined, args: readonly string[]): StartAsked | undefined {
  if (failure === undefined) return undefined;
  const typed = valueAfter(args, "--model")?.trim();
  const model = typed !== undefined && typed !== "" && typed.toLowerCase() !== "auto" ? typed : undefined;
  const name = model ?? valueAfter(args, "--backend")?.trim();
  return name ? { name: safeTuiText(name), model: model !== undefined, unavailable: modelUnavailable(failure) } : undefined;
}
import type { StartAsked } from "./types.js";
import { askedOf } from "../named-setup-model.js";
import { checkSignIn, commandSignInRefusal, permittedInUse, signInAllowedCandidates } from "../../sign-in-policy.js";
import { resolveLaunchReasoningEffort } from "../atif-trajectory.js";
import { leftSavedProviderLine, leftSignInLine, signInElsewhereLine } from "../saved-payer.js";
import { leaveTroubledVendor, VendorTrouble } from "./leave-troubled-vendor.js"; import { automaticPin, isChosenStart, typedBackend } from "../kept-backend.js";
import { namedUserRecordsLine, withChatUserBrain, withChatUserMemory } from "../chat-user-memory.js"; import { withRankedRecall } from "../ranked-recall.js"; import { FilesRead } from "../files-read.js"; import { withOwnWordsOnly } from "../own-words-memory.js"; import { brainWithoutDeletedChats, forgetsTurnsOfDeletedChats, memoryWorkBegins, pastTurnsWithoutDeletedChats, withoutDeletedChats } from "../deleted-chat-memory.js"; import { PLAYBOOKS_HEADING, lastingWishesBlock, recalledFactsBlock, textToSearchWith, withoutFront } from "../recalled-facts.js"; import { FACTS_BEFORE_A_MESSAGE, searchFactsOfTurn, turnRecallQuery } from "../turn-recall-query.js"; import { asksAboutThePerson, FACTS_ABOUT_THE_PERSON } from "../about-the-person.js";
import { countForgetMatchesOfNamedUsers } from "../memory-operator.js";
import { signInFailureLine } from "../../connect/sign-in-failure-words.js";
import { keyNotCheckedNote } from "../../providers/live-key-check.js";
import { servedContextWindowQuestion } from "../../connect/served-context-window.js";
import { chatToolSurfaceVisibleTools, toolsCountedInWindow } from "../tool-surface.js";
import { isPatientLocalProvider } from "../../connect/local-server-patience.js";
import { type AccessChoice, accessChoices, backWords, endedAccess, endedBefore, type EndedAccess, keptWords, newerAccessText, NOT_RENEWED, onlyWayOn, renewalUnanswered, SEND_AGAIN, withEndedAccess } from "../ended-access.js";
import type { EndedMark } from "../../connect/store.js";
import { createCommittedToolTrace } from "./committed-tool-trace.js";
import { heldChatFact } from "../memory-tools.js"; import { createFirstPieces } from "../first-piece.js";
import { decidedByModel, PLAN_MODE_KEEPS_NOTHING, rememberedLine, toldToRemember } from "../told-to-remember.js"; import { turnsNotIn } from "../said-in.js";
import { createDefaultModelWayOut, type RefusedDefault } from "../refused-default.js";
import { noAnswerFrom, ownServerName } from "../own-server.js";
import { deprecatedModelNote } from "../deprecated-model.js";
import { GO_ON, STOPPED_IN_A_CIRCLE, stoppedInACircle } from "../last-answer.js";
import { noteAnswerCheck, SHOWN_BEFORE_CHECK } from "../answer-check-wait.js"; import { noteHeldRequests } from "../held-request.js"; import { endingOnlySilence } from "../../model-total-timeout.js"; import { keptInChat, keptLine } from "../kept-files.js";
import { SettledLaneResults, settledResultsRow } from "../settled-lane-results.js";
import { factsOf } from "../made-pages.js";
import { createTypedFolder } from "../typed-folder.js";
import { announceTeam, currentHelper, helperOfRequest, untilHelperEnds, type TeamWatch, type TeamWatchEvent } from "../../society/member-watch.js";
import { CHAT_PLAN_BILLED_REASON } from "../turn-cost.js";
import { teamForming } from "../../society/run-society.js";

/** One request for the screen: whose it was and what the provider reported for it. */
function teamUsage(call: ModelCallRecord): TeamWatchEvent {
  const of = helperOfRequest(call.agentId);
  const { usd, unpricedReason } = priceModelCalls([call]);
  const { inputTokens, outputTokens, cacheReadInputTokens = 0 } = call.usage;
  const counted = (inputTokens ?? 0) + (outputTokens ?? 0) > 0; // no request takes nothing: 0 is what stands there when the provider did not say
  return {
    kind: "usage", at: Date.now(), model: call.model, ...(counted && inputTokens !== undefined ? { inputTokens } : {}), ...(counted && outputTokens !== undefined ? { outputTokens } : {}), cachedTokens: cacheReadInputTokens,
    ...(of !== undefined ? { of } : {}), ...(counted && usd !== undefined ? { usd } : {}), ...(unpricedReason === CHAT_PLAN_BILLED_REASON ? { planPays: true } : {}),
  };
}
import { maskedTexts, type TeamLogPlace } from "./team-log.js"; import { forgetPrinted, isCommandTool, keepPrinted, takeHeard, takePrinted, type PrintedOutput } from "../printed-output.js"; import { OUTPUT_CHARS_KEPT, liveLines, wholeOutput } from "./whole-output.js";
import { LaneReports, tellPlan } from "./team-lanes.js";
import { toolOutputSessionDirectory } from "./tool-output-artifacts.js";
import { asThePerson, AT_A_PROVIDER } from "../places-of-words.js"; import { toolsForCommandsOfChats } from "../commands-of-chats.js"; import { brainWithPlace, createWordsOfChats, forgetEpisodes, goesAlongLine, helpersForModel, pastTurnsWithPlace, placeOfModel, providerName } from "../words-of-chats.js";
import { dueTasks } from "../scheduler.js"; import { scheduleWaitsNotice } from "../schedule-surface.js";
import { earlierChats } from "../earlier-chats.js";
import { chatsWithWords, chatsWithWordsLines } from "../chats-with-words.js";
import { chatSessionRoute, otherPayer, sameSessionRoute, saveSessionRoute, sessionRouteKept, sessionRouteLost, type ChatSessionRoute, mayOpenAt, saveWhereItIsSaid, sessionRouteStays } from "../session-route.js";
import { barredRoute, environmentNamesRoute, resolveStartOfChat } from "../reopened-session-route.js";
import { tellInChat } from "../../exit-listeners.js"; import { openKeptAnswers, reopenKeptAnswers } from "../session-tool-approvals.js";
import { localServerStartLine } from "../local-server-start-line.js";
import { lineForTheScreen } from "../newest-model-of-key.js";
import { readGivenPricesWith } from "../turn-cost.js";
import { loadModelRegistry } from "../../connect/model-registry-overlay.js";
readGivenPricesWith(loadModelRegistry);
const KEY_CHECK_REPLACED = "replaced";
import { withUsualLines } from "../approval-runs-lines.js";
