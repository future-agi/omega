// The minimal example on integrations/models/vertex-maas: the weather agent on an open model that Vertex AI
// serves as a model-as-a-service endpoint (GLM 5 from Z.ai), billed to a Google Cloud project.
import { resolveModelProvider } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/core";

const getWeather = tool({
  name: "get_weather",
  description: "Today's forecast for a city.",
  inputSchema: { city: "string" },
  execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
});

export async function main() {
  const glm = resolveModelProvider("vertex-maas:zai-org/glm-5-maas"); // (1)
  const result = await runAgent(
    {
      name: "Weather helper",
      instructions: "Call get_weather, then answer in one sentence.",
      model: glm.id, // (2)
      tools: [getWeather]
    },
    "What's the weather in Lisbon today?",
    { providers: [glm] } // (3)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
