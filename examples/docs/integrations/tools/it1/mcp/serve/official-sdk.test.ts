// Omega's MCP servers against the official MCP TypeScript SDK client (@modelcontextprotocol/sdk, a
// pinned dev dependency): Streamable HTTP to serveMcpHttp, and stdio to the built `omega mcp serve`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./official-sdk.ts";

test("the official SDK client lists and calls Omega's tools over HTTP and stdio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { tools, answer } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "http server: orders",
    'http tools: lookup_order {"readOnlyHint":true}',
    'lookup_order -> {"orderId":"A-1001","status":"shipped"}',
    "refund_order -> isError true",
    "stdio tools: ask_support",
    "ask_support -> Echo: Where is order A-1001?"
  ]);
  assert.deepEqual(tools[0]!.inputSchema.required, ["input"]);
  assert.equal(answer.isError, false);
});
