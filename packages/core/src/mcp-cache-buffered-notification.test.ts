import { expect, it } from "vitest";
import { McpHttpClient } from "./mcp.js";

const changedLine = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}`;
const changed = `${changedLine}\n`;
const junk = "data: not json\n\n";
const accepted = { content: [{ type: "text", text: "accepted reply" }] };

it.each([
  { scenario: "refreshes for a complete notification already buffered after the reply", cacheToolsList: true, tail: `${changed}\n${junk}`, versions: [2, 2] },
  { scenario: "refreshes for a buffered notification whose terminating empty line ends in a bare CR", cacheToolsList: true, tail: `${changedLine}\r\r`, versions: [2, 2] },
  { scenario: "keeps the cache when a bare CR ends the data line but no empty line follows", cacheToolsList: true, tail: `${changedLine}\r`, versions: [1, 1] },
  { scenario: "ignores malformed and incomplete trailing events without reading another chunk", cacheToolsList: true, tail: `${junk}${changed}`, versions: [1, 1] },
  { scenario: "preserves the accepted reply and uncached discovery by default", cacheToolsList: undefined, tail: `${changed}\n${junk}`, versions: [2, 3] },
])("HTTP SSE: $scenario", async ({ cacheToolsList, tail, versions }) => {
  const requests: string[] = [];
  let lists = 0;
  let extraPulls = 0;
  let cancels = 0;
  let body: ReadableStream<Uint8Array> | undefined;
  const client = new McpHttpClient({
    url: "https://example.invalid/mcp",
    ...(cacheToolsList === undefined ? {} : { cacheToolsList }),
    fetch: async (_url, init) => {
      requests.push(init?.method ?? "GET");
      const { id, method } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {} });
      if (method === "tools/list") {
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: `tool-${++lists}` }] } });
      }
      if (method !== "tools/call") throw new Error(`Unexpected RPC method: ${method}`);
      const reply = `data: ${JSON.stringify({ jsonrpc: "2.0", id, result: accepted })}\n\n`;
      // Keep the source open. A zero high-water mark makes any pull an explicit second read.
      body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(reply + tail)); },
        pull() { extraPulls++; throw new Error("Unexpected read after matching reply"); },
        cancel() { cancels++; },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });

  expect(await client.listTools()).toEqual([{ name: "tool-1" }]);
  expect(await client.callTool("tool-1", {})).toEqual(accepted);
  expect(extraPulls).toBe(0);
  expect(cancels).toBe(1);
  expect(body?.locked).toBe(false);
  for (const version of versions) {
    expect(await client.listTools()).toEqual([{ name: `tool-${version}` }]);
  }
  // Only initialize, initialized, tools/call, and the expected list requests; no subscription.
  expect(requests).toEqual(Array(3 + versions[1]!).fill("POST"));
});
