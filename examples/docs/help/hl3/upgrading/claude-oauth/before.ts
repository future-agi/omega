import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main(readClaudeToken: () => Promise<string>) {
  const claude = new AnthropicMessagesProvider({
    id: "claude",
    model: "claude-sonnet-4-6",
    authMode: "oauth",
    token: readClaudeToken,
    clientVersion: "2.1.170"
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id },
    "What is the capital of Portugal?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) console.log(await main(async () => process.env.CLAUDE_TOKEN ?? ""));
