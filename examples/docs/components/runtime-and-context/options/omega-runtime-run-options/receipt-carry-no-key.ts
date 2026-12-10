// Run receipt-carry.ts with no API key: each run asks for one lookup, then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./receipt-carry.ts";

const lookup = (id: string, orderId: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "lookup_order", arguments: { orderId } }] });

export const RECORDED: readonly ReplayExchange[] = [
  lookup("01", "A-1042"),
  replyExchange(MODELS.openai, { id: "02", text: "Order A-1042 has shipped." }),
  lookup("03", "A-1043"),
  replyExchange(MODELS.openai, { id: "04", text: "Order A-1043 has shipped too." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
