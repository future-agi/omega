// Send Anthropic requests through your own gateway: a different base URL, an extra header on every
// request, and a fetch of your own.
import { AnthropicMessagesProvider, runAgent } from "@omega/core";

export async function main(fetchThroughProxy: typeof fetch) {
  const claude = new AnthropicMessagesProvider({
    id: "claude-proxy",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    baseUrl: "https://anthropic-proxy.internal.example", // (1)
    defaultHeaders: { "x-team": "support" }, // (2)
    fetch: fetchThroughProxy // (3)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: claude.id },
    "What is the capital of Portugal?",
    { providers: [claude] }
  );
}

if (process.argv[1] === import.meta.filename) await main(fetch);
