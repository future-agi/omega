// A journaled epoch: each step is journaled under an idempotency key. Running the same epoch
// again replays the activity steps that succeeded (their handlers are not called) and re-runs
// compute steps.
import {
  InMemoryOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

export async function main() {
  const effects: string[] = [];
  const steps: OmegaDurableTaskStepDefinition[] = [
    {
      stepId: "reserve",
      stepKind: "activity", // (1)
      input: { sku: "MUG-01", quantity: 2 },
      handler: () => {
        effects.push("reserved 2 x MUG-01");
        return {
          result: { reservationId: "R-7" },
          rollbackRefs: { rollbackBundleId: "release:R-7" }
        };
      }
    },
    {
      stepId: "charge",
      stepKind: "activity",
      input: { amountUsd: 42 },
      handler: ({ idempotencyKey }) => {
        effects.push(`charged 42 USD, key ${idempotencyKey.slice(0, 9)}…`); // (2)
        return {
          result: { chargeId: "CH-9" },
          rollbackRefs: { rollbackBundleId: "refund:CH-9" }
        };
      }
    },
    {
      stepId: "receipt",
      stepKind: "compute", // (3)
      handler: ({ priorResults }) => {
        const { reservationId } = priorResults.reserve as { reservationId: string };
        const { chargeId } = priorResults.charge as { chargeId: string };
        return { result: `Order A-1042: ${reservationId}, ${chargeId}` };
      }
    }
  ];

  const journal = new InMemoryOmegaDurableTaskJournalStore(); // (4)
  const task = { taskId: "checkout-A-1042", epochId: "attempt-1", steps, journal };
  const first = await runOmegaDurableTaskEpoch(task);
  const again = await runOmegaDurableTaskEpoch(task);

  for (const receipt of [first, again]) {
    const steps = receipt.steps.map((s) => `${s.stepId} ${s.replayed ? "replayed" : "ran"}`);
    console.log(`${steps.join(", ")} -> ${receipt.status}`);
  }
  console.log(effects.join("\n"));
  return { first, again, effects };
}

if (process.argv[1] === import.meta.filename) await main();
