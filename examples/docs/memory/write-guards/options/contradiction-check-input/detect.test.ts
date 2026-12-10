import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./detect.ts";

test("contradictions match within one scope, by token overlap or by content key", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const found = await main();

  assert.deepEqual(found["new value"], ["limit-100 by token-fingerprint (overlap 0.714)"]);
  assert.deepEqual(found["addition"], [], "adding words without changing any is not a conflict");
  assert.deepEqual(found["other scope"], [], "only prior events with the same scope id are compared");
  assert.deepEqual(found["keyed"], ["owner-dana by content-key"], "a shared contentKey matches with no word overlap");
  assert.equal(log.mock.calls.length, 4);
});
