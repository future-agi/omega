// A consolidation apply screens only the records it changes: a record SqliteMemoryStore already holds that its gate would
// refuse today (written under writeGate: false) does not block an apply that leaves it unchanged.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyMemoryConsolidationReceipt,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply
} from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const POLICY = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 } as const;
const HELD = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic", importance: 0.5, tags: [] as string[], content: "deploy with " + "AKIA" + "ABCDEFGHIJKLMNOP" } as const;

describe("SqliteMemoryStore consolidation apply", () => {
  it("is not blocked by a held record the gate refuses today, and leaves that record as it was", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-unchanged-sqlite-"));
    const file = path.join(dir, "memory.sqlite");
    const open = await SqliteMemoryStore.open(file, { writeGate: false });
    await open.put({ ...HELD, tags: [] });
    open.close?.();
    const store = await SqliteMemoryStore.open(file);
    try {
      const bundle = await store.exportSnapshot({ label: "src", includeOperations: true });
      const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, { ...POLICY, tags: [...POLICY.tags] }, REVIEW);
      const receipt = createMemoryConsolidationReceipt(plan, { now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["r"], evalEvidenceRefs: ["e"], requireEvalEvidence: true });
      const rehearsal = rehearseMemoryConsolidationApply(receipt, { now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["h"], rehearsedActionIds: receipt.actions.map((a) => a.id) });
      const result = await applyMemoryConsolidationReceipt({ memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op" });
      expect(result.applied).toBe(true);
      const held = (await store.list()).map((record) => record.content);
      expect(held).toContain(POLICY.content);
      expect(held).toContain(HELD.content);
    } finally {
      store.close?.();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
