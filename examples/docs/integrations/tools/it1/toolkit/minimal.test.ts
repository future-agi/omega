// The toolkit page's minimal example and its tool table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as example } from "./minimal.ts";
import { WRITE_THEN_READ } from "./replies.ts";
import { main as output } from "./minimal-output.ts";
import { main as table } from "./tool-table.ts";
import { main as inputs } from "./tool-inputs.ts";

test("the write asks first, the read does not, and the file lands in the sandbox root", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, file } = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'approve file_write {"path":"TODO.md","content":"- ship the docs\\n"}? yes',
    "file_write ok=true",
    "file_read ok=true",
    "answer: TODO.md now reads: - ship the docs."
  ]);
  assert.equal(file, "- ship the docs\n");
  assert.equal(result.toolResults.length, 2);
  assert.equal(requests[0]!.view.tools.length, 16);
  assert.ok(requests[0]!.view.tools.includes("tool_search"));
});

test("the table lists 16 tools; the governed profile gates writes, shell, edits, network, forge and compose", (t) => {
  t.mock.method(console, "log", () => {});
  const lines = table();
  assert.equal(lines.length, 17);
  const row = (name: string) => lines.find((line) => line.startsWith(`${name} `))!.split(/\s+/);
  assert.deepEqual(row("file_read").slice(1), ["high", "yes", "never", "never"]);
  assert.deepEqual(row("shell").slice(1), ["high", "no", "never", "on-risk"]);
  assert.deepEqual(row("forge_tool").slice(1), ["high", "no", "never", "always"]);
  assert.deepEqual(row("tool_search").slice(1), ["low", "yes", "never", "never"]);
});

test("the input table lists every tool's arguments from its schema, required ones starred", (t) => {
  t.mock.method(console, "log", () => {});
  const lines = inputs();
  assert.equal(lines.filter((line) => /^\S/.test(line)).length, 18, "16 tools plus view_image, and the header");
  assert.ok(lines.every((line) => line.length <= 100), "long rows wrap at 100 characters");
  const row = (name: string) => lines.find((line) => line.startsWith(`${name} `))!.replace(/^\S+\s+/, "");
  assert.equal(row("file_read"), "path*, offset, charOffset, limit, maxChars, lineNumbers");
  assert.equal(row("terminal_exec"), "command*, args, cwd, timeoutMs, stdin");
  assert.equal(row("edit_file"), "path*, oldString, newString, replaceAll, edits");
  assert.equal(row("tool_search"), "query*, limit");
});

test("the output script runs minimal.ts against the recorded replies in replies.ts", () => {
  assert.equal(typeof example, "function");
  assert.ok(WRITE_THEN_READ.length > 0);
});
