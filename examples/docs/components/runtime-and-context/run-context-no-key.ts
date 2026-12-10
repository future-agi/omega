// Run run-context.ts with no API key, with an in-memory stand-in for the database client that
// records which user it was asked about.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example, type OrdersClient } from "./run-context.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "open_orders", arguments: {} }] }),
  replyExchange(MODELS.openai, { id: "02", text: "You have one open order, A-1042." }, { toolResultIncludes: ["A-1042"] })
];

export async function main() {
  const asked: string[] = [];
  const orders: OrdersClient = {
    openOrders: async (userId) => {
      asked.push(userId);
      return userId === "user-7" ? ["A-1042"] : [];
    }
  };
  const run = await withReplay({ exchanges: RECORDED }, () => example({ orders }));
  console.log(`client asked about: ${asked.join(", ")}`);
  return { ...run, asked };
}

if (process.argv[1] === import.meta.filename) await main();
