import { readFileSync } from "node:fs";
import {
  createVertexGeminiStreamingProvider,
  requireVertexCredentialsPath,
  runAgent
} from "@omega/core";

export async function main(show: (text: string) => void = (text) => process.stdout.write(text)) {
  const gemini = createVertexGeminiStreamingProvider({
    serviceAccount: JSON.parse(readFileSync(requireVertexCredentialsPath(), "utf8")),
    project: process.env.GOOGLE_CLOUD_PROJECT ?? "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    timeoutMs: 120_000 // (1)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in two sentences.", model: gemini.id },
    "Why is the sky blue?",
    {
      providers: [gemini],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta" && typeof event.content === "string") {
            show(event.content); // (2)
          }
        }
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) await main();
