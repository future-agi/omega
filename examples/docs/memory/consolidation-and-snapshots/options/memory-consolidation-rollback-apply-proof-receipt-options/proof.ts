// MemoryConsolidationRollbackApplyProofReceiptOptions: turn a rollback result into a proof receipt
// with evidence references by category, a timestamp and extra metadata.
import {
  applyMemoryConsolidationRollback,
  createMemoryConsolidationReceipt,
  createMemoryConsolidationRollbackApplyProofReceipt
} from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main(): Promise<unknown> {
  const { store, bundle, plan } = await duplicateStore();
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });
  const result = await applyMemoryConsolidationRollback({
    memory: store,
    rollbackBundle: bundle,
    receipt,
    requireUndoRehearsal: false,
    requireAppliedResult: false,
    allowCurrentStateDrift: true,
    mode: "apply",
    approvalEvidenceRefs: ["approval:cto-2026-09-25"]
  });
  const proof = createMemoryConsolidationRollbackApplyProofReceipt(result, {
    generatedAt: "2026-09-25T03:00:00.000Z", // (1)
    evidenceRefs: { incident: ["INC-40218"] }, // (2)
    metadata: { team: "sre" }
  });
  return {
    rollback: result.status,
    proof: proof.status,
    generatedAt: proof.generatedAt,
    incident: proof.evidenceRefs?.incident,
    approval: proof.evidenceRefs?.approval
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
