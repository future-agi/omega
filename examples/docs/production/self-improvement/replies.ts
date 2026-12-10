// Recorded OpenAI replies for the self-improvement examples, in OpenAI's own wire format, served to
// the real OpenAI provider code by withReplay: no key, no network.
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** One billing question: the model calls search_kb, then answers from nothing. */
export function kbReplies(id: string): ReplayExchange[] {
  return [
    replyExchange(MODEL, { id: `${id}a`, toolCalls: [{ id: `kb_${id}`, name: "search_kb", arguments: { topic: id } }] }),
    replyExchange(MODEL, { id: `${id}b`, text: "Sorry, I could not reach the knowledge base." })
  ];
}

/** One order question: the model calls search_kb (which fails) and lookup_order together, then answers. */
export function twoToolReplies(id: string): ReplayExchange[] {
  return [
    replyExchange(MODEL, {
      id: `${id}a`,
      toolCalls: [
        { id: `kb_${id}`, name: "search_kb", arguments: { topic: "shipping" } },
        { id: `order_${id}`, name: "lookup_order", arguments: { orderId: "A-1042" } }
      ]
    }),
    replyExchange(MODEL, { id: `${id}b`, text: "Order A-1042 has shipped." })
  ];
}
