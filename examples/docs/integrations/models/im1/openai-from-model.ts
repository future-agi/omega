import { createProviderFromModel } from "@omega/core";

export function mcpFromModel(fetchImpl?: typeof fetch) {
  return createProviderFromModel("openai:gpt-5.4", {
    apiKey: "sk-example",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    mcpServers: [{ label: "docs", url: "https://mcp.example.com/sse", authorization: () => "token-from-your-secret-store" }],
    mcpApproval: async ({ server, tool }) => server === "docs" && tool === "search"
  });
}

export function backgroundFromModel(fetchImpl?: typeof fetch) {
  return createProviderFromModel("openai:gpt-5.4", {
    apiKey: "sk-example",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    background: true,
    backgroundPoll: { intervalMs: 2000 }
  });
}
