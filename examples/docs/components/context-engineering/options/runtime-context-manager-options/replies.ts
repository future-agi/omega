// Recorded OpenAI replies for the context-manager examples: the reader asks for pages, then answers.
import { type ReplayExchange, type ReplayExpectation, replyExchange } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";

/** One model turn that calls read_page for `page`. */
export function readCall(id: string, page: number, expect?: ReplayExpectation): ReplayExchange {
  return replyExchange(MODEL, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "read_page", arguments: { page } }]
  }, expect);
}

/** One model turn that calls `name` with `args`. */
export function toolCall(id: string, name: string, args: Record<string, unknown>): ReplayExchange {
  return replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });
}

/** One model turn that answers with `text`. */
export function answer(id: string, text: string, expect?: ReplayExpectation): ReplayExchange {
  return replyExchange(MODEL, { id, text }, expect);
}

export const COMPACTION_SUMMARY = "Pages 1 to 3 were read; they list revenue, costs and notes.";
export const COMPACTION_ANSWER = "The report covers revenue, costs and notes on four pages.";

/** compaction.ts: four page reads, the summarizer run that the compaction makes, the answer. */
export const COMPACTION = [
  readCall("01", 1),
  readCall("02", 2),
  readCall("03", 3),
  readCall("04", 4),
  answer("05", COMPACTION_SUMMARY, {
    system: "Say in one sentence what was done so far.",
    userIncludes: ["Goal: Summarise the report.", "[tool] {\"page\":3"]
  }),
  answer("06", COMPACTION_ANSWER, { userIncludes: [COMPACTION_SUMMARY] })
];
