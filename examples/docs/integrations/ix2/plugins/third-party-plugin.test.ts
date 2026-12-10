// A manifest-only plugin around the official filesystem MCP server (a pinned dev dependency, so npx
// starts the installed copy): installed with the real CLI, resolved from the registry it wrote, and
// called over stdio with only the two allowlisted tools imported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./third-party-plugin-output.ts";
import { FILES_PLUGIN, main as example } from "./third-party-plugin.ts";

test("the third-party server installs as a plugin, waits for its config, and serves only its allowlisted tools", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { server, tools } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "add: exit 0, acme.files@1.0.0, needs-config",
    "inspect: would start acme.files.files over stdio",
    "resolved: npx -y @modelcontextprotocol/server-filesystem@2026.8.31 <FILES_ROOT>",
    "server offers 14 tools; imported: files_read_text_file, files_list_directory",
    "list_directory -> [FILE] release.md",
    "read_text_file -> Ship on Friday."
  ]);
  assert.equal(typeof example, "function");
  assert.match(FILES_PLUGIN, /files-plugin$/);
  assert.equal(server.trusted, false, "plugin servers are untrusted");
  assert.deepEqual(server.enabledTools, ["list_directory", "read_text_file"]);
  assert.ok(tools.every((tool) => tool.annotations?.risk === "high"), "untrusted hints: every imported tool asks first");
});
