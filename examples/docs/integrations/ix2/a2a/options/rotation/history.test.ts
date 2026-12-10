// Snapshots sort by observedAt; the history alerts on the regression, the key-count drop and the
// key change; persistentFailureThreshold sets when failures count as persistent; maxSnapshots trims
// the history, and with it what the alerts can compare against.
import assert from "node:assert/strict";
import { test } from "node:test";
import { days } from "./days.ts";
import { main as output } from "./history-output.ts";
import { takeSnapshots } from "./history.ts";

test("rotation snapshots and history options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const history = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "Mon, Tue     not_ready, 1 failing, 2 kept",
    "  critical rotation_not_ready",
    "  critical rotation_regressed",
    "  critical active_key_count_dropped",
    "  info     verification_key_changed",
    "Mon to Wed   not_ready, 2 failing, 3 kept",
    "  critical rotation_not_ready",
    "  critical persistent_rotation_failure",
    "threshold 3  not_ready, 2 failing, 3 kept",
    "  critical rotation_not_ready",
    "last 1 kept  not_ready, 1 failing, 1 kept",
    "  critical rotation_not_ready"
  ]);
  assert.equal(history.latest?.observedAt, "2026-09-22T09:00:00.000Z", "sorted by observedAt");
  assert.equal(history.previous?.verifiedKid, "fx-2026");

  const [monday, tuesday] = await takeSnapshots(days());
  assert.equal(monday!.ok, true, "two signatures, two keys: minActiveKeys 2 is met");
  assert.equal(monday!.activeKeyCount, 2);
  assert.deepEqual(tuesday!.issueCodes, ["active_key_count_low"]);
});
