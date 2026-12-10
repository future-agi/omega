import { runAgent, StructuredResponsesProvider, type ToolApprovalRequest } from "@omega/core";

export async function main(fetchImpl?: typeof fetch) {
  const asked: string[] = [];
  const mcpCalls: unknown[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai:gpt-5.4",
    model: "gpt-5.4",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-example",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    mcpServers: [{ label: "docs", url: "https://mcp.example.com/sse", requireApproval: "always" }]
  });
  const result = await runAgent(
    { name: "Docs helper", instructions: "Search the docs, then answer in one sentence.", model: provider.id, tools: [] },
    "How do I rotate an API key?",
    {
      providers: [provider],
      // This run calls generate; a streamed run sends each approval round as a non-streamed request.
      streaming: "off",
      // Each remote MCP call the server asks about arrives here as mcp:<server>/<tool>.
      approveTool: (request: ToolApprovalRequest) => {
        asked.push(`${request.toolName} ${JSON.stringify(request.arguments)}`);
        return { approved: request.toolName === "mcp:docs/search" };
      },
      run: {
        // The remote calls the API made, as { server, tool, isError }: no arguments or output text.
        onModelResponse: (response) => { mcpCalls.push(...((response.metadata?.mcpCalls as unknown[] | undefined) ?? [])); }
      }
    }
  );
  return { asked, content: result.content, mcpCalls };
}
