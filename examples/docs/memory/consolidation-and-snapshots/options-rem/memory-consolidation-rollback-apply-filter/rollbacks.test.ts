import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  FileMemoryConsolidationRollbackApplyStore,
  InMemoryMemoryConsolidationRollbackApplyStore,
  InMemoryMemoryStore,
  rehearseMemoryConsolidationUndo
} from "@omega/memory";
import { main } from "./rollbacks.ts";

test("mode, status, approver, receipt, release, actor and limit each narrow the results", async () => {
  assert.deepEqual(await main(), {
    applies: ["05:00 apply blocked", "06:00 apply applied"],
    approvedByCto: ["06:00 apply applied"],
    forRelease: 3,
    lastBlocked: "2026-09-25T05:00:00.000Z",
    newest: ["06:00 apply applied"]
  });
});

test("undoRehearsalId, applyResultId and reviewerId match only results that carry them", async () => {
  const memory = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", kind: "semantic", importance: 0.6 } as const;
  for (const content of ["Refunds need a receipt.", "Refunds need a receipt."]) {
    await memory.put({ tags: [], ...scope, content });
  }
  const bundle = await memory.exportSnapshot();
  const receipt = createMemoryConsolidationReceipt(createMemoryConsolidationPlanFromBundle(bundle), {
    reviewStatus: "approved"
  });
  const applyResult = await applyMemoryConsolidationReceipt({
    memory, sourceBundle: bundle, receipt, requireRehearsal: false, mode: "apply", includeCandidateBundle: true
  });
  const undoRehearsal = rehearseMemoryConsolidationUndo(receipt, { applyResult, rehearsalEvidenceRefs: ["drill-1"] });
  const full = await applyMemoryConsolidationRollback({
    memory, rollbackBundle: bundle, receipt, undoRehearsal, applyResult,
    reviewerId: "sre-lead", now: "2026-09-25T07:00:00.000Z"
  });
  const bare = await applyMemoryConsolidationRollback({
    memory, rollbackBundle: bundle, receipt, requireUndoRehearsal: false, requireAppliedResult: false,
    now: "2026-09-25T08:00:00.000Z"
  });
  const file = new FileMemoryConsolidationRollbackApplyStore(join(mkdtempSync(join(tmpdir(), "omega-rb-")), "rb.json"));
  for (const store of [file, new InMemoryMemoryConsolidationRollbackApplyStore()]) {
    await store.save(bare);
    await store.save(full);
    const ids = async (filter: Parameters<typeof store.list>[0]) => (await store.list(filter)).map((r) => r.id);
    assert.deepEqual(await ids({}), [full.id, bare.id], "oldest first, whatever the save order");
    assert.deepEqual(await ids({ undoRehearsalId: undoRehearsal.id }), [full.id]);
    assert.deepEqual(await ids({ applyResultId: applyResult.id }), [full.id]);
    assert.deepEqual(await ids({ reviewerId: "sre-lead" }), [full.id]);
    assert.deepEqual(await ids({ mode: "dry_run", limit: 0 }), [full.id, bare.id]);
    assert.equal((await store.latest({ receiptId: receipt.id }))?.id, bare.id);
  }
});
