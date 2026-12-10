// noopCompactEscapeThreshold's effect: with 2, the stuck agent starts fresh after two no-op
// compactions; with the default 3, after three.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./compaction-fallback.ts";
import { answer, readCall } from "./replies.ts";

test("a dead summarizer does not hide a stuck agent for longer than the threshold", async () => {
  const exchanges = [
    readCall("01", 1), readCall("02", 1), answer("03", "Page 1 is about revenue."),
    readCall("04", 1), readCall("05", 1), readCall("06", 1), answer("07", "Page 1 is about revenue.")
  ];
  const { result } = await withReplay({ exchanges }, main);
  assert.deepEqual(result.escapeAfter2, ["turn 0: compact", "turn 1: freshStart", "turn 1: fresh start 1"]);
  assert.deepEqual(result.byDefault, [
    "turn 0: compact",
    "turn 1: compact",
    "turn 2: freshStart",
    "turn 2: fresh start 1"
  ]);
});
