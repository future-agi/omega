// omega capability-packs: the plan stays blocked until every gate has evidence; install records and
// applies the pack; verify catches an edited file; rollback refuses a dirty root unless forced; the
// journal records every step.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { SKILLS } from "./install-a-pack.ts";
import { main } from "./install-a-pack-output.ts";

test("inspect, plan, install, verify, tamper, roll back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { planned, installed, dirty, forced, journal } = await main();
  const open = planned.json.plan.gates.filter((gate: { passed: boolean }) => !gate.passed).map((gate: { name: string }) => gate.name);
  assert.deepEqual(open, [
    "provenance_verified_or_trusted_local", "permission_diff_reviewed", "memory_seed_diff_reviewed",
    "doctor_passed", "eval_passed", "rollback_ref_recorded"
  ]);
  assert.equal(installed.json.record.plan.status, "ready");
  assert.equal(dirty.json.verification.ok, false);
  assert.equal(forced.json.record.status, "rolled_back");
  assert.equal(journal.json.verification.attested, true);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "inspect: local.support-pack, 2 skills, risk low",
    "  tool mapping to review: lookup_order -> external.lookup-order",
    "plan: blocked; 6 gates open",
    "install: exit 0, installed",
    "  applied files: 6",
    "skill list: local.escalations, local.refunds",
    "verify: exit 0",
    "verify after an edit: exit 1, hash_mismatch, root_digest_mismatch",
    "rollback --apply: exit 1, refused",
    "rollback --apply --force: exit 0, rolled_back",
    "journal: exit 0, attested true",
    "  install_recorded, apply_completed, verify_completed, verify_completed, rollback_refused, rollback_completed"
  ]);
  for (const file of SKILLS) assert.match(await readFile(file, "utf8"), /^---\nname: /);
});
