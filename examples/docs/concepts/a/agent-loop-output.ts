// The command behind the agent-loop page's output block. It runs agent-loop.ts against two
// recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/agent-loop-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./agent-loop.ts";

const MODEL = "openai:gpt-4o-mini";
export const ANSWER = "Order 42 has shipped and should arrive on Friday.";

/** The two model calls of the run: the first asks for the tool, the second answers. */
export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "42" } }] },
    { tools: ["lookup_order"], userIncludes: ["Where is order 42?"] }
  ),
  replyExchange(MODEL, { id: "02", text: ANSWER }, { toolResultIncludes: ['"status":"shipped"'] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
