// MemoryConsolidationRollbackApplyFilter: which saved rollback results `list(filter)` and
// `latest(filter)` return. A result must match every field you set; results are oldest first.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  FileMemoryConsolidationRollbackApplyStore,
  InMemoryMemoryStore,
  type MemoryConsolidationRollbackApplyResult
} from "@omega/memory";

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-rollbacks-"))) {
  const memory = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", kind: "semantic" } as const;
  for (const content of ["Refunds need a receipt.", "Refunds need a receipt."]) {
    await memory.put({ tags: [], ...scope, content, importance: 0.6 });
  }
  const bundle = await memory.exportSnapshot();
  const plan = createMemoryConsolidationPlanFromBundle(bundle);
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });

  const results = new FileMemoryConsolidationRollbackApplyStore(join(dir, "rollbacks.json"));
  const base = {
    memory, rollbackBundle: bundle, receipt, releaseId: "2026.09.3", actorId: "sre-bot",
    requireUndoRehearsal: false, requireAppliedResult: false, allowCurrentStateDrift: true
  };
  const rollback = async (now: string, extra = {}) =>
    results.save(await applyMemoryConsolidationRollback({ ...base, now, ...extra }));
  await rollback("2026-09-25T04:00:00.000Z"); // a dry run: ready
  await rollback("2026-09-25T05:00:00.000Z", { mode: "apply" }); // blocked: no approval evidence
  await rollback("2026-09-25T06:00:00.000Z", {
    mode: "apply",
    approvedBy: "cto",
    approvalEvidenceRefs: ["approval:cto-0925"]
  });

  const release = { receiptId: receipt.id, releaseId: "2026.09.3" }; // (1)
  const hours = (list: MemoryConsolidationRollbackApplyResult[]) =>
    list.map((result) => `${result.generatedAt.slice(11, 16)} ${result.mode} ${result.status}`);
  return {
    applies: hours(await results.list({ mode: "apply" })), // (2)
    approvedByCto: hours(await results.list({ approvedBy: "cto" })),
    forRelease: (await results.list(release)).length,
    lastBlocked: (await results.latest({ status: "blocked" }))?.generatedAt, // (3)
    newest: hours(await results.list({ actorId: "sre-bot", limit: 1 })) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
