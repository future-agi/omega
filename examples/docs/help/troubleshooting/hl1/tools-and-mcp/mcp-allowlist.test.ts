// The fix for McpServerNotAllowedError: an allowlist entry of your own lets the id connect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "./mcp-allowlist.ts";

const NOTES_SERVER = fileURLToPath(new URL("../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url));

test("an allowlisted id connects, and its tools are registered under the id", async () => {
  assert.deepEqual(await main(NOTES_SERVER), ["notes.add_note", "notes.list_notes", "notes.server_env"]);
});
