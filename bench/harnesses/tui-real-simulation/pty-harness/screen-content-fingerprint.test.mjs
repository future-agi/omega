import assert from "node:assert/strict";
import test from "node:test";
import {
  compareTerminalScreenModels,
  normalizedVisibleLines,
  screenContentFingerprint,
} from "./screen-content-fingerprint.mjs";

test("visible screen fingerprints ignore right padding and trailing empty rows", () => {
  const left = ["first   ", "second", "", ""];
  const right = [{ text: "first" }, { text: "second  " }];
  assert.deepEqual(normalizedVisibleLines(left), ["first", "second"]);
  assert.deepEqual(screenContentFingerprint(left), screenContentFingerprint(right));
});

test("screen model comparison reports exact matches, mismatches, and partial legacy captures", () => {
  const one = screenContentFingerprint(["one"]);
  const two = screenContentFingerprint(["two"]);
  assert.equal(compareTerminalScreenModels(
    { countsPartial: false, content: one },
    { content: one },
  ).match, true);
  assert.equal(compareTerminalScreenModels(
    { countsPartial: false, content: one },
    { content: two },
  ).match, false);
  assert.deepEqual(compareTerminalScreenModels(
    { countsPartial: true, content: one },
    { content: two },
  ), { comparable: false, reason: "legacy-screen-counts-partial" });
});
