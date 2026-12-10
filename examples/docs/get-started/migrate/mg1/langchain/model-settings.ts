// A ChatOpenAI with constructor parameters, ported. The openai: prefix builds a Responses API provider
// with no settings, so build that provider yourself with structuredResponsesModel. LangChain retries a
// failed call up to six times by default; an Omega provider sends each request once, so wrap it.
import {
  agent,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  runAgent,
  structuredResponsesModel
} from "@omega/core";
import { getWeather } from "./weather-agent.ts"; // (1)

const isRetryable = (error: unknown) => {
  const status = modelErrorHttpStatus(error); // (2)
  return status === 429 || (status !== undefined && status >= 500);
};

export async function main() {
  const openai = structuredResponsesModel({
    id: "openai-tuned", // (3)
    baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1", // (4)
    model: "gpt-4o-mini",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    timeoutMs: 30_000, // (5)
    maxOutputTokens: 512, // (6)
    parallelToolCalls: false // (7)
  });
  const model = createRetryingModelProvider(openai, {
    maxRetries: 6, // (8)
    isAdditionalReplaySafe: isRetryable
  });

  const weatherAgent = agent({
    name: "Weather agent",
    instructions: "Answer weather questions. Use get_weather.",
    model: model.id,
    tools: [getWeather]
  });
  const result = await runAgent(
    { ...weatherAgent, spec: { ...weatherAgent.spec, temperature: 0 } }, // (9)
    "What's the weather in San Francisco?",
    { providers: [model] }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
