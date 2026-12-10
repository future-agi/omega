// formatAware picks the arm and its label; the format-aware chunker cuts the same documents into more
// chunks; smaller target and maximum sizes cut more still, and can split a fact across chunks. The
// isolation questions find no leak in any arm.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./arms.ts";

test("chunking lane arms and chunk sizes", async () => {
  const { prose, aware, small } = await main();
  assert.equal(prose.arm, "prose-only (baseline)");
  assert.equal(aware.arm, "format-aware");
  assert.ok(aware.chunks > prose.chunks);
  assert.ok(small.chunks > aware.chunks, "targetTokens 60 / maxTokens 80 cut more chunks");
  assert.ok(small.representable <= aware.representable);
  for (const arm of [prose, aware, small]) assert.equal(arm.leaks, 0);
});
