// The command behind the Tools page's first output block. It runs smallest-example.ts against two
// recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tools/smallest-example-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

const MODEL = "openai:gpt-4o-mini";

/** What OpenAI answers on the agent's two model calls: a check_stock call, then the answer. */
export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "check_stock", arguments: { sku: "SKU-1" } }]
  }),
  replyExchange(MODEL, { id: "02", text: "Yes, SKU-1 is in stock: 12 units." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
