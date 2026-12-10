// The MCP page's minimal example against a real local MCP server process and recorded OpenAI
// replies: the tools are imported, every call is approved first, and the result reaches the model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./minimal.ts";
import { main as modelView } from "./minimal-model-view.ts";
import { main as output } from "./minimal-output.ts";
import { NOTE, SAVE_NOTE } from "./replies.ts";

test("the server's tools are imported, the untrusted call is approved first, and the note is saved", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: SAVE_NOTE }, main);

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "imported: notes_add_note, notes_list_notes, notes_server_env",
    "approval asked: notes_add_note (risk high)",
    "answer: Saved: the release is on Friday."
  ]);
  assert.deepEqual(
    result.toolResults.map((call) => [call.name, call.ok, call.content]),
    [["notes_add_note", true, { content: [{ type: "text", text: "saved note 1" }], isError: false }]]
  );
  assert.deepEqual(requests[0]!.view.tools, ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  assert.match(requests[1]!.view.toolResults[0]!.output, /saved note 1/);
  assert.equal(NOTE, "The release is on Friday.");
});

test("without an approveTool handler the runtime refuses the untrusted MCP call", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runAgent, importMcpTools, McpStdioClient } = await import("@omega/core");
  const { NOTES_SERVER } = await import("./minimal.ts");
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const tools = await importMcpTools(client, { namePrefix: "notes_" });
    const { result } = await withReplay({ exchanges: SAVE_NOTE.map((exchange, index) => index === 1
      ? { ...exchange, request: { ...exchange.request, expect: { toolResultIncludes: ["approval"] } } }
      : exchange) }, () =>
      runAgent({ name: "Note taker", instructions: "Save notes.", model: "openai:gpt-4o-mini", tools }, "Save it.")
    );
    assert.equal(result.toolResults[0]!.ok, false);
    assert.equal(result.toolResults[0]!.error, "Tool approval is required, but no approval handler is configured.");
    const listed = await client.callTool("list_notes", {});
    assert.deepEqual(listed.structuredContent, { notes: [] }, "the refused call never reached the server");
  } finally {
    await client.close();
  }
});

test("the output and model-view scripts print what the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.equal(log.mock.calls.length, 3);
  log.mock.restore();
  const lines = await modelView();
  assert.deepEqual(lines, [
    "request 1",
    "tools: notes_add_note, notes_list_notes, notes_server_env",
    "",
    "request 2",
    "tools: notes_add_note, notes_list_notes, notes_server_env",
    'tool result call_1: {"content":[{"type":"text","text":"saved note 1"}],"isError":false}'
  ]);
});

test("a dotted tool name such as notes.add_note reaches OpenAI as notes_add_note and maps back", async () => {
  const { runAgent, connectAndRegisterMcpServer, ToolRegistry } = await import("@omega/core");
  const { NOTES_SERVER } = await import("./minimal.ts");
  const registry = new ToolRegistry();
  const mounted = await connectAndRegisterMcpServer("notes", registry, {
    allowlist: [{ id: "notes", name: "Notes", description: "Notes", transport: "stdio", command: process.execPath, args: [NOTES_SERVER] }]
  });
  try {
    assert.deepEqual(mounted.toolNames, ["notes.add_note", "notes.list_notes", "notes.server_env"]);
    const { result, requests } = await withReplay({ exchanges: SAVE_NOTE }, () =>
      runAgent(
        { name: "Note taker", instructions: "Save notes.", model: "openai:gpt-4o-mini", tools: registry.list() },
        "Save it.",
        { approveTool: () => ({ approved: true }) }
      )
    );
    assert.deepEqual(requests[0]!.view.tools, ["notes_add_note", "notes_list_notes", "notes_server_env"]);
    assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["notes.add_note", true]]);
  } finally {
    await mounted.client.close?.();
  }
});
