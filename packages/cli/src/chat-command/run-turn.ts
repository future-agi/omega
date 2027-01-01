import { notThePerson } from "../chat/who-speaks-in-lines.js";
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
import { freeSearchNoticeOnce } from "../chat/free-search-notice.js";
import { isTransientChatError, isTransientChatErrorForRetryWindow, parkDelayMs, retryDelayMs } from "../chat/retry-policy.js";
import { providerPause, TurnRetryWindowExpiredError } from "../chat/tui/turn-retry.js";
import {
  handleStreamRender,
  renderToolResultCard,
  toolCallRecordsFromModelStreamEvent,
  toolResultForStdout,
} from "../chat/stream-records.js";
import { isInteractiveChatIo, speaksToPerson, writeBesideAnswer } from "../chat/terminal-io.js";
import { replacedChangeNotice } from "../chat/tui/tool-output-preview.js"; import { wroteOver } from "../chat/files-seen.js";
import { goesOnLine, withoutSameAnswer, type RefusedAnswers } from "../chat/refused-answer.js";
import type { ChatCommandIo, ChatToolCallRecord } from "../chat/types.js"; import { createWaitWords } from "./wait-words.js";
import { contentToText, writeOut } from "../chat/utils.js";

export interface ChatCommandTurnRuntimeHooks {
  readonly signal: AbortSignal;
  readonly onTraceEvent: (event: TraceEvent) => void;
  readonly onModelStreamEvent: (event: ModelStreamEvent, context?: { readonly runId: string; readonly streaming?: boolean; readonly provisional?: boolean }) => void;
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
  readonly held?: Pick<HeldAnswer, "notices" | "hold" | "pass" | "asked" | "whole" | "withdraw" | "drop" | "replace">;
  /** Set for a person: shows an answer that the second model refused, before the repair round starts. */
  readonly refusedAnswers?: Pick<RefusedAnswers, "newTurn" | "observe" | "onScreen" | "printed" | "wentOn">;
  /** Keep masked tool-call arguments on the turn record (default true). */
  readonly recordToolArguments?: boolean;
  readonly turnRich: boolean;
  readonly turnLiveStream: boolean; /** There is no busy line: a long wait is named on stderr. */ readonly saysWaits?: boolean; /** Said once behind the first such line. */ readonly waitHint?: string;
  readonly verboseTools: boolean; /** Whether the person was asked about this edit. */ wasAsked?(callId: string): boolean;
  readonly maxRetries: number; readonly resends?: Pick<TurnResends, "listen">;
  /** Opt-in post-budget window for trace-free transient provider failures. */
  readonly retryWindowMs?: number;
  /** Injectable clock for deterministic retry-window fixtures. */
  now?(): number;
  readonly sleep: (ms: number) => Promise<void>;
  /** Told when a tool begins or has ended, with all of the turn so far. */
  onWork?(calls: readonly ChatToolCallRecord[], results: readonly ToolResult[]): void;
}

export interface ChatCommandTurnRuntimeResult {
  readonly attempt: number;
  /** How often the last request was sent again, also by a provider with a retry of its own and after a silence. */
  readonly retries: number;
  readonly events: readonly JsonObject[];
  readonly toolCalls: readonly ChatToolCallRecord[];
  /** Raw results observed at the tool boundary, retained for failed-turn recovery. */
  readonly toolResults: readonly ToolResult[];
  readonly streamed: string;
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
  let streamed = "";
  let completedContent = "";
  /** The answer that was printed before its check, and the one after which the agent went on by itself. */
  let shownDraft: string | undefined, goesOnAfter: string | undefined;
  let output: RunOutput | undefined;
  let runError: unknown;
  let attempt = 0;
  let retries = 0;
  let retryWindowStartedAt: number | undefined, windowProbes = 0;
  const now = input.now ?? Date.now;
  const retryWindowMs = Math.max(0, input.retryWindowMs ?? 0);

  // Tool results are not attempt data: they record tools that really ran, so they outlive a retry.
  const clearAttemptRecord = (): void => {
    events.length = 0;
    toolCalls.length = 0;
    streamed = "";
    completedContent = "";
    output = undefined;
  };

