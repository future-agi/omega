// Six records never pass the default cutoff of 10. At cutoff 3 the best buried gist (d, 0.5) moves
// behind rank 1; two anchors also move e; the margin refuses both, since neither beats the weakest
// gist in the head (c, 0.55).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./anchors-cutoff-margin.ts";

test("MemoryGistRescuePolicy sets the cutoff, the anchors and the margin", (t) => {
  t.mock.method(console, "log", () => {});
  const orders = main();
  assert.equal(orders["defaults"], "a b c d e f");
  assert.equal(orders["cutoff 3"], "a d(from #4) b c e f");
  assert.equal(orders["cutoff 3, anchors 2"], "a d(from #4) b e(from #5) c f");
  assert.equal(orders["cutoff 3, margin"], "a b c d e f");
});
