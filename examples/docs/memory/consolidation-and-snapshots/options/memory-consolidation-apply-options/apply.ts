// MemoryConsolidationApplyOptions: `mode` decides whether anything is written, a rehearsal is
// required unless you say otherwise, and a store that changed since the snapshot blocks the apply.
import {
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply
} from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { store, bundle, plan } = await duplicateStore();
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    requireEvalEvidence: false,
    rehearsalEvidenceRefs: ["dry-run:2026-09-25"],
    rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  const base = { memory: store, sourceBundle: bundle, receipt };
  const records = async () => (await store.list()).length;

  const noRehearsal = await applyMemoryConsolidationReceipt(base); // (1)
  const unchecked = await applyMemoryConsolidationReceipt({ ...base, requireRehearsal: false });
  const fresh = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  await store.put({ ...fresh, content: "Invoices go out Monday.", tags: [], importance: 0.5 });
  const drifted = await applyMemoryConsolidationReceipt({ ...base, rehearsal }); // (2)
  const tolerant = await applyMemoryConsolidationReceipt({
    ...base,
    rehearsal,
    allowSourceSnapshotDrift: true, // (3)
    mode: "apply" // (4)
  });
  return {
    noRehearsal: noRehearsal.status,
    uncheckedDryRun: unchecked.status,
    drifted: drifted.status,
    tolerant: `${tolerant.status}, records ${await records()}` // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
