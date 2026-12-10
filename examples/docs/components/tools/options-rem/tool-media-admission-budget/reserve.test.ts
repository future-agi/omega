// reserve() refuses over either limit, checking the part count before it measures bytes; release()
// returns a reservation's parts and bytes; snapshot() reports the limits and what is admitted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./reserve.ts";

test("reserve admits within both limits and refuses beyond either", async () => {
  const { first, tooLarge, second, third, full, afterRelease } = await main();

  assert.equal(first.accepted, true);
  assert.equal(first.parts, 1);
  assert.equal(first.accepted && first.encodedBytes, 68, "the part's JSON: type, data and punctuation");

  assert.equal(tooLarge.accepted, false);
  assert.equal(tooLarge.encodedBytes, 201, "measured up to one byte past the limit");
  assert.match(!tooLarge.accepted ? tooLarge.reason : "", /\(encoded bytes\): the attempted emission would retain 269\/200/);

  assert.equal(second.accepted, true);

  assert.equal(third.accepted, false);
  assert.equal(third.encodedBytes, undefined, "refused on the part count before any bytes were measured");
  assert.match(!third.accepted ? third.reason : "", /\(part count\): the attempted emission would retain 3\/2 parts/);

  assert.deepEqual(full, { maxParts: 2, maxEncodedBytes: 200, admittedParts: 2, admittedEncodedBytes: 136 });
  assert.deepEqual(afterRelease, { maxParts: 2, maxEncodedBytes: 200, admittedParts: 1, admittedEncodedBytes: 68 });
});
