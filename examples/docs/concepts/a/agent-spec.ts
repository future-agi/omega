// An agent is data. `agent()` turns the options you write into an AgentSpec: a plain JSON object
// you can save, validate and load again. The spec names its tools; their code stays in your
// process, and the app that runs the spec supplies it.
import {
  agent,
  createOmega,
  createProviderFromModel,
  parseAgentSpec,
  tool,
  validateAgentSpec
} from "@omega/core";

export const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main() {
  const helper = agent({
    name: "Weather helper",
    instructions: "Call get_weather, then answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: [getWeather]
  });
  const file = JSON.stringify(helper.spec, null, 2); // (1)
  console.log(file);

  const broken = validateAgentSpec({ ...helper.spec, model: "" }); // (2)
  for (const issue of broken.issues) console.log(`invalid: ${issue.path} ${issue.message}`);

  const loaded = parseAgentSpec(JSON.parse(file)); // (3)
  const app = createOmega({
    providers: [createProviderFromModel(loaded.model)],
    tools: [getWeather], // (4)
    agents: [loaded]
  });
  const result = await app.run("What's the weather in Lisbon today?");
  console.log(`answer: ${result.content}`);
  return { spec: helper.spec, loaded, result };
}

if (process.argv[1] === import.meta.filename) await main();
