// `omega memory rest-cycle --apply` runs a batch through fileMemoryStoreConsolidationPort. The batch transforms (archive,
// promote, replay) change a held record's kind, tags, metadata and updatedAt without screening its content, so a held
// record the write gate refuses today (written under writeGate: false) can be archived. Its rollback restores the
// record's before-image as the batch's own receipt recorded it, bound by digests the store object that applied the batch
// kept at apply time. Anything else in the restore is screened as before, and a plain restoreSnapshot of the same bundle gets
// no exemption.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  applyConsolidation,
  applyFileMemoryConsolidationBatch,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  rollbackConsolidation,
  rollbackFileMemoryConsolidationBatch,
  type ConsolidationApplyReceipt,
  type MemoryConsolidationAction,
  type MemoryConsolidationActionKind,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation,
  type MemoryRecord
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";

const NOW = "2030-01-01T00:00:00.000Z";
// A secret-like value the default write gate refuses; split so that no scanner reads it as a real key.
const ERASURE_CANARY = "deploy with " + "AKIA" + "ABCDEFGHIJKLMNOP";

let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-rollback-before-image-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function held(agentId: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content: `${agentId}: ${ERASURE_CANARY}`, scope: "workspace", workspaceId: "ana", agentId, kind: "working", importance: 0.4, tags: ["ops"] };
}
function action(id: string, kind: MemoryConsolidationActionKind, mutation: MemoryConsolidationProposedMutation): MemoryConsolidationAction {
  return {
    id, kind, phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
    proposedMutation: mutation
  };
}
const TRANSFORMS = {
  archive: (recordId: string) => action("act_archive", "archive_working_memory",
    { kind: "archive_record", recordId, fromKind: "working", targetKind: "episodic", preserveProvenance: true }),
  promote: (recordId: string) => action("act_promote", "promote_procedural_memory",
    { kind: "promote_record_kind", recordId, fromKind: "working", toKind: "procedural", preserveProvenance: true }),
  replay: (recordId: string) => action("act_replay", "replay_episode",
    { kind: "replay_record", recordId, outputArtifactKinds: ["summary"] })
} as const;
const prune = (recordId: string) => action("act_prune", "prune_memory", { kind: "prune_record", recordId, reason: "expired", preserveTombstone: false });
function plan(actions: readonly MemoryConsolidationAction[]): MemoryConsolidationPlan {
  return {
    id: "plan_cy", fingerprint: "plan_fp_cy", generatedAt: NOW, sourceBundleId: "bundle_src_cy", sourceSnapshotId: "snapshot_src_cy",
    status: "ready", summary: { description: "rollback before-image" }, actions, gates: [],
    rollback: { bundleId: "bundle_rollback_cy", snapshotId: "snapshot_rollback_cy" }
  };
}

/** A file store holding Ana's and Bo's records, written before the gate covered them, then opened with the default gate. */
async function heldStore() {
  const open = new FileMemoryStore(storePath, { embedder: null, writeGate: false });
  const ana = await open.put(held("ana"));
  const bo = await open.put(held("bo"));
  const gated = new FileMemoryStore(storePath, { embedder: null });
  return { open, gated, ana, bo, port: fileMemoryStoreConsolidationPort(gated) };
}
async function applied(port: ReturnType<typeof fileMemoryStoreConsolidationPort>, actions: readonly MemoryConsolidationAction[]) {
  const receipt = await applyConsolidation({ plan: plan(actions), store: port, apply: true, now: NOW, idFactory: (prefix) => `${prefix}_cy` });
  expect(receipt.outcome).toBe("applied");
  return receipt;
}
async function onDisk(): Promise<Map<string, string>> {
  const records = await new FileMemoryStore(storePath, { embedder: null, writeGate: false }).list(undefined, { allTenants: true });
  return new Map(records.map((record) => [record.id, JSON.stringify(record)]));
}
/** The receipt with its prior bundle rebuilt (and re-fingerprinted) from `records`. */
function withPriorRecords(receipt: ConsolidationApplyReceipt, records: readonly MemoryRecord[]): ConsolidationApplyReceipt {
  const prior = receipt.rollbackBundle!.priorBundle;
  const snapshot = createMemoryVersionSnapshot({ records, blocks: prior.blocks, operations: prior.operations, label: "resealed" });
  const priorBundle = createMemorySnapshotBundle({ snapshot, records, blocks: prior.blocks, links: prior.links, operations: prior.operations });
  return { ...receipt, rollbackBundle: { ...receipt.rollbackBundle!, priorBundle } };
}

