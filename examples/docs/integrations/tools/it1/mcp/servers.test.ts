// The two test servers the MCP page's examples talk to: each one answers the MCP handshake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { McpHttpClient, McpStdioClient } from "@omega/core";
import { startNotesHttpServer } from "./http-server.ts";
import { RECORDING_SERVER } from "./recording-server.ts";

test("the HTTP notes server answers initialize, tools/list and tools/call over JSON and SSE", async () => {
  for (const sse of [false, true]) {
    const server = await startNotesHttpServer({ sse });
    try {
      const client = new McpHttpClient({ url: server.url });
      assert.deepEqual((await client.listTools()).map((tool) => tool.name), ["add_note", "list_notes"]);
      const saved = await client.callTool("add_note", { text: "hi" });
      assert.deepEqual(saved.content, [{ type: "text", text: "saved note 1" }]);
      assert.deepEqual(server.requests.map((request) => request.body.method),
        ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    } finally {
      await server.close();
    }
  }
});

test("the recording stdio server lists no tools", async () => {
  const client = new McpStdioClient({ command: process.execPath, args: ["-e", RECORDING_SERVER] });
  try {
    assert.deepEqual(await client.listTools(), []);
  } finally {
    await client.close();
  }
});
