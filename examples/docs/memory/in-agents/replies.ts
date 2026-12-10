// The recorded OpenAI replies the memory/in-agents examples run against: no key, no network. Each
// exchange states what the request must show the model, so a change to what a run sends fails the
// replay itself.
import { replyExchange } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** One plain answer, with what its request must show. */
export function answer(id: string, text: string, expect?: Parameters<typeof replyExchange>[2]) {
  return replyExchange(MODEL, { id, text }, expect);
}

export const INSTRUCTIONS = "Confirm travel details in one sentence. Answer questions from memory.";
export const FIRST_ANSWER = "Noted: your flight to Lisbon leaves at 07:40 from gate B12.";
export const SECOND_ANSWER = "Your flight to Lisbon leaves at 07:40 from gate B12.";

/**
 * The runs of trip-assistant.ts: no memory on the first request, the first turn on the second. An enabled
 * policy that lists `session` gets the managed session block by default, so each request offers its
 * `update_working_memory` tool; the block reaches the system prompt only after a first edit.
 */
export const TRIP = [
  answer("01", FIRST_ANSWER, { system: INSTRUCTIONS, tools: ["update_working_memory"] }),
  answer("02", SECOND_ANSWER, { userIncludes: ["When does my flight leave?"] })
];
