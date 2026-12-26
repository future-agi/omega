import type { ClthFusionTelemetry, JsonObject, MemoryRecord, RunOutput } from "@omega/core";
import type { ChatCompletionFileCheck } from "./completion-contract-surface.js";
import { outputTruncationNotice } from "../output-truncation.js";
import { renderAssistant, renderCostCard, renderWeaveCard } from "../chat-render.js";
import { formatSocietyBudgetStops, type ChatSessionUsageBreakdown } from "./turn-cost.js";
import { renderRecallStrip } from "../chat-recall-strip.js";
import { learnedConventionRecord, renderLearnedCard } from "./learning-workflow.js";
import { formatMemoryMaskedNotice, withMaskedMemoryWrites } from "./memory-masked-notice.js"; import { formatRememberSecretsNotice, toolSecretNoticeLines, type ToolSecretTraceEvent } from "./tool-secret-notice.js";
import { isAuthError, isReplyFormatError } from "./auth-error-hint.js";
import { buildOneShotTurnFailure, formatOneShotTurnFailure, type OneShotTurnFailureInput } from "./one-shot-turn-failure.js";
export { oneShotFailureContext } from "./one-shot-turn-failure.js";
import { CHAT_FAILURE_RECOVERY_COMMANDS } from "./retry-surface.js";
import {
  renderSentinelCard,
  toToolResultRecord
} from "./stream-records.js";
import { chatOutputColumns, indentSubsequentLines, isInteractiveChatIo, writeBesideAnswer } from "./terminal-io.js";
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
import { chatStyleFor } from "./theme.js"; import { CONTEXT_WINDOW_FULL_FIX, isContextWindowFullError } from "./context-window-full.js";
import { wrapReceiptLine } from "./tui/receipt-layout.js"; import { TURN_CREDENTIAL_REFUSED, TURN_REPLY_FORMAT, TURN_SIGN_IN_AGAIN, TURN_SIGN_IN_AGAIN_UNSAVED, writeOneShotFailureForScript, writeTurnFailureBesideOutput } from "./script-failure-text.js"; import { ownField } from "../own-fields.js";
import { memoryWriteFailureReason } from "./save-failure.js";
import { reducedRunRefusalLine, type ReducedRunRefusal } from "./reduced-run-stop.js"; import type { TurnWithoutAnswer } from "./turn-without-answer.js";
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
  /** The chat has no saved record, so nothing may say that it can be reopened. */
  readonly unsaved?: boolean;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly turn: number;
  readonly line: string; readonly sessionId?: string;
  /** The original error. A local-only refusal shows its own text, which holds nothing of the request. */
  readonly error?: unknown;
  readonly message: string; /** What refused the call, when that is a model server of this computer: "nothing is listening at …". */ readonly notRunning?: string | undefined;
  readonly initiator?: ChatInitiator;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  /** Set when the model gave no final answer: the failure says why instead of withholding it. */
  readonly noAnswer?: TurnWithoutAnswer;
  /** False when a script writes stdin: chat ends with the script, so nobody can type /retry. Default: true. */
  readonly canRetry?: boolean;
  /**
   * Set when the prompt was given as an argument: that launch is one turn, so the failure names the fix and the
   * shell commands that work (one-shot-turn-failure.ts) instead of the session's /retry recovery.
   */
  readonly oneShot?: Omit<OneShotTurnFailureInput, "message">;
  /** True when the connection dropped after part of the answer arrived; that part is kept in the session. */
  readonly answerCut?: boolean; /** True when the address's TLS certificate is not trusted here; the message alone says only "fetch failed". */ readonly untrustedCertificate?: boolean; /** The wait the provider asked for, in milliseconds; 0 when it named none. */ readonly askedWaitMs?: number; /** The model the turn was for: a provider that refuses it is answered with its name and the way out. */ readonly asked?: AskedModel;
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
    readonly disposition: "failed" | "failed-fast" | "failed-after-retries" | "retry-budget-exhausted";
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
  readonly io: ChatCommandIo;
  readonly json: boolean;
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
  readonly content: string; /** Set when the turn ended without an answer and without an error. */ readonly noAnswer?: TurnWithoutAnswer;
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
  readonly memoryWarning?: string;
  readonly sessionWarning?: string;
  /** The chat is incognito: the run's memory writes were refused on purpose, so they are not reported as failed. */
  readonly incognito?: boolean;
}

