// Off: the top 2 by retrieval order, and the selector is never called. On: the selector sees the
// pool of 4 as m1..m4 and picks m3 then m1, which is what comes back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./answer-time-selection.ts";

test("answerTimeSelection returns the selector's picks from a deeper pool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, shown } = await main();
  assert.equal(runs["answerTimeSelection: false"]!.length, 2);
  assert.ok(runs["answerTimeSelection: false"]!.every((line) => !line.includes("(retrieved")));
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.length, 4);
  assert.match(shown[0]![0]!, /^m1 /);
  const picked = runs["answerTimeSelection: true"]!;
  assert.equal(picked.length, 2);
  assert.equal(picked[0], `${shown[0]![2]!.slice(3)}  (retrieved #3)`);
  assert.equal(picked[1], `${shown[0]![0]!.slice(3)}  (retrieved #1)`);
});
