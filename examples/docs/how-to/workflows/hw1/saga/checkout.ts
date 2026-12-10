// How-to: make a checkout's side effects idempotent. Each side effect is a journaled step with its
// own idempotency key: once a step succeeded, running the checkout again replays its result instead
// of charging again. After a crash, the journal says what is known; when a step fails for good, the
// steps that succeeded are undone, newest first.
import {
  FileOmegaDurableTaskJournalStore,
  compensateOmegaDurableTaskEpoch,
  planOmegaDurableTaskRecovery,
  replayOmegaDurableTaskEpoch,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskJournalStore,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";
import { bank, carrier, warehouse } from "./services.ts";

export type Order = { id: string; sku: string; amountUsd: number; address: string };

// Step 1: the checkout as steps. Each side effect is an activity that passes its key on.
export function checkoutSteps(order: Order): OmegaDurableTaskStepDefinition[] {
  const { id: orderId, sku, amountUsd, address } = order;
  return [
    {
      stepId: "reserve",
      stepKind: "activity", // (1)
      handler: ({ idempotencyKey }) => {
        const { reservationId } = warehouse.reserve({ orderId, sku, idempotencyKey });
        const rollbackRefs = { rollbackBundleId: `release:${reservationId}` }; // (2)
        return { result: { reservationId }, rollbackRefs };
      }
    },
    {
      stepId: "charge",
      stepKind: "activity",
      handler: ({ idempotencyKey }) => {
        const { chargeId } = bank.charge({ orderId, amountUsd, idempotencyKey });
        return { result: { chargeId }, rollbackRefs: { rollbackBundleId: `refund:${chargeId}` } };
      }
    },
    {
      stepId: "ship",
      stepKind: "activity",
      handler: async ({ idempotencyKey }) => ({
        result: await carrier.ship({ orderId, address, idempotencyKey }) // (3)
      })
    },
    {
      stepId: "receipt",
      stepKind: "compute", // (4)
      handler: ({ priorResults }) => {
        const { chargeId } = priorResults.charge as { chargeId: string };
        const { trackingId } = priorResults.ship as { trackingId: string };
        return { result: `Order ${orderId}: charged ${chargeId}, tracking ${trackingId}.` };
      }
    }
  ];
}

// Step 2: run the steps as one epoch, journaled in a file.
export const STEP_IDS = ["reserve", "charge", "ship", "receipt"];
export const taskOf = (order: Order) =>
  ({ taskId: `checkout-${order.id}`, epochId: "attempt-1" }); // (1)
export const openJournal = (file = ".omega/checkout.journal.json") =>
  new FileOmegaDurableTaskJournalStore(file); // (2)

export function checkout(order: Order, journal: OmegaDurableTaskJournalStore, takeOverStepIds: readonly string[] = []) {
  const steps = checkoutSteps(order);
  return runOmegaDurableTaskEpoch({ ...taskOf(order), steps, journal, takeOverStepIds }); // (3)
}

// Step 3: after a crash, read what the journal knows, then decide.
export async function recover(order: Order, journal: OmegaDurableTaskJournalStore) {
  const task = { ...taskOf(order), journal, expectedStepIds: STEP_IDS };
  const before = await replayOmegaDurableTaskEpoch(task); // (1)
  const plan = await planOmegaDurableTaskRecovery({ ...task, staleAfterMs: 0 }); // (2)
  if (plan.decision === "needs_compensation") {
    return { before, plan, undone: await undo(order, journal) };
  }
  if (plan.decision === "terminal") return { before, plan };
  return { before, plan, receipt: await checkout(order, journal, plan.unsafeStartedStepIds) }; // (3)
}

// Step 4: when a step fails for good, undo the steps that succeeded, newest first.
export function undo(order: Order, journal: OmegaDurableTaskJournalStore) {
  return compensateOmegaDurableTaskEpoch({
    ...taskOf(order),
    journal,
    compensate: ({ rollbackRefs }) => { // (1)
      const [action, ref] = rollbackRefs.rollbackBundleId!.split(":") as [string, string];
      if (action === "refund") bank.refund(ref);
      else warehouse.release(ref);
      return { undone: rollbackRefs.rollbackBundleId! };
    }
  });
}

export async function main(journalFile = ".omega/checkout.journal.json") {
  const order = { id: "1042", sku: "espresso-machine", amountUsd: 249, address: "12 Harbour Road" };
  const receipt = await checkout(order, openJournal(journalFile));
  console.log(`${receipt.status}: ${JSON.stringify(receipt.steps.at(-1)?.result)}`);
  return receipt;
}

if (process.argv[1] === import.meta.filename) await main();
