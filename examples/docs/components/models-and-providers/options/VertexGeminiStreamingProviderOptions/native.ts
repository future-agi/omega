// Gemini's native streaming endpoint on Vertex AI: text arrives as the model writes it, and thinking
// summaries arrive as their own events.
import { createVertexGeminiStreamingProvider, runAgent } from "@omega/core";

export async function main(getAccessToken: () => Promise<string>, show: (line: string) => void) {
  const gemini = createVertexGeminiStreamingProvider({
    id: "gemini-native", // (1)
    project: "my-project",
    location: "global",
    model: "gemini-3.5-flash",
    reasoningEffort: "low", // (2)
    timeoutMs: 120_000, // (3)
    limits: { outputTokens: { value: 8192, source: "user" } }, // (4)
    thoughtSignatureFallback: true, // (5)
    tokenSource: getAccessToken
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gemini.id },
    "Why is the sky blue?",
    {
      providers: [gemini],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.reasoning") show(`[thinking] ${event.content}`);
          if (event.kind === "model.stream.delta") show(`[text] ${event.content}`);
        }
      }
    }
  );
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => process.env.GOOGLE_ACCESS_TOKEN ?? "", console.log);
}
