// forbiddenCommandTokens: the token and a longer name containing it are both refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./command-tokens.ts";

test("a forbidden token refuses every command line that contains it", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "cat solution.sh          Sandbox anti-leak policy forbids command referencing protected token: solution.sh",
    "cat my-solution.sh.bak   Sandbox anti-leak policy forbids command referencing protected token: solution.sh",
    "cat README.md            allowed"
  ]);
});
