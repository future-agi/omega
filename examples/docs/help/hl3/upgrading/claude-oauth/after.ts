import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main(readKey: () => string = () => process.env.ANTHROPIC_API_KEY ?? "") {
  const claude = new AnthropicMessagesProvider({
    id: "claude",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: readKey
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id },
    "What is the capital of Portugal?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) console.log(await main());
