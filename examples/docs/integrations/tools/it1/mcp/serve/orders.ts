// Serve two Omega tools as an MCP server over Streamable HTTP on 127.0.0.1, then call them with an MCP
// client (Omega's own McpHttpClient here; Claude Desktop, Cursor or any other client works the same).
import { createMcpToolServer, McpHttpClient, serveMcpHttp, tool } from "@omega/core";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order in full.",
  inputSchema: { orderId: "string" },
  annotations: { destructive: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
});

export async function main() {
  const server = createMcpToolServer({ name: "orders", tools: [lookupOrder, refundOrder] }); // (1) no approveTool: refund_order is withheld
  console.log(`served: ${server.tools.join(", ")}`);
  console.log(`withheld: ${server.withheld.map((entry) => `${entry.name} (${entry.reason})`).join(", ")}`);

  const http = await serveMcpHttp(server); // (2)
  try {
    const client = new McpHttpClient({ url: http.url }); // (3)
    const listed = await client.listTools();
    console.log(`listed: ${listed.map((entry) => entry.name).join(", ")}`);

    const found = await client.callTool("lookup_order", { orderId: "A-1001" });
    console.log(`lookup_order -> ${text(found.content)}`);

    const invalid = await client.callTool("lookup_order", { order: "A-1001" }); // (4)
    console.log(`invalid -> isError ${invalid.isError}: ${text(invalid.content)}`);

    const refund = await client.callTool("refund_order", { orderId: "A-1001" }); // (5)
    console.log(`refund_order -> isError ${refund.isError}: ${text(refund.content)}`);
    return { listed, found, invalid, refund };
  } finally {
    await http.close(); // (6)
  }
}

function text(content: unknown): string {
  return (content as Array<{ text: string }>)[0]!.text;
}

if (process.argv[1] === import.meta.filename) await main();
