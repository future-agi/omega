// The options of createProviderFromModel: where the provider reads its key, and which fetch sends
// its requests. Each provider answers one question.
import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";

const ask = (provider: ModelProvider) =>
  runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: provider.id }, // (1)
    "What is the capital of Portugal?",
    { providers: [provider] }
  );

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const fromEnvironment = createProviderFromModel("openai:gpt-6-luna"); // (2)
  const withKey = createProviderFromModel("openai:gpt-6-luna", {
    apiKey: keyFromYourVault // (3)
  });
  const fromYourMap = createProviderFromModel("openai:gpt-6-luna", {
    env: { OPENAI_API_KEY: keyFromYourVault } // (4)
  });
  const proxied = createProviderFromModel("openai:gpt-6-luna", {
    fetch: fetchThroughProxy // (5)
  });

  const results = [];
  for (const provider of [fromEnvironment, withKey, fromYourMap, proxied]) {
    results.push(await ask(provider));
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main(process.env.OPENAI_API_KEY ?? "", fetch);
