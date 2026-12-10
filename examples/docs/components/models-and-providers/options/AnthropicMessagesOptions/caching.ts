// Prompt caching: mark the system prompt and the tool list as a cacheable prefix, so repeated calls
// with the same instructions and tools can be served from Anthropic's cache.
import { AnthropicMessagesProvider, runAgent, tool } from "@omega/core";

const lookUpOrder = tool({
  name: "look_up_order",
  description: "The status of an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

type AnthropicUsage = { cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

export async function main() {
  const claude = new AnthropicMessagesProvider({
    id: "claude-cached",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? "",
    promptCaching: true // (1)
  });
  const cache: AnthropicUsage[] = [];
  const result = await runAgent(
    {
      name: "Support",
      instructions: "Look up orders and answer briefly.",
      model: claude.id,
      tools: [lookUpOrder]
    },
    "Where is order A-1001?",
    {
      providers: [claude],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind !== "model.stream.completed") return;
          const raw = event.response?.raw as { usage?: AnthropicUsage } | undefined; // (2)
          cache.push({
            cache_read_input_tokens: raw?.usage?.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: raw?.usage?.cache_creation_input_tokens ?? 0
          });
        }
      }
    }
  );
  return { result, cache }; // (3)
}

if (process.argv[1] === import.meta.filename) console.log(await main());
