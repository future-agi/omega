// The Anthropic provider built by hand: the key comes from a function called for every request, and
// a 401 triggers one refresh and one retry.
import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main(readKey: () => Promise<string>, refreshKey: () => Promise<void>) {
  const claude = new AnthropicMessagesProvider({
    id: "claude", // (1)
    model: "claude-sonnet-4-6", // (2)
    authMode: "apiKey", // (3)
    token: readKey, // (4)
    onUnauthorized: refreshKey, // (5)
    timeoutMs: 60_000 // (6)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id },
    "What is the capital of Portugal?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => process.env.ANTHROPIC_API_KEY ?? "", async () => {});
}
