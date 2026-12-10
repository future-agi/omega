import { expect, it } from "vitest";
import { McpHttpClient } from "./mcp.js";

const changedLine = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}`;

it.each([
  { scenario: "keeps the cache when EOF ends an unterminated notification after a bare CR", body: `${changedLine}\r`, versions: [1, 1] },
  { scenario: "keeps the cache when EOF ends an unterminated notification after a newline", body: `${changedLine}\n`, versions: [1, 1] },
  { scenario: "keeps the cache when EOF ends an unterminated notification with no line ending", body: changedLine, versions: [1, 1] },
  { scenario: "refreshes for a complete notification that ends before EOF", body: `${changedLine}\n\n`, versions: [2, 2] },
])("HTTP SSE EOF before the reply: $scenario", async ({ body, versions }) => {
  let lists = 0;
  const client = new McpHttpClient({
    url: "https://example.invalid/mcp",
    cacheToolsList: true,
    fetch: async (_url, init) => {
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: `tool-${++lists}` }] } });
      }
      if (method !== "tools/call") throw new Error(`Unexpected RPC method: ${method}`);
      // No matching reply: the stream closes after the notification bytes.
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close(); }
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });

  expect(await client.listTools()).toEqual([{ name: "tool-1" }]);
  await expect(client.callTool("tool-1", {})).rejects.toThrow();
  for (const version of versions) {
    expect(await client.listTools()).toEqual([{ name: `tool-${version}` }]);
  }
});
