// The options of createProviderFromModel: where the provider reads its key, and which fetch sends
// its requests. Each provider runs the quickstart agent once.
import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";
import { getWeather } from "../../hello.ts";

function ask(provider: ModelProvider) {
  return runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: provider.id,
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { providers: [provider] }
  );
}

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const fromEnvironment = createProviderFromModel("openai:gpt-4o-mini"); // (1)
  const withKey = createProviderFromModel("openai:gpt-4o-mini", {
    apiKey: keyFromYourVault // (2)
  });
  const fromYourMap = createProviderFromModel("openai:gpt-4o-mini", {
    env: { OPENAI_API_KEY: keyFromYourVault } // (3)
  });
  const proxied = createProviderFromModel("openai:gpt-4o-mini", {
    fetch: fetchThroughProxy // (4)
  });

  const results = [];
  for (const provider of [fromEnvironment, withKey, fromYourMap, proxied]) {
    results.push(await ask(provider));
  }
  return results;
}

export async function emptyMap(fetchThroughProxy: typeof fetch) {
  const noKey = createProviderFromModel("openai:gpt-4o-mini", {
    env: {}, // (1)
    fetch: fetchThroughProxy
  });
  try {
    await ask(noKey);
  } catch (error) {
    return error instanceof Error ? error.message : String(error); // (2)
  }
  return undefined;
}

if (process.argv[1] === import.meta.filename) await main(process.env.OPENAI_API_KEY ?? "", fetch);
