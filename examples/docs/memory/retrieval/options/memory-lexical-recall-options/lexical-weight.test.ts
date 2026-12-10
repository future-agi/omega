// The best BM25 hit is normalised to 1, so it adds exactly `weight`. With k1 0 and b 0, repeating
// "terms" and record length stop counting, and the two other records tie.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lexical-weight.ts";

const added = (line: string) => Number(/added=([\d.]+)/.exec(line)![1]);
const bm25 = (line: string) => Number(/bm25=([\d.]+)/.exec(line)![1]);

test("weight scales the BM25 term; k1 and b change the BM25 score", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(added(ranked["weight 4 (default)"]![0]!), 4);
  assert.equal(added(ranked["weight 12"]![0]!), 12);
  const defaults = ranked["weight 4 (default)"]!;
  assert.notEqual(bm25(defaults[1]!), bm25(defaults[2]!));
  const flat = ranked["k1 0, b 0"]!;
  assert.equal(bm25(flat[1]!), bm25(flat[2]!));
});
