// Pins what the "Check that it works" script prints: the host dies, the next boot recovers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

export const EXPECTED = [
  "crash: killed by SIGKILL while publishing",
  "at boot: report-writer running, tokens=204",
  "recovered: report-writer failed",
  "rerun: stopped, tokens=0, report: Closed 39 of 42 new tickets; 1 incident.",
  "published: 2 times",
  "next boot: report-writer failed, tokens=204; report-writer stopped, tokens=0",
  "workspaces left on disk: 0"
];

test("the check kills the host, recovers at the next boot, and finishes without a model call", async () => {
  assert.deepEqual(await main(), EXPECTED);
});
