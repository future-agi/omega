// The command behind the tool-calls page's output block. It runs tool-approval.ts against three
// recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/tool-approval-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-approval.ts";

const MODEL = "openai:gpt-4o-mini";
export const ANSWER = "I could not refund order 42 myself: refunds over 100 dollars need a manager.";

const refund = (id: string, amount: unknown) => ({
  id,
  name: "refund_order",
  arguments: { orderId: "42", amount }
});

/** The run's three model calls: a malformed call, a valid one, and the answer. */
export const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [refund("call_01", "900 dollars")] }, { tools: ["refund_order"] }),
  replyExchange(MODEL, { id: "02", toolCalls: [refund("call_02", 900)] }, { toolResultIncludes: ["Invalid input"] }),
  replyExchange(MODEL, { id: "03", text: ANSWER }, { toolResultIncludes: ['"approval":"rejected"'] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