export function buildTurnFailureRecovery(input: {
  readonly message: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly answerCut?: boolean;
}): ChatTurnFailureRecovery {
  const attempts = normalizeAttempt(input.attempt);
  const maxAttempts = normalizeMaxAttempts(input.maxAttempts, attempts);
  const retried = attempts > 1;
  const retryBudgetExhausted = retried && attempts >= maxAttempts;
  return {
    protocol: "omega-chat-turn-failure-recovery/v0",
    status: "failed",
    summary: input.answerCut === true ? `${cutAnswerHeadline(input.message)} The part that arrived is kept in the session. ${CUT_ANSWER_NEXT} Nothing reruns automatically.` : "The session is still alive. Use /retry --json to preview the latest user request, or /retry to start a fresh model turn. Nothing reruns automatically.",
    failure: {
      detail: boundedFailureDetail(input.message),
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

/** The failure for a `--json` record: the error keeps the words of 1.9.0, and why there is no answer has a field of its own. */
function failureForRecord(input: RenderFailedTurnOutputInput): { readonly message: string; readonly beside: { readonly noAnswer?: Omit<TurnWithoutAnswer, "thrown"> } } {
  if (input.noAnswer === undefined) return { message: input.message, beside: {} };
  const { thrown, ...noAnswer } = input.noAnswer;
  return { message: thrown === undefined ? input.message : failedTurnMessage(thrown), beside: { noAnswer: { ...noAnswer, detail: input.message } } };
}

export function renderFailedTurnOutput(input: RenderFailedTurnOutputInput): void {
  const record = failureForRecord(input); const refusedModel = input.noAnswer === undefined && input.answerCut !== true ? refusedModelAdvice(input.message, input.asked) ?? (input.oneShot !== undefined ? knownTurnCause : knownChatTurnCause)({ message: input.message, asked: input.asked ?? (input.oneShot !== undefined ? { model: input.oneShot.model, provider: input.oneShot.backend, env: {} } : undefined), untrustedCertificate: input.untrustedCertificate === true }) : undefined;
  if (input.oneShot !== undefined) {
    const failed: OneShotTurnFailureInput = { ...input.oneShot, message: input.message, ...(input.askedWaitMs ? { askedWaitMs: input.askedWaitMs } : {}), ...(input.noAnswer !== undefined ? { noAnswer: input.noAnswer } : {}), ...(input.answerCut === true ? { answerCut: true } : {}) };
    if (input.json) writeOut(input.io, `${JSON.stringify({ turn: input.turn, input: input.line, sessionId: ownField(input, "sessionId"), ...(input.initiator !== undefined ? { initiator: input.initiator } : {}), error: record.message, stopReason: "failed", recovery: buildOneShotTurnFailure(input.noAnswer?.thrown === undefined ? failed : { ...input.oneShot, message: record.message }), ...record.beside })}\n`);
    else if (isInteractiveChatIo(input.io)) writeOut(input.io, formatOneShotTurnFailure(withRefusedModel(buildOneShotTurnFailure(failed), refusedModel)));
    else writeOneShotFailureForScript(input.io, failed, input.notRunning, refusedModel);
    return;
  }
  const recovery = buildTurnFailureRecovery(input.json ? { ...input, message: record.message } : input);
  if (input.json) {
    writeOut(input.io, `${JSON.stringify({
      turn: input.turn,
      input: input.line, sessionId: ownField(input, "sessionId"),
      ...(input.initiator !== undefined ? { initiator: input.initiator } : {}),
      error: record.message, stopReason: "failed",
      recovery, ...record.beside
    })}\n`);
    return;
  }
  const style = chatStyleFor(input.io);
  const columns = chatOutputColumns(input.io) ?? 80;
  // A turn without an answer says why. A full chat is named, with what to do; every other cause stays withheld. A script's
  // stdout keeps the lines of 1.9.0, and stderr has the rest.
  const script = !isInteractiveChatIo(input.io), noAnswer = script ? undefined : input.noAnswer; const full = !script && noAnswer === undefined && isContextWindowFullError(input.message);
  const refused = !script && !full && noAnswer === undefined && isAuthError(input.message);
  const named = script ? undefined : refusedModel;
  const headline = named !== undefined ? [`  Turn failed. ${named.what}`] : noAnswer === undefined ? [refused ? `  Turn failed. ${TURN_CREDENTIAL_REFUSED}` : !script && isReplyFormatError(input.message) ? `  Turn failed. ${TURN_REPLY_FORMAT}` : "  Turn failed."] : [`  Turn failed: ${noAnswer.detail}.`, `  ${noAnswer.fix}`];
  const secondary = [
    ...(full || noAnswer !== undefined || named !== undefined ? [] : [`  ${input.error instanceof LocalOnlyError ? input.error.message : "Details withheld."}`]),
    `  State: ${formatFailureState(recovery.failure)}`
  ].flatMap((line) => wrapReceiptLine(line, columns)).map((line) => style.muted(line));
  writeOut(input.io, [
    "",
    ...headline.flatMap((line) => wrapReceiptLine(line, columns)),
    ...(full ? ["  This chat is longer than the model can read at once.", `  ${CONTEXT_WINDOW_FULL_FIX}`]
      : input.answerCut === true && !script ? [`  ${cutAnswerHeadline(input.message)} ${CUT_ANSWER_KEPT}`]
        : named !== undefined ? [`  ${named.inChat}`]
        : refused ? [`  ${input.unsaved === true ? TURN_SIGN_IN_AGAIN_UNSAVED : TURN_SIGN_IN_AGAIN}`]
        : input.canRetry === false && !script ? [] : [...(input.askedWaitMs && !script ? [`  The provider asks to wait ${waitInWords(input.askedWaitMs)}.`] : []), `  Use ${recovery.commands.previewRetry} to preview the last request.`])
      .flatMap((line) => wrapReceiptLine(line, columns))
      .map((line) => style.bold(line)),
    ...secondary,
    ""
  ].join("\n")); if (script) writeTurnFailureBesideOutput(input.io, input, refusedModel);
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

/** The turn's "not saved to ..." warnings: the checkpoint's own, and the runtime's failed automatic conversation writes. */
export function turnSaveWarnings(
  input: Pick<RenderSuccessfulTurnOutputInput, "traceEvents" | "memoryWarning" | "sessionWarning" | "incognito">
): { readonly memoryWarning?: string; readonly sessionWarning?: string } {
  // The runtime's automatic conversation writes report a failure only as a `memory.write.failed` trace event
  // (packages/core/src/runtime.ts); the turn says so instead of dropping it silently. Only a record write
  // names a `scope`. The maintenance sweep and session digests (`operation`) are housekeeping: their failure does not
  // mean this turn was not saved, so they never print a "not saved" line.
  const eventDatum = (event: ToolSecretTraceEvent, key: string): unknown =>
    event.data !== null && typeof event.data === "object" ? Object.getOwnPropertyDescriptor(event.data, key)?.value : undefined;
  const failedMemoryWrites = input.incognito === true ? [] : (input.traceEvents ?? []).filter((event) => event.kind === "memory.write.failed" && typeof eventDatum(event, "scope") === "string");
  const failedSessionWrites = failedMemoryWrites.filter((event) => eventDatum(event, "scope") === "session");
  const failedProjectWrites = failedMemoryWrites.filter((event) => eventDatum(event, "scope") !== "session");
  const effectiveMemoryWarning = input.memoryWarning ?? (failedProjectWrites.length > 0 ? `not saved to project memory: ${memoryWriteFailureReason(failedProjectWrites)}` : undefined);
  const sessionMemoryWarning = failedSessionWrites.length > 0 ? `not saved to session memory: ${memoryWriteFailureReason(failedSessionWrites)}` : undefined;
  const effectiveSessionWarning = [input.sessionWarning, sessionMemoryWarning].filter((text) => text !== undefined).join("; ") || undefined;
  return {
    ...(effectiveMemoryWarning !== undefined ? { memoryWarning: effectiveMemoryWarning } : {}),
    ...(effectiveSessionWarning !== undefined ? { sessionWarning: effectiveSessionWarning } : {})
  };
}

export function renderSuccessfulTurnOutput(input: RenderSuccessfulTurnOutputInput): void {
  const memoriesMasked = turnMemoriesMasked(input);
  const { memoryWarning: effectiveMemoryWarning, sessionWarning: effectiveSessionWarning } = turnSaveWarnings(input);
  const afterEdit = commandsAfterLastEdit(input.run.toolResults, input.toolCalls); const sessionId = ownField(input, "sessionId");
  if (input.json) {
    const record: ChatTurnRecord = {
      turn: input.turn,
      input: input.line,
      ...(input.initiator !== undefined ? { initiator: input.initiator } : {}),
      events: input.events,
      content: input.content, ...(input.noAnswer !== undefined ? { noAnswer: input.noAnswer } : {}),
      ...(input.completionFileCheck !== undefined ? { completionFileCheck: input.completionFileCheck } : {}),
      ...(input.run.outputTruncation !== undefined ? { outputTruncation: input.run.outputTruncation } : {}),
      ...(input.run.verifyGate !== undefined ? { verifyGate: input.run.verifyGate } : {}), ...(input.run.metadata?.contractVerification !== undefined ? { contractVerification: input.run.metadata.contractVerification } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(afterEdit !== undefined ? { commandsAfterLastEdit: afterEdit } : {}),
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
      ...(effectiveMemoryWarning !== undefined ? { memoryWarning: effectiveMemoryWarning } : {}),
      ...(effectiveSessionWarning !== undefined ? { sessionWarning: effectiveSessionWarning } : {})
    };
    writeOut(input.io, `${JSON.stringify(maskKnownValuesInJson(record))}\n`);
    return;
  }

  renderAssistantReply(input);
  if (input.completionFileCheck?.notice !== undefined) {
    for (const line of input.completionFileCheck.notice.split("\n")) writeBesideAnswer(input.io, `  ${line}\n`);
  }
  const truncationNotice = outputTruncationNotice(input.run);
  if (truncationNotice) writeOut(input.io, `\n${truncationNotice}\n`);
  if (afterEdit !== undefined && input.io.oneShot === true) writeBesideAnswer(input.io, `  ${sanitizeExternalTerminalText(formatCommandsAfterEdit(afterEdit))}\n`);
  if (input.run.stopReason === "turn_limit") writeBesideAnswer(input.io, "  stopped: the turn used every round --max-turns allows; raise --max-turns to give it more\n");
  if (input.refused !== undefined && input.refused.length > 0) writeOut(input.io, reducedRunRefusalLine(input.refused));
  for (const notice of toolSecretNoticeLines(input.run, input.traceEvents ?? [], 2)) writeOut(input.io, `  ${notice}\n`); renderMemoryMaskedNotice(input, memoriesMasked); const remembered = formatRememberSecretsNotice(input.run.toolResults); if (remembered !== undefined) writeOut(input.io, `  ${remembered}\n`);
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

export function renderPostTurnActions(io: ChatCommandIo, options: { readonly json: boolean; readonly isTty: boolean }): void {
  // A one-shot (io.oneShot) has exited by the time this would be read: no "Next: /copy | /last ..." footer.
  if (options.json || !options.isTty || io.oneShot === true) {
    return;
  }
  // OT-FIX-TUI-1-c: without OMEGA_MAINTAINER=1 the footer leaves out a maintainer command (`/release checklist`).
  writeOut(io, `  ${formatPostTurnActionFooter(true)}\n`);
}

function renderAssistantReply(input: RenderSuccessfulTurnOutputInput): void {
  if (input.streamed.length > 0 && (!input.turnRich || input.turnLiveStream)) {
    if (!renderMissingStreamSuffix(input)) {
      renderStreamFinalUpdate(input);
    }
    writeOut(input.io, "\n");
    return;
  }
  if (input.turnRich) {
    if (input.content.length > 0) {
      const width = chatOutputColumns(input.io) ?? 80;
      const color = input.io.color ?? process.env.NO_COLOR === undefined;
      // QA #13: sanitize the MODEL text first, then style it — renderAssistant's own SGR theme
      // escapes are applied after the strip, so Omega's colors survive while injected ones don't.
      writeOut(input.io, indentSubsequentLines(renderAssistant(answerText(input.content), { color, width }), "  "));
    }
    writeOut(input.io, "\n");
    return;
  }

  if (input.streamed.length === 0 && input.content.length > 0) {
    writeOut(input.io, answerText(input.content));
    writeOut(input.io, "\n");
    return;
  }
  writeOut(input.io, "\n");
}

function renderMissingStreamSuffix(input: RenderSuccessfulTurnOutputInput): boolean {
  if (input.content === input.streamed) {
    return true;
  }
  if (input.content.startsWith(input.streamed)) {
    const suffix = answerText(input.content.slice(input.streamed.length));
    writeOut(input.io, input.turnRich ? suffix.replace(/\n/g, "\n  ") : suffix);
    return true;
  }
  return false;
}

function renderStreamFinalUpdate(input: RenderSuccessfulTurnOutputInput): void {
  if (input.content.length === 0) {
    return;
  }
  const width = chatOutputColumns(input.io) ?? 80;
  const color = input.io.color ?? process.env.NO_COLOR === undefined;
  const safeContent = answerText(input.content);
  const content = input.turnRich
    ? renderAssistant(safeContent, { color, width })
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
  const mark = color ? "[33m⚠[0m" : "⚠";
  for (const signal of input.run.contextRot ?? []) {
    const verb = signal.disposition === "continue_logged" ? "flagged" : "paused on";
    writeOut(input.io, `  ${mark} context check: ${verb} ${signal.kind.replace(/_/g, " ")} from '${signal.toolName}' — never silently continued on bad output.\n`);
  }
}

function renderLearned(input: RenderSuccessfulTurnOutputInput): void {
  if (input.learned !== undefined) {
    writeOut(input.io, renderLearnedCard(input.learned));
  }
}

function renderCost(input: RenderSuccessfulTurnOutputInput): void {
  const usage = input.turnUsage ?? input.run.usage;
  if (usage === undefined) {
    return;
  }
  const cardColor = input.io.color ?? (input.isTty && process.env.NO_COLOR === undefined);
  if (!scriptWithoutUsage(input, usage)) writeOut(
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

/** 1.9.0 saved in a memory file that is held or only read now, so it never printed these. */
const NOT_SAVED_NEW = /: the memory file is (?:held|only read)$/u;

/** The "not saved" line of a turn. In a script, stdout keeps what 1.9.0 printed there, and what is new goes to stderr. */
function writeNotSaved(io: ChatCommandIo, warning: string | undefined): void {
  if (warning === undefined) return;
  if (io.oneShot !== true && isInteractiveChatIo(io)) return writeOut(io, `  ${warning}\n`);
  const parts = warning.split("; ");
  const before = parts.filter((part) => !NOT_SAVED_NEW.test(part));
  const added = parts.filter((part) => NOT_SAVED_NEW.test(part));
  if (before.length > 0) writeOut(io, `  ${before.join("; ")}\n`);
  if (added.length > 0) writeBesideAnswer(io, `  ${added.join("; ")}\n`);
}
import { cutAnswerHeadline, CUT_ANSWER_KEPT, CUT_ANSWER_NEXT } from "./cut-answer.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { LocalOnlyError, redactSecretValuesInText } from "@omega/core";
import { boundedErrorText, maskExternalText, maskKnownValues, maskKnownValuesInJson } from "../environment-variable-name.js";
import { type AskedModel, refusedModelAdvice, withRefusedModel } from "./refused-model-advice.js";

/**
 * What a failed turn says, for every place that shows or keeps it. Known values and token shapes are hidden here, once,
 * before any output shortens, wraps or stores the text. A JSON body inside the message still parses.
 */
export function failedTurnMessage(error: unknown): string {
  return maskExternalText(boundedErrorText(error instanceof Error ? error.message : String(error)), { mayBeCut: true, shapes: (known) => redactSecretValuesInText(known) });
}

/** The model's own words as line mode writes them: no terminal controls, and known values hidden. */
function answerText(text: string): string {
  return maskKnownValues(sanitizeExternalTerminalText(text), { isAnswer: true });
}
import { waitInWords } from "./asked-wait.js";
import { knownChatTurnCause, knownTurnCause } from "./known-turn-cause.js";
