// Gemini on Vertex AI, authenticated with a Google Cloud service-account key file. The provider
// mints and caches access tokens from the key; no API key is involved.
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
    { providers: [gemini] }
  );
  console.log(`${gemini.id}: ${result.content}`);
  return { id: gemini.id, result };
}

if (process.argv[1] === import.meta.filename) await main();
