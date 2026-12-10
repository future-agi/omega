// MemoryConsolidationCycleOptions: when a cycle is due, whether it stops at the plan or writes a
// receipt, and the options it passes to the snapshot, the plan and the receipt.
import { runMemoryConsolidationCycle } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { store: memory } = await duplicateStore();
  const now = "2026-09-25T02:00:00.000Z";
  const base = { memory, scheduleId: "nightly", now };

  const recent = await runMemoryConsolidationCycle({
    ...base,
    lastRunAt: "2026-09-24T20:00:00.000Z", // (1)
    intervalMs: 12 * 3_600_000
  });
  const planOnly = await runMemoryConsolidationCycle({
    ...base,
    createReceipt: false, // (2)
    includeBundle: false
  });
  const reviewed = await runMemoryConsolidationCycle({
    ...base,
    actorId: "rest-cycle",
    snapshot: { label: "nightly-2026-09-25" }, // (3)
    plan: { pruneDuplicateContent: false },
    receipt: { reviewStatus: "approved", evalEvidenceRefs: ["eval:recall-2026-09-25"] } // (4)
  });
  return {
    recent: `${recent.dueState.reason}: ${recent.status}, next ${recent.dueState.nextRunAt}`,
    planOnly: `${planOnly.status}, bundle included: ${planOnly.bundle !== undefined}`,
    reviewed: `${reviewed.status}, label ${reviewed.bundle?.snapshot.label}`,
    actions: reviewed.plan?.actions.map((action) => action.kind)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
