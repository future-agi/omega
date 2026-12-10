import { AnthropicMessagesProvider } from "@omega/core";

export function customizedMiniMax(token: () => Promise<string>, fetchImpl?: typeof fetch) {
  return new AnthropicMessagesProvider({
    id: "minimax:MiniMax-M2.7",
    model: "MiniMax-M2.7",
    baseUrl: "https://api.minimax.io/anthropic",
    authMode: "apiKey",
    token, // for example, async () => process.env.MINIMAX_API_KEY ?? ""
    defaultHeaders: { "x-client-label": "omega-docs" },
    nativeStructuredOutput: false,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl })
  });
}
