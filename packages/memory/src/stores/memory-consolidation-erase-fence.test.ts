// A consolidation apply or rollback restores through the store's fenced restore. An erase that lands after the helper's
// own compare but before the restore takes the store's lock changes the state the restore was fenced on, so the restore
// reports a conflict and the helper checks again. It does not fail with the advice to pass allowErased.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  MemorySnapshotRestoreConflictError,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  type MemoryConnector
} from "./memory.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const SEED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Seed note to be erased.", tags: [], importance: 0.5 } as const;
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 };

/** Wraps `store` so `before` runs once, just before the first restore reaches it; records how each restore ended. */
function withInjection(store: MemoryConnector, before: () => Promise<void>) {
  const outcomes: string[] = [];
  let injected = false;
  const wrapped = new Proxy(store, {
    get: (target, key) => {
      if (key === "restoreSnapshot") {
        return async (...args: Parameters<MemoryConnector["restoreSnapshot"]>) => {
          if (!injected) { injected = true; await before(); }
          try {
            const restored = await target.restoreSnapshot(...args);
            outcomes.push("restored");
            return restored;
          } catch (error) {
            outcomes.push(error instanceof MemorySnapshotRestoreConflictError ? "conflict" : `error: ${(error as Error).message}`);
            throw error;
          }
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as MemoryConnector;
  return { wrapped, outcomes };
}

async function prepared(store: FileMemoryStore) {
  const seed = await store.put({ ...SEED, tags: [] });
  const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
  const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
  return { seed, bundle, receipt, rehearsal };
}

describe("an erase that lands before the fenced restore takes the lock is a conflict to check again, not a failure", () => {
  it("apply: the erased candidate record is not restored, and the call does not reject with the allowErased advice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-fence-"));
    try {
      const file = path.join(dir, "store.json");
      const store = new FileMemoryStore(file, { embedder: null });
      const second = new FileMemoryStore(file, { embedder: null });
      const { seed, bundle, receipt, rehearsal } = await prepared(store);
      const { wrapped, outcomes } = withInjection(store, async () => { await verifiablyDeleteMemory(second, seed.id, FAST); });
      const result = await applyMemoryConsolidationReceipt({ memory: wrapped, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op" });
      expect(outcomes[0]).toBe("conflict");
      expect(result.applied).toBe(false);
      const held = await new FileMemoryStore(file, { embedder: null }).list();
      expect(held.map((record) => record.id)).not.toContain(seed.id);
      expect(await new FileMemoryStore(file, { embedder: null }).erasedIds()).toEqual([seed.id]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rollback: the erased record is not brought back, and the call does not reject with the allowErased advice", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-erase-fence-"));
    try {
      const file = path.join(dir, "store.json");
      const store = new FileMemoryStore(file, { embedder: null });
      const second = new FileMemoryStore(file, { embedder: null });
      const { seed, bundle, receipt, rehearsal } = await prepared(store);
      const applied = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", includeCandidateBundle: true });
      expect(applied.applied).toBe(true);
      const undo = rehearseMemoryConsolidationUndo(receipt, {
        now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
        releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"], requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
      });
      const { wrapped, outcomes } = withInjection(store, async () => { await verifiablyDeleteMemory(second, seed.id, FAST); });
      const result = await applyMemoryConsolidationRollback({
        memory: wrapped, rollbackBundle: bundle, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle,
        now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
        mode: "apply", approvedBy: "op", approvalEvidenceRefs: ["approval:ok"]
      });
      expect(outcomes[0]).toBe("conflict");
      expect(result.applied).toBe(false);
      const held = await new FileMemoryStore(file, { embedder: null }).list();
      expect(held.map((record) => record.id)).not.toContain(seed.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
