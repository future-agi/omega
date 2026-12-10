// Pins what the "Check that it works" script prints: two runs, one lookup, the original unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "checkpoints of the original run:",
  "  after_superstep 0, next [lookup]",
  "  after_superstep 1, next [draft]  <- forked here",
  "  after_superstep 2, next [final]",
  "  after_superstep 3, next []",
  "  finished 3, next []",
  "original: Dear customer, order A-1042 is delayed until 4 October; we apologise for the wait.",
  "fork:     Hi! Your order A-1042 is running late and should reach you on 4 October.",
  "order lookups: 1",
  "",
  "$ omega workflow list",
  "Workflow run store: .omega/workflow-runs.json",
  "Runs: 2",
  "",
  "- <original> succeeded workflow=ticket-reply steps=4 checkpoints=5 events=0",
  "- <fork> succeeded workflow=ticket-reply steps=4 checkpoints=4 events=0"
];

test("the check forks the run before the draft and keeps both runs", async () => {
  assert.deepEqual((await main()).join("\n").split("\n"), EXPECTED);
});
