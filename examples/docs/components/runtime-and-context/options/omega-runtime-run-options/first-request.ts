// initialToolChoice and strictToolAllowlist: two options that shape what the model is offered.
// initialToolChoice forces a tool call on the first request only; strictToolAllowlist keeps
// tools the runtime would add (here, the tool-forge controls) out of an agent's explicit list.
import {
  OmegaRuntime,
  ProviderRegistry,
  RuntimeToolForge,
  ToolRegistry,
  createIterativeCodegenFromProvider,
  createProviderFromModel,
  tool
} from "@omega/core";

export async function main() {
  const lookup = tool({
    name: "lookup",
    description: "Look up an order.",
    inputSchema: {},
    execute: () => ({ status: "shipped" })
  });
  const provider = createProviderFromModel("openai:gpt-4o-mini");
  const agent = {
    id: "orders",
    name: "Orders",
    instructions: "Help.",
    model: provider.id,
    tools: ["lookup"]
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(lookup),
    toolForgeEngine: new RuntimeToolForge({
      codegen: createIterativeCodegenFromProvider(provider, { ...agent, id: "codegen" })
    })
  });
  const forced = await runtime.run(agent, { input: "Where is my order?" }, {
    initialToolChoice: "required" // (1)
  });
  const strict = await runtime.run(agent, { input: "Where is my order?" }, {
    strictToolAllowlist: true // (2)
  });
  const effort = await runtime.run(agent, { input: "Where is my order?" }, {
    initialReasoningEffort: "high" // (3)
  });
  return { forced, strict, effort };
}

if (process.argv[1] === import.meta.filename) await main();
