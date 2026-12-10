// MemoryConsolidationRollbackApplyOptions: a rollback needs an undo rehearsal, the apply result
// and, to write, approval evidence. Memory written since the consolidation blocks it unless you
// allow the drift, which overwrites that memory.
import {
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationUndo
} from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { store, bundle, plan } = await duplicateStore();
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });
  const applyResult = await applyMemoryConsolidationReceipt({
    memory: store, sourceBundle: bundle, receipt, requireRehearsal: false,
    mode: "apply", includeCandidateBundle: true
  });
  const undoRehearsal = rehearseMemoryConsolidationUndo(receipt, {
    applyResult,
    rehearsalEvidenceRefs: ["undo-drill:2026-09-25"]
  });
  const base = { memory: store, rollbackBundle: bundle, receipt, undoRehearsal, applyResult };

  const dryRun = await applyMemoryConsolidationRollback(base); // (1)
  const noApproval = await applyMemoryConsolidationRollback({ ...base, mode: "apply" }); // (2)
  const fresh = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  await store.put({ ...fresh, content: "Invoices go out Monday.", tags: [], importance: 0.5 });
  const approved = { ...base, mode: "apply" as const, approvalEvidenceRefs: ["approval:cto"] };
  const drifted = await applyMemoryConsolidationRollback(approved); // (3)
  const forced = await applyMemoryConsolidationRollback({
    ...approved,
    allowCurrentStateDrift: true
  });
  return {
    dryRun: dryRun.status,
    noApproval: noApproval.status,
    drifted: drifted.status,
    forced: `${forced.status}, records ${(await store.list()).length}` // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
