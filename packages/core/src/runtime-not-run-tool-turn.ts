// A TOOL-CALL TURN THE RUNTIME DOES NOT RUN: one concern. The provider's own stop says the turn is not one
// to act on, so none of its tool calls runs, whatever the calls look like:
//
// - The provider DECLINED the turn (`response.decline`: its classifier refused, or its filter withheld the
//   output). Running tools the vendor refused to stand behind is the false-approval class, so the run ends on
//   that turn, exactly as it does on a declined turn with no tool call.
// - The provider STOPPED the turn at its output limit (`length`, `max_tokens`, `MAX_TOKENS`,
//   `max_output_tokens`). The stop can cut a call's arguments anywhere, and a cut call can still parse: a
//   call cut before any argument text arrives as `{}`, and a vendor that parses its own output returns the
//   part it had. Nothing in the turn proves which calls are whole, so none runs, and the model is asked again.
//   After MAX_CUT_TOOL_TURNS such turns in a row the run ends: a model that writes one long file sends the same
//   call again, and it is cut at the same place until the budget is gone.
//
// Each call is recorded as not run, with the reason, in `toolResults`, in the transcript and on its
// `tool.finished` trace event. The runtime loop (runtime.ts) decides what happens after the turn.

import { modelResponseOutputCapStop } from "./model-finish-reason-output-cap.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, Message, ModelDecline, ModelResponse, ToolCall, ToolResult } from "./types.js";

/** The error each tool call of a declined turn records. */
export const DECLINED_TURN_TOOL_CALL_ERROR = "not run: the provider declined this turn";

/** How the error of a call that an output limit cut opens. Saved transcripts hold it, so {@link cutToolTurnsAtEnd} reads it back. */
const CUT_TOOL_CALL_OPENING = "not run: the provider stopped this turn at its output limit (";

/**
 * The error each tool call of a turn the provider stopped at its output limit records, naming the provider's
 * own stop. The model reads it on its next request.
 */
export function outputLimitTurnToolCallError(providerStopReason: string): string {
  return `${CUT_TOOL_CALL_OPENING}${providerStopReason}), ` +
    "so its tool calls may be cut short; send them again, fewer or smaller";
}

/** Why none of a response's tool calls may run. */
export interface NotRunToolTurn {
  /** `provider_declined` ends the run on the turn; `output_limit_stop` and `middleware_model` ask the model again. */
  readonly reason: "provider_declined" | "output_limit_stop" | "middleware_model";
  /** The `error` every call of the turn records. */
  readonly error: string;
  /** What each not-run result's `metadata` and `tool.finished` event carry. */
  readonly marker: JsonObject;
}

/**
 * Why none of this response's tool calls may run, or `undefined` when they may (or when it has none). A
 * decline wins over an output-limit stop.
 */
export function notRunToolTurn(response: ModelResponse): NotRunToolTurn | undefined {
  if (!response.toolCalls?.length) {
    return undefined;
  }
  if (response.decline !== undefined) {
    return {
      reason: "provider_declined",
      error: DECLINED_TURN_TOOL_CALL_ERROR,
      marker: { runtimeNotRun: "provider_declined", providerReason: response.decline.providerReason }
    };
  }
  const stop = modelResponseOutputCapStop(response);
  if (stop !== undefined) {
    return {
      reason: "output_limit_stop",
      error: outputLimitTurnToolCallError(stop),
      marker: { runtimeNotRun: "output_limit_stop", providerStopReason: stop }
    };
  }
  return undefined;
}

/** The not-run record of each call of a response an `afterModel` hook sent back to the model with `{ jumpTo: "model" }`. */
export const MIDDLEWARE_MODEL_NOT_RUN: NotRunToolTurn = {
  reason: "middleware_model",
  error: "not run: middleware asked the model again (middleware_model)",
  marker: { runtimeNotRun: "middleware_model" }
};

/**
 * The failed tool result a call of a not-run turn records: `ok: false`, no content, the turn's reason. A call
 * whose arguments did not parse keeps that problem as `metadata.argumentsError`.
 */
export function notRunToolResult(call: ToolCall, turn: NotRunToolTurn): ToolResult {
  return {
    id: call.id,
    name: call.name,
    ok: false,
    content: null,
    error: turn.error,
    metadata: { ...turn.marker, ...(call.argumentsError !== undefined ? { argumentsError: call.argumentsError } : {}) }
  };
}

/** The tool message that answers a call of a not-run turn in the transcript, paired with the call's id. */
export function notRunToolMessage(call: ToolCall, turn: NotRunToolTurn): Message {
  return { role: "tool", name: call.name, toolCallId: call.id, content: JSON.stringify({ ok: false, error: turn.error }) };
}

