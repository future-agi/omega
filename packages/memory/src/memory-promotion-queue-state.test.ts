/**
 * A promotion queue's candidates and review chain must survive a restart, and ids must continue rather than
 * start again at mpq_0001 (which a stored institutional record may already cite).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createMemoryPromotionQueue, MemoryPromotionStateError } from "./memory-promotion-queue.js";
import { loadMemoryPromotionQueueState, saveMemoryPromotionQueueState } from "./memory-promotion-queue-state.js";

const reviewer = { kind: "human" as const, id: "maria@example.com" };
const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

function seededQueue() {
  const queue = createMemoryPromotionQueue({ now: () => "2026-09-01T00:00:00.000Z" });
  queue.propose({ content: "Refunds over $500 need a second approver.", proposedBy: { kind: "agent", id: "support" } });
  const pending = queue.propose({ content: "Invoices are net-45.", proposedBy: { kind: "agent", id: "billing" } });
  queue.decide({ candidateId: "mpq_0001", verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
  return { queue, pending };
}

describe("promotion queue state", () => {
  it.each(["content", "fingerprint", "approvedContent", "status", "decidedBy", "decidedAt", "decisionReceiptId"])(
    "refuses edited candidate %s even when the receipt chain verifies", (field) => {
      const { queue } = seededQueue();
      const state = JSON.parse(JSON.stringify(queue.exportState()));
      state.candidates[0][field] = field === "decidedBy" ? { kind: "human", id: "other" } : "unreviewed";
      expect(() => createMemoryPromotionQueue({ state })).toThrow(MemoryPromotionStateError);
    }
  );

  it("refuses a receipt moved to another candidate or removed from a decided candidate", () => {
    const { queue } = seededQueue();
    const state = JSON.parse(JSON.stringify(queue.exportState()));
    Object.assign(state.candidates[1], {
      status: "approved", approvedContent: state.candidates[1].content,
      decidedBy: reviewer, decidedAt: state.candidates[0].decidedAt,
      decisionReceiptId: state.candidates[0].decisionReceiptId
    });
    expect(() => createMemoryPromotionQueue({ state })).toThrow(MemoryPromotionStateError);
    delete state.candidates[0].decisionReceiptId;
    expect(() => createMemoryPromotionQueue({ state })).toThrow(MemoryPromotionStateError);
  });

  it("restores reordered receipts in chain order and can append another decision", () => {
    const { queue, pending } = seededQueue();
    queue.decide({ candidateId: pending.id, verdict: "reject", reviewer, authenticatedCaller: { id: reviewer.id } });
    const state = JSON.parse(JSON.stringify(queue.exportState()));
    state.receipts.reverse();
    const restored = createMemoryPromotionQueue({ state });
    restored.decide({ candidateId: pending.id, verdict: "reopen", reviewer, authenticatedCaller: { id: reviewer.id } });
    expect(restored.verify()).toMatchObject({ ok: true, checked: 3 });
    expect(createMemoryPromotionQueue({ state: restored.exportState() }).get(pending.id)?.status).toBe("pending");
  });

  it("binds edited approvals and reopened decision history to the receipts", () => {
    const { queue, pending } = seededQueue();
    queue.decide({ candidateId: pending.id, verdict: "approve", reviewer, editedContent: "Reviewed net-30.", authenticatedCaller: { id: reviewer.id } });
    queue.decide({ candidateId: pending.id, verdict: "reopen", reviewer, authenticatedCaller: { id: reviewer.id } });
    queue.decide({ candidateId: pending.id, verdict: "reject", reviewer, authenticatedCaller: { id: reviewer.id } });
    const state = JSON.parse(JSON.stringify(queue.exportState()));
    expect(createMemoryPromotionQueue({ state }).verify().ok).toBe(true);
    state.candidates[1].approvedContent = "Unreviewed net-90.";
    expect(() => createMemoryPromotionQueue({ state })).toThrow(MemoryPromotionStateError);
  });

  it("refuses an approved candidate whose text, tags or kind changed after the review, even case-only", () => {
    const queue = createMemoryPromotionQueue({ now: () => "2026-09-01T00:00:00.000Z" });
    const proposed = queue.propose({
      content: "Refunds over $500 need a second approver.",
      proposedBy: { kind: "agent", id: "support" },
      proposedTags: ["refunds"],
      proposedKind: "procedural"
    });
    queue.decide({ candidateId: proposed.id, verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
    const exported = JSON.stringify(queue.exportState());
    expect(createMemoryPromotionQueue({ state: JSON.parse(exported) }).get(proposed.id)?.status).toBe("approved");
    const edits: Array<(item: Record<string, unknown>) => void> = [
      // Same fingerprint (case and spacing are ignored by it), different text.
      (item) => Object.assign(item, { content: "REFUNDS OVER $500 NEED A SECOND APPROVER.", approvedContent: "REFUNDS OVER $500 NEED A SECOND APPROVER." }),
      (item) => Object.assign(item, { proposedTags: ["refunds", "pinned"] }),
      (item) => Object.assign(item, { proposedKind: "preference" }),
      (item) => { delete item.proposedKind; }
    ];
    for (const edit of edits) {
      const state = JSON.parse(exported);
      edit(state.candidates[0]);
      expect(() => createMemoryPromotionQueue({ state })).toThrow(/differs from what receipt/u);
    }
  });

  it("accepts a proposer that carries fields beyond kind and id", () => {
    const queue = createMemoryPromotionQueue({ now: () => "2026-09-01T00:00:00.000Z" });
    const proposedBy = { kind: "agent", id: "support", label: "Support bot" } as unknown as { kind: "agent"; id: string };
    const proposed = queue.propose({ content: "Escalate outages to on-call.", proposedBy });
    queue.decide({ candidateId: proposed.id, verdict: "reject", reviewer, authenticatedCaller: { id: reviewer.id } });
    const state = JSON.parse(JSON.stringify(queue.exportState()));
    expect(createMemoryPromotionQueue({ state }).get(proposed.id)?.status).toBe("rejected");
  });

  it("a queue restored from exported state keeps candidates, the chain, and continues ids", () => {
    const { queue, pending } = seededQueue();
    const restored = createMemoryPromotionQueue({ state: JSON.parse(JSON.stringify(queue.exportState())) });
    expect(restored.get(pending.id)?.status).toBe("pending");
    expect(restored.receipts()).toEqual(queue.receipts());
    expect(restored.verify().ok).toBe(true);
    const fresh = restored.propose({ content: "Ship on Tuesdays only.", proposedBy: { kind: "human", id: "lee" } });
    expect(fresh.id).toBe("mpq_0003");
    // Dedupe works across the restart.
    expect(restored.propose({ content: "invoices are   NET-45.", proposedBy: { kind: "agent", id: "x" } }).id).toBe(pending.id);
    // The chain continues: a decision after the restart verifies.
    restored.decide({ candidateId: pending.id, verdict: "reject", reviewer, authenticatedCaller: { id: reviewer.id } });
    expect(restored.verify()).toMatchObject({ ok: true, checked: 2 });
  });

  it("refuses state whose review chain was edited", () => {
    const { queue } = seededQueue();
    const state = JSON.parse(JSON.stringify(queue.exportState()));
    state.receipts[0].verdict = "reject";
    expect(() => createMemoryPromotionQueue({ state })).toThrow(MemoryPromotionStateError);
  });

  it("saves to and loads from a JSON file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-promotion-state-"));
    dirs.push(dir);
    const file = path.join(dir, "promotion-queue.json");
    const { queue, pending } = seededQueue();
    await saveMemoryPromotionQueueState(file, queue);
    expect(JSON.parse(await readFile(file, "utf8")).protocol).toBe("omega-memory-promotion-queue-state/v1");
    const loaded = createMemoryPromotionQueue({ state: await loadMemoryPromotionQueueState(file) });
    expect(loaded.get(pending.id)?.content).toBe("Invoices are net-45.");
    expect(await loadMemoryPromotionQueueState(path.join(dir, "missing.json"))).toBeUndefined();
    await writeFile(file, "{\"protocol\":\"something-else\"}", "utf8");
    await expect(loadMemoryPromotionQueueState(file)).rejects.toThrow(MemoryPromotionStateError);
  });
});
