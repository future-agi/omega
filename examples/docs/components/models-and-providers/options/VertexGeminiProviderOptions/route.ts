// A regional Vertex AI route with thinking turned off, authenticated with a token you already mint
// (for example from your platform's workload identity) instead of a key file.
import { createVertexGeminiProvider, runAgent } from "@omega/core";

export async function main(getAccessToken: () => Promise<string>) {
  const gemini = createVertexGeminiProvider({
    project: "my-project", // (1)
    location: "europe-west4", // (2)
    model: "gemini-3.5-flash", // (3)
    apiVersion: "v1", // (4)
    reasoningEffort: "", // (5)
    tokenSource: getAccessToken // (6)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id },
    "What is the capital of Portugal?",
    { providers: [gemini] }
  );
  return { id: gemini.id, result };
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => process.env.GOOGLE_ACCESS_TOKEN ?? "");
}
