// McpHttpClientOptions: `url`, `authToken`, `headers`, `protocolVersion` and `clientInfo` are what
// the client sends to a remote MCP server.
import { McpHttpClient } from "@omega/core";

export async function main(url: string, token: string) {
  const client = new McpHttpClient({
    url, // (1)
    authToken: token, // (2)
    headers: { "x-tenant": "acme" }, // (3)
    protocolVersion: "2025-06-18",
    clientInfo: { name: "billing-agent", version: "2.1.0" } // (4)
  });
  await client.callTool("add_note", { text: "Sent over HTTP." }); // (5)
  const listed = await client.callTool("list_notes", {});
  await client.close();
  return listed.structuredContent;
}

if (process.argv[1] === import.meta.filename) {
  console.log(await main("http://127.0.0.1:8080/mcp", process.env.NOTES_MCP_TOKEN ?? ""));
}
