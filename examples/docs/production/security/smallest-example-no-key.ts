// Run smallest-example.ts with no API key: the first recorded OpenAI reply asks for close_account,
// the second answers after the refusal.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "close_account", arguments: { accountId: "AC-1" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "I can't close accounts without approval." })
];

export async function main() {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
