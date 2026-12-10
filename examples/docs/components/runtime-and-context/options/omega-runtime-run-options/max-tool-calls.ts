// OmegaRuntimeRunOptions.maxToolCalls: the most tool calls one runtime.run admits. Calls past it
// get a failed result without running, and the next request turns tool calls off.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool
} from "@omega/core";

export async function main() {
  const charges: string[] = [];
  const charge = tool({
    name: "charge_card",
    description: "Charge the customer's card.",
    inputSchema: { amount: "number" },
    annotations: { risk: "medium" },
    execute: ({ amount }: { amount: number }) => {
      charges.push(`charged ${amount}`);
      return { charged: amount };
    }
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const runtime = new OmegaRuntime({ // (1)
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(charge)
  });
  const result = await runtime.run(
    {
      id: "billing",
      name: "Billing",
      instructions: "Charge once.",
      model: provider.id,
      tools: ["charge_card"]
    },
    { input: "Charge 20 for the order." },
    { maxToolCalls: 1 } // (2)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? JSON.stringify(call.content) : call.error}`);
  }
  console.log(`side effects: ${charges.join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
