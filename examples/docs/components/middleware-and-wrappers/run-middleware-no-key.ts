// Run run-middleware.ts with no API key: the model asks for " a-1042 ", then answers from the result.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./run-middleware.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: " a-1042 " } }]
  }),
  replyExchange(
    MODELS.openai,
    { id: "02", text: "Order A-1042 has shipped." },
    { toolResultIncludes: ['"orderId":"A-1042"', '"status":"shipped"'] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
