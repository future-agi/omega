import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { McpHttpClient, McpStdioClient } from "./mcp.js";

// A local JSON-RPC peer. Closing fd 1 is deliberate: exiting or closing stdin
// would exercise the existing child-exit / input-pipe failure paths instead.
const stdioPeer = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const walks = JSON.parse(process.argv[1]);
let walk = -1, outputClosed = false;
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || outputClosed) return;
  const reply = (result, flushed) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', flushed);
  if (method === 'initialize') return reply({});
  if (method === 'tools/call' && params.name === 'close_stdout') {
    outputClosed = true;
    return reply({ content: [] }, () => require('node:fs').closeSync(1));
  }
  if (method !== 'tools/list') throw new Error('Unexpected method: ' + method);
  if (!walks.length) return reply({ tools: [{ name: 'tool_' + process.pid }] });
  if (params.cursor === undefined) return reply(walks[++walk][0]);
  if (params.cursor !== walks[walk][0].nextCursor) throw new Error('Unexpected cursor: ' + params.cursor);
  reply(walks[walk][1]);
});`;

function stdio(cacheToolsList: boolean, walks: unknown[][] = []) {
  return new McpStdioClient({ command: process.execPath, args: ["-e", stdioPeer, JSON.stringify(walks)],
    requestTimeoutMs: 1_000, cacheToolsList });
}

function http(cacheToolsList: boolean, walks: unknown[][]) {
  let walk = -1;
  return new McpHttpClient({ url: "https://fixture.invalid/mcp", cacheToolsList, fetch: async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({});
    expect(method).toBe("tools/list");
    if (params.cursor === undefined) return reply(walks[++walk]![0]);
    expect(walks[walk]![0]).toMatchObject({ nextCursor: params.cursor });
    return reply(walks[walk]![1]);
  } });
}

describe("MCP tool discovery after transport or page loss", () => {
  it.each([false, true])("never serves tools after a live child's stdout closes (cacheToolsList=%s)", async (enabled) => {
    const client = stdio(enabled);
    try {
      const old = await client.listTools();
      // Observe EOF on the parent's side rather than racing stdout against a timer or stderr marker.
      const child = client["child"]!;
      expect(old).toEqual([{ name: `tool_${child.pid}` }]);
      const closed = once(child.stdout, "close");
      await client.callTool("close_stdout", {});
      await closed;
      if (!enabled) {
        expect(child.exitCode).toBeNull();
        expect(child.stdin.writable).toBe(true);
        await expect(client.listTools()).rejects.toThrow("MCP request timed out: tools/list");
      } else {
        // Rejection or rediscovery on a fresh child is safe; reusing the retired descriptor is not.
        const next = await client.listTools().catch(() => undefined);
        expect(next).not.toEqual(old);
      }
    } finally { await client.close(); }
  });

  for (const [transport, create] of [["http", http], ["stdio", stdio]] as const) {
    it.each([false, true])(`${transport} follows a present empty-string cursor and caches the completed walk only when enabled (cacheToolsList=%s)`, async (enabled) => {
      const walks = ["first", "later"].map(version => [
        { tools: [{ name: `${version}_start` }], nextCursor: "" },
        { tools: [{ name: `${version}_end` }] }
      ]);
      const client = create(enabled, walks);
      try {
        const complete = [{ name: "first_start" }, { name: "first_end" }];
        expect(await client.listTools()).toEqual(enabled ? complete : [{ name: "first_start" }]);
        expect(await client.listTools()).toEqual(enabled ? complete : [{ name: "later_start" }]);
      } finally { await client.close(); }
    });

    it.each([false, true])(`${transport} rejects a named tool with array-valued inputSchema and caches the repaired walk only when enabled (cacheToolsList=%s)`, async (enabled) => {
      const schema = { type: "object" };
      const walks = ["old", "repaired", "later"].map((version, i) => [
        { tools: [{ name: `${version}_start` }], nextCursor: "last" },
        { tools: [{ name: `${version}_end`, inputSchema: i === 0 ? [] : schema }] }
      ]);
      const client = create(enabled, walks);
      try {
        if (enabled) await expect(client.listTools()).rejects.toThrow();
        else expect(await client.listTools()).toStrictEqual([{ name: "old_start" }, { name: "old_end" }]);
        const repaired = [{ name: "repaired_start" }, { name: "repaired_end", inputSchema: schema }];
        expect(await client.listTools()).toStrictEqual(repaired);
        expect(await client.listTools()).toStrictEqual(enabled ? repaired : [{ name: "later_start" }, { name: "later_end", inputSchema: schema }]);
      } finally { await client.close(); }
    });

    for (const [malformation, last] of [["missing tools", {}], ["non-object element", { tools: [null] }]] as const) {
      it.each([false, true])(`${transport} restarts discovery after ${malformation} on the last page (cacheToolsList=%s)`, async (enabled) => {
        const walks = ["old", "repaired", "later"].map((version, i) => [
          { tools: [{ name: `${version}_first` }], nextCursor: "last" },
          i === 0 ? last : { tools: [{ name: `${version}_last` }] }
        ]);
        const client = create(enabled, walks);
        const names = async () => (await client.listTools()).map(tool => tool.name);
        try {
          if (enabled) await names().catch(() => undefined); // The malformed walk must not become a cache hit.
          else expect(await names()).toEqual(["old_first"]); // Preserve permissive decoding when disabled.
          expect(await names()).toEqual(["repaired_first", "repaired_last"]);
          expect(await names()).toEqual(enabled ? ["repaired_first", "repaired_last"] : ["later_first", "later_last"]);
        } finally { await client.close(); }
      });
    }
  }
});
