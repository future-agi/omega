// How-to "Use Vertex AI": an agent on Gemini through Vertex AI, authenticated with a
// service-account key, under a USD cap that the built-in Vertex AI price makes enforceable.
import { readFileSync } from "node:fs";
import {
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  runAgent,
  tool
} from "@omega/core";

export function vertexGemini(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  return createVertexGeminiProvider({
    serviceAccount: JSON.parse(readFileSync(requireVertexCredentialsPath(), "utf8")), // (1)
    project, // (2)
    location: "global", // (3)
    model: "gemini-3.5-flash"
  });
}

const convertToEur = tool({
  name: "convert_to_eur",
  description: "Convert an amount of US dollars to euros at today's rate.",
  inputSchema: { amount: "number" },
  execute: ({ amount }: { amount: number }) => ({ amount, rate: 0.92, eur: amount * 0.92 })
});

export async function main(project?: string) {
  const gemini = vertexGemini(project);
  const result = await runAgent(
    {
      name: "Currency converter",
      instructions: "Convert with convert_to_eur, then answer in one sentence.",
      model: gemini.id, // (1)
      tools: [convertToEur]
    },
    "What is 250 USD in euros?",
    { providers: [gemini], spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 4096 } } // (2)
  );
  console.log(`answer: ${result.content}`);
  console.log(`cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
