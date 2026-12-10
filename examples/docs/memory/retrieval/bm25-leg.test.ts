// The answering record leads either way; the BM25 leg widens its lead from one keyword to 5 points.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bm25-leg.ts";

const score = (line: string) => Number(line.split("  ")[0]);

test("lexical: true widens the lead of the record holding the rare term", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["lexical: false"]!;
  const on = ranked["lexical: true"]!;
  assert.match(off[0]!, /bm25=-  Payment terms for a goods supplier/);
  assert.match(on[0]!, /bm25=1\.\d+  Payment terms for a goods supplier/);
  assert.ok(Math.abs(score(off[0]!) - score(off[1]!) - 1.6) < 1e-9);
  assert.ok(score(on[0]!) - score(on[1]!) > 5);
});
