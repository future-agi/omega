// At 120 the paraphrase's cosine of 1 outweighs the emails record's one keyword; at 1 the keyword wins.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./embedding-weight.ts";

test("embeddingWeight decides how much the cosine term can move a record", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.match(ranked["embeddingWeight: 120"]![1]!, /Money back requests/);
  assert.match(ranked["embeddingWeight: 1"]!.at(-1)!, /Money back requests/);
  assert.match(ranked["embeddingWeight: 1"]![0]!, /Refund approval needs a manager/);
});
