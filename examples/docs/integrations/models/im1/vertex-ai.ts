import { readFileSync } from "node:fs";
import { createVertexGeminiProvider, requireVertexCredentialsPath, runAgent } from "@omega/core";

export async function main(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  const keyFile = requireVertexCredentialsPath(); // (1)
  const gemini = createVertexGeminiProvider({
    serviceAccount: JSON.parse(readFileSync(keyFile, "utf8")), // (2)
    project,
    location: "global", // (3)
    model: "gemini-3.5-flash"
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id }, // (4)
    "What is the capital of Portugal?",
    { providers: [gemini], spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 8192 } } // (5)
  );
  console.log(result.content);
  console.log(`cost: $${result.usage?.costUsd?.toFixed(6)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
