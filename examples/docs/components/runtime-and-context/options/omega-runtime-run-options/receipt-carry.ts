// OmegaRuntimeRunOptions.receiptCarry: persist the receipts onTurnCommitted gives you beside the
// transcript, and hand both back when you resume the run from that checkpoint.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type Message,
  type SocietyReceiptCarry
} from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(lookupOrder)
  });
  const agent = { id: "support", name: "Support", instructions: "Look orders up.", model: provider.id, tools: ["lookup_order"] };

  let checkpoint: { messages: readonly Message[]; receiptCarry: SocietyReceiptCarry } | undefined;
  await runtime.run(agent, { input: "Where is order A-1042?" }, {
    onTurnCommitted: ({ messages, receiptCarry }) => {
      checkpoint = { messages, receiptCarry }; // (1)
    }
  });

  let resumed: SocietyReceiptCarry | undefined;
  const result = await runtime.run(
    agent,
    { input: "And order A-1043?", history: [...checkpoint!.messages] },
    {
      receiptCarry: checkpoint!.receiptCarry, // (2)
      onTurnCommitted: ({ receiptCarry }) => {
        resumed = receiptCarry;
      }
    }
  );
  console.log(`checkpoint: ${checkpoint!.messages.length} messages, carry ${JSON.stringify(checkpoint!.receiptCarry)}`);
  console.log(`resumed:    carry unchanged ${JSON.stringify(resumed) === JSON.stringify(checkpoint!.receiptCarry)}`);
  console.log(`answer:     ${result.content}`);
  return { checkpoint: checkpoint!, resumed, result };
}

if (process.argv[1] === import.meta.filename) await main();
