/**
 * A run that goes round in a circle ends with an answer.
 *
 * The context manager of a runtime gives a model that repeats the same step a few fresh starts, and then gives up
 * (`escalate`). The runtime ends the run there, with the reply that asked for the step and usually has no text: a person
 * waited, paid, and read nothing. Here the run goes on for one step more, and what follows it is a last answer without
 * tools, in which the model says what is done and what is missing.
 */
import type { Message, OmegaRuntime, RuntimeToolResultHandlerOutput } from "@omega/core";
import { ownField } from "../own-fields.js";

/** Below the last answer of such a run: the model may leave out that it is not finished. */
export const STOPPED_IN_A_CIRCLE =
  "Not finished: the last steps brought nothing new, so Omega stopped.";
/** Behind it where a person can write the next message. */
export const GO_ON = 'Write "go on" to let it try again.';

const ASKS_FOR_LAST_ANSWER: Message = {
  role: "user",
  content:
    "[no progress] Your last steps brought nothing new, so the work stops here. Say in plain words that it is not finished, what is done, what you tried again and again and what came back, and what you need to go on. Do not call another tool.",
  metadata: { omegaSyntheticTurn: "steering" },
};
const REMEMBERED_RUNS = 1_000;

/** Runs that ended so, by their id, the newest last. */
const stopped = new Set<string>();

/** Whether the run with this id ended because it went round in a circle. */
export const stoppedInACircle = (runId: string): boolean => stopped.has(runId);

/** From now on every run of `runtime` that its context manager gives up ends with a last answer. */
export function endWithAnAnswer(runtime: OmegaRuntime): void {
  const manager = runtime.contextManager;
  if (manager === undefined) return;
  const givenUp = new Set<string>();
  const review = manager.reviewTurn.bind(manager);
  manager.reviewTurn = async (input) => {
    const reviewed = await review(input);
    if (reviewed.decision.action !== "escalate") return reviewed;
    givenUp.add(input.sandboxId);
    return { ...reviewed, decision: { ...reviewed.decision, action: "continue" } };
  };
  const run = runtime.run.bind(runtime);
  runtime.run = async (agent, input, options) => {
    let id: string | undefined;
    try {
      return await run(agent, input, {
        ...options,
        onToolResult: async (result, context) => {
          id = context.runId;
          const told = await options?.onToolResult?.(result, context);
          // Once for each time that it was given up: a run can go on under the same id, and go round in a circle again.
          if (!givenUp.delete(context.runId)) return told;
          stopped.add(context.runId);
          if (stopped.size > REMEMBERED_RUNS) stopped.delete(stopped.values().next().value!);
          return {
            action: "finalize",
            reason: "no_progress",
            messages: [...messagesOf(told), ASKS_FOR_LAST_ANSWER],
          };
        },
      });
    } finally {
      if (id !== undefined) givenUp.delete(id);
    }
  };
}

/** What the surface itself wanted to say after this step. */
function messagesOf(told: RuntimeToolResultHandlerOutput): readonly Message[] {
  if (told === undefined || told === null) return [];
  if (Array.isArray(told)) return told as readonly Message[];
  if (ownField(told, "action") === undefined) return [told as Message];
  const messages = ownField(told, "messages") as Message | readonly Message[] | undefined;
  return messages === undefined ? [] : Array.isArray(messages) ? messages : [messages as Message];
}
