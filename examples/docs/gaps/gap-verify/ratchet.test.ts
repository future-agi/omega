// The ratchet's ranking and strict-improvement rule, `eq`, and the calibration record's bounds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeepBestRatchet, meritFromVerdict } from "@omega/core";
import { main } from "./ratchet.ts";

export const EXPECTED = [
  "a1: new best",
  "b2: new best",
  "c3: new best",
  "d4: kept previous",
  "e5: kept previous",
  "best c3 (attempt 2); current e5 is best: false; recorded 5",
  "unknown size loses a tie: true",
  "calibration: task 120 chars, reason 200 chars, decisive false, miscalibrated true"
];

test("verdict first, then strong checks, weak checks and size; equal merit keeps the earlier", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});

test("without eq, currentIsBest compares by identity", () => {
  const ratchet = createKeepBestRatchet<{ commit: string }>();
  ratchet.record({ commit: "a" }, meritFromVerdict("pass"));
  assert.equal(ratchet.currentIsBest({ commit: "a" }), false, "a copy is a different object");
  assert.equal(ratchet.currentIsBest(ratchet.best()!.ref), true);
  assert.equal(ratchet.record({ commit: "b" }, meritFromVerdict("pass"), 7), false);
  assert.equal(createKeepBestRatchet().best(), undefined);
});
