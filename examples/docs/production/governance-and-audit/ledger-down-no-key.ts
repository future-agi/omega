// Run ledger-down.ts with no API key: one recorded OpenAI reply that asks for post_webhook.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./ledger-down.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "post_webhook", arguments: { text: "T-42 is down." } }]
  })
];

export async function main() {
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
