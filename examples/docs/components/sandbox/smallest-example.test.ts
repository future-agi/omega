// The smallest sandbox example: the write lands in the root, the command runs there, and the escape
// and the denylisted program are refused with the sandbox's own messages.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example.ts";

test("a LocalSandbox writes inside its root, runs a command there, and refuses the escape and rm", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "ls notes: todo.md (exit 0)",
    "refused: Sandbox path escapes root: ../outside.txt",
    "refused: Sandbox command is denied by policy: rm"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});
