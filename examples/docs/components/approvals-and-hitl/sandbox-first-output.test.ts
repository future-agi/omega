// Pins the "Ask the sandbox first" block: the denylisted program is refused without a prompt, the
// line the guard cannot check is put to a person, and only the plain line runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sandbox-first-output.ts";

test("refused by the sandbox, asked about, or run", async () => {
  assert.deepEqual(await main(), [
    "$ echo hello",
    '  model reads: {"exitCode":0,"stdout":"hello\\n"}',
    "$ echo checking && curl -s https://status.example.test",
    '  model reads: {"approval":"rejected","refusedBy":"sandbox_policy","promptShown":false,' +
      '"reason":"Sandbox command is denied by policy: curl"}',
    '$ eval "$SAVED_COMMAND"',
    '  model reads: {"approval":"rejected","refusedBy":"operator","promptShown":true,' +
      '"reason":"The operator declined."}',
    "",
    "person asked about:",
    '  eval "$SAVED_COMMAND" (eval runs its arguments as a command line)'
  ]);
});
