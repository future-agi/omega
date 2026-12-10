// "Atlas" is on 4 of 5 records. Default ceiling max(3, floor(0.05 x 5)) = 3: withheld, the graph adds
// nothing and the ranking is the lexical one. A ceiling of 4, or no rule, lets it bridge to the
// pricing API record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./specificity.ts";

test("the specificity ceiling decides whether a common entity may bridge", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const standDown = ranked["default (max 5%, at least 3)"]!;
  assert.equal(standDown.length, 4);
  // "own" matches "owns" by stem at 0.75 of a word, so that record leads; the other three tie.
  assert.deepEqual(standDown.map((line) => line.slice(0, 6)), ["6.30  ", "5.10  ", "5.10  ", "5.10  "]);
  assert.ok(standDown.every((line) => line.endsWith("via=-")));
  for (const label of ["minSupport: 4", "specificity: false"]) {
    const bridged = ranked[label]!;
    assert.equal(bridged.length, 5, label);
    assert.equal(bridged.at(-1), "3.10  The pricing API times out under load.  via=ent:noun_phrase:pricing api");
  }
});
