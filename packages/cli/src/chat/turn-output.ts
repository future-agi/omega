import { isModelRefusalError } from "@omega/core";
import { notThePerson } from "./who-speaks-in-lines.js";
import type { ClthFusionTelemetry, JsonObject, MemoryRecord, RunOutput } from "@omega/core";
import type { ChatCompletionFileCheck } from "./completion-contract-surface.js"; import type { mergeNotCompleteRecord } from "./background-merge-receipt.js";
import { outputTruncationNotice } from "../output-truncation.js";
import { fileFinder, type FindFile } from "./tui/answer-files.js";
import { renderAssistant, renderCostCard, renderWeaveCard } from "../chat-render.js";
import { formatSocietyBudgetStops, type ChatSessionUsageBreakdown } from "./turn-cost.js";
import { renderRecallStrip } from "../chat-recall-strip.js";
import { learnedConventionRecord, renderLearnedCard } from "./learning-workflow.js";
import { formatMemoryMaskedNotice, withMaskedMemoryWrites } from "./memory-masked-notice.js"; import { formatRememberSecretsNotice, toolSecretNoticeLines, type ToolSecretTraceEvent } from "./tool-secret-notice.js"; import { takeHelperNotice } from "./helper-notice.js";
import { isAuthError, isReplyFormatError } from "./auth-error-hint.js";
import { formatOneShotTurnFailure, type OneShotTurnFailureInput } from "./one-shot-turn-failure.js";
export { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import {
  renderSentinelCard,
  toToolResultRecord
} from "./stream-records.js";
import { chatOutputColumns, indentSubsequentLines, isInteractiveChatIo, speaksToPerson, writeBesideAnswer } from "./terminal-io.js"; import { fileCheckProblems } from "./tui/plain-screen.js";
import type {
  ChatCommandIo,
  ChatLearnedRecord,
  ChatSentinelRecord,
  ChatToolCallRecord,
  ChatTurnRecord
} from "./types.js";
import type { ChatInitiator } from "./run-initiator.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import { formatPostTurnActionFooter } from "./turn-actions-surface.js";
import {
  oneLine,
  truncateText,
  writeOut
} from "./utils.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js"; import { formatSessionSearchClause, sessionSearchRecall } from "./session-search-recall-line.js";
import { chatStyle, chatStyleFor } from "./theme.js"; import { CONTEXT_WINDOW_FULL_FIX, isContextWindowFullError } from "./context-window-full.js";
import { wrapReceiptLine } from "./tui/receipt-layout.js"; import { TURN_CREDENTIAL_REFUSED, turnSignInAgain, oneShotFailureRecord, writeBesideRecord, writeOneShotFailureForScript, writeTurnFailureBesideOutput } from "./script-failure-text.js"; import { ownField } from "../own-fields.js";
import { reducedRunRefusalLine, type ReducedRunRefusal } from "./reduced-run-stop.js";
import { commandsAfterLastEdit, formatCommandsAfterEdit } from "./commands-after-edit.js";

const CHAT_INTERRUPTED_TURN_RECOVERY_COMMANDS = [
  "/retry",
  "/retry --json",
  "/history --json",
  "/rewind 1 --json",
  "/activity --json",
  "/now --json"
] as const;

export const CHAT_TURN_SETTLED_STATE_GUIDE = [
  {
    state: "failed",
    lifecycle: "settled",
    summary: "the turn ended with an error; the chat session is still usable",
    recovery: "inspect the transcript, preview with /retry --json, or use /retry to start a fresh model turn",
    commands: CHAT_FAILURE_RECOVERY_COMMANDS,
    automaticReplay: false
  },
  {
    state: "interrupted",
    lifecycle: "settled",
    summary: "the turn was stopped by Ctrl-C, /stop, or /cancel; partial assistant text is preserved",
    recovery: "revise the next prompt, inspect history, or use /retry if the same request should run again",
    commands: CHAT_INTERRUPTED_TURN_RECOVERY_COMMANDS,
    automaticReplay: false
  }
] as const;

export interface ChatSuccessfulTurnCost {
  readonly priced: boolean;
  readonly usd: number;
  readonly usage?: ChatSessionUsageBreakdown | undefined;
}

export interface RenderFailedTurnOutputInput {
  /** The way on when the chat is longer than the model can read, in place of the usual one (turn-checkpoint.ts `nextWithFewerSteps`). */
  readonly next?: string | undefined;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** `/verbose` is on: the rows for support are printed too. */
  readonly verbose?: boolean;
  readonly turn: number;
  readonly line: string; readonly sessionId?: string;
  readonly message: string; /** What the turn failed with. */ readonly error?: unknown; /** What refused the call, when that is a model server of this computer: "nothing is listening at …". */ readonly notRunning?: string | undefined;
  readonly initiator?: ChatInitiator;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  /**
   * Set when the prompt was given as an argument: that launch is one turn, so the failure names the fix and the
   * shell commands that work (one-shot-turn-failure.ts) instead of the session's /retry recovery.
   */
  readonly oneShot?: Omit<OneShotTurnFailureInput, "message">;
  /** True when the connection dropped after part of the answer arrived; that part is kept in the session. */
  readonly answerCut?: boolean; /** The wait the provider asked for, in milliseconds; 0 when it named none. */ readonly askedWaitMs?: number; /** True when the address's TLS certificate is not trusted here; the message alone says only "fetch failed". */ readonly untrustedCertificate?: boolean; /** The model the turn was for: a provider that refuses it is answered with its name and the way out. */ readonly asked?: AskedModel; /** The server of the person's own that was asked, if one was. */ readonly endpoint?: OwnEndpoint | undefined; /** What the turn had done when it failed, for the `--json` record. */ readonly progress?: FailedTurnProgress | undefined;
}

export interface ChatTurnFailureRecovery {
  readonly protocol: "omega-chat-turn-failure-recovery/v0";
  readonly status: "failed";
  readonly summary: string;
  readonly failure: {
    readonly detail: string;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly retried: boolean;
    readonly retryBudgetExhausted: boolean;
    readonly disposition: "failed" | "failed-fast" | "failed-after-retries" | "retry-budget-exhausted"; /** Set when a server of the person's own did not answer. */ readonly fix?: string;
  };
  readonly commands: {
    readonly retry: "/retry";
    readonly previewRetry: "/retry --json";
    readonly inspect: readonly ["/history --json", "/last", "/status --json", "/activity --json"];
    readonly editHistory: "/rewind 1 --json";
  };
  readonly execution: {
    readonly automaticReplay: false;
    readonly previewRunsModelTurn: false;
    readonly retryStartsModelTurn: true;
    readonly historyMutation: "append-new-attempt";
  };
  readonly settledStates: typeof CHAT_TURN_SETTLED_STATE_GUIDE;
  readonly next: typeof CHAT_FAILURE_RECOVERY_COMMANDS;
  readonly safety: {
    readonly commandOnly: true;
    readonly runsCommands: false;
    readonly runsShell: false;
    readonly writes: false;
    readonly liveNetwork: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
  };
}

export interface RenderSuccessfulTurnOutputInput {
  readonly delivery?: import("./project-verification.js").RunDelivery;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /** `/verbose` is on: the rows about Omega's own receipts are printed too. */
  readonly verbose?: boolean;
  readonly isTty: boolean;
  readonly turnRich: boolean;
  readonly turnLiveStream: boolean;
  readonly streamed: string;
  readonly turn: number;
  readonly line: string;
  /** The live session id the `--json` record carries, so a script can continue the session. */
  readonly sessionId?: string;
  readonly events: readonly JsonObject[];
  readonly run: RunOutput;
  readonly content: string;
  /** The last answer that a second look refused in this turn. It stands above, printed whole. */
  readonly refusedAnswer?: string | undefined;
  /** The answer stands on the screen already: it was printed while it was written. */
  readonly isPrinted?: boolean;
  readonly completionFileCheck?: ChatCompletionFileCheck;
  readonly toolCalls: readonly ChatToolCallRecord[];
  readonly initiator?: ChatInitiator;
  readonly learned?: ChatLearnedRecord;
  /**
   * The records the chat wrote to memory itself this turn, outside the run: the project note `checkpointCompletedTurn`
   * stored. With the record of `learned` and the facts the chat's `remember` tool stored (from `run.toolResults`), the
   * masked ones join `run.memoriesMasked` in the masked-write line and the `--json` record.
   */
  readonly chatMemoryWrites?: readonly MemoryRecord[];
  readonly sentinelRecord?: ChatSentinelRecord;
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
  readonly attempt: number;
  readonly turnCostUsd?: number;
  /** The turn's whole usage (the lead's run plus its societies and lanes, SOC-S2); the cost card shows it. Defaults to `run.usage`. */
  readonly turnUsage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  /** The session budget each society of the turn stopped at (SOC-S2); one line names them under the cost card. */
  readonly societyStops?: readonly string[];
  readonly sessionCost: ChatSuccessfulTurnCost;
  /** Calls a REDUCED run nobody can answer refused and went on past in this turn (reduced-run-stop.ts). */
  readonly refused?: readonly ReducedRunRefusal[]; /** This turn's trace events: the secret-masked line of each tool result reads its `tool.result.redacted`. */ readonly traceEvents?: readonly ToolSecretTraceEvent[];
  /** CLTH v3.5 cross-family fusion telemetry when `OMEGA_FUSION_MODEL` is configured. */
  readonly fusion?: ClthFusionTelemetry;
  /** Set when remote TrajectDB turn span ingest failed after retries. */
  readonly trajectDbWarning?: string;
  readonly memoryWarning?: string; /** A `/merge-task` of this turn that left files of the task out. */ readonly mergeNotComplete?: ReturnType<typeof mergeNotCompleteRecord>;
  readonly sessionWarning?: string;
}

export function buildTurnFailureRecovery(input: {
  readonly message: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly answerCut?: boolean; readonly error?: unknown; readonly endpoint?: OwnEndpoint | undefined;
}): ChatTurnFailureRecovery { const trouble = endpointTrouble(input.message, input.error, ownField(input, "endpoint"));
  const attempts = normalizeAttempt(input.attempt);
  const maxAttempts = normalizeMaxAttempts(input.maxAttempts, attempts);
  const retried = attempts > 1;
  const retryBudgetExhausted = retried && attempts >= maxAttempts;
  return {
    protocol: "omega-chat-turn-failure-recovery/v0",
    status: "failed",
    summary: input.answerCut === true ? `${cutAnswerHeadline(input.message)} The part that arrived is kept in the session. ${CUT_ANSWER_NEXT} Nothing reruns automatically.` : "The session is still alive. Use /retry --json to preview the latest user request, or /retry to start a fresh model turn. Nothing reruns automatically.",
    failure: {
      detail: withWhat(boundedFailureDetail(input.message), trouble), ...(trouble !== undefined ? { fix: `${trouble.look}, then send the message again.` } : {}),
      attempts,
      maxAttempts,
      retried,
      retryBudgetExhausted,
      disposition: failureDisposition({ attempts, maxAttempts, retried, retryBudgetExhausted })
    },
    commands: {
      retry: "/retry",
      previewRetry: "/retry --json",
      inspect: ["/history --json", "/last", "/status --json", "/activity --json"],
      editHistory: "/rewind 1 --json"
    },
    execution: {
      automaticReplay: false,
      previewRunsModelTurn: false,
      retryStartsModelTurn: true,
      historyMutation: "append-new-attempt"
    },
    settledStates: CHAT_TURN_SETTLED_STATE_GUIDE,
    next: CHAT_FAILURE_RECOVERY_COMMANDS,
    safety: {
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      liveNetwork: false,
      readsSecrets: false,
      modelTurn: false
    }
  };
}

const TURN_REPLY_FORMAT = "Claude's reply did not match the required format, so nothing in it was used.";

export function renderFailedTurnOutput(input: RenderFailedTurnOutputInput): void {
  const settlement = { status: isModelRefusalError(input.error) ? "refused" : "failed" };
  const screened = contentScreeningAdvice(input.message, input.asked ?? (input.oneShot !== undefined ? { model: input.oneShot.model, provider: input.oneShot.backend, env: {} } : undefined));
  const refusedModel = input.answerCut !== true ? rulesRefusedErrorIn(input.error)?.advice ?? refusedModelAdvice(input.message, input.asked) ?? screened ?? (input.oneShot !== undefined ? knownTurnCause : knownChatTurnCause)({ message: input.message, asked: input.asked ?? (input.oneShot !== undefined ? { model: input.oneShot.model, provider: input.oneShot.backend, env: {} } : undefined), untrustedCertificate: input.untrustedCertificate === true }) : undefined;
  if (input.oneShot !== undefined) {
    const failed: OneShotTurnFailureInput = { ...input.oneShot, ...reopenedOnNext(ownField(input.oneShot, "sessionId"), refusedModel), message: input.message, error: input.error, endpoint: ownField(input, "endpoint"), ...(input.askedWaitMs ? { askedWaitMs: input.askedWaitMs } : {}), ...(input.answerCut === true ? { answerCut: true } : {}) };
    if (input.json) writeOut(input.io, `${JSON.stringify({ settlement, serviceLeases: [], turn: input.turn, input: input.line, sessionId: ownField(input, "sessionId"), ...(input.initiator !== undefined ? { initiator: input.initiator } : {}), error: copilotRefusalIn190(input.message), stopReason: "failed", ...failedTurnProgressRecord(input.progress), recovery: oneShotFailureRecord(failed, refusedModel) })}\n`), writeBesideRecord(input.io, failed, refusedModel);
    else if (isInteractiveChatIo(input.io)) writeOut(input.io, formatOneShotTurnFailure(withRefusedModel(buildEndpointTurnFailure(failed), refusedModel)));
    else writeOneShotFailureForScript(input.io, failed, input.notRunning, refusedModel);
    if (input.json && screened !== undefined) (input.io.stderr ?? process.stderr).write(`  Cause: ${screened.what}\n  Fix: ${screened.again}\n`); // the record keeps its words
    return;
  }
  const recovery = buildTurnFailureRecovery(input.json ? { ...input, message: copilotRefusalIn190(input.message) } : input);
  if (input.json) {
    writeOut(input.io, `${JSON.stringify({
      turn: input.turn,
      input: input.line, sessionId: ownField(input, "sessionId"), settlement, serviceLeases: [],
      ...(input.initiator !== undefined ? { initiator: input.initiator } : {}),
      error: copilotRefusalIn190(input.message), stopReason: "failed", ...failedTurnProgressRecord(input.progress),
      recovery
    })}\n`);
    return;
  }
  const style = chatStyleFor(input.io);
  const columns = chatOutputColumns(input.io) ?? 80;
  const named = isInteractiveChatIo(input.io) ? refusedModel : undefined;
  const script = !isInteractiveChatIo(input.io), full = !script && isContextWindowFullError(input.message); const refused = !script && !full && isAuthError(input.message); const account = script || full || refused || named !== undefined ? undefined : accountFailureLines(input.message); const secondary = speaksToPerson(input.io, input.verbose) ? recovery.failure.retried ? [style.muted(`  Tried ${recovery.failure.attempts} times.`)] : [] : [ // a full chat is named, with what to do; every other cause stays withheld
    ...(full || named !== undefined ? [] : ["  Details withheld."]),
    `  State: ${formatFailureState(recovery.failure)}`
  ].flatMap((line) => wrapReceiptLine(line, columns)).map((line) => style.muted(line));
  writeOut(input.io, [
    "",
    ...(named !== undefined ? wrapReceiptLine(`  Turn failed. ${named.what}`, columns) : account !== undefined ? wrapReceiptLine(`  Turn failed. ${account[0]}`, columns) : refused || isReplyFormatError(input.message) ? wrapReceiptLine(`  Turn failed. ${refused ? TURN_CREDENTIAL_REFUSED : TURN_REPLY_FORMAT}`, columns) : ["  Turn failed."]),
    ...(input.answerCut === true && !script ? [`  ${cutAnswerHeadline(input.message)} ${CUT_ANSWER_KEPT}`] : full ? ["  This chat is longer than the model can read at once.", `  ${input.next ?? CONTEXT_WINDOW_FULL_FIX}`] : named !== undefined ? [`  ${named.inChat}`] : refused ? [`  ${turnSignInAgain(input.message)}`] : [...(input.askedWaitMs && !script ? [`  The provider asks to wait ${waitInWords(input.askedWaitMs)}.`] : []), account !== undefined ? `  ${account[1]}` : `  Use ${recovery.commands.previewRetry} to preview the last request.`]).flatMap((line) => wrapReceiptLine(line, columns))
      .map((line) => style.bold(line)),
    ...secondary,
    ""
  ].join("\n")); if (script) writeTurnFailureBesideOutput(input.io, input, refusedModel);
}

/** For the chat without the full screen, which has no box to put anything into: what happened, what is safe, and what to write. */
export function plainTroubleText(sentence: string, hasSteps: boolean, columns: number): string {
  const next = hasSteps
    ? 'What was done so far is kept. Write "go on" to go on from there.'
    : "Your message is kept: /retry sends it again.";
  return ["", ...wrapReceiptLine(`  ${sentence} ${next}`, columns), "", ""].join("\n");
}

function boundedFailureDetail(message: string): string {
  const detail = truncateText(oneLine(message), 180);
  return detail.length > 0 ? detail : "provider returned an empty error";
}

function normalizeAttempt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 1;
  }
  return Math.max(1, Math.trunc(value));
}