  input.refusedAnswers?.newTurn();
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
    const answer = trackCutAnswer(events, toolCalls); const layout = input.turnRich && input.turnLiveStream && !input.json && input.held === undefined ? streamLayoutFor(input.io) : undefined;
    if (!input.json) input.activity.set({ phase: "thinking", attempt });

    let first: { readonly streamed: string; readonly completedContent: string; readonly events: number } | undefined;
    const waits = input.saysWaits === true ? createWaitWords((line) => void (input.io.stderr ?? process.stderr).write(!input.json && input.held === undefined && /[^\n]$/u.test(streamed) ? `\n${line}` : line), () => toolCalls, input.waitHint) : undefined; const quiet = input.saysWaits === true ? createQuietWatch((line) => void (input.io.stderr ?? process.stderr).write(!input.json && input.held === undefined && /[^\n]$/u.test(streamed) ? `\n${line}` : line)) : undefined;
    let activeAttempt = true; let printed = false; const resends = trackResends(input, attempt, () => printed);
    input.eventStream?.beginAttempt(attempt);
    try {
      output = await input.run({
        signal: input.controller.signal,
        askAgain: () => {
          first = { streamed, completedContent, events: events.length };
          input.eventStream?.askedAgain(completedContent.length > 0 ? completedContent : streamed);
          foregroundRunId = undefined;
          streamed = "";
          completedContent = "";
        },
        resent: () => attempt - 1 + resends.ofRequest(),
        keepFirst: () => {
          if (first === undefined) return;
          ({ streamed, completedContent } = first);
          events.length = first.events;
          first = undefined;
        },
        onTraceEvent: (event) => {
          if (!activeAttempt) return; waits?.trace(event); quiet?.trace(event); if (event.kind === "model.requested") { resends.newRequest(); printed = false; answer.begin(streamed); input.held?.asked(); }
          if (event.kind === "run.started") foregroundRunId ??= event.runId;
          if (event.runId === foregroundRunId) answer.follow(event);
          if (input.eventStream !== undefined) {
            input.eventStream.trace(event);
          }
          if (input.json || input.controller.signal.aborted) return;
          if (event.kind === "model.adversarial_verify.refuted") {
            // A missing judgement is not an objection, and exhaustion starts no repair.
            repairTurn = event.data.exhausted === false && event.data.unavailableCapability === undefined &&
              typeof event.data.turn === "number" ? event.data.turn : undefined;
            if (repairTurn !== undefined && input.refusedAnswers !== undefined) {
              input.activity.stop();
              if (input.refusedAnswers.observe(event)) repairTurn = goesOnAfter = undefined; // what it found stands below the answer
            }
          } else if (event.kind === "model.requested") {
            if (repairTurn !== undefined && typeof event.data.turn === "number" && event.data.turn > repairTurn) {
              input.activity.stop();
              writeOut(input.io, speaksToPerson(input.io, input.verboseTools) ? "  Checking the answer once more.\n" : "  Check objected; starting a repair round.\n");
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
        onModelStreamEvent: withoutSameAnswer(() => (input.json || input.held !== undefined ? undefined : (goesOnAfter ?? input.refusedAnswers?.onScreen())), (event, context) => {
          if (!activeAttempt || input.controller.signal.aborted) {
            return;
          }
          if (modelStreamStallStatusOf(event) !== undefined && (context === undefined || context.runId === foregroundRunId)) resends.sentAgain();
          waits?.heard(!input.json && input.held === undefined && event.kind === "model.stream.delta"); const cutAnswer = isCutAnswerWithdrawn(event), writtenAgain = answerWrittenAgain(event);
          if (input.eventStream !== undefined) {
            // Core also delivers generate() as synthetic started/delta/completed callbacks.
            // Forward released completion boundaries, but not synthetic deltas as live text.
            if (!context || context.runId !== foregroundRunId) return; if (context.provisional === true) { if (event.kind !== "model.stream.delta" || context.streaming === true) input.eventStream.heldBack(event); return; }
            if ((event.kind === "model.stream.delta" && context.streaming === true) ||
                event.kind === "model.stream.completed" || event.kind === "model.stream.retracted") {
              input.eventStream.model(event);
            }
            if (event.kind === "model.stream.retracted" && !cutAnswer && writtenAgain === undefined) {
              streamed = "";
              completedContent = "";
            }
          }
          if (cutAnswer || event.kind === "model.stream.retracted") layout?.drop(); if (event.kind === "model.stream.completed") layout?.flush();
          // Text that was shown before its check: the runtime takes it back because a tool call or another answer follows.
          // What it delivers all the same (`verification_not_passed`) stays the turn's text.
          if (event.kind === "model.stream.retracted" && !cutAnswer && input.refusedAnswers !== undefined && streamRetractionReason(event.metadata) !== VERIFICATION_NOT_PASSED_RETRACTION_REASON) {
            streamed = answer.leave(streamed);
            const why = goesOnLine(streamRetractionReason(event.metadata));
            if (shownDraft !== undefined && why !== undefined) {
              input.activity.stop();
              writeOut(input.io, "\n\n  ");
              goesOnAfter = shownDraft;
              input.refusedAnswers.wentOn(shownDraft, streamRetractionReason(event.metadata));
            }
            shownDraft = undefined;
          }
          if (cutAnswer) {
            const shown = streamed;
            streamed = answer.withdraw(streamed);
            // Printed text stays where it is, so say that it does not count.
            const unprinted = input.held?.withdraw() === true;
            if (!input.json && !unprinted && shown !== streamed && (!input.turnRich || input.turnLiveStream)) (input.io.stderr ?? process.stderr).write(answer.goesOn() ? LAST_PART_ASKED_AGAIN : CUT_ANSWER_ASKED_AGAIN);
          }
          if (writtenAgain === "from the cut") { streamed = answer.drop(streamed); input.held?.drop(); } else if (writtenAgain === "whole") {
            const shown = streamed;
            streamed = answer.onlyThisReply(streamed);
            completedContent = answer.reply();
            const unprinted = input.held?.replace() === true;
            if (!input.json && !unprinted && shown !== streamed && (!input.turnRich || input.turnLiveStream)) (input.io.stderr ?? process.stderr).write(ANSWER_WRITTEN_AGAIN);
          }
          // Nothing of a reply that missed its format is kept, so a failed turn does not save or print its text either.
          if (event.kind === "model.stream.retracted" && streamRetractionReason(event.metadata) === SCHEMA_FAILURE_REASON) {
            const shown = streamed;
            streamed = answer.drop(streamed);
            completedContent = "";
            const unprinted = input.held?.drop() === true;
            if (!input.json && !unprinted && typeof event.metadata?.retry === "number" && shown !== streamed && (!input.turnRich || input.turnLiveStream)) (input.io.stderr ?? process.stderr).write(SCHEMA_FAILURE_ASKED_AGAIN);
          }
          if (event.kind === "model.stream.completed") {
            const completedText = contentToText(event.response?.content);
            if (completedText.length > 0) {
              completedContent = answer.completed(completedContent, completedText);
              presentedTextInModelCall = true;
            }
            input.held?.whole();
          }
          if (input.refusedAnswers !== undefined && event.kind === "model.stream.completed" && context?.provisional === true && !input.json && (!input.turnRich || input.turnLiveStream) && (event.response?.toolCalls?.length ?? 0) === 0 && answer.written(streamed).trim() !== "") {
            // The answer stands there for the person. Its check comes now, and the busy line below it says so. A one-shot into a pipe gets no line of it.
            writeOut(input.io, "\n");
            shownDraft = answer.written(streamed);
            input.refusedAnswers.printed(shownDraft);
            modelActivityActive = true;
            input.activity.set({ phase: "thinking", attempt, detail: "working" });
            return;
          }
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
          if (event.kind === "model.stream.delta" && contentToText(event.content).length > 0) {
            presentedTextInModelCall = true;
          }
          const streamToolCalls = toolCallRecordsFromModelStreamEvent(event, { recordArguments: input.recordToolArguments !== false });
          const completedWithOnlyToolCalls = event.kind === "model.stream.completed" &&
            streamToolCalls.length > 0 &&
            contentToText(event.response?.content).length === 0;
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
          if (newStreamToolCalls.length > 0) input.onWork?.(toolCalls, toolResults);
          if (input.json) {
            // Every kind of model event, raw provider chunks and partial tool-call arguments too: scripts of 1.x read them.
            // `--events` is the lean way.
            if (input.eventStream === undefined) events.push(modelStreamEventToJson(event));
            if (event.kind === "model.stream.delta" && event.content !== undefined) {
              streamed += contentToText(event.content);
            }
            return;
          }
          if (event.kind === "model.stream.delta") input.held?.hold();
          handleStreamRender(event, input.io, (text) => {
            streamed += text; printed ||= input.held === undefined && (!input.turnRich || input.turnLiveStream);
          }, input.turnRich, input.turnLiveStream, speaksToPerson(input.io, input.verboseTools), layout);
          if (modelStreamStallStatusOf(event) !== undefined) input.held?.withdraw(); // a reply that went silent comes again, whole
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
        }),
        onToolResult: (result) => {
          if (!activeAttempt) {
            return;
          }
          toolResults.push(result);
          input.onWork?.(toolCalls, toolResults);
          if (input.controller.signal.aborted) {
            return;
          }
          const shown = toolResultForStdout(input.io, result, input.json);
          if (!input.json) {
            modelActivityActive = false;
            input.activity.stop(); layout?.flush();
            writeOut(input.io, notThePerson(input.io, renderToolResultCard(shown, { verbose: input.verboseTools, person: speaksToPerson(input.io, input.verboseTools), wasAsked: input.wasAsked?.(result.id) })));
            // Only a person's chat says it on screen; a script's output stays as it was, and the model is told either way.
            const person = isInteractiveChatIo(input.io) && input.io.oneShot !== true;
            const over = wroteOver(result), replaced = person ? (over.said ?? replacedChangeNotice(result.content, "line", over.canUndo)) : undefined;
            if (replaced !== undefined) writeOut(input.io, `  ${replaced}\n`);
            const noSearch = person ? freeSearchNoticeOnce(input.io, result.name, result.content) : undefined;
            if (noSearch !== undefined) writeOut(input.io, `  ${noSearch}\n`);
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
      activeAttempt = false; resends.stop(); retries = attempt - 1 + resends.again(); layout?.flush(); waits?.stop(); quiet?.stop();
      input.eventStream?.close();
    }
    if (output === undefined) streamed = answer.restore(streamed);

    if (input.controller.signal.aborted) {
      if (resends.waiting() && input.eventStream === undefined && streamed.length === 0 && toolCalls.length === 0) clearAttemptRecord();
      break;
    }
    const transientFailure = runError !== undefined && isTransientChatError(runError);
    const retryWindowFailure = runError !== undefined && isTransientChatErrorForRetryWindow(runError);
    const traceFreeFailure = streamed.length === 0 && completedContent.length === 0 && toolCalls.length === 0;
    const withinNormalBudget = transientFailure && traceFreeFailure && attempt <= input.maxRetries;
    const withinRetryWindow = retryWindowFailure
      && traceFreeFailure
      && retryWindowMs > 0
      && input.maxRetries > 0
      && (attempt > input.maxRetries || !transientFailure);
    if (withinNormalBudget || withinRetryWindow) {
      input.activity.stop();
      const detail = retryDetail(input.io, runError);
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
        delayMs = Math.min(parkDelayMs(windowProbes += 1), windowRemainingMs); // a long outage is not asked every eight seconds
      }
      if (!input.json) {
        const progress = windowRemainingMs === undefined ? `${attempt}/${input.maxRetries}` : `${attempt}`;
        const countdown = windowRemainingMs === undefined ? "" : ` (${(windowRemainingMs / 1000).toFixed(1)}s left)`;
        writeOut(input.io, `\n  ↻ transient error (${detail}); retrying ${progress}${countdown}…\n  `);
      }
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

  return {
    attempt,
    retries,
    events,
    toolCalls,
    toolResults,
    streamed,
    completedContent,
    ...(output !== undefined ? { output } : {}),
    ...(runError !== undefined ? { runError } : {}),
  };
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay } from "../display-cut.js";
/**
 * Shows the resends the retry wrapper makes inside one run, as the turn loop shows its own, and counts them: a turn that
 * worked tells how often it had to send again in all, a failed one how often its last request was sent.
 */
function trackResends(input: ChatCommandTurnRuntimeInput, attempt: number, printed: () => boolean) {
  let ofRequest = 0;
  let inTurn = 0;
  let waiting = false;
  let again = 0;
  /**
   * A limit or an overload of the provider passes by itself: one line says how long the chat waits, and counts down where
   * the activity line is on. A script's stdout keeps the lines it always had, one for each of the usual tries.
   */
  const pauseForProvider = (pause: string, retry: number, delayMs: number, detail: string): void => {
    const until = Date.now() + delayMs;
    const line = (ms: number): string => `${pause}; trying again in ${waitInWords(Math.max(1, ms))}`;
    const person = !input.json && input.io.oneShot !== true && isInteractiveChatIo(input.io);
    if (!person) {
      if (!input.json && retry <= input.maxRetries) writeOut(input.io, `\n  ↻ transient error (${detail}); retrying ${retry}/${input.maxRetries}…\n  `);
      writeBesideAnswer(input.io, `omega chat: ${line(delayMs)}.\n`);
    } else if (input.activity.shown !== true) writeOut(input.io, `\n  ↻ ${line(delayMs)}. Ctrl-C stops.\n  `);
    input.activity.set({ phase: "retrying", attempt: attempt + retry, detail, wait: () => `${line(until - Date.now())}.` });
  };
  const stop = input.resends?.listen({
    printed,
    resentInside: () => { again += 1; },
    waiting(retry, error, delayMs) {
      waiting = true;
      ofRequest = retry;
      input.activity.stop();
      const detail = retryDetail(input.io, error);
      const pause = providerPause(error);
      if (pause !== undefined) return pauseForProvider(pause, retry, delayMs, detail);
      // The wait is told when the provider named one. A script's stdout keeps its line, and stderr has the time.
      const asked = namedWaitMs(error);
      const wait = asked > 0 ? waitInWords(delayMs) : undefined;
      const terminal = isInteractiveChatIo(input.io);
      if (!input.json) writeOut(input.held?.notices ?? input.io, `\n  ↻ transient error (${detail}); retrying ${retry}/${retry > input.maxRetries ? EMPTY_ANSWER_RESENDS : input.maxRetries}${terminal && wait !== undefined ? `, waiting ${wait}` : ""}…\n  `);
      if (!input.json && !terminal && wait !== undefined) writeBesideAnswer(input.io, `omega chat: waiting ${wait}${delayMs > asked ? "" : ", as the provider asked"}.\n`);
      input.activity.set({ phase: "retrying", attempt: attempt + retry, detail });
    },
    resumed(retry) {
      waiting = false;
      inTurn += 1;
      again += 1;
      input.eventStream?.retried(attempt + retry);
      input.activity.set({ phase: "waiting", attempt: attempt + retry });
    },
  });
  return {
    newRequest: () => { ofRequest = 0; again = 0; },
    /** How often the current request really went out again. */
    again: () => again,
    sentAgain: () => { again += 1; },
    ofRequest: () => ofRequest,
    inTurn: () => inTurn,
    /** True while a request waits to be sent again. */
    waiting: () => waiting,
    stop: () => stop?.(),
  };
}
/**
 * An answer that broke off and is asked for again: its text, tool calls and events leave the turn, because the new
 * answer takes their place. When no new answer comes, the longest part is the turn's text again.
 */
function trackCutAnswer(events: JsonObject[], toolCalls: ChatToolCallRecord[]) {
  let from = { text: 0, events: 0, toolCalls: 0 };
  let withdrawn: WithdrawnCutAnswer | undefined;
  // A reply that was cut at the output limit goes on in the next one (core's cut-answer.ts): `cut` once it came, `goesOn` for the next call.
  let cut = false, goesOn = false, reply = "";
  return {
    begin(streamed: string): void {
      from = { text: streamed.length, events: events.length, toolCalls: toolCalls.length };
      withdrawn = undefined;
    },
    follow(event: TraceEvent): void {
      if (event.kind === "model.requested") { goesOn = cut; cut = false; reply = ""; }
      // A reply without text leaves a cut answer open.
      else if (event.kind === "model.responded") cut = event.data.hasToolCalls !== true && (event.data.outputTruncated === true || (goesOn && reply === ""));
    },
    /** The text of the answer when `text` completes a reply. `before` is the answer up to it. */
    completed(before: string, text: string): string {
      reply = text;
      return goesOn ? before + text : text;
    },
    /** Whether the open reply goes on with an answer that was cut before it. */
    goesOn: (): boolean => goesOn,
    /** The latest reply alone. */
    reply: (): string => reply,
    /** `streamed` without the cut replies that the latest one wrote again. */
    onlyThisReply(streamed: string): string {
      const text = streamed.slice(from.text);
      from = { ...from, text: 0 };
      return text;
    },
    withdraw(streamed: string): string {
      const text = streamed.slice(from.text);
      if (text.trim().length > (withdrawn?.text.trim().length ?? 0)) withdrawn = { from: from.text, text };
      clearFromCall(events, from.events);
      toolCalls.length = from.toolCalls;
      return streamed.slice(0, from.text);
    },
    /** The text of this call is printed and stays there, but the turn goes on without it. */
    leave: (streamed: string): string => streamed.slice(0, from.text),
    /** What this call has written so far. */
    written: (streamed: string): string => streamed.slice(from.text),
    /** Like `withdraw`, for a reply of which nothing may come back. */
    drop(streamed: string): string {
      clearFromCall(events, from.events);
      toolCalls.length = from.toolCalls;
      return streamed.slice(0, from.text);
    },
    restore: (streamed: string): string => restoreCutAnswer(streamed, withdrawn) ?? streamed,
  };
}
/**
 * Whether the reply that should go on with a cut answer wrote all of it again: known from its start (`from the cut`: its text comes once more,
 * complete), or once it is there (`whole`: the cut replies do not count).
 */
function answerWrittenAgain(event: ModelStreamEvent): "from the cut" | "whole" | undefined {
  if (event.kind !== "model.stream.retracted" || event.metadata?.reason !== "output_truncation") return undefined;
  const { verdict } = event.metadata;
  return verdict === "replaced" ? "whole" : verdict === "withdrawn" ? "from the cut" : undefined;
}
const ANSWER_WRITTEN_AGAIN = "omega chat: the model wrote its cut-off answer again from the start; that one replaces the part already printed.\n";
const CUT_ANSWER_ASKED_AGAIN = "omega chat: the answer was cut off and is asked for again; the new answer replaces the part already printed.\n"; const LAST_PART_ASKED_AGAIN = "omega chat: the last part of the answer broke off and is asked for again; it follows from its start, and what was printed before that part stays right.\n";
import { EMPTY_ANSWER_RESENDS, isCutAnswerWithdrawn, type TurnResends } from "../chat/chat-model-retry.js";
import { modelStreamStallStatusOf } from "@omega/core";
import { restoreCutAnswer, type WithdrawnCutAnswer } from "../chat/cut-answer.js";
import { oneShotFailureDetail } from "../chat/one-shot-turn-failure.js";
import type { HeldAnswer } from "../chat/held-answer.js";
import { streamLayoutFor } from "../chat/stream-layout.js";

/**
 * What a line about a request that is sent again says of the error: the provider's own sentence at a terminal, and on a
 * script's stdout the start of the whole message, as 1.9.0 printed it. Both are masked.
 */
function retryDetail(io: ChatCommandIo, error: unknown): string {
  const text = maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
  return cutForDisplay(isInteractiveChatIo(io) ? oneShotFailureDetail(text) : text, 60);
}
import { SCHEMA_FAILURE_ASKED_AGAIN, SCHEMA_FAILURE_REASON, streamRetractionReason, VERIFICATION_NOT_PASSED_RETRACTION_REASON } from "../chat/tui/live-controller-stream-draft.js";
/**
 * Clears the events of the model call that began at `from`, but for its first `model.stream.started`: the call goes on
 * with the new answer, and only its first request gives that event.
 */
function clearFromCall(events: JsonObject[], from: number): void {
  const started = events.slice(from).find((event) => event.kind === "model.stream.started");
  events.length = from;
  if (started !== undefined) events.push(started);
}
import { namedWaitMs, waitInWords } from "../chat/asked-wait.js";
import { createQuietWatch } from "../chat/turn-output.js";
