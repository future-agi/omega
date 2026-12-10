import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main() {
  const claude = new AnthropicMessagesProvider({
    id: "claude-long-answers",
    model: "claude-sonnet-4-6",
    authMode: "apiKey", // (1)
    token: () => process.env.ANTHROPIC_API_KEY ?? "", // (2)
    maxTokens: 16_000 // (3)
  });
  return runAgent(
    { name: "Writer", instructions: "Answer in detail.", model: claude.id },
    "How do tides work?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) console.log((await main()).content);
