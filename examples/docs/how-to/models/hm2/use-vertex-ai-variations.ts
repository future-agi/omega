// Variations of the Use Vertex AI how-to: a regional location, and thinking turned off.
import { readFileSync } from "node:fs";
import {
  createVertexGeminiProvider,
  requireVertexCredentialsPath,
  runAgent,
  type ServiceAccount
} from "@omega/core";

export function regionalGemini(serviceAccount: ServiceAccount, project: string) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location: "europe-west4", // (1)
    model: "gemini-3.5-flash"
  });
}

export function geminiWithoutThinking(serviceAccount: ServiceAccount, project: string) {
  return createVertexGeminiProvider({
    serviceAccount,
    project,
    location: "global",
    model: "gemini-3.5-flash",
    reasoningEffort: "" // (1)
  });
}

export async function main(project = process.env.GOOGLE_CLOUD_PROJECT ?? "my-project") {
  const key = JSON.parse(readFileSync(requireVertexCredentialsPath(), "utf8")) as ServiceAccount;
  const results = [];
  for (const gemini of [regionalGemini(key, project), geminiWithoutThinking(key, project)]) {
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id },
      "What is the capital of Portugal?",
      { providers: [gemini], spendBudget: { maxRunUsd: 0.1, reserveOutputTokens: 4096 } }
    );
    results.push({ id: gemini.id, content: result.content, costUsd: result.usage?.costUsd });
  }
  return results;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
