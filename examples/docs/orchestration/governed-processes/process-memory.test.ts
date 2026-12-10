// Two starts of one definition are two processes with two memory scopes: the second run reads none
// of the first run's notes, although both notes are in the log.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./process-memory.ts";

test("each start gets a fresh process scope", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { first, second } = await main();

  assert.deepEqual(first.value?.seen, []);
  assert.deepEqual(second.value?.seen, []);
  assert.notEqual(first.value?.scope, second.value?.scope);
  assert.match(first.value!.scope, /^process:/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run saw 0 notes",
    "second run saw 0 notes",
    "notes in the log: 2"
  ]);
});
