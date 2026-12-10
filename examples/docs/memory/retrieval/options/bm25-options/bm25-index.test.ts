// A larger k1 widens the gap a repeated term buys; b 0 stops discounting the long document, so it
// scores the same as the short one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bm25-index.ts";

test("k1 and b change BM25 scores the way the page says", async (t) => {
  t.mock.method(console, "log", () => {});
  const scores = await main();
  const defaults = scores["defaults (k1 1.2, b 0.75)"]!;
  const k1 = scores["k1 3"]!;
  const b0 = scores["b 0"]!;
  assert.ok(k1.repeated! / k1.short! > defaults.repeated! / defaults.short!);
  assert.ok(defaults.long! < defaults.short!);
  assert.equal(b0.long, b0.short);
});
