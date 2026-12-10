import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./config.ts";

test("each MemoryDecayConfig field changes the score it governs, and a zero half-life is refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const { scores, refused } = await main();
  const base = scores["defaults"]!;
  assert.ok(scores["halfLifeMsByTier.unverified 28 days"]! > base * 7, "a longer half-life slows the decay");
  assert.equal(Number((scores["evidenceWeights.unverified 0.7"]! / base).toFixed(6)), 2, "the weight scales the score");
  assert.equal(Number((base / scores["accessBoostWeight 0"]!).toFixed(6)), 1.75, "1 + 0.25 * log2(8) removed");
  assert.equal(refused, "MEMREAD_INVALID_CONFIG");
});
