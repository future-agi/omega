import { memoryQuestionShaped } from "./contexts.js";
import type { ContextPack } from "@omega/memory/stores";
import type { ModelResponse } from "./types.js";

/**
 * The memory answer settle stage: after the agent has answered a question from recalled memory and before after-agent
 * middleware runs, a later slice may repair the answer (for example a refusal with a typed answer sitting in the pack).
 * Today the step list is empty, so the stage decides nothing, calls no model, records no trace and returns the response it
 * was given. The skip rules are in place so a step cannot run on a turn it should never touch:
 *  - no final response, a handoff, a provider decline, or a run that stopped at its model-call limit;
 *  - a run whose tools select the output;
 *  - a pack with no recalled entries;
 *  - a turn that is not question-shaped (a task answer such as "The config does not include a timeout" reads like a refusal).
 * A step that replaces the answer must send it through `verifyFinalAnswer` with `finalizationOnly` and the completion gate,
 * as an after-agent replacement does, and may trace only value-free counts under `memory.answer.settled`.
 */
export interface MemoryAnswerSettleInput {
  readonly finalResponse: ModelResponse | undefined;
  readonly stopReason: string | undefined;
  readonly selectsToolOutput: boolean;
  readonly contextPack: Pick<ContextPack, "entries">;
  /** The user's turn as a string. */
  readonly userInput: string;
}

/** Why the stage does not run on this turn, or undefined when it may. */
export function memoryAnswerSettleSkip(input: MemoryAnswerSettleInput): "no_response" | "handoff" | "decline" | "model_call_limit" | "tool_output" | "no_entries" | "not_question" | undefined {
  const { finalResponse } = input;
  if (finalResponse === undefined) return "no_response";
  if (finalResponse.handoff !== undefined) return "handoff";
  if (finalResponse.decline !== undefined) return "decline";
  if (input.stopReason === "model_call_limit") return "model_call_limit";
  if (input.selectsToolOutput) return "tool_output";
  if (input.contextPack.entries.length === 0) return "no_entries";
  if (!memoryQuestionShaped(input.userInput)) return "not_question";
  return undefined;
}

/** The ordered settle steps. Empty for now. */
const SETTLE_STEPS: readonly ((input: MemoryAnswerSettleInput) => Promise<ModelResponse | undefined>)[] = [];

/** Run the settle steps over the final response. Returns the response to settle on: the same object when nothing changed. */
export async function settleMemoryAnswer(input: MemoryAnswerSettleInput): Promise<ModelResponse | undefined> {
  if (SETTLE_STEPS.length === 0 || memoryAnswerSettleSkip(input) !== undefined) return input.finalResponse;
  let current = input;
  for (const step of SETTLE_STEPS) current = { ...current, finalResponse: (await step(current)) ?? current.finalResponse };
  return current.finalResponse;
}
