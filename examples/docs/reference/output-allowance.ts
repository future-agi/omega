import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")
) {
  const agent = { name: "Designer", instructions: "Explain clearly.", model: provider.id };
  const result = await runAgent(agent, "Explain the design", {
    providers: [provider],
    spendBudget: { maxRunTokens: 20_000, reserveOutputTokens: 8_192 }
  });
  if (result.outputTruncation?.reason === "output_limit") {
    console.warn("truncated: output limit", result.outputTruncation.providerStopReason);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
