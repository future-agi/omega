// Pins the lines the "Write a streaming provider" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./own-stream-output.ts";

test("one delta per word, then the joined answer", async () => {
  assert.deepEqual(await main(), [
    'delta "You"',
    'delta " said:"',
    'delta " hello"',
    'delta " streaming"',
    'delta " world"',
    "answer: You said: hello streaming world"
  ]);
});
