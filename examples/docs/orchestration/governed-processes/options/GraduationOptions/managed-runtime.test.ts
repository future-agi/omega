// sandboxKind follows the harness unless set; approvalPolicy defaults to require_approval, keeps
// unattended only with require_approval, and a schedule that is not cron is refused.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./managed-runtime.ts";

test("sandbox kind, approval policy and schedule on the managed spec", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.defaults, ["local", undefined, '{"riskyActions":"require_approval","approvers":[]}']);
  assert.deepEqual(result.tuned, [
    "container",
    "30 6 * * 1-5",
    '{"riskyActions":"require_approval","approvers":["user:dana"],"unattended":true}'
  ]);
  assert.equal(result.denying, '{"riskyActions":"deny","approvers":[]}');
  assert.equal(result.badSchedule, "invalid_schedule");
});
