// What a local MCP server process can see, and how Omega rates the tools it offers.
import { McpStdioClient, importMcpTools, type JsonObject } from "@omega/core";

export async function main(server = { command: "node", args: ["orders-mcp-server.js"] }) {
  const client = new McpStdioClient({
    ...server,
    env: { ORDERS_API_TOKEN: process.env.ORDERS_API_TOKEN ?? "" } // (1)
  });
  try {
    const [envNames] = await importMcpTools(client); // (2)
    const { risk, destructive, approval } = envNames!.annotations ?? {};
    const reply = await client.callTool("env_names", {});
    const seen = String((reply.content?.[0] as JsonObject | undefined)?.text ?? "").split(",");
    return { seen, risk, destructive, approval };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
