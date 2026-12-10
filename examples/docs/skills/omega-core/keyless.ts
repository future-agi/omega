// The omega-core skill's testing example: a scripted model plays the LLM, so a test runs the real
// tool loop with no API key and no network, and can read what the model was shown.
import { scriptedModel } from "@omega/core/testing";
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });
  const model = scriptedModel({
    id: "scripted-math",
    turns: [
      { toolCalls: [{ id: "call_1", name: "add", arguments: { a: 27, b: 15 } }] },
      "27 + 15 = 42."
    ]
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: model.id, tools: [add] },
    "What is 27 + 15?",
    { providers: [model] } // the agent's model names the provider's id
  );
  return { result, requests: model.requests };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).result.content);
