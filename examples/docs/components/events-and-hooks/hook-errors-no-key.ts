// Run hook-errors.ts with no API key. The first run completes (tool call, then answer); the second
// rejects after the tool ran, so only its first reply is used.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./hook-errors.ts";

export const refundCall = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: [{ id: "call_01", name: "refund_order", arguments: { orderId: "A-1042" } }]
  });

export const answer = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, text: "Order A-1042 is refunded." });

export const RECORDED: readonly ReplayExchange[] = [refundCall("01"), answer("02"), refundCall("03")];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