function normalizeMaxAttempts(value: number | undefined, attempts: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return attempts;
  }
  return Math.max(attempts, Math.trunc(value));
}

function failureDisposition(input: {
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly retried: boolean;
  readonly retryBudgetExhausted: boolean;
}): ChatTurnFailureRecovery["failure"]["disposition"] {
  if (input.retryBudgetExhausted) {
    return "retry-budget-exhausted";
  }
  if (input.retried) {
    return "failed-after-retries";
  }
  if (input.maxAttempts > 1) {
    return "failed-fast";
  }
  return "failed";
}

function formatFailureState(failure: ChatTurnFailureRecovery["failure"]): string {
  if (failure.disposition === "retry-budget-exhausted") {
    return `retry budget exhausted after ${failure.attempts}/${failure.maxAttempts} attempts`;
  }
  if (failure.disposition === "failed-after-retries") {
    return `failed after ${failure.attempts}/${failure.maxAttempts} attempts`;
  }
  if (failure.disposition === "failed-fast") {
    return `failed fast on attempt ${failure.attempts}/${failure.maxAttempts}`;
  }
  return `failed on attempt ${failure.attempts}/${failure.maxAttempts}`;
}

export function renderSuccessfulTurnOutput(input: RenderSuccessfulTurnOutputInput): void {
  const memoriesMasked = turnMemoriesMasked(input);
  // The runtime's automatic conversation writes report a failure only as a `memory.write.failed` trace event
  // (packages/core/src/runtime.ts); the turn says so instead of dropping it silently. Only a record write
  // names a `scope` (memory-write-warnings.ts, shared with the TUI).
  const failedWrites = memoryWriteWarnings(input.traceEvents ?? []);
  const effectiveMemoryWarning = input.memoryWarning ?? failedWrites.project;
  const sessionMemoryWarning = failedWrites.session;
  const effectiveSessionWarning = [input.sessionWarning, sessionMemoryWarning].filter((text) => text !== undefined).join("; ") || undefined;
  const failedTest = failedTestOfTurn(input.line, input.run.toolResults);
  const afterEdit = commandsAfterLastEdit(input.run.toolResults, input.toolCalls); const sessionId = ownField(input, "sessionId");
  if (input.json) {
    const record: ChatTurnRecord = {
      turn: input.turn,
      input: input.line,
      ...(input.initiator !== undefined ? { initiator: input.initiator } : {}),
      events: input.events,
      content: input.content, ...(input.run.noProgress !== undefined ? { noProgress: input.run.noProgress } : {}),
      ...(input.completionFileCheck !== undefined ? { completionFileCheck: input.completionFileCheck } : {}),
      ...(input.run.outputTruncation !== undefined ? { outputTruncation: input.run.outputTruncation } : {}),
      ...input.delivery,
      ...(input.run.verifyGate !== undefined ? { verifyGate: input.run.verifyGate } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(afterEdit !== undefined ? { commandsAfterLastEdit: afterEdit } : {}),
      ...(failedTest !== undefined ? { lastTestRunFailed: failedTest } : {}),
      runId: input.run.id,
      traceId: input.run.traceId,
      toolCalls: input.toolCalls,
      toolResults: input.run.toolResults.map(toToolResultRecord),
      // Lead-only sessions keep the turn record as it was; the breakdown appears once a side call ran.
      ...(input.sessionCost.usage !== undefined && Object.values(input.sessionCost.usage.side).some((bucket) => bucket.requests > 0)
        ? { sessionUsage: input.sessionCost.usage }
        : {}),
      stopReason: input.run.stopReason ?? "completed",
      ...(input.sentinelRecord !== undefined ? { sentinel: input.sentinelRecord } : {}),
      ...(input.learned !== undefined ? { learned: input.learned } : {}),
      ...(input.workflowReceipt !== undefined ? { workflow: input.workflowReceipt } : {}),
      ...(input.refused !== undefined && input.refused.length > 0 ? { refused: input.refused } : {}),
      ...(memoriesMasked !== undefined && memoriesMasked.length > 0 ? { memoriesMasked } : {}),
      ...(input.fusion !== undefined ? { fusion: input.fusion } : {}),
      ...(input.trajectDbWarning !== undefined ? { trajectDbWarning: input.trajectDbWarning } : {}),
      ...(effectiveMemoryWarning !== undefined ? { memoryWarning: effectiveMemoryWarning } : {}), ...(input.mergeNotComplete !== undefined ? { mergeNotComplete: input.mergeNotComplete } : {}),
      ...(effectiveSessionWarning !== undefined ? { sessionWarning: effectiveSessionWarning } : {})
    };
    writeOut(input.io, `${JSON.stringify(record)}\n`);
    return;
  }

  renderAssistantReply(input);
  if (input.completionFileCheck?.notice !== undefined) {
    const { notice } = input.completionFileCheck;
    for (const line of speaksToPerson(input.io, input.verbose) ? fileCheckProblems(notice) : notice.split("\n")) writeBesideAnswer(input.io, `  ${line}\n`);
  }
  const truncationNotice = outputTruncationNotice(input.run);
  if (truncationNotice) writeOut(input.io, `\n${truncationNotice}\n`);
  if (afterEdit !== undefined && input.io.oneShot === true) writeBesideAnswer(input.io, `  ${sanitizeExternalTerminalText(formatCommandsAfterEdit(afterEdit))}\n`);
  const circle = notFinished(input.run); if (circle !== undefined) writeBesideAnswer(input.io, `  ${circle}${input.io.oneShot === true ? "" : ` ${GO_ON}`}\n`);
  if (failedTest !== undefined) writeBesideAnswer(input.io, `  ${failedTestLine(failedTest)}\n`);
  if (input.run.stopReason === "turn_limit") writeBesideAnswer(input.io, "  stopped: the turn used every round --max-turns allows; raise --max-turns to give it more\n");
  if (input.refused !== undefined && input.refused.length > 0) writeOut(input.io, reducedRunRefusalLine(input.refused));
  for (const notice of toolSecretNoticeLines(input.run, input.traceEvents ?? [], 2, speaksToPerson(input.io, input.verbose))) writeOut(input.io, `  ${notice}\n`); renderMemoryMaskedNotice(input, memoriesMasked); const helper = takeHelperNotice(); if (helper !== undefined) writeOut(input.io, `  ${helper}\n`); const remembered = formatRememberSecretsNotice(input.run.toolResults); if (remembered !== undefined) writeOut(input.io, `  ${remembered}\n`);
  writeNotSaved(input.io, effectiveMemoryWarning);
  writeNotSaved(input.io, effectiveSessionWarning);
  renderRecallCards(input);
  renderRecoveryCard(input);
  renderContextRotCards(input);
  renderLearned(input);
  renderCost(input);
  if (input.fusion !== undefined) {
    const f = input.fusion;
    const filesLabel =
      f.fusionModifiedFiles.length > 0
        ? ` modified=[${f.fusionModifiedFiles.slice(0, 6).join(", ")}${f.fusionModifiedFiles.length > 6 ? `, +${f.fusionModifiedFiles.length - 6}` : ""}]`
        : " modified=0";
    writeOut(
      input.io,
      `  [CLTH v3.5 fusion] triggered=${f.fusionTriggered} reason=${f.fusionReason} model=${f.fusionModel} turns=${f.fusionTurns}${filesLabel}${f.fusionError ? ` error=${oneLine(f.fusionError)}` : ""}\n`
    );
  }
  renderSentinel(input);
}

export function renderPostTurnActions(io: ChatCommandIo, options: { readonly json: boolean; readonly isTty: boolean; readonly verbose?: boolean }): void {
  // Nobody asked for "Next: /copy | /last ...": `/verbose` only, and never for a one-shot (io.oneShot), which has exited.
  if (options.json || !options.isTty || io.oneShot === true || options.verbose !== true) {
    return;
  }
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the footer leaves out a maintainer command (`/release checklist`).
  writeOut(io, `  ${formatPostTurnActionFooter(true)}\n`);
}

/** A chat lays tables and formulas out; the answer of a one-shot (`-p`) keeps the form it has. */
function answerLayout(io: ChatCommandIo, color: boolean): { readonly color: boolean; readonly width: number; readonly laidOut?: true; readonly files?: FindFile | undefined } {
  const width = chatOutputColumns(io) ?? 80;
  return io.oneShot === true ? { color, width } : { color, width, laidOut: true, files: fileFinder() };
}

function renderAssistantReply(input: RenderSuccessfulTurnOutputInput): void {
  if (ownField(input, "isPrinted") === true) {
    // While it was written, before its check. When the agent went on after it and came back with the same words, they were kept back.
    if (!input.streamed.includes(input.content.trim())) writeOut(input.io, "\n");
    return;
  }
  // Not where it was printed while it came (refused-answer.ts `withoutSameAnswer` keeps it back).
  if (isSameAnswer(input.content, ownField(input, "refusedAnswer")) && !input.streamed.includes(input.content.trim())) {
    writeOut(input.io, "\n"); // it stands there already, with what a second look said below it
    return;
  }
  if (input.streamed.length > 0 && (!input.turnRich || input.turnLiveStream)) {
    if (!renderMissingStreamSuffix(input)) {
      renderStreamFinalUpdate(input);
    }
    writeOut(input.io, "\n");
    return;
  }
  if (input.turnRich) {
    if (input.content.length > 0) {
      const color = input.io.color ?? process.env.NO_COLOR === undefined;
      // QA #13: sanitize the MODEL text first, then style it — renderAssistant's own SGR theme
      // escapes are applied after the strip, so Omega's colors survive while injected ones don't.
      writeOut(input.io, indentSubsequentLines(renderAssistant(notThePerson(input.io, sanitizeExternalTerminalText(input.content)), answerLayout(input.io, color)), "  "));
    }
    writeOut(input.io, "\n");
    return;
  }

  if (input.streamed.length === 0 && input.content.length > 0) {
    writeOut(input.io, notThePerson(input.io, sanitizeExternalTerminalText(input.content)));
    writeOut(input.io, "\n");
    return;
  }
  writeOut(input.io, "\n");
}

/** An answer that the check refused, as the line chat prints an answer, with what was found below it (refused-answer.ts). */
export function renderRefusedAnswer(io: ChatCommandIo, refused: RefusedAnswer, turnRich: boolean, isPrinted = false): void {
  if (isPrinted) {
    writeOut(io, `\n  ${refusedAnswerLine(refused.flaw)}\n`);
    return;
  }
  const text = notThePerson(io, sanitizeExternalTerminalText(refused.answer));
  const color = io.color ?? process.env.NO_COLOR === undefined;
  const shown = turnRich ? indentSubsequentLines(renderAssistant(text, { color, width: chatOutputColumns(io) ?? 80 }), "  ") : text;
  writeOut(io, `${shown.trimEnd()}\n\n  ${refusedAnswerLine(refused.flaw)}\n`);
}

function renderMissingStreamSuffix(input: RenderSuccessfulTurnOutputInput): boolean {
  if (input.content === input.streamed) {
    return true;
  }
  if (input.content.startsWith(input.streamed)) {
    const suffix = notThePerson(input.io, sanitizeExternalTerminalText(input.content.slice(input.streamed.length)));
    writeOut(input.io, input.turnRich ? suffix.replace(/\n/g, "\n  ") : suffix);
    return true;
  }
  return false;
}

function renderStreamFinalUpdate(input: RenderSuccessfulTurnOutputInput): void {
  if (input.content.length === 0) {
    return;
  }
  const color = input.io.color ?? process.env.NO_COLOR === undefined;
  const safeContent = notThePerson(input.io, sanitizeExternalTerminalText(input.content));
  const content = input.turnRich
    ? renderAssistant(safeContent, answerLayout(input.io, color))
    : safeContent;
  const indentedContent = content.split("\n").map((line) => `  ${line}`).join("\n");
  writeOut(input.io, `\n  final update:\n${indentedContent}`);
}

/**
 * Every masked memory write of the turn: the run's (`memoriesMasked`), and the chat's own (the project note, a learned
 * convention, the `remember` tool's facts), each record once.
 */
function turnMemoriesMasked(input: RenderSuccessfulTurnOutputInput): RunOutput["memoriesMasked"] {
  const learned = input.learned === undefined ? undefined : learnedConventionRecord(input.learned);
  return withMaskedMemoryWrites(input.run, [...(learned !== undefined ? [learned] : []), ...(input.chatMemoryWrites ?? [])]).memoriesMasked;
}

/** One line when this turn's memory writes were masked: the kinds and how many writes, never a value. */
function renderMemoryMaskedNotice(input: RenderSuccessfulTurnOutputInput, memoriesMasked: RunOutput["memoriesMasked"]): void {
  const notice = formatMemoryMaskedNotice(memoriesMasked);
  if (notice !== undefined) {
    writeOut(input.io, `  ${notice}\n`);
  }
}

function renderRecallCards(input: RenderSuccessfulTurnOutputInput): void {
  if (speaksToPerson(input.io, input.verbose)) return; // what was remembered is news only for /verbose; /memory shows it
  const durableRecalled = (input.run.memoriesRecalled ?? []).filter((record) => record.scope !== "session");
  const recalledCount = durableRecalled.length; const searched = sessionSearchRecall(input.run.toolResults); // chat S6: a turn that ran session_search names it once on this card
  const searchedClause = searched === undefined ? "" : formatSessionSearchClause(searched); const color = input.io.color ?? (input.isTty && process.env.NO_COLOR === undefined);
  if (recalledCount === 0) {
    if (searchedClause.length > 0) writeOut(input.io, `  ${renderWeaveCard("recall", searchedClause, { color })}\n`); return;
  }

  // The [/memory] and [/why] brackets are commands to type next: none for a one-shot, whose chat has exited.
  const oneShot = input.io.oneShot === true; const sources = `recalled ${recalledCount} memory ${recalledCount === 1 ? "item" : "items"} for this project${searchedClause.length > 0 ? ` · ${searchedClause}` : ""}`;
  writeOut(
    input.io,
    `  ${renderWeaveCard("recall", sources, { color, ...(oneShot ? {} : { action: "/memory" }) })}\n`
  );
  // Recalled memory content is externally sourced text (it may quote raw user/tool bytes) — sanitize
  // BEFORE the strip renders so terminal-injection sequences never reach the terminal, while omega's
  // own card styling (applied after) survives. Same write-time rule as the model-delta echo.
  const sanitizedRecalled = durableRecalled.map((record) => ({ ...record, content: sanitizeExternalTerminalText(record.content) }));
  const strip = renderRecallStrip({ ...input.run, memoriesRecalled: sanitizedRecalled }, { color, ...(oneShot ? {} : { action: "/why" }) });
  if (strip.length > 0) {
    writeOut(input.io, `  ${strip.split("\n").join("\n  ")}\n`);
  }
}

function renderRecoveryCard(input: RenderSuccessfulTurnOutputInput): void {
  if (input.attempt <= 1) {
    return;
  }
  const color = input.io.color ?? (input.isTty && process.env.NO_COLOR === undefined);
  writeOut(
    input.io,
    `  ${renderWeaveCard("recovery", `recovered after ${input.attempt - 1} ${input.attempt - 1 === 1 ? "retry" : "retries"}`, { color })}\n`
  );
}

function renderContextRotCards(input: RenderSuccessfulTurnOutputInput): void {
  if ((input.run.contextRot?.length ?? 0) === 0) {
    return;
  }
  const color = input.io.color ?? (input.isTty && process.env.NO_COLOR === undefined);
  const mark = chatStyle(color, input.io.env).warn("⚠");
  for (const signal of input.run.contextRot ?? []) {
    const verb = signal.disposition === "continue_logged" ? "flagged" : "paused on";
    writeOut(input.io, `  ${mark} context check: ${verb} ${signal.kind.replace(/_/g, " ")} from '${signal.toolName}' — never silently continued on bad output.\n`);
  }
}

function renderLearned(input: RenderSuccessfulTurnOutputInput): void {
  if (input.learned !== undefined) {
    writeOut(input.io, renderLearnedCard(input.learned, speaksToPerson(input.io, input.verbose)));
  }
}

function renderCost(input: RenderSuccessfulTurnOutputInput): void {
  const usage = input.turnUsage ?? input.run.usage;
  if (usage === undefined) {
    return;
  }
  const cardColor = input.io.color ?? (input.isTty && process.env.NO_COLOR === undefined);
  // A person asks for the numbers with /cost; a script gets them after every answer.
  if (!scriptWithoutUsage(input, usage) && !speaksToPerson(input.io, input.verbose) && input.io.answerOnly !== true) writeOut(
    input.io,
    `  ${renderCostCard(usage, {
      color: cardColor,
      ...(input.turnCostUsd !== undefined ? { turnCostUsd: input.turnCostUsd } : {}),
      ...(input.sessionCost.priced ? { sessionCostUsd: input.sessionCost.usd } : {})
    })}\n`
  );
  const stops = formatSocietyBudgetStops(input.societyStops);
  if (stops !== undefined) {
    writeOut(input.io, `  · ${stops}\n`);
  }
}

function renderSentinel(input: RenderSuccessfulTurnOutputInput): void {
  if (input.sentinelRecord !== undefined) {
    // Its recommendation says to type /stop: a one-shot's turn is over and its chat has exited.
    writeOut(input.io, renderSentinelCard(input.sentinelRecord, { recommendation: input.io.oneShot !== true }));
  }
}
/** A script's turn whose model server reported no usage: 1.9.0 printed no usage line for it, and zeros would be made up. */
function scriptWithoutUsage(input: RenderSuccessfulTurnOutputInput, usage: { readonly inputTokens?: number; readonly outputTokens?: number }): boolean {
  const script = input.io.oneShot === true || !isInteractiveChatIo(input.io);
  return script && input.run.usage === undefined && !usage.inputTokens && !usage.outputTokens;
}

/** The "not saved" line of a turn: a warning, so a script finds it on stderr. */
function writeNotSaved(io: ChatCommandIo, warning: string | undefined): void {
  if (warning !== undefined) writeBesideAnswer(io, `  ${warning}\n`);
}

import { memoryWriteWarnings } from "./memory-write-warnings.js";
import { cutAnswerHeadline, CUT_ANSWER_KEPT, CUT_ANSWER_NEXT } from "./cut-answer.js";
import { type AskedModel, refusedModelAdvice, reopenedOnNext, withRefusedModel } from "./refused-model-advice.js";
import { knownChatTurnCause, knownTurnCause } from "./known-turn-cause.js"; import { rulesRefusedErrorIn } from "./rules-in-use.js";
import { waitInWords } from "./asked-wait.js";
import { accountFailureLines } from "./auth-error-hint.js";
import { copilotRefusalIn190 } from "../connect/copilot-token-exchange.js";
import { failedTestLine } from "./interactive-verification.js";
import { GO_ON, notFinished } from "./last-answer.js";
import { isSameAnswer, refusedAnswerLine, type RefusedAnswer } from "./refused-answer.js";
import { failedTestOfTurn } from "./tui/turn-progress-guard.js";
import { buildEndpointTurnFailure, endpointTrouble, withWhat, type OwnEndpoint } from "./own-endpoint-failure.js";
import { failedTurnProgressRecord, type FailedTurnProgress } from "./failed-turn-progress.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { otherModels } from "./other-models.js";
import { allowedDefault, type RefusedModelAdvice } from "./refused-model-advice.js";
import { wordToCopy } from "../copy-line.js";
import { commandLineFromArgs, stringArg } from "./utils.js";

const SCREENED = /\binput rejected by content safety screening\b/iu;

/**
 * What to say when NVIDIA refuses a request with these words. Some of its models answer so to a request whose text is
 * harmless, so the person is not told to change it, but which other model to take. Undefined for every other failure.
 */
export function contentScreeningAdvice(message: string, asked: AskedModel | undefined): RefusedModelAdvice | undefined {
  const entry = chatProviderCatalogEntryForBackend(asked?.provider);
  if (asked === undefined || entry?.vendor !== "nvidia" || !/(?:^|\D)422(?:\D|$)/u.test(message) || !SCREENED.test(withoutQuotedText(message))) return undefined;
  const used = asked.model.trim(), usual = allowedDefault(entry.vendor, "apiKey", asked.env);
  const next = usual !== undefined && usual !== used ? usual : otherModels({ vendor: entry.vendor, standard: used }, [used], asked.env)[0];
  const what = `NVIDIA refused the request for ${safeTuiDetailText(used, 120)} in its content safety screening. This is often not about your text: some models there refuse harmless requests too.`;
  const [backend, model] = [wordToCopy(entry.backend, "BACKEND"), next === undefined ? undefined : wordToCopy(next, "MODEL")];
  return model === undefined || next === undefined
    ? { what, inChat: "Choose another model with /model.", again: "Run this command again with another --model. `omega models` lists the ones Omega knows." }
    : {
        what,
        inChat: `Try another model: type \`/model ${model}\`.`,
        inScreen: `Try another model: type \`/model ${backend}/${model}\`.`,
        again: `Try another model: run this command again with \`--backend ${backend} --model ${model}\`.`,
        next: { backend: entry.backend, model: next },
      };
}

/** What a turn had done when it was stopped, from its own tool log and never from a model. */
export interface StoppedTurnSummary {
  /** The files its file tools changed, each once, the last ones when there are many. */
  readonly filesChanged: readonly string[];
  /** How many more there were. */
  readonly moreFiles?: number;
  /** The last commands, the newest at the end. */
  readonly lastCommands: readonly { readonly command: string; readonly exitCode?: number; readonly outcome?: "timed out" | "not run" }[];
  /** The tools that had begun and had no result yet. */
  readonly unfinished?: readonly string[];
  /** The end of what the model had written last. */
  readonly lastText?: string;
}

const CHANGES_A_FILE: ReadonlySet<string> = new Set(["file_write", "edit_file", "file_delete", "file_move"]);
const RUNS_A_COMMAND: ReadonlySet<string> = new Set(["shell", "terminal_exec"]);
const MOST_FILES = 20, LAST_COMMANDS = 3, LAST_TEXT_CHARS = 600;

/** `texts`: what the model wrote in the turn, the newest at the end. */
export function stoppedTurnSummary(calls: readonly ChatToolCallRecord[], results: readonly RunOutput["toolResults"][number][], texts: readonly string[]): StoppedTurnSummary {
  const made = new Map(calls.map((call) => [call.id, call]));
  const argsOf = (id: string): JsonObject => { const call = made.get(id); return (call && ownField(call, "arguments")) ?? {}; };
  const files = new Set<string>();
  const commands: StoppedTurnSummary["lastCommands"][number][] = [];
  for (const result of results) {
    const args = argsOf(result.id), content = result.content !== null && typeof result.content === "object" && !Array.isArray(result.content) ? result.content : {};
    if (CHANGES_A_FILE.has(result.name) && result.ok && ownField(content, "ok") !== false) {
      const file = stringArg(args, "to") ?? stringArg(args, "path");
      if (file !== undefined) { files.delete(file); files.add(file); }
    } else if (RUNS_A_COMMAND.has(result.name)) {
      const exitCode = ownField(content, "exitCode"), command = truncateText(oneLine(commandLineFromArgs(args)), 200);
      commands.push({
        command: command === "" ? result.name : command,
        ...(!result.ok ? { outcome: "not run" as const } : ownField(content, "timedOut") === true ? { outcome: "timed out" as const } : typeof exitCode === "number" ? { exitCode } : {}),
      });
    }
  }
  const done = new Set(results.map((result) => result.id)), unfinished = calls.filter((call) => !done.has(call.id)).map((call) => call.name);
  const text = texts.map((one) => one.trim()).filter((one) => one !== "").at(-1);
  const more = files.size - MOST_FILES;
  return {
    filesChanged: [...files].slice(-MOST_FILES),
    ...(more > 0 ? { moreFiles: more } : {}),
    lastCommands: commands.slice(-LAST_COMMANDS),
    ...(unfinished.length > 0 ? { unfinished } : {}),
    ...(text === undefined ? {} : { lastText: truncateText(text, LAST_TEXT_CHARS) }),
  };
}

/** The same for a script without `--json`, on stderr. A person's chat shows all of this already. */
export function renderStoppedTurn(io: ChatCommandIo, summary: StoppedTurnSummary): void {
  if (speaksToPerson(io)) return;
  const outcome = ({ exitCode, outcome: how }: StoppedTurnSummary["lastCommands"][number]): string => how ?? (exitCode === undefined ? "no exit code" : `exit ${exitCode}`);
  const { filesChanged: files, lastCommands: commands, moreFiles, unfinished, lastText } = summary;
  const lines = [
    "The turn was stopped before it finished.",
    `Files changed: ${files.length === 0 ? "none" : files.join(", ")}${moreFiles === undefined ? "" : ` and ${moreFiles} more`}`,
    `Last commands: ${commands.length === 0 ? "none" : commands.map((one) => `${one.command} (${outcome(one)})`).join("; ")}`,
    ...(unfinished === undefined ? [] : [`Not finished: ${unfinished.join(", ")}`]),
    ...(lastText === undefined ? [] : [`Last words of the model: ${oneLine(lastText)}`]),
  ];
  writeBesideAnswer(io, `${lines.map((line) => `  ${sanitizeExternalTerminalText(line)}`).join("\n")}\n`);
}

/** As long as a wait for a model or a command takes before it is named (chat-command/wait-words.ts), and then as often. */
const QUIET = { firstMs: 65_000, everyMs: 120_000 };

/**
 * Says that the turn still goes on while neither a model nor a tool is asked: between two steps Omega saves, checks or waits
 * for something of its own, and a script saw nothing at all then. A model or a tool that is silent has its own line, and a model
 * call that stalls is sent again or fails by itself (chat-model-retry.ts).
 */
export function createQuietWatch(say: (line: string) => void, quiet = QUIET): { readonly trace: (event: ToolSecretTraceEvent) => void; readonly stop: () => void } {
  const running = new Set<string>();
  let timer: NodeJS.Timeout | undefined, since = Date.now(), isOver = false;
  const wait = (ms: number): void => {
    clearTimeout(timer);
    if (isOver || running.size > 0) return;
    timer = setTimeout(() => {
      const minutes = Math.max(1, Math.floor((Date.now() - since) / 60_000));
      say(`Still working on this turn: no model call and no tool has run for ${minutes} min.\n`);
      wait(quiet.everyMs);
    }, ms);
    timer.unref();
  };
  wait(quiet.firstMs);
  return {
    trace: (event) => {
      const id = `tool ${String(event.data !== null && typeof event.data === "object" ? Object.getOwnPropertyDescriptor(event.data, "callId")?.value : "")}`;
      if (event.kind === "model.requested") running.add("model");
      else if (event.kind === "model.responded" || event.kind === "model.stream.failed") running.delete("model");
      else if (event.kind === "tool.started") running.add(id);
      else if (event.kind === "tool.finished") running.delete(id);
      since = Date.now();
      wait(quiet.firstMs);
    },
    stop: () => {
      isOver = true;
      clearTimeout(timer);
    },
  };
}
import { withoutQuotedText } from "./auth-error-hint.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
