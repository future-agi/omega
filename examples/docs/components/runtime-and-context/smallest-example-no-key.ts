// Run smallest-example.ts with no API key: two recorded OpenAI replies, the first asking for
// who_am_i and the second answering from its result.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "who_am_i", arguments: {} }] }),
  replyExchange(MODELS.openai, { id: "02", text: "You are on the pro plan." }, { toolResultIncludes: ['"plan":"pro"'] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
