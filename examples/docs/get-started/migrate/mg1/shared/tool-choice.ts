// toolChoice and activeTools (AI SDK), and bindTools(tools, { toolChoice }) (LangChain), ported. A
// request's toolChoice is "auto", "none" or "required", with no form that names a tool. To force one
// tool, a provider wrapper offers only that tool, with "required", on the run's first request.
import { createProviderFromModel, runAgent, tool, type ModelProvider } from "@omega/core";

export function forceFirstTool(inner: ModelProvider, toolName: string): ModelProvider {
  return {
    id: inner.id, // (1)
    supports: inner.supports,
    generate: (request) => {
      const answered = request.messages.some((message) => message.role === "tool");
      const first = request.toolChoice === undefined && !answered; // (2)
      if (!first) return inner.generate(request);
      const tools = request.tools.filter((schema) => schema.name === toolName); // (3)
      return inner.generate({ ...request, tools, toolChoice: "required" }); // (4)
    }
  };
}

export const weather = tool({
  name: "weather",
  description: "Get the weather in a location (in Fahrenheit)",
  inputSchema: { location: "string" },
  execute: ({ location }: { location: string }) => ({ location, temperature: 72 })
});

export const attractions = tool({
  name: "attractions",
  description: "List the main attractions of a location",
  inputSchema: { location: "string" },
  execute: ({ location }: { location: string }) => ({
    location,
    attractions: ["Golden Gate Bridge"]
  })
});

export async function main() {
  const model = forceFirstTool(createProviderFromModel("openai:gpt-4o-mini"), "weather");
  const result = await runAgent(
    {
      name: "Trip planner",
      instructions: "Answer in one sentence.",
      model: model.id,
      tools: [weather, attractions]
    },
    "Should I visit San Francisco this weekend?",
    { providers: [model] } // (5)
  );
  for (const call of result.toolResults) {
    console.log(`tool ${call.name}: ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
