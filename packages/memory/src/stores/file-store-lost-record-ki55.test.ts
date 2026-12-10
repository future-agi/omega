import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileMemoryConsolidationReceiptStore,
  FileMemoryConsolidationRollbackApplyStore,
  FileMemoryStore,
  createMemoryConsolidationPlanFromBundle,
  createMemoryConsolidationReceipt,
  diffMemorySnapshotBundles,
  type MemoryConsolidationRollbackApplyResult
} from "../index.js";

/** Known issue 55: a save on a file-backed memory store that overlaps another call's first load must keep its record. */
const NOW = "2030-01-01T00:00:00.000Z";
let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-ki55-mem-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function receiptFor(content: string) {
  const store = new FileMemoryStore(path.join(dir, `${content}.json`), { embedder: null });
  await store.put({ scope: "workspace", kind: "semantic", workspaceId: "w1", content, tags: [], importance: 0.5 });
  const plan = createMemoryConsolidationPlanFromBundle(await store.exportSnapshot({ includeOperations: true }), { now: NOW });
  return createMemoryConsolidationReceipt(plan, { actorId: "a1", reviewerId: "op", now: NOW });
}

describe("FileMemoryConsolidationReceiptStore", () => {
  it("keeps a receipt saved while reads make their first load of an existing file", async () => {
    const file = path.join(dir, "receipts.json");
    const first = await receiptFor("first fact");
    const second = await receiptFor("second fact");
    expect(second.id).not.toBe(first.id);
    await new FileMemoryConsolidationReceiptStore(file).save(first);
    const store = new FileMemoryConsolidationReceiptStore(file);
    const saving = store.save(second);
    // Many reads, so one of them finishes its first load after the save's own load, whatever order the file reads finish in.
    const reading = Array.from({ length: 24 }, (_, index) => [() => store.list(), () => store.get(first.id), () => store.latest()][index % 3]!());
    await Promise.all([saving, ...reading]);
    expect((await new FileMemoryConsolidationReceiptStore(file).list()).map((receipt) => receipt.id).sort()).toEqual([first.id, second.id].sort());
  });
});

async function rollbackResultFor(id: string): Promise<MemoryConsolidationRollbackApplyResult> {
  const store = new FileMemoryStore(path.join(dir, `${id}-store.json`), { embedder: null });
  await store.put({ scope: "workspace", kind: "semantic", workspaceId: "w1", content: id, tags: [], importance: 0.5 });
  const bundle = await store.exportSnapshot({ includeOperations: true });
  return {
    protocol: "omega-memory-consolidation-rollback-apply/v0",
    id,
    fingerprint: `fingerprint-${id}`,
    generatedAt: NOW,
    mode: "dry_run",
    status: "ready",
    applied: false,
    receiptId: `receipt-${id}`,
    cycleId: `cycle-${id}`,
    planId: `plan-${id}`,
    sourceBundleId: bundle.id,
    sourceSnapshotId: bundle.snapshot.id,
    currentBundleId: bundle.id,
    currentSnapshotId: bundle.snapshot.id,
    rollbackBundleId: bundle.id,
    rollbackSnapshotId: bundle.snapshot.id,
    approvalEvidenceRefs: [],
    releaseEvidenceRefs: [],
    rollbackEvidenceRefs: [],
    checks: [],
    actions: [],
    diff: diffMemorySnapshotBundles(bundle, bundle),
    restoredRecordIds: [],
    revertedRecordIds: [],
    removedRecordIds: [],
    summary: {}
  };
}

describe("FileMemoryConsolidationRollbackApplyStore", () => {
  it("keeps a rollback result saved while reads make their first load of an existing file", async () => {
    const file = path.join(dir, "rollbacks.json");
    const first = await rollbackResultFor("rollback-first");
    const second = await rollbackResultFor("rollback-second");
    await new FileMemoryConsolidationRollbackApplyStore(file).save(first);
    expect((await new FileMemoryConsolidationRollbackApplyStore(file).list()).map((result) => result.id)).toEqual([first.id]);
    const store = new FileMemoryConsolidationRollbackApplyStore(file);
    const saving = store.save(second);
    const reading = Array.from({ length: 24 }, (_, index) => [() => store.list(), () => store.get(first.id), () => store.latest()][index % 3]!());
    await Promise.all([saving, ...reading]);
    expect((await new FileMemoryConsolidationRollbackApplyStore(file).list()).map((result) => result.id).sort()).toEqual([first.id, second.id].sort());
  });
});
