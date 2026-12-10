import { StructuredResponsesProvider } from "@omega/core";

export function mcpProvider(fetchImpl?: typeof fetch) {
  const readToken = () => "token-from-your-secret-store";
  const askPerson = async (question: string) => question.length > 0 && false;
  return new StructuredResponsesProvider({
    id: "openai:gpt-5.4",
    model: "gpt-5.4",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-example",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    mcpServers: [{
      label: "docs",
      url: "https://mcp.example.com/sse",
      authorization: () => readToken(),
      allowedTools: ["search"],
      requireApproval: { never: ["search"] }
    }],
    // Decides each approval a server asks for; without it, the call throws.
    mcpApproval: async ({ server, tool, arguments: args }) => askPerson(`${server}/${tool} ${args}`)
  });
}
