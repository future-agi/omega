// Off: Lee's reply ranks last on wording. On: its authored gist names a kayak, a colour and a
// purchase, so it is rescued into rank 2; rank 1 does not move. Two anchors let rank 2 carry the
// next-best buried gist too. Without the authored gist, the rental desk record (gist 0.58) is the best
// buried match and is rescued; `gistMargin` refuses it, since 0.58 does not beat the weakest gist in
// the head (also 0.58). The records tie on score, so their order is the content-hash tie-break.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gist-rescue.ts";

test("gistRescue splices the best gist match behind rank 1", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["gistRescue: false"]!;
  const on = ranked["gistRescue: true"]!;
  assert.match(off.at(-1)!, /^Lee: yeah/);
  assert.equal(on[0], off[0]);
  assert.equal(on[1], "Lee: yeah, in the end we went with the one Sam liked.  (gist 1.00)");
});

test("gistAnchors lets more leading results carry a rescue", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.deepEqual(ranked["gistRescue: true, gistAnchors: 2"], [
    "Kayak paddles are stored in shed B.",
    "Lee: yeah, in the end we went with the one Sam liked.  (gist 1.00)",
    "Kayak trips start at the north dock.",
    "The kayak rental desk opens at nine.  (gist 0.58)"
  ]);
});

test("gistMargin refuses a rescue whose gist does not beat the head", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(ranked["no authored gist, gistRescue: true"]![1], "The kayak rental desk opens at nine.  (gist 0.58)");
  assert.deepEqual(ranked["no authored gist, gistMargin: true"], ranked["gistRescue: false"]);
});
