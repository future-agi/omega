// ImportMcpToolsOptions: untrusted imports are all high risk and approval-gated; a trusted import
// believes the server's readOnlyHint, and the prefix and source are applied.
import assert from "node:assert/strict";
import { test } from "node:test";
import { importMcpTools, type McpClient } from "@omega/core";
import { main } from "./trust.ts";

test("trustedServer, namePrefix and source change each tool's name, risk, approval and provenance", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { untrusted, trusted } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "mcp_add_note      high on-risk (mcp)",
    "mcp_list_notes    high on-risk (mcp)",
    "mcp_server_env    high on-risk (mcp)",
    "notes_add_note    high on-risk (notes-server)",
    "notes_list_notes  low never (notes-server)",
    "notes_server_env  low never (notes-server)"
  ]);
  assert.equal(untrusted[1]!.annotations!.readOnly, false, "an untrusted readOnlyHint is ignored");
  assert.equal(trusted[1]!.annotations!.readOnly, true);
  assert.equal(untrusted[1]!.annotations!.openWorld, true);
});

test("names are cleaned to letters, digits, _ . and -, and a clash gets a numeric suffix", async () => {
  const client: McpClient = {
    listTools: async () => [{ name: "add note" }, { name: "add_note" }],
    callTool: async () => ({ content: [] })
  };
  const tools = await importMcpTools(client, { namePrefix: "x." });
  assert.deepEqual(tools.map((tool) => tool.name), ["x.add_note", "x.add_note_2"]);
});
