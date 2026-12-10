// Consolidation safety: a write that lands between an apply's checks and its restore is refused INSIDE the store's lock,
// so the concurrent record survives. The write is injected by a wrapper whose `restoreSnapshot` first writes through a
// second handle and then delegates; the helper's own compare before the restore has already passed by then.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotRestoreConflictError,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  type MemoryConnector
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const SEED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Seed note.", tags: [], importance: 0.5 } as const;
const CONCURRENT = "Written by another handle between the checks and the restore.";

/**
 * Applies a record write to `store` while `second` writes CONCURRENT once, just before the first restore reaches the store.
 * Returns what the first delegated restore did and what the store holds afterwards.
 */
async function applyWithConcurrentWrite(store: MemoryConnector, second: MemoryConnector, expectConflict = true) {
  await store.put({ ...SEED, tags: [] });
  const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
  const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
  const restores: Array<"restored" | "conflict"> = [];
  let injected = false;
  const wrapped = new Proxy(store, {
    get: (target, key) => {
      if (key === "restoreSnapshot") {
        return async (...args: Parameters<MemoryConnector["restoreSnapshot"]>) => {
          if (!injected) {
            injected = true;
            await second.put({ ...SEED, content: CONCURRENT, tags: [] });
          }
          try {
            const restored = await target.restoreSnapshot(...args);
            restores.push("restored");
            return restored;
          } catch (error) {
            if (error instanceof MemorySnapshotRestoreConflictError) restores.push("conflict");
            throw error;
          }
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as MemoryConnector;
  const result = await applyMemoryConsolidationReceipt({ memory: wrapped, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op" });
  const held = (await store.list()).map((record) => record.content);
  if (expectConflict) expect(restores[0]).toBe("conflict"); // refused inside the store, not by the helper's compare before it
  return { result, held };
}

describe("each built-in store refuses a write that lands between the consolidation checks and the restore", () => {
  it("InMemoryMemoryStore: the restore throws the conflict from inside the store, and the concurrent record survives", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const { result, held } = await applyWithConcurrentWrite(store, store);
    expect(held).toContain(CONCURRENT);
    expect(result.applied).toBe(false);
    expect(held).not.toContain(POLICY.content);
  });
  it("FileMemoryStore: the restore throws the conflict from inside the store, and the concurrent record survives", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-fence-file-"));
    try {
      const file = path.join(dir, "store.json");
      const store = new FileMemoryStore(file, { embedder: null });
      const second = new FileMemoryStore(file, { embedder: null });
      const { result, held } = await applyWithConcurrentWrite(store, second);
      expect(held).toContain(CONCURRENT);
      expect(result.applied).toBe(false);
      expect(held).not.toContain(POLICY.content);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
