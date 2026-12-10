// Output length and extended thinking. `maxTokens` caps the answer; `thinkingBudget` turns on
// thinking with a token budget, and `thinkingEffort` turns on adaptive thinking at an effort level.
import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main() {
  const readKey = () => process.env.ANTHROPIC_API_KEY ?? "";
  const providers = [
    new AnthropicMessagesProvider({
      id: "claude-short", model: "claude-sonnet-4-6", authMode: "apiKey", token: readKey,
      maxTokens: 1024 // (1)
    }),
    new AnthropicMessagesProvider({
      id: "claude-budget", model: "claude-sonnet-4-6", authMode: "apiKey", token: readKey,
      thinkingBudget: 4096 // (2)
    }),
    new AnthropicMessagesProvider({
      id: "claude-adaptive", model: "claude-sonnet-4-6", authMode: "apiKey", token: readKey,
      thinkingEffort: "medium" // (3)
    })
  ];
  const results = [];
  for (const claude of providers) {
    const agent = { name: "Helper", instructions: "Answer in one sentence.", model: claude.id };
    results.push(await runAgent(agent, "Why is the sky blue?", { providers: [claude] }));
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