/** The response without its tool calls: what a declined tool-call turn ends the run with. */
export function withoutToolCalls(response: ModelResponse): ModelResponse {
  const { toolCalls: _notRun, ...rest } = response;
  return rest;
}

/**
 * A decline as a trace event records it: the kind, the provider's code and its category, never the
 * provider's explanation text.
 */
export function declineTraceData(decline: ModelDecline): JsonObject {
  return {
    kind: decline.kind,
    providerReason: decline.providerReason,
    ...(decline.category !== undefined ? { category: decline.category } : {})
  };
}

/** How many replies in a row may be cut at the output limit, with none of their tool calls run, before the run ends. */
export const MAX_CUT_TOOL_TURNS = 3;

/** How many replies may be cut there while no step gets anything done, when at least one reply in three is cut. */
export const MAX_CUT_WITHOUT_STEP = 10;

/**
 * The cut replies since a step last got something done: a change, or a look at something not seen before. A model that looks
 * at the same file after each of them is never cut three times in a row.
 */
export interface CutWithoutStep {
  /** How many steps had got something done by then. */
  readonly steps: number;
  /** The turn of the first cut reply since. */
  readonly from: number;
  readonly cut: number;
}

/** Counts the reply that was cut on `turn`, when `steps` steps of the run have got something done. */
export function cutAgainWithoutStep(before: CutWithoutStep | undefined, steps: number, turn: number): CutWithoutStep {
  return before?.steps === steps ? { ...before, cut: before.cut + 1 } : { steps, from: turn, cut: 1 };
}

/** Whether so many of the replies up to `turn` were cut that the run should end. */
export function cutTooOften(since: CutWithoutStep | undefined, turn: number): boolean {
  return since !== undefined && since.cut >= MAX_CUT_WITHOUT_STEP && turn - since.from < 3 * since.cut;
}

/**
 * Ends a run whose model was stopped at its output limit {@link MAX_CUT_TOOL_TURNS} times in a row before one tool call was
 * complete, or {@link MAX_CUT_WITHOUT_STEP} times without a step between them that got anything done. None of those calls
 * ran. The same request would be cut again, so the error is not retried.
 */
export class OmegaOutputLimitRepeatedError extends Error {
  /** Always `OMEGA_OUTPUT_LIMIT_REPEATED`. */
  readonly code = "OMEGA_OUTPUT_LIMIT_REPEATED";
  /** How many replies were cut: {@link MAX_CUT_TOOL_TURNS} in a row, or {@link MAX_CUT_WITHOUT_STEP}. */
  readonly limit: number;
  /** The turn of the last cut reply. */
  readonly turn: number;

  constructor(turn: number, limit: number = MAX_CUT_TOOL_TURNS) {
    // Short enough for a list of tasks, which shows 200 characters of an error.
    super(`The run stopped: the model's reply reached its output limit ${limit} times ${limit === MAX_CUT_TOOL_TURNS ? "in a row " : ""}in the middle of a tool call. ` +
      "Ask for smaller parts, raise the output limit (maxOutputTokens), or choose another model.");
    this.name = "OmegaOutputLimitRepeatedError";
    this.limit = limit;
    this.turn = turn;
  }
}

/**
 * The cut tool turns a resumed run already has behind it, so a run that was stopped and taken up again keeps its count.
 * `messages` is what such a run starts with: the restored transcript, then the run's own input once more. A new input
 * starts the count again, and so do a plain answer and a turn whose calls ran.
 */
export function cutToolTurnsAtEnd(messages: readonly Message[]): number {
  const input = JSON.stringify(messages.at(-1)?.content);
  const isInput = (message: Message): boolean => message.role === "user" && JSON.stringify(message.content) === input;
  const restored = messages.slice(0, -1).reverse();
  const asked = restored.find((message) => isInput(message) || (message.role === "user" && ownField(message.metadata ?? {}, "runtimeContinuation") === undefined));
  if (asked === undefined || !isInput(asked)) return 0;
  let turns = 0;
  let answered = false;
  for (const message of restored) {
    if (message.role === "tool") {
      if (typeof message.content !== "string" || !message.content.startsWith(CUT_TOOL_MESSAGE_OPENING)) return turns;
      answered = true;
    } else if (message.role === "assistant" && answered) {
      turns += 1;
      answered = false;
    } else if (!isInput(message)) {
      return turns;
    }
  }
  return turns;
}

/** What `notRunToolMessage` writes for a cut call, up to the provider's own stop reason. */
const CUT_TOOL_MESSAGE_OPENING = JSON.stringify({ ok: false, error: CUT_TOOL_CALL_OPENING }).slice(0, -2);
