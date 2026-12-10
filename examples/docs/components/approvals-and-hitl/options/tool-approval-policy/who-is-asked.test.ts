// Pins the approval table: which annotation combinations reach the handler at each threshold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asked, main } from "./who-is-asked.ts";

test("at the default threshold only always, high risk and destructive-without-a-policy are asked", async () => {
  assert.deepEqual(await asked("high"), ["mode_always", "on_risk_high", "risk_high", "destructive"]);
});

test("lowering the threshold to medium adds the medium-risk tools; never and unannotated still run", async () => {
  assert.deepEqual(await asked("medium"), [
    "mode_always",
    "on_risk_high",
    "on_risk_medium",
    "risk_high",
    "risk_medium",
    "destructive"
  ]);
});

test("the printed table", async () => {
  assert.deepEqual(await main(), [
    'tool                    "high" (default)  "medium"',
    "no_annotations          runs              runs",
    "mode_never              runs              runs",
    "mode_always             asked             asked",
    "on_risk_high            asked             asked",
    "on_risk_medium          runs              asked",
    "on_risk_no_risk         runs              runs",
    "risk_high               asked             asked",
    "risk_medium             runs              asked",
    "destructive             asked             asked",
    "destructive_mode_never  runs              runs"
  ]);
});
