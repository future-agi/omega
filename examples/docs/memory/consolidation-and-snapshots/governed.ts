// Governed consolidation of a record store: plan from a snapshot, record a reviewed receipt,
// rehearse, apply, then roll back from the receipt's rollback bundle. Each step is checked.
import {
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  InMemoryMemoryStore,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme" } as const;
  const contents = ["Refunds need a receipt.", "Refunds need a receipt.", "Ship on Fridays."];
  for (const content of contents) {
    await store.put({ ...scope, kind: "semantic", content, tags: [], importance: 0.6 });
  }
  const count = async () => (await store.list()).length;

  const bundle = await store.exportSnapshot({ label: "nightly" });
  const plan = createMemoryConsolidationPlanFromBundle(bundle); // (1)
  console.log(`plan: ${plan.status}, actions ${plan.actions.map((a) => a.kind).join(", ")}`);

  const receipt = createMemoryConsolidationReceipt(plan, {
    reviewStatus: "approved", // (2)
    reviewEvidenceRefs: ["review:ops-4411"],
    evalEvidenceRefs: ["eval:recall-2026-09-25"]
  });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    rehearsalEvidenceRefs: ["dry-run:2026-09-25"],
    rehearsedActionIds: receipt.actions.map((action) => action.id) // (3)
  });
  console.log(`receipt: ${receipt.status}, rehearsal: ${rehearsal.status}`);

  const input = { memory: store, sourceBundle: bundle, receipt, rehearsal };
  const dry = await applyMemoryConsolidationReceipt(input); // (4)
  const pruned = dry.prunedRecordIds.length;
  console.log(`dry run: ${dry.status}, pruned ${pruned}, records ${await count()}`);
  const applied = await applyMemoryConsolidationReceipt({
    ...input,
    mode: "apply",
    includeCandidateBundle: true // (5)
  });
  console.log(`apply: ${applied.status}, records ${await count()}`);

  const undo = rehearseMemoryConsolidationUndo(receipt, {
    applyResult: applied,
    rehearsalEvidenceRefs: ["undo-drill:2026-09-25"]
  });
  const rollback = await applyMemoryConsolidationRollback({
    memory: store,
    rollbackBundle: bundle, // (6)
    receipt,
    undoRehearsal: undo,
    applyResult: applied,
    mode: "apply",
    approvalEvidenceRefs: ["approval:cto-2026-09-25"]
  });
  console.log(`rollback: ${rollback.status}, records ${await count()}`);
  return { plan, receipt, rehearsal, dry, applied, undo, rollback };
}

if (process.argv[1] === import.meta.filename) await main();
