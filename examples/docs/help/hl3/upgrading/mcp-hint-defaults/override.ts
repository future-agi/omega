import { importMcpTools, type McpClient, type McpTool, type ToolDefinition } from "@omega/core";

// The trusted notes server of before.ts, which you cannot change: its read-only tool leaves out openWorldHint.
const searchNotes: McpTool = {
  name: "search_notes",
  description: "Search the saved notes.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  annotations: { readOnlyHint: true }
};

export async function main() {
  const server: McpClient = {
    listTools: async () => [searchNotes],
    callTool: async () => ({ content: [{ type: "text", text: "No note matches." }] })
  };
  const localOnly = new Set(["mcp_search_notes"]); // the tools you checked touch only local state
  const imported = await importMcpTools(server, { trustedServer: true });
  const tools: ToolDefinition[] = imported.map((tool) =>
    localOnly.has(tool.name) ? { ...tool, annotations: { ...tool.annotations, openWorld: false } } : tool
  );
  return { imported: imported[0]!.annotations!.openWorld, overridden: tools[0]!.annotations!.openWorld, risk: tools[0]!.annotations!.risk };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
