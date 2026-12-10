import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileWorkflowDispatchPolicyPromotionReceiptStore,
  InMemoryWorkflowDispatchPolicyPromotionReceiptStore,
  createWorkflowDispatchPolicyPromotionReceipt
} from "./index.js";

describe("workflow dispatch policy promotion receipt store", () => {
  it("saves immutable receipts idempotently and filters by policy metadata", async () => {
    const store = new InMemoryWorkflowDispatchPolicyPromotionReceiptStore();
    const baseInput = {
      receiptId: "odpr-inline-ack-72",
      candidateId: "odl-inline_ack-72",
      memoryId: "mem_dispatch_odl-inline_ack-72",
      promotedAt: "2026-01-01T00:00:00.000Z",
      policyPatch: "Attach acknowledgement criteria to room exits.",
      evidence: "Dispatch score 54->72 after adding exit acknowledgement criteria.",
      promotionGate: "Promote after repaired dispatch replay reaches 72 or higher without new blockers",
      currentScore: 54,
      expectedScore: 72,
      scoreDelta: 18,
      route: "validation",
      reviewerId: "lead",
      tags: ["builder-local"]
    };
    const saved = await store.save(baseInput);

    const duplicate = await store.save({
      ...saved,
      promotedAt: "2026-01-01T00:05:00.000Z"
    });
    const coverage = await store.save({
      receiptId: "odpr-peer-coverage-79",
      candidateId: "odl-peer_coverage-79",
      memoryId: "mem_dispatch_odl-peer_coverage-79",
      promotedAt: "2026-01-01T00:10:00.000Z",
      policyPatch: "Route launch-risk reviews through two named peers before final synthesis.",
      evidence: "Dispatch score 63->79 after widening peer coverage.",
      promotionGate: "Promote after dispatch replay keeps peer coverage above two reviewers.",
      currentScore: 63,
      expectedScore: 79,
      scoreDelta: 16,
      route: "review",
      reviewerId: "lead",
      tags: ["builder-local", "peer-coverage"]
    });

    expect(duplicate).toBe(saved);
    expect(await store.get(saved.receiptId)).toMatchObject({ receiptId: saved.receiptId, fingerprint: saved.fingerprint });
    expect(await store.list({ route: "validation" })).toEqual([saved]);
    expect(await store.list({ tag: "builder-local", limit: 1 })).toEqual([coverage]);
    expect(await store.list({ tags: ["dispatch-policy-promotion", "workflow-communication-policy"] })).toHaveLength(2);
    await expect(store.save({
      ...baseInput,
      policyPatch: "Skip acknowledgement criteria."
    })).rejects.toThrow(/identity conflict/);
  });

  it("reloads array payloads and persists versioned store payloads", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-policy-receipts-"));
    try {
      const storePath = path.join(dir, "receipts.json");
      const first = createWorkflowDispatchPolicyPromotionReceipt({
        receiptId: "odpr-handoff-context-73",
        candidateId: "odl-handoff_context-73",
        memoryId: "mem_dispatch_odl-handoff_context-73",
        promotedAt: "2026-01-01T00:00:00.000Z",
        policyPatch: "Bind every handoff to a compact context lease.",
        evidence: "Dispatch score 57->73 after handoff context leases were required.",
        promotionGate: "Promote after replayed handoffs preserve context lease evidence.",
        currentScore: 57,
        expectedScore: 73,
        scoreDelta: 16,
        route: "coordination"
      });
      const second = createWorkflowDispatchPolicyPromotionReceipt({
        receiptId: "odpr-quorum-close-81",
        candidateId: "odl-quorum_close-81",
        memoryId: "mem_dispatch_odl-quorum_close-81",
        promotedAt: "2026-01-01T00:20:00.000Z",
        policyPatch: "Require quorum closure before accepted dispatch decisions.",
        evidence: "Dispatch score 67->81 after quorum closure became explicit.",
        promotionGate: "Promote after replayed decisions include quorum closure evidence.",
        currentScore: 67,
        expectedScore: 81,
        scoreDelta: 14,
        route: "governance"
      });
      await writeFile(storePath, `${JSON.stringify([second, first], null, 2)}\n`, "utf8");

      const store = new FileWorkflowDispatchPolicyPromotionReceiptStore(storePath);
      expect((await store.list()).map((receipt) => receipt.receiptId)).toEqual([
        first.receiptId,
        second.receiptId
      ]);

      const third = await store.save({
        receiptId: "odpr-latency-bound-76",
        candidateId: "odl-latency_bound-76",
        memoryId: "mem_dispatch_odl-latency_bound-76",
        promotedAt: "2026-01-01T00:10:00.000Z",
        policyPatch: "Bound wait states with explicit escalation after idle gaps.",
        evidence: "Dispatch score 61->76 after idle gaps gained escalation rules.",
        promotionGate: "Promote after dispatch replay keeps idle waits bounded.",
        currentScore: 61,
        expectedScore: 76,
        scoreDelta: 15,
        route: "latency"
      });
      const raw = JSON.parse(await readFile(storePath, "utf8")) as {
        version: number;
        receipts: Array<{ receiptId: string }>;
      };
      const reloaded = new FileWorkflowDispatchPolicyPromotionReceiptStore(storePath);

      expect(raw.version).toBe(1);
      expect(raw.receipts.map((receipt) => receipt.receiptId)).toEqual([
        first.receiptId,
        third.receiptId,
        second.receiptId
      ]);
      await expect(reloaded.get(third.receiptId)).resolves.toMatchObject({
        receiptId: third.receiptId,
        fingerprint: third.fingerprint
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