describe("a rest-cycle rollback restores the before-image its own batch recorded", () => {
  for (const [name, transform] of Object.entries(TRANSFORMS)) {
    it(`R1: rolling back a batch ${name} of a held record the gate refuses restores its exact prior bytes`, async () => {
      const { port, ana } = await heldStore();
      const before = await onDisk();
      const receipt = await applied(port, [transform(ana.id)]);
      expect((await onDisk()).get(ana.id), "the batch changed the held record").not.toBe(before.get(ana.id));
      await expect(rollbackConsolidation(receipt, port), "the rollback of the batch's own transform is not screened").resolves.toMatchObject({ restored: true });
      expect(await onDisk(), "every record is back byte for byte").toEqual(before);
    });
  }

  it("R1: a batch that archives and then replays the same held record rolls back to the first before-image", async () => {
    const { port, ana } = await heldStore();
    const before = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id), TRANSFORMS.replay(ana.id)]);
    await expect(rollbackConsolidation(receipt, port)).resolves.toMatchObject({ restored: true });
    expect(await onDisk(), "every record is back byte for byte").toEqual(before);
  });

  it("R2: a rollback record that differs from the receipt's before-image in any field is screened and refused", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const after = await onDisk();
    const records = receipt.rollbackBundle!.priorBundle.records.map((record) => (record.id === ana.id ? { ...record, importance: 0.9 } : record));
    await expect(rollbackConsolidation(withPriorRecords(receipt, records), port)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R3: a receipt whose recorded digest was tampered with refuses the rollback with a typed error", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const after = await onDisk();
    const rollbackBundle = receipt.rollbackBundle as ConsolidationApplyReceipt["rollbackBundle"] & { readonly touchedRecords?: ReadonlyArray<Record<string, unknown>> };
    const tampered = { ...receipt, rollbackBundle: { ...rollbackBundle, touchedRecords: (rollbackBundle.touchedRecords ?? []).map((entry) => ({ ...entry, beforeDigest: "0".repeat(64) })) } };
    await expect(rollbackConsolidation(tampered, port)).rejects.toMatchObject({ code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "receipt_mismatch" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R4: a changed record the batch did not touch gets no exemption", async () => {
    const { open, port, ana, bo } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    await open.update(bo.id, { importance: 0.8 }); // Bo's record changes after the batch; the batch did not touch it
    const after = await onDisk();
    await expect(rollbackConsolidation(receipt, port)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R5: a touched record changed after the batch refuses its rollback rather than overwriting it", async () => {
    const { open, port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    await open.update(ana.id, { importance: 0.8 });
    const after = await onDisk();
    await expect(rollbackConsolidation(receipt, port)).rejects.toMatchObject({ code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "changed_after_batch", recordIds: [ana.id] });
    expect(await onDisk(), "the later change is kept").toEqual(after);
  });

  it("R6: a plain restoreSnapshot of the same prior bundle is not exempt", async () => {
    const { gated, port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const after = await onDisk();
    await expect(gated.restoreSnapshot(receipt.rollbackBundle!.priorBundle)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    await expect(port.restoreFromBundle(receipt.rollbackBundle!.priorBundle)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R3: a receipt that leaves out a touched record's first change refuses the rollback", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id), TRANSFORMS.replay(ana.id)]);
    const after = await onDisk();
    const rollbackBundle = receipt.rollbackBundle as ConsolidationApplyReceipt["rollbackBundle"] & { readonly touchedRecords?: readonly unknown[] };
    const dropped = { ...receipt, rollbackBundle: { ...rollbackBundle, touchedRecords: (rollbackBundle.touchedRecords ?? []).slice(1) } };
    await expect(rollbackConsolidation(dropped, port)).rejects.toMatchObject({ code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "receipt_mismatch" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R3: a self-consistent receipt for a batch the store did not apply gets no exemption, whatever the operation log holds", async () => {
    const { open, port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const bundle = receipt.rollbackBundle as NonNullable<ConsolidationApplyReceipt["rollbackBundle"]> & { readonly batchId: string; readonly touchedRecords: ReadonlyArray<Record<string, unknown>> };
    // The caller writes its own entry under a batch id the store did not mint, with digests in operation metadata.
    const current = (await open.list(undefined, { allTenants: true })).find((record) => record.id === ana.id)!;
    await open.applyConsolidationWrite({ ...current }, { actor: { agentId: "cy", metadata: { consolidationBatch: "forged", beforeDigest: String(bundle.touchedRecords[0]!.beforeDigest), afterDigest: String(bundle.touchedRecords[0]!.afterDigest) } } });
    const after = await onDisk();
    const forged = { ...receipt, rollbackBundle: { ...bundle, batchId: "forged" } };
    await expect(rollbackConsolidation(forged, port)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R6: a rollback through another store object on the same file gets no exemption", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const after = await onDisk();
    const other = fileMemoryStoreConsolidationPort(new FileMemoryStore(storePath, { embedder: null }));
    await expect(rollbackConsolidation(receipt, other)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("R1: a batch rolls back once; a second rollback of the same receipt gets no exemption", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    await rollbackConsolidation(receipt, port);
    const restored = await onDisk();
    await expect(rollbackConsolidation(receipt, port)).resolves.toMatchObject({ restored: true }); // the records equal the bundle: nothing to screen
    expect(await onDisk()).toEqual(restored);
  });
});

describe("a batch that transforms a record and then prunes it rolls back in the same process", () => {
  it("R7: a batch that replays and then prunes a held record rolls back to its exact before-image", async () => {
    const { port, ana } = await heldStore();
    const before = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.replay(ana.id), prune(ana.id)]);
    expect((await onDisk()).has(ana.id), "the batch pruned the record").toBe(false);
    await expect(rollbackConsolidation(receipt, port), "the record is absent, as the batch left it").resolves.toMatchObject({ restored: true });
    expect(await onDisk(), "every record is back byte for byte").toEqual(before);
  });

  it("R7: a batch that archives and then prunes a held record rolls back to its exact before-image", async () => {
    const { port, ana } = await heldStore();
    const before = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id), prune(ana.id)]);
    await expect(rollbackConsolidation(receipt, port)).resolves.toMatchObject({ restored: true });
    expect(await onDisk(), "every record is back byte for byte").toEqual(before);
  });

  it("R7: a record the batch pruned and another writer added again under its id refuses the rollback as changed after the batch", async () => {
    const { open, port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.replay(ana.id), prune(ana.id)]);
    const readded = receipt.rollbackBundle!.priorBundle.records.find((record) => record.id === ana.id)!;
    const records = [...(await open.list(undefined, { allTenants: true })), { ...readded, importance: 0.9 }];
    const snapshot = createMemoryVersionSnapshot({ records, blocks: [], operations: [], label: "readded" });
    await open.restoreSnapshot(createMemorySnapshotBundle({ snapshot, records, blocks: [], links: [], operations: [] }));
    const after = await onDisk();
    expect(after.has(ana.id), "the id is back after the batch").toBe(true);
    await expect(rollbackConsolidation(receipt, port)).rejects.toMatchObject({ code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "changed_after_batch", recordIds: [ana.id] });
    expect(await onDisk(), "the later write is kept").toEqual(after);
  });

  it("R7: a replayed and then pruned record that another touched record's change does not excuse still refuses as changed after the batch", async () => {
    const { open, port, ana, bo } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.replay(ana.id), prune(ana.id), TRANSFORMS.archive(bo.id)]);
    await open.update(bo.id, { importance: 0.8 }); // the touched record that is still held changes after the batch
    const after = await onDisk();
    await expect(rollbackConsolidation(receipt, port)).rejects.toMatchObject({ code: "MEMORY_CONSOLIDATION_ROLLBACK_REFUSED", reason: "changed_after_batch", recordIds: [bo.id] });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });
});

describe("an erased id stays erased through any rollback", () => {
  async function erasedAfterBatch(gate: "default" | "off") {
    const open = new FileMemoryStore(storePath, { embedder: null, writeGate: false });
    const ana = await open.put(held("ana"));
    const store = gate === "off" ? open : new FileMemoryStore(storePath, { embedder: null });
    const port = fileMemoryStoreConsolidationPort(store);
    const receipt = await applied(port, [TRANSFORMS.replay(ana.id), prune(ana.id)]);
    await expect(open.delete(ana.id, { redactContent: true }), "erasing an id with no live record").resolves.toBe(false);
    expect(await open.erasedIds()).toContain(ana.id);
    return { open, store, port, ana, receipt };
  }

  for (const gate of ["default", "off"] as const) {
    it(`S1: an id the batch pruned and that was erased after it is not restored by the in-process rollback (writeGate ${gate})`, async () => {
      const { port, store, ana, receipt } = await erasedAfterBatch(gate);
      const after = await onDisk();
      await expect(rollbackConsolidation(receipt, port), "the erased id refuses the restore").rejects.toThrow(/erased/);
      expect(await onDisk(), "nothing was restored").toEqual(after);
      expect(await store.erasedIds(), "the id stays on the erased list").toContain(ana.id);
    });

    it(`S1: an id the batch pruned and that was erased after it is not restored through another store object (writeGate ${gate})`, async () => {
      const { ana, receipt } = await erasedAfterBatch(gate);
      const after = await onDisk();
      const other = new FileMemoryStore(storePath, { embedder: null, ...(gate === "off" ? { writeGate: false as const } : {}) });
      await expect(rollbackConsolidation(receipt, fileMemoryStoreConsolidationPort(other)), "no ledger: a plain restore, refused for the erased id").rejects.toThrow(/erased/);
      expect(await onDisk(), "nothing was restored").toEqual(after);
      expect(await other.erasedIds()).toContain(ana.id);
    });
  }

  it("S1: a batch that replays a held record and then prunes it with redactContent does not bring it back on rollback", async () => {
    const { gated, ana } = await heldStore();
    const actions = [TRANSFORMS.replay(ana.id), prune(ana.id)];
    const result = await applyFileMemoryConsolidationBatch(gated, plan(actions), [
      { actionId: "act_replay", kind: "replay_record", recordId: ana.id, transform: (record) => ({ ...record, tags: [...(record.tags ?? []), "replayed"] }) },
      { actionId: "act_prune", kind: "prune_record", recordId: ana.id }
    ], { redactContent: true });
    expect(await gated.erasedIds(), "the erasing prune lists the id").toContain(ana.id);
    const after = await onDisk();
    await expect(rollbackFileMemoryConsolidationBatch(gated, result), "the erased id refuses the restore").rejects.toThrow(/erased/);
    expect(await onDisk(), "nothing was restored").toEqual(after);
    expect(await gated.erasedIds()).toContain(ana.id);
  });
});

describe("the rollback checks the batch's ledger only where the write gate refuses a record it restores", () => {
  /** A file store whose records the write gate passes: plain content, no secret. */
  async function plainStore(writeGate: "default" | "off") {
    const open = new FileMemoryStore(storePath, { embedder: null, writeGate: false });
    const x = await open.put({ content: "x: rotate the staging certificates", scope: "workspace", workspaceId: "ana", agentId: "x", kind: "working", importance: 0.4, tags: ["ops"] });
    const y = await open.put({ content: "y: review the release notes", scope: "workspace", workspaceId: "ana", agentId: "y", kind: "working", importance: 0.4, tags: ["ops"] });
    const store = writeGate === "off" ? open : new FileMemoryStore(storePath, { embedder: null });
    return { open, store, x, y, port: fileMemoryStoreConsolidationPort(store) };
  }

  it("R8: on a writeGate:false store, a touched record another writer changed after the batch rolls back as a plain restore", async () => {
    const { open, port, x } = await plainStore("off");
    const prior = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.archive(x.id)]);
    await open.update(x.id, { importance: 0.8 }); // another writer, after the batch
    await expect(rollbackConsolidation(receipt, port), "no write gate: no exemption to check").resolves.toMatchObject({ restored: true });
    expect(await onDisk(), "the prior bundle is restored, as a restore without the ledger restores it").toEqual(prior);
  });

  it("R8: on a writeGate:false store, a record the batch did not touch changed after it does not block the rollback", async () => {
    const { open, port, x, y } = await plainStore("off");
    const prior = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.archive(x.id)]);
    await open.update(y.id, { importance: 0.8 });
    await expect(rollbackConsolidation(receipt, port)).resolves.toMatchObject({ restored: true });
    expect(await onDisk()).toEqual(prior);
  });

  it("R8: on a gated store whose restored records all pass the gate, a touched record changed after the batch rolls back as a plain restore", async () => {
    const { open, port, x } = await plainStore("default");
    const prior = await onDisk();
    const receipt = await applied(port, [TRANSFORMS.archive(x.id)]);
    await open.update(x.id, { importance: 0.8 });
    await expect(rollbackConsolidation(receipt, port), "every record passes the gate: no exemption to check").resolves.toMatchObject({ restored: true });
    expect(await onDisk()).toEqual(prior);
  });

  it("S2: a gate-refused record the batch did not touch refuses the rollback through the gate, with the ledger check skipped", async () => {
    const open = new FileMemoryStore(storePath, { embedder: null, writeGate: false });
    const x = await open.put({ content: "x: rotate the staging certificates", scope: "workspace", workspaceId: "ana", agentId: "x", kind: "working", importance: 0.4, tags: ["ops"] });
    const bo = await open.put(held("bo"));
    const port = fileMemoryStoreConsolidationPort(new FileMemoryStore(storePath, { embedder: null }));
    const receipt = await applied(port, [TRANSFORMS.archive(x.id)]);
    await open.update(x.id, { importance: 0.8 }); // the touched record changes after the batch; its restore passes the gate
    await open.update(bo.id, { importance: 0.8 }); // the untouched held record changes too; its restore is a write the gate refuses
    const after = await onDisk();
    await expect(rollbackConsolidation(receipt, port), "the gate refuses the untouched record; no exemption applies to it")
      .rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });

  it("S2: a gate-refused touched record whose receipt carries no before-images is refused by the gate", async () => {
    const { port, ana } = await heldStore();
    const receipt = await applied(port, [TRANSFORMS.archive(ana.id)]);
    const after = await onDisk();
    const { beforeImageVersion: _version, batchId: _batch, touchedRecords: _touched, ...plain } = receipt.rollbackBundle as NonNullable<ConsolidationApplyReceipt["rollbackBundle"]> & Record<string, unknown>;
    await expect(rollbackConsolidation({ ...receipt, rollbackBundle: plain as NonNullable<ConsolidationApplyReceipt["rollbackBundle"]> }, port))
      .rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
    expect(await onDisk(), "nothing was restored").toEqual(after);
  });
});
