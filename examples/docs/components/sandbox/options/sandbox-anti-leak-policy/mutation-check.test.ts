// The mutation check reports a changed protected path after the command and puts a read-only path
// back (no kernel rule holds it here: confineShell is off); an exempt entry is not compared at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mutation-check.ts";

test("the check reverts an indirect write after it happens; an exempt path is not checked", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    'checked: threw: Sandbox anti-leak policy detected command mutation of protected path: tests (the command ran and exited 0; reverted to its contents before the command); tests/grade.sh is now "exit 1\\n"',
    'exempt: exit 0; tests/grade.sh is now "exit 0 # patched"'
  ]);
});
