// The admission group's effect on what enters the transcript and what omega_expand returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pointers.ts";

test("small results pass, large ones become pointers, a re-read is whole, expand is capped", async () => {
  const { small, first, again, expanded, events } = await main();

  assert.deepEqual(small, { mode: "verbatim", content: "Short note.", rawChars: 11 });
  assert.equal(first.mode, "pointer");
  assert.equal(first.id, "x1");
  assert.equal(first.rawChars, 4808);
  assert.ok(first.content.startsWith(
    '[STORED OUTPUT x1 — 4808 chars total; showing first 200 + last 50. If (and only if) the elided ' +
      'middle is truly needed, call omega_expand {"id":"x1"}.]\nQ3: row o'
  ));
  assert.equal(first.content.length, 431);
  // The second read of the same key is admitted whole: 4,808 characters, under promotedFullMaxChars.
  assert.equal(again.mode, "promoted-full");
  assert.equal(again.content.length, 4808);
  // expand returns at most expandMaxChars of the body, plus a marker, and says it cut it.
  assert.ok(expanded.ok && expanded.truncated);
  assert.equal(expanded.ok && expanded.content.length, 2059);
  assert.deepEqual(events, ["admission_pointer", "admission_promoted", "admission_expand"]);
});
