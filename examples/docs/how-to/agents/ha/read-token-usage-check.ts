// The "Check that it works" command of how-to/agents/read-token-usage: runs the page's main() over
// two questions against recorded OpenAI replies with realistic token counts, and prints each run's
// usage and the total. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as readUsage } from "./read-token-usage.ts";

/**
 * Run 1 looks the order up (two model calls: 412 in and 18 out, then 498 in and 26 out). Run 2
 * answers straight away (one call: 390 in and 31 out).
 */
export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }],
    usage: { input: 412, output: 18 }
  }, { tools: ["lookup_order"], userIncludes: ["A-1042"] }),
  replyExchange(MODELS.openai, {
    id: "02",
    text: "Order A-1042 has shipped.",
    usage: { input: 498, output: 26 }
  }, { toolResultIncludes: ['"status":"shipped"'] }),
  replyExchange(MODELS.openai, {
    id: "03",
    text: "Refunds reach your card within 5 working days.",
    usage: { input: 390, output: 31 }
  }, { userIncludes: ["refunds"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => readUsage());
}

if (process.argv[1] === import.meta.filename) await main();
