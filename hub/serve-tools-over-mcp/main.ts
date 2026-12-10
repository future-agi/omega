// Serve the order tools over MCP (Streamable HTTP on 127.0.0.1) and call them with an MCP client.
import { createMcpToolServer, McpHttpClient, serveMcpHttp } from "@omega/core";
import { lookupOrder, refundOrder } from "./orders.ts";

const text = (content: unknown) => (content as Array<{ text: string }>)[0]!.text;

/** Serve with no approval handler: the refund tool is withheld. */
export async function withoutApproval() {
  const server = createMcpToolServer({ name: "orders", tools: [lookupOrder, refundOrder] });
  const http = await serveMcpHttp(server);
  try {
    const client = new McpHttpClient({ url: http.url });
    const listed = (await client.listTools()).map((entry) => entry.name);
    const found = await client.callTool("lookup_order", { orderId: "A-1001" });
    const invalid = await client.callTool("lookup_order", { order: "A-1001" });
    return { served: server.tools, withheld: server.withheld.map((entry) => `${entry.name} (${entry.reason})`), listed, found: text(found.content), invalid: { isError: invalid.isError, text: text(invalid.content) } };
  } finally {
    await http.close();
  }
}

/** Serve with a policy handler: every refund call reaches it before the tool runs. */
export async function withApproval() {
  const asked: string[] = [];
  const server = createMcpToolServer({
    name: "orders",
    tools: [lookupOrder, refundOrder],
    approveTool: (request) => {
      asked.push(`${request.toolName} ${JSON.stringify(request.arguments)}`);
      return String(request.arguments.orderId).startsWith("TEST-")
        ? { approved: true, reviewerId: "refund-policy" }
        : { approved: false, reason: "Only TEST- orders are refunded without a person." };
    }
  });
  const http = await serveMcpHttp(server);
  try {
    const client = new McpHttpClient({ url: http.url });
    const results: string[] = [];
    for (const orderId of ["TEST-7", "A-1001"]) {
      const result = await client.callTool("refund_order", { orderId });
      results.push(`refund ${orderId} -> isError ${result.isError}: ${text(result.content)}`);
    }
    return { served: server.tools, asked, results };
  } finally {
    await http.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const first = await withoutApproval();
  console.log(`served: ${first.served.join(", ")}`);
  console.log(`withheld: ${first.withheld.join(", ")}`);
  console.log(`listed: ${first.listed.join(", ")}`);
  console.log(`lookup_order -> ${first.found}`);
  console.log(`bad arguments -> isError ${first.invalid.isError}: ${first.invalid.text}`);
  const second = await withApproval();
  console.log(`with a policy handler, served: ${second.served.join(", ")}`);
  for (const line of second.asked) console.log(`approval asked: ${line}`);
  for (const line of second.results) console.log(line);
}
