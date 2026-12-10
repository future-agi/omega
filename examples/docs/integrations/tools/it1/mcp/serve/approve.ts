// A server-side approveTool handler serves a tool that needs approval: every call of it reaches the
// handler before it runs, because the MCP client cannot answer an approval prompt itself.
import { createMcpToolServer, McpHttpClient, serveMcpHttp } from "@omega/core";
import { lookupOrder, refundOrder } from "./orders.ts";

export async function main() {
  const server = createMcpToolServer({
    name: "orders",
    tools: [lookupOrder, refundOrder],
    approveTool: (request) => { // (1)
      console.log(`approval asked: ${request.toolName} ${JSON.stringify(request.arguments)}`);
      return String(request.arguments.orderId).startsWith("TEST-")
        ? { approved: true, reviewerId: "refund-policy" }
        : { approved: false, reason: "Only TEST- orders are refunded without a person." }; // (2)
    }
  });
  console.log(`served: ${server.tools.join(", ")}`);

  const http = await serveMcpHttp(server);
  try {
    const client = new McpHttpClient({ url: http.url });
    for (const orderId of ["TEST-7", "A-1001"]) {
      const result = await client.callTool("refund_order", { orderId });
      console.log(`refund ${orderId} -> isError ${result.isError}: ${(result.content as Array<{ text: string }>)[0]!.text}`);
    }
  } finally {
    await http.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
