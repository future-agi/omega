// Migrate from Genkit, "After (Omega)": the tool-calling guide's weather example. `ai.defineTool`
// becomes `tool()`, and `ai.generate({ prompt, tools })` becomes one `runAgent` call.
import { runAgent, tool } from "@omega/core";

export const getWeather = tool({
  name: "getWeather",
  description: "Gets the current weather in a given location",
  inputSchema: { location: "string" }, // (1)
  execute: ({ location }: { location: string }) =>
    `The current weather in ${location} is 63°F and sunny.`
});

export async function main() {
  const result = await runAgent(
    {
      name: "Weather",
      instructions: "Answer weather questions with the getWeather tool.", // (2)
      model: "google:gemini-3.5-flash", // (3)
      tools: [getWeather]
    },
    "What is the weather in Baltimore?",
    { maxTurns: 5 } // (4)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
