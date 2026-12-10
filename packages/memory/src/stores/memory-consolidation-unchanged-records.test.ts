// A consolidation apply and rollback restore the whole store through the fenced restore. The store's write gate screens
// what the restore changes (a record that is new or edited), as the batch and single-write paths do, not a record the
// store already holds unchanged. A held record the gate would refuse today (written under writeGate: false) does not block it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const HELD = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", importance: 0.5, tags: [] as string[], content: "deploy with " + "AKIA" + "ABCDEFGHIJKLMNOP" } as const;

async function applyOver(memory: FileMemoryStore | InMemoryMemoryStore) {
  const bundle = await memory.exportSnapshot({ label: "src", includeOperations: true });
  const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
  const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
  return await applyMemoryConsolidationReceipt({ memory, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op" });
}

describe("a consolidation apply screens only the records it changes", () => {
  it("FileMemoryStore: a held record the gate refuses today does not block an apply that leaves it unchanged", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-unchanged-"));
    try {
      const file = path.join(dir, "store.json");
      const open = new FileMemoryStore(file, { embedder: null, writeGate: false });
      await open.put({ ...HELD, tags: [] }); // written before the gate covered it
      const gated = new FileMemoryStore(file, { embedder: null });
      const result = await applyOver(gated);
      expect(result.applied).toBe(true);
      const held = (await new FileMemoryStore(file, { embedder: null, writeGate: false }).list()).map((r) => r.content);
      expect(held).toContain(POLICY.content);
      expect(held).toContain(HELD.content); // untouched
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("FileMemoryStore: a restore that brings in a refused record the store does not hold is still refused", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-unchanged-"));
    try {
      const open = new FileMemoryStore(path.join(dir, "open.json"), { embedder: null, writeGate: false });
      await open.put({ ...HELD, tags: [] });
      const bundle = await open.exportSnapshot({ includeOperations: true });
      const gated = new FileMemoryStore(path.join(dir, "gated.json"), { embedder: null });
      await gated.put({ ...POLICY, tags: [...POLICY.tags] });
      await expect(gated.restoreSnapshot(bundle)).rejects.toMatchObject({ code: "MEMORY_WRITE_BLOCKED" });
      expect((await gated.list()).map((r) => r.content)).toEqual([POLICY.content]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
