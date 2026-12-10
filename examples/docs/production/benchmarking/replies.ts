// Recorded OpenAI replies for the smoke tasks the benchmarking page runs, in task order.
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";

export const SMOKE_REPLIES: readonly ReplayExchange[] = [
  // answer-pong: one answer.
  replyExchange(MODEL, { id: "01", text: "PONG" }),
  // read-file: read data.txt, then answer from it.
  replyExchange(MODEL, { id: "02", toolCalls: [{ id: "call_1", name: "read_file", arguments: { path: "data.txt" } }] }),
  replyExchange(MODEL, { id: "03", text: "MAGIC-73" }, { toolResultIncludes: ["The code is MAGIC-73."] })
];
