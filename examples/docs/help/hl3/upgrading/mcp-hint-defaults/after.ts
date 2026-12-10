import { createMcpToolBridgePlan, importMcpTools, type McpClient, type McpTool } from "@omega/core";

// A notes server's tool: it reads the server's own notes file.
const searchNotes: McpTool = {
  name: "search_notes",
  description: "Search the saved notes.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  annotations: { readOnlyHint: true, openWorldHint: false }
};

export async function main() {
  const server: McpClient = {
    listTools: async () => [searchNotes],
    callTool: async () => ({ content: [{ type: "text", text: "No note matches." }] })
  };
  const [tool] = await importMcpTools(server, { trustedServer: true });
  const [planned] = createMcpToolBridgePlan([searchNotes], { trustedServer: true }).tools;
  return { openWorld: tool!.annotations!.openWorld, risk: tool!.annotations!.risk, registration: planned!.bridge.registration };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
