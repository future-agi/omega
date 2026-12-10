// A history that includes a finished tool call: the assistant message carries the call in
// `toolCalls`, and the tool message answers it by `toolCallId`. The fields for your own records
// (`id`, `createdAt`, `metadata`) stay in your transcript. `providerMetadata` goes back only to a
// route that understands it.
import { runAgent, type Message } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const history: Message[] = [
    { role: "user", content: "Where is order A-1001?", id: "m1", createdAt: "2026-09-24T09:00Z" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "call_7", // (1)
        name: "look_up_order",
        arguments: { orderId: "A-1001" },
        providerMetadata: { google: { thought_signature: "c2lnLTc=" } } // (2)
      }]
    },
    {
      role: "tool",
      name: "look_up_order", // (3)
      toolCallId: "call_7", // (4)
      content: JSON.stringify({ status: "shipped", eta: "2026-09-26" }),
      metadata: { source: "orders-db" } // (5)
    },
    { role: "assistant", content: "It has shipped and should arrive on 26 September." }
  ];
  return runAgent(
    { name: "Support", instructions: "Answer from the conversation.", model },
    { input: "And when did I ask?", history }
  );
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
