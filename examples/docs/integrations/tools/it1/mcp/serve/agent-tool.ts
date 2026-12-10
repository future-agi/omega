// An agent served as one MCP tool from code: mcpAgentTool wraps a runAgent call, and the server offers it
// next to a plain tool. The echo model stands in for a real one, so the answer repeats the question.
import { createMcpToolServer, EchoModelProvider, McpHttpClient, mcpAgentTool, runAgent, serveMcpHttp } from "@omega/core";
import { lookupOrder } from "./orders.ts";

export async function main() {
  const askSupport = mcpAgentTool({
    name: "ask_support", // (1)
    description: "Ask the support agent about an order.",
    run: (input, { signal }) => // (2)
      runAgent(
        { name: "Support", instructions: "Answer questions about orders.", model: "echo", tools: [lookupOrder] },
        input,
        { providers: [new EchoModelProvider()], run: signal === undefined ? {} : { signal } }
      )
  });
  const http = await serveMcpHttp(createMcpToolServer({ name: "support", tools: [lookupOrder, askSupport] }));
  try {
    const client = new McpHttpClient({ url: http.url });
    const listed = await client.listTools();
    console.log(`listed: ${listed.map((entry) => entry.name).join(", ")}`);
    console.log(`ask_support schema: ${JSON.stringify(listed[1]!.inputSchema)}`); // (3)
    const answer = await client.callTool("ask_support", { input: "Where is order A-1001?" });
    console.log(`ask_support -> ${(answer.content as Array<{ text: string }>)[0]!.text}`);
    return { listed, answer };
  } finally {
    await http.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
