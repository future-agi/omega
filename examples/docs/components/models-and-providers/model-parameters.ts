// Model parameters: `temperature` is a field of the agent's spec; reasoning effort and output caps
// are options of the provider that serves it.
import { agent, chatCompletionsModel, runAgent } from "@omega/core";

export async function main() {
  const helper = agent({
    name: "Namer",
    instructions: "Answer with one name.",
    model: "anthropic:claude-sonnet-4-6"
  });
  const steady = { ...helper, spec: { ...helper.spec, temperature: 0.2 } }; // (1)
  const withTemperature = await runAgent(steady, "Name a bakery.");

  const gemini = chatCompletionsModel({
    id: "gemini-low-effort",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.5-flash",
    apiKey: process.env.GEMINI_API_KEY ?? "",
    reasoningEffort: "low" // (2)
  });
  const withEffort = await runAgent(
    { name: "Namer", instructions: "Answer with one name.", model: gemini.id },
    "Name a bakery.",
    { providers: [gemini] }
  );
  return { withTemperature, withEffort };
}

if (process.argv[1] === import.meta.filename) await main();
