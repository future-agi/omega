/**
 * An erasure of an id that has no live record still tombstones the id, so a backup bundle taken before an ordinary
 * delete cannot bring the erased content back through a restore or an import.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, applyFileMemoryConsolidationBatch, type MemoryConsolidationPlan } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { exportPortableMemoryBundleFromStore } from "./memory-portability.js";
import { importPortableMemoryBundle } from "./memory-portability-transfer.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function store(name = "memory.json"): Promise<FileMemoryStore> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-gone-"));
  dirs.push(dir);
  return new FileMemoryStore(path.join(dir, name), { embedder: null });
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };
const fast = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

describe("erasing an id that was already deleted", () => {
  it("puts the id on the tombstone list, and a restore of an earlier backup refuses it unless allowErased", async () => {
    const s = await store();
    const gone = await s.put({ ...base, content: "forget me" });
    await s.put({ ...base, content: "keep me" });
    const backup = await s.exportSnapshot();
    await s.delete(gone.id); // an ordinary delete: no tombstone yet
    expect(await s.erasedIds()).toEqual([]);
    await verifiablyDeleteMemory(s, gone.id, fast); // the DPO's erase finds nothing to remove
    expect(await s.erasedIds()).toEqual([gone.id]);
    await expect(s.restoreSnapshot(backup)).rejects.toThrow(/erased/);
    expect((await s.list()).map((r) => r.id)).not.toContain(gone.id);
    await s.restoreSnapshot(backup, { allowErased: true });
    expect((await s.list()).map((r) => r.id)).toContain(gone.id);
  });

  it("an import of an earlier portable bundle refuses the id unless allowErased", async () => {
    const s = await store();
    const gone = await s.put({ ...base, content: "forget me" });
    const portable = await exportPortableMemoryBundleFromStore(s, { exporterId: "t" });
    await s.delete(gone.id);
    await verifiablyDeleteMemory(s, gone.id, fast);
    for (const preserveIds of [false, true]) {
      const refused = await importPortableMemoryBundle(portable, s, { preserveIds });
      expect(refused.refused).toBe(true);
      expect(refused.erasedRecordIds).toEqual([gone.id]);
    }
    expect((await s.list()).map((r) => r.id)).not.toContain(gone.id);
    expect((await importPortableMemoryBundle(portable, s, { allowErased: true })).refused).toBe(false);
    expect((await s.list()).map((r) => r.content)).toContain("forget me");
  });

  it("delete with redactContent on an id that was never held tombstones it for this store, across a reopen", async () => {
    const s = await store();
    expect(await s.delete("mem_never_held", { redactContent: true })).toBe(false);
    expect(await new FileMemoryStore((s as unknown as { filePath: string }).filePath, { embedder: null }).erasedIds()).toEqual(["mem_never_held"]);
  });

  it("a plain delete of an absent id leaves the list alone", async () => {
    const s = await store();
    expect(await s.delete("mem_never_held")).toBe(false);
    expect(await s.erasedIds()).toEqual([]);
  });

  it("a consolidation batch prune with redactContent tombstones the pruned id, and a plain prune does not", async () => {
    const NOW = "2030-01-01T00:00:00.000Z";
    for (const redactContent of [true, false]) {
      const s = await store();
      const gone = await s.put({ ...base, content: "forget me" });
      const backup = await s.exportSnapshot();
      const plan: MemoryConsolidationPlan = {
        id: "plan-prune", fingerprint: "fp", generatedAt: NOW, sourceBundleId: "bundle", sourceSnapshotId: "snapshot", status: "ready",
        summary: {}, gates: [], rollback: {},
        actions: [{
          id: "prune", kind: "prune_memory", phase: "mutate", priority: "high", label: "Prune", detail: "",
          dependsOnActionIds: [], recordIds: [gone.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
          proposedMutation: { kind: "prune_record", recordId: gone.id }
        }]
      };
      await applyFileMemoryConsolidationBatch(s, plan, [{ actionId: "prune", kind: "prune_record" as const, recordId: gone.id }], { redactContent });
      expect((await s.list()).map((r) => r.id)).not.toContain(gone.id);
      expect(await s.erasedIds()).toEqual(redactContent ? [gone.id] : []);
      if (redactContent) await expect(s.restoreSnapshot(backup)).rejects.toThrow(/erased/);
    }
  });
});
