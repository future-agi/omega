// Options of recombineLineages: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./recombine.ts";

export const EXPECTED = [
  "pair: retries (0.5) + timeout (0.4)",
  "defaults       kept retries+timeout#0 (children scored 0.80, 0.40)",
  "margin 0.4     kept nothing (children scored 0.80, 0.40)",
  "betterThan 2x  kept nothing (children scored 0.80, 0.40)",
  "childId        kept retriesxtimeout-0 (children scored 0.80, 0.40)",
  "hash default: recombination, 8 chars",
  "hash sha256: recombination, 64 chars",
];

test("the pair, the margin, the comparison, the child's name and the hash", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
