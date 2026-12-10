// The interrupted step replays as failed; the default plan says resume (the process may be alive);
// with staleAfterMs 0 an interrupted activity needs review; the re-drive takes the dead driver's claim
// over, replays the charge and runs the shipment again with the same idempotency key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@omega/core";
import { crash, main } from "./interrupted.ts";

test("recover an epoch interrupted mid-step", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { receipt, plan, knownDead, redriven } = await main();
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.steps[1]!.error, "Step ship started but has no terminal journal record (interrupted).");
  assert.equal(plan.decision, "resume");
  assert.equal(knownDead.decision, "needs_review");
  assert.deepEqual(knownDead.unsafeStartedStepIds, ["ship"]);
  assert.equal(redriven.status, "succeeded");
  assert.equal((redriven.steps[1]!.result as { requestKey: string }).requestKey, redriven.steps[1]!.idempotencyKey);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "journal: charge succeeded, ship failed",
    "plan: resume (ready), next ship",
    "plan, process known dead: needs_review (blocked)",
    "re-drive: charge replayed, ship ran"
  ]);
});

test("a re-drive that does not take the claim over is refused while the dead driver's claim holds", async () => {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  await crash(journal);
  let shipped = 0;
  const ship = { stepId: "ship", stepKind: "activity" as const, handler: () => ({ result: { shipped: (shipped += 1) } }) };
  const charge = { stepId: "charge", stepKind: "activity" as const, handler: () => ({ result: { chargeId: "CH-9" } }) };
  const redriven = await runOmegaDurableTaskEpoch({ taskId: "order-A-1042", epochId: "e1", journal, steps: [charge, ship] });
  assert.equal(redriven.status, "failed");
  assert.match(redriven.steps[1]!.error!, /claimed by another driver/);
  assert.equal(shipped, 0);
});
