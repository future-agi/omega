import { AsyncScope } from "../async-scope.js";
import {
  modelStreamEventToJson,
  type InMemoryTraceSink,
  type JsonObject,
  type ModelStreamEvent,
  type RunOutput,
  type ToolResult,
  type TraceEvent,
} from "@omega/core";
import type { ChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import { isTransientChatError, isTransientChatErrorForRetryWindow, retryDelayMs } from "../chat/retry-policy.js";
import { TurnRetryWindowExpiredError } from "../chat/tui/turn-retry.js";
import {
  handleStreamRender,
  renderToolResultCard,
  toolCallRecordsFromModelStreamEvent, writeAnswer,
} from "../chat/stream-records.js";
import { isInteractiveChatIo } from "../chat/terminal-io.js";
import { replacedChangeNotice } from "../chat/tui/tool-output-preview.js";
import type { ChatCommandIo, ChatToolCallRecord } from "../chat/types.js";
import { contentToText, writeOut } from "../chat/utils.js";

export interface ChatCommandTurnRuntimeHooks {
  readonly signal: AbortSignal;
  readonly onTraceEvent: (event: TraceEvent) => void;
  readonly onModelStreamEvent: (event: ModelStreamEvent, context?: { readonly runId: string; readonly turn?: number; readonly ns?: readonly string[]; readonly streaming?: boolean; readonly provisional?: boolean }) => void;
  readonly onToolResult: (result: ToolResult) => void;
  /** The answer was rejected and a second one is asked for in the same turn: only the new one is the turn's text. */
  readonly askAgain: () => void;
  /** The second try brought nothing better: the first answer is the turn's text again. */
  readonly keepFirst: () => void;
  /** How often the last request was sent again. */
  readonly resent: () => number;
}

/** Observe existing trace boundaries without publishing any draft/diagnostic content. The async
 * scope isolates concurrent runs; the first run.started pins the foreground run, not its members.
 * The original sink still owns storage and reads, and observer failures never fail execution.
 */
export function createChatCommandTurnTrace(sink: Pick<InMemoryTraceSink, "record" | "list">, summariesOnly = false) {
  const scope = new AsyncScope<{
    observe: (event: TraceEvent) => void;
    runId?: string;
    active: boolean;
  }>();
  return {
    async record(event: TraceEvent): Promise<void> {
      // Private trace detail is keyed by the original object. Do not retain it in chat history.
      await sink.record(summariesOnly ? { ...event } : event);
      const current = scope.getStore();
      if (current === undefined || !current.active) return;
      if (current.runId === undefined && event.kind === "run.started") current.runId = event.runId;
      if (event.runId !== current.runId) return;
      try { current.observe(event); } catch { /* Presentation is not an execution boundary. */ }
    },
    list: (traceId?: string) => sink.list(traceId),
    async run<T>(observe: (event: TraceEvent) => void, operation: () => Promise<T>): Promise<T> {
      const current = { observe, active: true };
      return scope.run(current, async () => {
        try { return await operation(); }
        finally { current.active = false; }
      });
    },
  };
}

export interface ChatCommandTurnRuntimeInput {
  readonly run: (hooks: ChatCommandTurnRuntimeHooks) => Promise<RunOutput>;
  readonly controller: AbortController;
  readonly activity: ChatActiveTurnActivity;
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly eventStream?: Pick<ReturnType<typeof import("../event-stream.js").createEventStream>, "beginAttempt" | "retried" | "askedAgain" | "trace" | "model" | "heldBack" | "close">;
  /** Set when the answer waits for a check before it is printed: `io` is then the one that keeps it back. */
  readonly held?: Pick<HeldAnswer, "notices" | "hold" | "pass" | "asked" | "whole" | "cut" | "withdraw" | "drop" | "replace">;
  /** Keep masked tool-call arguments on the turn record (default true). */
  readonly recordToolArguments?: boolean;
  readonly turnRich: boolean;
  readonly turnLiveStream: boolean;
  readonly verboseTools: boolean;
  readonly maxRetries: number; readonly resends?: Pick<TurnResends, "listen">;
  /** Opt-in post-budget window for trace-free transient provider failures. */
  readonly retryWindowMs?: number;
  /** Injectable clock for deterministic retry-window fixtures. */
  now?(): number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface ChatCommandTurnRuntimeResult {
  readonly attempt: number;
  readonly events: readonly JsonObject[];
  readonly toolCalls: readonly ChatToolCallRecord[];
  /** Raw results observed at the tool boundary, retained for failed-turn recovery. */
  readonly toolResults: readonly ToolResult[];
  /** Streamed text the run did not withdraw: what a record or a saved turn may repeat. */
  readonly streamed: string;
  /** Every streamed delta, withdrawn text included: what line mode has already printed. */
  readonly shown: string;
  /**
   * The last completed reply with text that the run did not withdraw. When the run finished, only one
   * that no withdrawal followed: an earlier reply must not take the place of `output`.
   */
  readonly completedContent: string;
  readonly output?: RunOutput;
  readonly runError?: unknown;
}

export async function runChatCommandTurnRuntime(
  input: ChatCommandTurnRuntimeInput,
): Promise<ChatCommandTurnRuntimeResult> {
  const events: JsonObject[] = [];
  const toolCalls: ChatToolCallRecord[] = [];
  const toolResults: ToolResult[] = [];
  let turnText = new ChatTurnText();
  let shown = ""; const cuts = answerCuts();
  let output: RunOutput | undefined;
  let runError: unknown;
  let attempt = 0;
  let retryWindowStartedAt: number | undefined;
  const now = input.now ?? Date.now;
  const retryWindowMs = Math.max(0, input.retryWindowMs ?? 0);

  // Tool results are not attempt data: they record tools that really ran, so they outlive a retry.
  const clearAttemptRecord = (): void => {
    events.length = 0;
    toolCalls.length = 0;
    turnText.clear();
    shown = "";
    output = undefined;
  };

  while (true) {
    attempt += 1;
    clearAttemptRecord();
    // Keep every result observed before the terminal failure, including results from retry attempts.
    // The final successful RunOutput remains the authoritative success receipt.
    if (attempt === 1) toolResults.length = 0;
    runError = undefined;

    // The caller painted waiting first. A held stream supplies no started event until release,
    // so start the live clock at the run boundary instead. Later live/held started is a no-op.
    let modelActivityActive = !input.json;
    let presentedTextInModelCall = false;
    let repairTurn: number | undefined;
    let foregroundRunId: string | undefined;
    let requestedAt = { events: 0, toolCalls: 0, shown: 0 };
    if (!input.json) input.activity.set({ phase: "thinking", attempt });

    let first: { readonly text: ChatTurnText; readonly shown: string; readonly events: number } | undefined;
    let activeAttempt = true; let printed = false; const answer = input.json || input.held !== undefined ? undefined : replyStream(); const resends = trackResends(input, attempt, () => writeAnswer(input.io, answer?.brokeOff() ?? "", input.turnRich), () => printed);
    input.eventStream?.beginAttempt(attempt);
    try {
      output = await input.run({
        signal: input.controller.signal,
        askAgain: () => {
          first = { text: turnText, shown, events: events.length };
          input.eventStream?.askedAgain(cuts.masked(turnText.completed.length > 0 ? turnText.completed : turnText.streamed, turnText.endsCut));
          foregroundRunId = undefined;
          turnText = new ChatTurnText();
          shown = "";
        },
        resent: () => attempt - 1 + resends.ofRequest(),
        keepFirst: () => {
          if (first === undefined) return;
          ({ text: turnText, shown } = first);
          events.length = first.events;
          first = undefined;
        },
        onTraceEvent: (event) => {
          if (!activeAttempt) return; if (event.kind === "model.requested") { resends.newRequest(); input.held?.asked(); printed = false; requestedAt = { events: events.length, toolCalls: toolCalls.length, shown: shown.length }; }
          if (input.eventStream !== undefined) {
            if (event.kind === "run.started") foregroundRunId ??= event.runId;
            input.eventStream.trace(event);
          }
          if (event.kind === "model.responded" && event.data.outputTruncated === true && event.data.hasToolCalls !== true && typeof event.data.turn === "number") turnText.cut({ runId: event.runId, turn: event.data.turn });
          if (input.json || input.controller.signal.aborted) return;
          if (event.kind === "model.requested") writeAnswer(input.io, answer?.requested() ?? "", input.turnRich);
          if (event.kind === "model.responded") {
            const reply = { cut: event.data.outputTruncated === true, toolCalls: event.data.hasToolCalls === true };
            writeAnswer(input.io, answer?.responded(reply) ?? "", input.turnRich);
            if (reply.cut) input.held?.cut();
          }
          if (event.kind === "model.adversarial_verify.refuted") {
            // A missing judgement is not an objection, and exhaustion starts no repair.
            repairTurn = event.data.exhausted === false && event.data.unavailableCapability === undefined &&
              typeof event.data.turn === "number" ? event.data.turn : undefined;
          } else if (event.kind === "model.requested") {
            if (repairTurn !== undefined && typeof event.data.turn === "number" && event.data.turn > repairTurn) {
              input.activity.stop();
              writeOut(input.io, "  Check objected; starting a repair round.\n");
              repairTurn = undefined;
            }
            presentedTextInModelCall = false;
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "generating" });
          } else if (event.kind === "model.responded" && event.data.hasToolCalls === false && !presentedTextInModelCall) {
            // There is no verifier-start trace event. This includes checking and other post-model
            // work; do not infer "verifying" from model.responded or from a held stream's silence.
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "working" });
          }
        },
        onModelStreamEvent: (event, context) => {
          if (!activeAttempt || input.controller.signal.aborted) {
            return;
          }
          if (context?.ns === undefined) cuts.observe(event, context);
          const cutAnswer = isCutAnswerWithdrawn(event);
          if (input.eventStream !== undefined) {
            // Core also delivers generate() as synthetic started/delta/completed callbacks.
            // Forward released completion boundaries, but not synthetic deltas as live text.
            if (!context || context.runId !== foregroundRunId) return; if (context.provisional === true) { if (event.kind !== "model.stream.delta" || context.streaming === true) input.eventStream.heldBack(event); return; }
            if ((event.kind === "model.stream.delta" && context.streaming === true) ||
                event.kind === "model.stream.completed" || event.kind === "model.stream.retracted") {
              input.eventStream.model(event);
            }
          }
          const eventText = event.kind === "model.stream.completed"
            ? contentToText(event.response?.content)
            : event.kind === "model.stream.delta" && event.content !== undefined ? contentToText(event.content) : "";
          // Nothing of a reply that missed its format is kept, so a failed turn does not save or print its text either.
          const wrongFormat = event.kind === "model.stream.retracted" && streamRetractionReason(event.metadata) === SCHEMA_FAILURE_REASON;
          if (wrongFormat) answer?.drop(); // what it kept back as the possible start of a known value goes with the reply
          const dropped = wrongFormat && input.held?.drop() === true;
          const textBefore = (cutAnswer || wrongFormat) && turnText.streamed; turnText.observe(event, eventText, context, cutAnswer);
          if (cutAnswer || wrongFormat) {
            // The new answer takes the place of the part: its text, events and tool calls leave the turn too.
            shown = shown.slice(0, requestedAt.shown);
            clearFromCall(events, Math.min(events.length, requestedAt.events));
            toolCalls.length = Math.min(toolCalls.length, requestedAt.toolCalls);
          }
          // An event stream tells its reader what was withdrawn, so that text is no longer shown.
          if (event.kind === "model.stream.retracted" && input.eventStream !== undefined) shown = turnText.streamed;
          if (event.kind === "model.stream.completed" && eventText.length > 0) presentedTextInModelCall = true;
          if (event.kind === "model.stream.started") {
            if (input.json) {
              if (input.eventStream === undefined) events.push(modelStreamEventToJson(event));
              return;
            }
            if (!modelActivityActive) {
              modelActivityActive = true;
              input.activity.set({ phase: "thinking", attempt });
            }
            return;
          }
          if (event.kind === "model.stream.delta" && eventText.length > 0) {
            presentedTextInModelCall = true;
          }
          const streamToolCalls = toolCallRecordsFromModelStreamEvent(event, { recordArguments: input.recordToolArguments !== false });
          const completedWithOnlyToolCalls = event.kind === "model.stream.completed" &&
            streamToolCalls.length > 0 &&
            eventText.length === 0;
          if (!input.json && !completedWithOnlyToolCalls) {
            modelActivityActive = false;
            input.activity.stop();
          }
          const newStreamToolCalls = streamToolCalls.filter((record) =>
            !toolCalls.some((existing) => existing.id === record.id)
          );
          for (const record of newStreamToolCalls) {
            if (!toolCalls.some((existing) => existing.id === record.id)) {
              toolCalls.push(record);
            }
          }
          if (input.json) {
            // Every kind of model event, raw provider chunks and partial tool-call arguments too: scripts of 1.x read them.
            // `--events` is the lean way.
            if (input.eventStream === undefined) events.push(modelStreamEventToJson(event));
            if (event.kind === "model.stream.delta") shown += eventText;
            return;
          }
          if (event.kind === "model.stream.delta") input.held?.hold();
          handleStreamRender(event, input.io, (text) => {
            shown += text; printed ||= input.held === undefined && (!input.turnRich || input.turnLiveStream);
          }, input.turnRich, input.turnLiveStream, answer);
          // Printed text stays where it is, so say that it does not count.
          const unprinted = (cutAnswer || modelStreamStallStatusOf(event) !== undefined) && input.held?.withdraw() === true;
          const askedAgain = cutAnswer && !unprinted ? CUT_ANSWER_ASKED_AGAIN : wrongFormat && !dropped && typeof event.metadata?.retry === "number" ? SCHEMA_FAILURE_ASKED_AGAIN : "";
          if (askedAgain !== "" && textBefore !== turnText.streamed && (!input.turnRich || input.turnLiveStream)) (input.io.stderr ?? process.stderr).write(askedAgain);
          if (event.kind === "model.stream.completed") input.held?.whole(); else if (isAnswerWrittenAgain(event)) { if (input.held?.replace() === true) shown = turnText.streamed; } else if (event.kind === "model.stream.retracted" && event.metadata?.reason === "output_truncation") input.held?.drop(); // it comes again, whole
          if (event.kind === "model.stream.tool_call" && input.held !== undefined) { input.held.pass(); printed = true; }
          if (event.kind === "model.stream.retracted") {
            // A held rejection retracts before the repair request is assembled. Keep a neutral
            // clock running during that gap, without treating the withdrawn draft as live text.
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "working" });
          }
          if (event.kind === "model.stream.tool_call" || (completedWithOnlyToolCalls && newStreamToolCalls.length > 0)) {
            modelActivityActive = false;
            const latestTool = newStreamToolCalls.at(-1) ?? streamToolCalls.at(-1);
            input.activity.set({
              phase: "tool",
              toolName: latestTool?.name ?? "tool",
              toolIndex: toolCalls.length,
              toolCount: toolCalls.length,
            });
          }
        },
        onToolResult: (result) => {
          if (!activeAttempt) {
            return;
          }
          toolResults.push(result);
          if (input.controller.signal.aborted) {
            return;
          }
          if (!input.json) {
            modelActivityActive = false;
            input.activity.stop();
            writeOut(input.io, renderToolResultCard(result, { verbose: input.verboseTools }));
            // Only a person's chat says it on screen; a script's output stays as it was, and the model is told either way.
            const replaced = isInteractiveChatIo(input.io) && input.io.oneShot !== true ? replacedChangeNotice(result.content, "line") : undefined;
            if (replaced !== undefined) writeOut(input.io, `  ${replaced}\n`);
            input.activity.set({
              phase: "composing",
              toolCount: toolCalls.length,
            });
          }
        },
      });
    } catch (error) {
      runError = error;
    } finally {
      // Each retry is a fresh runtime run; keep the logical stream, not the old detail subscription.
      activeAttempt = false; resends.stop(); writeAnswer(input.io, answer?.end() ?? "", input.turnRich);
      input.eventStream?.close();
    }
    if (output === undefined && turnText.restoreCutParts()) shown = turnText.streamed;

    if (input.controller.signal.aborted) {
      if (resends.waiting() && input.eventStream === undefined && shown.length === 0 && toolCalls.length === 0) clearAttemptRecord();
      break;
    }
    const transientFailure = runError !== undefined && isTransientChatError(runError);
    const retryWindowFailure = runError !== undefined && isTransientChatErrorForRetryWindow(runError);
    const traceFreeFailure = shown.length === 0 && turnText.completed.length === 0 && toolCalls.length === 0;
    const withinNormalBudget = transientFailure && traceFreeFailure && attempt <= input.maxRetries;
    const withinRetryWindow = retryWindowFailure
      && traceFreeFailure
      && retryWindowMs > 0
      && input.maxRetries > 0
      && (attempt > input.maxRetries || !transientFailure);
    if (withinNormalBudget || withinRetryWindow) {
      input.activity.stop();
      let delayMs = retryDelayMs(attempt);
      let windowRemainingMs: number | undefined;
      if (withinRetryWindow) {
        const failedAt = now();
        retryWindowStartedAt ??= failedAt;
        const elapsedMs = Math.max(0, failedAt - retryWindowStartedAt);
        windowRemainingMs = retryWindowMs - elapsedMs;
        if (windowRemainingMs <= 0) {
          runError = new TurnRetryWindowExpiredError(elapsedMs, runError);
          break;
        }
        delayMs = Math.min(delayMs, windowRemainingMs);
      }
      const detail = tellRetryWait(input, { error: runError, retry: attempt, delayMs, windowRemainingMs });
      input.activity.set({
        phase: "retrying",
        attempt: attempt + 1,
        detail,
      });
      await input.sleep(delayMs);
      if (input.controller.signal.aborted) {
        // Stop without another attempt. A legacy turn record still drops the failed attempt's data.
        if (input.eventStream === undefined) clearAttemptRecord();
        break;
      }
      if (withinRetryWindow && retryWindowStartedAt !== undefined) {
        const elapsedMs = Math.max(0, now() - retryWindowStartedAt);
        if (elapsedMs >= retryWindowMs) {
          runError = new TurnRetryWindowExpiredError(elapsedMs, runError);
          break;
        }
      }
      input.activity.set({
        phase: "waiting",
        attempt: attempt + 1,
      });
      continue;
    }
    attempt += runError === undefined ? resends.inTurn() : resends.ofRequest(); break;
  }

  // Everything after this reads the text from here: what is printed at the end, the JSON record, the events and the saved chat.
  const endsCut = output === undefined ? turnText.endsCut : output.outputTruncation !== undefined;
  const text = (value: string): string => cuts.masked(value, endsCut);
  return {
    attempt,
    events,
    toolCalls,
    toolResults,
    streamed: text(turnText.streamed),
    shown: text(shown),
    completedContent: text(output === undefined ? turnText.completed : turnText.answer),
    ...(output !== undefined ? { output: withCutAnswerMasked(output, cuts) } : {}),
    ...(runError !== undefined ? { runError } : {}),
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { tellRetryWait } from "./retry-line.js";

/**
 * Shows the resends the retry wrapper makes inside one run, as the turn loop shows its own, and counts them: a turn that
 * worked tells how often it had to send again in all, a failed one how often its last request was sent.
 */
function trackResends(input: ChatCommandTurnRuntimeInput, attempt: number, writeHeldText: () => void, printed: () => boolean) {
  let ofRequest = 0;
  let inTurn = 0;
  let waiting = false;
  const stop = input.resends?.listen({
    printed,
    waiting(retry, error, delayMs) {
      waiting = true;
      ofRequest = retry;
      input.activity.stop();
      writeHeldText(); // a cut answer can have printed text
      // Answers with nothing in them have a count of their own, which goes past the usual one.
      const maxRetries = retry > input.maxRetries ? EMPTY_ANSWER_RESENDS : input.maxRetries;
      const detail = tellRetryWait({ ...input, maxRetries, io: notices(input) }, { error, retry, delayMs });
      input.activity.set({ phase: "retrying", attempt: attempt + retry, detail });
    },
    resumed(retry) {
      waiting = false;
      inTurn += 1;
      input.eventStream?.retried(attempt + retry);
      input.activity.set({ phase: "waiting", attempt: attempt + retry });
    },
  });
  return {
    newRequest: () => { ofRequest = 0; },
    ofRequest: () => ofRequest,
    inTurn: () => inTurn,
    /** True while a request waits to be sent again. */
    waiting: () => waiting,
    stop: () => stop?.(),
  };
}
const CUT_ANSWER_ASKED_AGAIN = "omega chat: the answer was cut off and is asked for again; the new answer replaces the part already printed.\n";
import { EMPTY_ANSWER_RESENDS, isCutAnswerWithdrawn, type TurnResends } from "../chat/chat-model-retry.js";
import { ChatTurnText } from "./turn-text.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isAnswerWrittenAgain, replyStream } from "../chat/reply-stream.js"; import { answerCuts, withCutAnswerMasked } from "../chat/answer-cuts.js";
import { restoreCutAnswer, type WithdrawnCutAnswer } from "../chat/cut-answer.js";
import type { HeldAnswer } from "../chat/held-answer.js";
import { modelStreamStallStatusOf } from "@omega/core";
/** Where a line about a request that is sent again is printed: an answer may be held. */
const notices = (input: ChatCommandTurnRuntimeInput): ChatCommandIo => input.held?.notices ?? input.io;

import { SCHEMA_FAILURE_ASKED_AGAIN, SCHEMA_FAILURE_REASON, streamRetractionReason } from "../chat/tui/live-controller-stream-draft.js";
/**
 * Clears the events of the model call that began at `from`, but for its first `model.stream.started`: the call goes on
 * with the new answer, and only its first request gives that event.
 */
function clearFromCall(events: JsonObject[], from: number): void {
  const started = events.slice(from).find((event) => event.kind === "model.stream.started");
  events.length = from;
  if (started !== undefined) events.push(started);
}
