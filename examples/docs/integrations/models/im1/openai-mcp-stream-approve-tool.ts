import { InMemoryTraceSink, runAgent, StructuredResponsesProvider, type ModelStreamEvent, type ToolApprovalRequest } from "@omega/core";

export async function main(fetchImpl?: typeof fetch) {
  const asked: string[] = [];
  const stream: Array<{ kind: string; approvalRound: boolean }> = [];
  const trace = new InMemoryTraceSink();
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
      trace,
      // The run streams. A remote MCP approval pauses the stream; approveTool decides it, and the answer follows.
      approveTool: (request: ToolApprovalRequest) => {
        asked.push(request.toolName);
        return { approved: true };
      },
      run: {
        onModelStreamEvent: (event: ModelStreamEvent) => {
          stream.push({ kind: event.kind, approvalRound: event.metadata?.mcpApprovalRound === true });
        }
      }
    }
  );
  return { asked, content: result.content, stream, events: await trace.list() };
}
