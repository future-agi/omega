/**
 * A consolidation rollback treats a parked id as changed after the batch (fi-security ruling, parked restore, item (a)).
 *
 * A batch replays a held record the write gate refuses and then prunes it, so the batch's final state of it is "absent".
 * Another writer adds the id again after the batch, and the tombstone layer parks it. The id is then not live, so a check
 * that reads only live records sees "absent", which equals the batch's final state. The rollback's stale check reads the
 * parked layer inside the restore lock too: a parked id counts as changed after the batch, so the rollback refuses with
 * `changed_after_batch`, nothing is written, and the record stays parked only. Synthetic fixtures; canary ERASURE_CANARY.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  applyFileMemoryConsolidationBatch,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  rollbackFileMemoryConsolidationBatch
} from "./stores/memory.js";
import type { MemoryConsolidationPlan, MemoryRecord } from "./stores/memory.js";

// A secret-like value the default write gate refuses; split so that no scanner reads it as a real key.
const ERASURE_CANARY = "Ana deploys with " + "AKIA" + "ABCDEFGHIJKLMNOP";
const FIXED_TIME = "2030-01-01T00:00:00.000Z";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "working" as const, tags: ["ops"], importance: 0.4 };
const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function filePath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-parked-rollback-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
async function bytes(file: string): Promise<string | undefined> {
  try { return await readFile(file, "utf8"); } catch { return undefined; }
}

/** One batch through `store`: replay each record in `replay`, then prune each record in `prune`. */
async function replayThenPrune(store: FileMemoryStore, replay: readonly MemoryRecord[], prune: readonly MemoryRecord[]) {
  const action = (id: string, kind: string, mutation: object) => ({
    id, kind, phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation: mutation
  });
  const actions = [
    ...replay.map((record, index) => action(`act_replay_${index}`, "replay_episode", { kind: "replay_record", recordId: record.id, outputArtifactKinds: ["summary"] })),
    ...prune.map((record, index) => action(`act_prune_${index}`, "prune_memory", { kind: "prune_record", recordId: record.id, reason: "expired", preserveTombstone: false }))
  ];
  const plan = {
    id: "plan_cy", fingerprint: "fp_cy", generatedAt: FIXED_TIME, sourceBundleId: "bundle_cy", sourceSnapshotId: "snapshot_cy", status: "ready",
    summary: {}, gates: [], rollback: {}, actions
  } as unknown as MemoryConsolidationPlan;
  return await applyFileMemoryConsolidationBatch(store, plan, [
    ...replay.map((record, index) => ({ actionId: `act_replay_${index}`, kind: "replay_record" as const, recordId: record.id, transform: (current: MemoryRecord) => ({ ...current, tags: [...current.tags, "replayed"] }) })),
    ...prune.map((record, index) => ({ actionId: `act_prune_${index}`, kind: "prune_record" as const, recordId: record.id }))
  ]);
}

/** Held records written before the gate covered them, a gated store object, and a batch that replays and prunes Ana's. */
async function prunedAndParked() {
  const file = await filePath();
  const open = new FileMemoryStore(file, { embedder: null, writeGate: false });
  const ana = await open.put({ ...base, agentId: "ana", content: `Ana: ${ERASURE_CANARY}` });
  const bo = await open.put({ ...base, agentId: "bo", content: `Bo: ${ERASURE_CANARY}` });
  const gated = new FileMemoryStore(file, { embedder: null });
  const result = await replayThenPrune(gated, [ana, bo], [ana]);
  expect(result.prunedRecordIds).toEqual([ana.id]);
  // Another writer adds Ana's id again after the batch, through a restore of the live records plus that record.
  const readded = result.priorBundle.records.find((record) => record.id === ana.id)!;
  const records = [...(await open.list(undefined)), { ...readded, importance: 0.9 }];
  const snapshot = createMemoryVersionSnapshot({ records, blocks: [], operations: [], label: "readded" });
  await open.restoreSnapshot(createMemorySnapshotBundle({ snapshot, records, blocks: [], links: [], operations: [] }));
  // The tombstone layer parks it: not live, so a live-only read sees it absent, as the batch left it.
  expect(await gated.tombstone(ana.id, { reason: "decay-eviction" })).toBeDefined();
  return { file, open, gated, ana, bo, result };
}

describe("a consolidation rollback treats a parked id as changed after the batch", () => {
  it("PR-a1: a replayed then pruned id another writer added again and the layer parked refuses the in-process rollback as changed_after_batch", async () => {
    const { file, gated, ana, result } = await prunedAndParked();
    const document = await bytes(file), sidecar = await bytes(`${file}.tombstones.json`);
    await expect(rollbackFileMemoryConsolidationBatch(gated, result)).rejects.toMatchObject({
      code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "changed_after_batch", recordIds: [ana.id]
    });
    expect(await bytes(file), "nothing was written to the document").toBe(document);
    expect(await bytes(`${file}.tombstones.json`), "nothing was written to the sidecar").toBe(sidecar);
    const fresh = new FileMemoryStore(file, { embedder: null, writeGate: false });
    expect((await fresh.list(undefined)).map((record) => record.id), "the id is not live").not.toContain(ana.id);
    expect((await fresh.listTombstones()).map((entry) => entry.id), "the id stays parked").toEqual([ana.id]);
  });

  it("PR-a2: the refusal names only the parked id; another touched record unchanged after the batch is not named", async () => {
    const { gated, ana, bo, result } = await prunedAndParked();
    const refusal = await rollbackFileMemoryConsolidationBatch(gated, result).then(() => undefined, (error: unknown) => error);
    expect(refusal).toMatchObject({ reason: "changed_after_batch" });
    expect((refusal as { recordIds: readonly string[] }).recordIds).toEqual([ana.id]);
    expect((refusal as { recordIds: readonly string[] }).recordIds).not.toContain(bo.id);
  });

  it("PR-a3: after the explicit unpark and a delete of the later copy, the rollback restores the before-image once", async () => {
    const { file, open, gated, ana, result } = await prunedAndParked();
    // The parked copy is the later writer's; unparking it (through the object that wrote it) makes the id live again, so the
    // rollback still refuses as changed.
    expect(await open.restore(ana.id)).toBeDefined();
    await expect(rollbackFileMemoryConsolidationBatch(gated, result)).rejects.toMatchObject({ reason: "changed_after_batch", recordIds: [ana.id] });
    // A plain delete of the later copy leaves the id absent, as the batch left it, and not parked: the rollback restores it.
    expect(await gated.delete(ana.id)).toBe(true);
    await rollbackFileMemoryConsolidationBatch(gated, result);
    const fresh = new FileMemoryStore(file, { embedder: null, writeGate: false });
    expect((await fresh.list(undefined)).filter((record) => record.id === ana.id)).toHaveLength(1);
    expect(await fresh.listTombstones()).toEqual([]);
  });
});
