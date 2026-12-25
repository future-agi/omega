// How-to "Set model parameters": the temperature, an output limit and a reasoning effort, set where
// Omega reads each one. Each `### Step` of the page
// (docs/public-docs/how-to/models/set-model-parameters.md) includes one range, in page order.
import {
  AnthropicMessagesProvider,
  agent,
  chatCompletionsModel,
  createVertexGeminiProvider,
  runAgent,
  structuredResponsesModel
} from "@omega/core";

// Step 1: set the temperature on the agent's spec.
export function namer(model: string) {
  const base = agent({ name: "Namer", instructions: "Suggest one name, and nothing else.", model });
  return { ...base, spec: { ...base.spec, temperature: 0.2 } }; // (1)
}

// Step 2: set the output limit on the provider.
export function openai() {
  return structuredResponsesModel({
    id: "openai:gpt-6-luna", // (1)
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    maxOutputTokens: 300, // (2)
    supportsTemperature: false // (3)
  });
}

// Step 3: run the agent on that provider.
export async function main(provider = openai()) {
  const result = await runAgent(namer(provider.id), "Name a bakery in Lisbon.", {
    providers: [provider]
  });
  console.log(`answer: ${result.content}`);
  return result;
}

// Variation: Anthropic. `maxTokens` limits the output; `thinkingEffort` turns on thinking.
export function anthropic(thinkingEffort?: "low" | "medium" | "high") {
  return new AnthropicMessagesProvider({
    id: "anthropic:claude-sonnet-4-6",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    maxTokens: 300, // (1)
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}) // (2)
  });
}

// Variation: Gemini, and the other Chat Completions routes, take a reasoning effort.
export function gemini() {
  return chatCompletionsModel({
    id: "google:gemini-3.5-flash",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash",
    apiKey: process.env.GEMINI_API_KEY ?? "",
    reasoningEffort: "low" // (1)
  });
}

// Variation: Gemini on Vertex AI thinks at "high" unless you set another level.
export function vertexGemini(tokenSource: () => Promise<string>, reasoningEffort?: string) {
  return createVertexGeminiProvider({
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    tokenSource, // (1)
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) // (2)
  });
}

// Variation: an idle limit on each call to the vendor.
export function openaiWithDeadline(timeoutMs = 30_000) {
  return structuredResponsesModel({
    id: "openai:gpt-6-luna",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    timeoutMs // (1)
  });
}

if (process.argv[1] === import.meta.filename) await main();
