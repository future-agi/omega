// A provider you build and register yourself, with the billed defaults of its model string turned off.
// The agent names the provider by its id, so the run sends no priority tier and no reasoning summary.
import { agent, createOmega, createProviderFromModel } from "@omega/core";
import { getWeather } from "../../hello.ts";

export async function main() {
  const provider = createProviderFromModel("openai:gpt-4o-mini", { providerDefaults: false }); // (1)
  const weather = agent({ name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: provider.id, tools: [getWeather] }); // (2)
  const app = createOmega({ providers: [provider], agents: [weather] }); // (3)
  return app.run("What's the weather in Lisbon today?");
}

if (process.argv[1] === import.meta.filename) console.log((await main()).content);
