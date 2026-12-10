// Pins what the "Check that it works" script prints: a real SIGKILL, then a resume that charges once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "crash: killed by SIGKILL while the courier call was in flight",
  "last checkpoint: after_superstep 2, done [input, reserve, charge], next [ship]",
  "resumed: succeeded; ran ship, confirm, final",
  "calls: warehouse 1, bank 1, courier 2 with key book-7001",
  "output: Order 7001 is confirmed: we charged ch_7001, and your tracking number is trk_7001.",
  "",
  "$ omega workflow list",
  "Workflow run store: .omega/workflow-runs.json",
  "Runs: 1",
  "",
  "- <workflow_run> succeeded workflow=order-fulfilment steps=6 checkpoints=5 events=0"
];

test("the check kills the order mid-shipping, resumes it, and charges the card once", async () => {
  assert.deepEqual((await main()).join("\n").split("\n"), EXPECTED);
});
