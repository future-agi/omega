// The recorded OpenAI replies seats.ts runs against. The first request must already carry the
// recalled preference in its system prompt and the history before the question.
import { replyExchange } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";

export const ANSWER = "Seat 14A: a window seat on TP123.";

export const SEATS = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "call_01", name: "find_seats", arguments: { flight: "TP123" } }] },
    { tools: ["find_seats"], userIncludes: ["I fly TP123 tomorrow.", "Pick a seat on TP123 for me."] }
  ),
  replyExchange(MODEL, { id: "02", text: ANSWER }, { toolResultIncludes: ['"14A"'] })
];
