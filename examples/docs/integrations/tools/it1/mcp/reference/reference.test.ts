// The MCP page's real-server examples: Omega's client against the official `everything` and
// `filesystem` reference servers, started with npx exactly as the page shows. The repository pins
// both as dev dependencies, so npx runs the installed copy and the test needs no network or key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as everything } from "./everything.ts";
import { main as filesystem } from "./filesystem.ts";

const logged = (log: { mock: { calls: Array<{ arguments: unknown[] }> } }) => log.mock.calls.map((call) => call.arguments[0]);

test("the everything server: tools, a schema-checked call, a resource and a prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await everything();
  assert.deepEqual(logged(log), [
    "tools: 13, including echo, get-annotated-message, get-env",
    "echo -> Echo: hello from Omega",
    "get-sum -> The sum of 2 and 3 is 5.",
    "bad get-sum -> isError true",
    'resources: 7; demo://resource/static/document/architecture.md starts "# Everything Server – Architecture"',
    'args-prompt -> {"type":"text","text":"What\'s weather in Lisbon?"}'
  ]);
  assert.ok(result.tools.every((entry) => typeof entry.inputSchema === "object"), "every tool publishes a schema");
});

test("the filesystem server: untrusted hints stay high risk, and the server refuses paths outside its folder", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await filesystem();
  assert.deepEqual(logged(log), [
    "imported 14 tools",
    "fs_list_directory  untrusted: high, trusted: low",
    "fs_read_text_file  untrusted: high, trusted: low",
    "fs_write_file      untrusted: high, trusted: high",
    "list_directory -> [FILE] notes.txt",
    "read_text_file todo.txt -> Write the changelog.",
    "outside the folder -> isError true: Access denied - path outside allowed directories"
  ]);
  const untrustedList = result.untrusted.find((entry) => entry.name === "fs_list_directory")!;
  assert.equal(untrustedList.annotations?.approval?.mode, "on-risk", "an untrusted read still asks for approval");
  assert.deepEqual(untrustedList.annotations?.metadata?.mcpAnnotations, { readOnlyHint: true, openWorldHint: false });
});
