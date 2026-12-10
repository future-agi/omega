import { AnthropicMessagesProvider, countModelInputTokens } from "@omega/core";

export async function main() {
  const claude = new AnthropicMessagesProvider({
    id: "claude",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? ""
  });
  const { inputTokens } = await countModelInputTokens(claude, {
    agent: { id: "writer", name: "Writer", instructions: "Answer in detail.", model: claude.id },
    messages: [
      { role: "system", content: "Answer in detail." },
      { role: "user", content: "How do tides work?" }
    ],
    tools: [],
    modalities: ["text"]
  });
  return inputTokens;
}
