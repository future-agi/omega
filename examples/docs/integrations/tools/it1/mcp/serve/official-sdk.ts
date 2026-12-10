// Connect to Omega's MCP servers with the official MCP TypeScript SDK client, the library that
// Claude Desktop, Cursor and most other MCP clients are built on: once over Streamable HTTP, once
// over stdio to `omega mcp serve`. Nothing here is Omega's own client code.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createMcpToolServer, serveMcpHttp } from "@omega/core";
import { CLI, SPEC } from "./agent-cli.ts";
import { lookupOrder, refundOrder } from "./orders.ts";

export async function main() {
  const http = await serveMcpHttp(createMcpToolServer({ name: "orders", tools: [lookupOrder, refundOrder] })); // (1)
  const overHttp = new Client({ name: "sdk-client", version: "1.0.0" });
  try {
    await overHttp.connect(streamableHttp(http.url)); // (2)
    console.log(`http server: ${overHttp.getServerVersion()?.name}`);
    const { tools } = await overHttp.listTools();
    console.log(`http tools: ${tools.map((entry) => `${entry.name} ${JSON.stringify(entry.annotations)}`).join(", ")}`);
    const found = await overHttp.callTool({ name: "lookup_order", arguments: { orderId: "A-1001" } });
    console.log(`lookup_order -> ${JSON.stringify(found.structuredContent)}`);
    const refund = await overHttp.callTool({ name: "refund_order", arguments: { orderId: "A-1001" } }); // (3)
    console.log(`refund_order -> isError ${refund.isError}`);
  } finally {
    await overHttp.close();
    await http.close();
  }

  const overStdio = new Client({ name: "sdk-client", version: "1.0.0" });
  try {
    await overStdio.connect(
      new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp", "serve", "--spec", SPEC], stderr: "ignore" }) // (4)
    );
    const { tools } = await overStdio.listTools();
    const answer = await overStdio.callTool({ name: "ask_support", arguments: { input: "Where is order A-1001?" } });
    console.log(`stdio tools: ${tools.map((entry) => entry.name).join(", ")}`);
    console.log(`ask_support -> ${(answer.content as Array<{ text: string }>)[0]!.text}`);
    return { tools, answer };
  } finally {
    await overStdio.close(); // (5)
  }
}

// The SDK's transport types predate `exactOptionalPropertyTypes`, which this repository's type check
// turns on; the object is the SDK's own Streamable HTTP transport either way.
function streamableHttp(url: string): Transport {
  return new StreamableHTTPClientTransport(new URL(url)) as unknown as Transport;
}

if (process.argv[1] === import.meta.filename) await main();
