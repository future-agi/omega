import assert from "node:assert/strict";
import test from "node:test";
import { setupCommandReceiptMatches } from "./setup-command-evidence.mjs";

test("accepts visible receipts for setup slash commands that do not render user blocks", () => {
  assert.equal(setupCommandReceiptMatches(
    "/verbose verbose",
    "output mode: verbose (full tool output + thinking) (saved)",
  ), true);
  assert.equal(setupCommandReceiptMatches(
    "/route direct",
    "workflow -> direct - single-agent route\nselected: /workflow direct (just answer)",
  ), true);
  assert.equal(setupCommandReceiptMatches(
    "/effort xhigh",
    "effort: effort=xhigh · fastMode=off · effectiveEffort=xhigh",
  ), true);
});

test("rejects menu text and mismatched setup modes", () => {
  assert.equal(setupCommandReceiptMatches(
    "/verbose verbose",
    "choose /verbose value — show more or less detail in replies",
  ), false);
  assert.equal(setupCommandReceiptMatches("/route direct", "workflow -> elastic"), false);
  assert.equal(setupCommandReceiptMatches("/effort xhigh", "effort: effort=high"), false);
});
