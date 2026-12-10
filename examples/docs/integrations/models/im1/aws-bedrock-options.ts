// The AWS Bedrock page's options example: a provider built with createBedrockProvider.
import { createBedrockProvider, runAgent } from "@omega/core";

export async function main() {
  const claude = createBedrockProvider({
    model: "us.anthropic.claude-sonnet-4-5-20250929-v1:0", // (1)
    profile: "bedrock-dev", // (2)
    region: "us-west-2", // (3)
    maxTokens: 4096, // (4)
    additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 2048 } } // (5)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id }, // (6)
    "Why is the sky blue?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
