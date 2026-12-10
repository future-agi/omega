// Recorded OpenAI replies for the cost-and-budgets examples, in OpenAI's own wire format. The tests
// and output scripts serve them to the real OpenAI provider code with withReplay: no key, no network.
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** One order question: the model calls lookup_order, then answers (50 input, 10 output tokens each). */
export function orderReplies(suffix = ""): ReplayExchange[] {
  return [
    replyExchange(MODEL, {
      id: `lookup${suffix}`,
      toolCalls: [{ id: `call_${suffix || "01"}`, name: "lookup_order", arguments: { orderId: "A-1042" } }]
    }),
    replyExchange(MODEL, { id: `answer${suffix}`, text: "Order A-1042 has shipped and arrives on 2 October." })
  ];
}

/** One-call answers, one per question, for the support desk that shares a daily ledger. */
export function answerReplies(count: number): ReplayExchange[] {
  return Array.from({ length: count }, (_, index) =>
    replyExchange(MODEL, { id: `desk${index + 1}`, text: "Yes, it ships today.", usage: { input: 60, output: 12 } })
  );
}
