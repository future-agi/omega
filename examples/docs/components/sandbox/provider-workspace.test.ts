// The workspace spec seeds files and names the workspace; the output observer sees each stream's
// chunks as they arrive, and the result is the same with or without it.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { basename } from "node:path";
import { test } from "node:test";
import { main } from "./provider-workspace.ts";

test("spec fields and the output observer", async (t) => {
  t.mock.method(console, "log", () => {});
  const { workspace, chunks, result } = await main();
  assert.equal(workspace.label, "build-42");
  assert.match(basename(workspace.rootDir), /^build-/);
  assert.deepEqual(chunks.map((c) => [c.stream, c.data.trim()]), [
    ["stdout", "built"],
    ["stderr", "warning: slow disk"]
  ]);
  assert.equal(result.stdout, "built\n");
  assert.equal(result.stderr, "warning: slow disk\n");
  await assert.rejects(access(workspace.rootDir), "destroyWorkspace removed the directory");
});

test("prints the workspace, each chunk and the result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "workspace: build-42, build-...",
    "stdout: built",
    "stderr: warning: slow disk",
    'result: exit 0, stdout "built\\n"'
  ]);
});
