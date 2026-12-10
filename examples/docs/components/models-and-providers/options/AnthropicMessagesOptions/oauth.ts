// oauth mode: a bearer token instead of an API key, for a gateway or proxy in front of the Messages
// API that authenticates with `Authorization: Bearer`. The provider adds no other header and no system text.
import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main(readToken: () => Promise<string>, baseUrl = "https://llm-gateway.example.com") {
  const claude = new AnthropicMessagesProvider({
    id: "claude-gateway",
    model: "claude-sonnet-4-6",
    authMode: "oauth", // (1)
    token: readToken, // (2)
    baseUrl // (3)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id },
    "What is the capital of Portugal?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => process.env.GATEWAY_TOKEN ?? "", process.env.GATEWAY_BASE_URL);
}
