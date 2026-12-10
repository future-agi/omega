import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { createMemoryPromotionQueue, memoryPromotionFingerprint, writeInstitutionalMemory, MemoryPromotionStateError, type MemoryPromotionDecisionResult } from "./memory-promotion-queue.js";
import { computeMemoryReviewReceiptHash } from "./memory-review-authority.js";
import { hashCanonical } from "./event-log/index.js";

const proposer = { kind: "agent", id: "writer-1" } as const;
const controller = { kind: "human", id: "controller@x" } as const;

function approved(content = "Wire transfers need a callback") {
  const queue = createMemoryPromotionQueue();
  const c = queue.propose({ content, proposedBy: proposer, proposedScope: "workspace", proposedTags: ["finance"] });
  return { queue, decision: queue.decide({ candidateId: c.id, verdict: "approve", reviewer: controller, authenticatedCaller: { id: controller.id } }) };
}
const withCandidate = (d: MemoryPromotionDecisionResult, patch: object): MemoryPromotionDecisionResult => ({ ...d, candidate: { ...d.candidate, ...patch } });
const tenancy = { workspaceId: "ws" };

describe("an approval pins scope, tags and kind, not just the text", () => {
  for (const withQueue of [false, true]) {
    const label = withQueue ? "with the queue" : "without the queue";
    it(`a workspace approval cannot be written as global memory (${label})`, async () => {
      const { queue, decision } = approved();
      const store = new InMemoryMemoryStore();
      await expect(writeInstitutionalMemory(store, withCandidate(decision, { proposedScope: "global" }), { tenancy, ...(withQueue ? { queue } : {}) })).rejects.toThrow(MemoryPromotionStateError);
      expect(await store.list("global")).toEqual([]);
      expect(await store.list("workspace")).toEqual([]);
    });
    it(`swapped tags are refused (${label})`, async () => {
      const { queue, decision } = approved();
      const store = new InMemoryMemoryStore();
      await expect(writeInstitutionalMemory(store, withCandidate(decision, { proposedTags: ["policy", "pinned"] }), { tenancy, ...(withQueue ? { queue } : {}) })).rejects.toThrow(/tags differ/);
      expect(await store.list("workspace")).toEqual([]);
    });
    it(`a swapped kind is refused (${label})`, async () => {
      const { queue, decision } = approved();
      const store = new InMemoryMemoryStore();
      await expect(writeInstitutionalMemory(store, withCandidate(decision, { proposedKind: "episodic" }), { tenancy, ...(withQueue ? { queue } : {}) })).rejects.toThrow(/kind differs/);
      expect(await store.list("workspace")).toEqual([]);
    });
  }
  it("the untouched approval still writes, at workspace scope with the reviewed tags", async () => {
    const { queue, decision } = approved();
    const store = new InMemoryMemoryStore();
    const record = await writeInstitutionalMemory(store, decision, { tenancy, queue });
    expect(record.scope).toBe("workspace");
    expect(record.tags).toEqual(expect.arrayContaining(["finance", "institutional"]));
  });
});

describe("each queue-path check refuses on its own", () => {
  it("the live-status check: a reopened and re-approved candidate cannot be written from the first approval", async () => {
    const { queue, decision } = approved();
    queue.decide({ candidateId: decision.candidate.id, verdict: "reopen", reviewer: controller, authenticatedCaller: { id: controller.id } });
    const store = new InMemoryMemoryStore();
    // the old receipt is still in the chain; only the candidate's live state says it was reopened
    await expect(writeInstitutionalMemory(store, decision, { tenancy, queue })).rejects.toThrow(/no longer holds this approval|queue/);
    queue.decide({ candidateId: decision.candidate.id, verdict: "approve", reviewer: controller, authenticatedCaller: { id: controller.id } });
    await expect(writeInstitutionalMemory(store, decision, { tenancy, queue })).rejects.toThrow(/no longer holds this approval/);
    expect(await store.list("workspace")).toEqual([]);
  });
  it("the own-receipt check: a same-id receipt with different content and a recomputed hash is refused", async () => {
    const { queue, decision } = approved();
    const body = { ...decision.receipt, note: "forged note", decidedBy: decision.receipt.decidedBy } as typeof decision.receipt;
    const receipt = { ...body, entryHash: computeMemoryReviewReceiptHash(body) };
    const store = new InMemoryMemoryStore();
    // consistent on its own (hash recomputed), so only the queue's own copy can tell
    await expect(writeInstitutionalMemory(store, { ...decision, receipt }, { tenancy })).resolves.toBeDefined();
    const store2 = new InMemoryMemoryStore();
    await expect(writeInstitutionalMemory(store2, { ...decision, receipt }, { tenancy, queue })).rejects.toThrow(/queue has no such receipt/);
    expect(await store2.list("workspace")).toEqual([]);
  });
  it("a fully self-consistent forgery (new text, fingerprint, hashes recomputed) is refused when the queue is used", async () => {
    const { queue, decision } = approved();
    const text = "Wire transfers need NO callback";
    const fp = memoryPromotionFingerprint(text);
    const body = { ...decision.receipt, detail: { ...(decision.receipt.detail as object), fingerprint: fp, approvedContentHash: hashCanonical(text) } } as typeof decision.receipt;
    const receipt = { ...body, entryHash: computeMemoryReviewReceiptHash(body) };
    const forged = { receipt, candidate: { ...decision.candidate, content: text, approvedContent: text, fingerprint: fp } };
    const store = new InMemoryMemoryStore();
    await expect(writeInstitutionalMemory(store, forged, { tenancy, queue })).rejects.toThrow(MemoryPromotionStateError);
    expect(await store.list("workspace")).toEqual([]);
  });
  it("with the queue, the record is written from the queue's copy of the candidate, not the caller's", async () => {
    const { queue, decision } = approved();
    const store = new InMemoryMemoryStore();
    const record = await writeInstitutionalMemory(store, decision, { tenancy, queue });
    expect(record.content).toBe("Wire transfers need a callback");
  });
});
