import assert from "node:assert/strict";
import { test } from "node:test";
import { erasureComplete, main } from "./receipt-checks.ts";

test("an id that is not in the store reads verified but not found", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { erased, again, typo } = await main();

  assert.equal(erasureComplete(erased), true);
  for (const receipt of [again, typo]) {
    assert.equal(receipt.found, false);
    assert.equal(receipt.deleted, false);
    assert.equal(receipt.verified, true);
    assert.equal(receipt.contentSha256, undefined);
    assert.equal(erasureComplete(receipt), false);
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first call: found true, deleted true, verified true, complete true",
    "same id again: found false, deleted false, verified true, complete false",
    "wrong id: found false, deleted false, verified true, complete false"
  ]);
});
