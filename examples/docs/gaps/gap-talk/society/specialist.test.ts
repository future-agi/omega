// Specialist admission and retirement: executed checks decide, a spec without checks is refused with a
// ledgered decision, a spec missing its duty is refused without one, and retirement is append-only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySpecialistRegistry, admitSpecialist, createPromotionLedger } from "@omega/core";
import { main } from "./specialist.ts";

test("admit on executed proof, refuse without it, retire once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { admitted, unproven, retired, registry } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund-triage: admitted: 2/2 duty checks passed — receipt-backed promote recorded, specialist persisted as reusable",
    "refund-guesser: refused: omega-promotion-policy/v0 subject=agent:refund-guesser decision=reject codes=[failed_receipt]",
    "retire: retired: refund queue merged into billing (by ops); retire again: refused: specialist 'refund-triage' is already retired",
    "ledger: promote refund-triage, reject refund-guesser, reject refund-triage (rollback)"
  ]);
  assert.equal(admitted.receipt?.verifier.id, "omega-specialist-duty-eval", "the verifier is not the spawner");
  assert.equal(unproven.checkResults?.[0]?.id, "no-duty-proof");
  const entry = registry.get("refund-triage");
  assert.equal(entry?.record.duty, "route refund tickets to the right queue", "the admitted record is unchanged");
  assert.equal(entry?.retirement?.supersedingDecisionId, retired.decision?.id);
});

test("a failing check is refused, and a record missing its duty is refused before any decision", async () => {
  const ledger = createPromotionLedger(() => "2026-09-27T12:00:00.000Z");
  const deps = {
    ledger, registry: new InMemorySpecialistRegistry(),
    execute: async () => ({ exitCode: 1, stdout: "", stderr: "no", timedOut: false })
  };
  const base = {
    id: "s", role: "r", duty: "d", spawnedByAgentId: "lead", memoryView: "m", toolGrants: [],
    proofChecks: [{ id: "c", command: "false" }]
  };
  assert.equal((await admitSpecialist(base, deps)).admitted, false);
  const missing = await admitSpecialist({ ...base, duty: " " }, deps);
  assert.match(missing.reason, /missing id \/ role \/ duty \(fail-closed, not decided\)/);
  assert.equal(ledger.size(), 1, "only the failing check was decided and recorded");
});
