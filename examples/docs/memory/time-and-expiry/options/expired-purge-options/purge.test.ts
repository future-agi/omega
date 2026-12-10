import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./purge.ts";

test("purges only expired operational lessons, only with apply, within the limit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { september, october, capped, none, rehearsal, run } = await main();

  assert.equal(september.candidates.length, 1);
  assert.equal(september.liveInScope, 1);
  assert.equal(september.inspected, 3);
  assert.equal(october.candidates.length, 2, "the expired session note is not an operational lesson");
  assert.equal(capped.candidates.length, 1);
  assert.equal(capped.truncated, true);
  assert.equal(none.candidates.length, 0);
  assert.equal(rehearsal.applied, false);
  assert.equal(rehearsal.deleted, 0);
  assert.equal(run.applied, true);
  assert.equal(run.deleted, 2);
  assert.deepEqual(log.mock.calls.at(-1)?.arguments, ["left: Visitor badge 17."]);
});
