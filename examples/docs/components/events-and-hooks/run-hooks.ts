// The run hooks are options of one runtime.run call. Each receives the run's context with the turn
// number, and the runtime waits for it before it goes on.
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool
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
    tools: new ToolRegistry({ validateInput: true }).register(lookupOrder)
  });
  const agent = {
    id: "support",
    name: "Order support",
    instructions: "Call lookup_order, then answer.",
    model: provider.id,
    tools: ["lookup_order"]
  };

  const log: string[] = [];
  const note = (turn: number, hook: string, detail: string) => {
    log.push(`turn ${turn}  ${hook.padEnd(22)}  ${detail}`);
  };
  await runtime.run(agent, { input: "Where is order A-1042?" }, {
    onModelResponse: (response, { turn }) => { // (1)
      note(turn, "onModelResponse", `tool calls: ${response.toolCalls?.length ?? 0}`);
    },
    onToolPlan: (calls, { turn }) => { // (2)
      note(turn, "onToolPlan", calls.map((call) => call.name).join(", "));
    },
    onToolExecutionStarted: (call, { turn }) => { // (3)
      note(turn, "onToolExecutionStarted", call.name);
    },
    onToolExecutionSettled: (result, { turn }) => {
      note(turn, "onToolExecutionSettled", `${result.name} ok=${result.ok}`);
    },
    onToolResult: (result, { turn, call }) => { // (4)
      note(turn, "onToolResult", `${result.name} (${call.id})`);
    },
    onTurnCommitted: ({ index, messages }) => { // (5)
      note(index, "onTurnCommitted", `${messages.length} messages`);
    }
  });
  for (const line of log) console.log(line);
  return log;
}

if (process.argv[1] === import.meta.filename) await main();
