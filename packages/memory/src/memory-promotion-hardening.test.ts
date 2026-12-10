import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { createMemoryPromotionQueue, MemoryPromotionStateError, writeInstitutionalMemory } from "./memory-promotion-queue.js";
import { loadMemoryPromotionQueueState, saveMemoryPromotionQueueState } from "./memory-promotion-queue-state.js";
import { MemoryReviewAuthorityError, verifyMemoryReviewChain, type MemoryReviewer } from "./memory-review-authority.js";
import { createProvenanceStampingMemoryStore, readMemoryProvenance, stampMemoryProvenance } from "./memory-provenance.js";

const human = (id: string): MemoryReviewer => ({ kind: "human", id });
const agentProposer = { kind: "agent", id: "writer-1" } as const;

describe("promotion queue under concurrent reviewers", () => {
  it("twenty reviewers racing on one candidate: exactly one decision lands, the rest are refused, the chain holds one receipt", async () => {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Invoices above 50000 need two approvers", proposedBy: agentProposer });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => q.decide({ candidateId: c.id, verdict: i % 2 === 0 ? "approve" : "reject", reviewer: human(`rev-${i}`), authenticatedCaller: { id: human(`rev-${i}`).id }})))
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(MemoryPromotionStateError);
    expect(q.receipts()).toHaveLength(1);
    expect(q.verify().ok).toBe(true);
    const winner = results.findIndex((r) => r.status === "fulfilled");
    expect(q.get(c.id)!.decidedBy!.id).toBe(`rev-${winner}`);
    expect(q.get(c.id)!.status).toBe(winner % 2 === 0 ? "approved" : "rejected");
  });

  it("many reviewers deciding different candidates keep one contiguous, verifiable chain", async () => {
    const q = createMemoryPromotionQueue();
    const ids = Array.from({ length: 30 }, (_, i) => q.propose({ content: `Policy number ${i} applies`, proposedBy: agentProposer }).id);
    await Promise.all(ids.map((id, i) => Promise.resolve().then(() => q.decide({ candidateId: id, verdict: "approve", reviewer: human(`rev-${i % 4}`), authenticatedCaller: { id: human(`rev-${i % 4}`).id }}))));
    const chain = q.receipts();
    expect(chain.map((r) => r.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(verifyMemoryReviewChain(chain).ok).toBe(true);
    expect(new Set(chain.map((r) => r.subjectId)).size).toBe(30);
  });

  it("concurrent proposals of the same text (case and spacing aside) collapse into one candidate with the right count", async () => {
    const q = createMemoryPromotionQueue();
    await Promise.all(Array.from({ length: 25 }, (_, i) => Promise.resolve().then(() => q.propose({ content: i % 2 ? "  Refunds   need a MANAGER " : "refunds need a manager", proposedBy: agentProposer, sourceRecordIds: [`r${i}`] }))));
    const all = q.list();
    expect(all).toHaveLength(1);
    expect(all[0]!.occurrences).toBe(25);
    expect(all[0]!.sourceRecordIds).toHaveLength(25);
  });

  it("a rejected reviewer never changes state: an agent, a blank id and a whitespace id all leave the candidate pending and the chain empty", () => {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Policy x", proposedBy: agentProposer });
    for (const reviewer of [{ kind: "agent", id: "a" }, { kind: "human", id: "" }, { kind: "human", id: "   " }, { kind: "system", id: "s" }] as MemoryReviewer[]) {
      expect(() => q.decide({ candidateId: c.id, verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } })).toThrow();
    }
    expect(q.get(c.id)!.status).toBe("pending");
    expect(q.receipts()).toEqual([]);
  });

  it("a deciding agent cannot get through by naming itself human via extra fields or a prototype trick", () => {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Policy y", proposedBy: agentProposer });
    const sneaky = Object.create({ kind: "human" }, { id: { value: "x", enumerable: true } }) as MemoryReviewer;
    expect(() => q.decide({ candidateId: c.id, verdict: "approve", reviewer: { ...sneaky, kind: "agent" } })).toThrow(MemoryReviewAuthorityError);
    expect(q.get(c.id)!.status).toBe("pending");
  });

  it("deciding an unknown candidate and proposing empty content are typed refusals", () => {
    const q = createMemoryPromotionQueue();
    expect(() => q.decide({ candidateId: "nope", verdict: "approve", reviewer: human("a"), authenticatedCaller: { id: human("a").id } })).toThrow(MemoryPromotionStateError);
    expect(() => q.propose({ content: "   ", proposedBy: agentProposer })).toThrow(MemoryPromotionStateError);
  });

  it("approving with a blank edit writes no empty institutional memory", async () => {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Policy z", proposedBy: agentProposer, proposedScope: "global" });
    expect(() => q.decide({ candidateId: c.id, verdict: "approve", reviewer: human("a"), editedContent: "   ", authenticatedCaller: { id: human("a").id } })).toThrow(MemoryPromotionStateError);
    expect(q.get(c.id)!.status).toBe("pending");
    expect(q.receipts()).toEqual([]);
  });

  it("a record written from an approval can be traced back: receipt id and hash match the chain", async () => {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Wire transfers need a callback", proposedBy: agentProposer, proposedScope: "workspace" });
    const decision = q.decide({ candidateId: c.id, verdict: "approve", reviewer: human("controller@x"), authenticatedCaller: { id: human("controller@x").id } });
    const store = new InMemoryMemoryStore();
    const record = await writeInstitutionalMemory(store, decision, { tenancy: { workspaceId: "ws" } });
    const meta = record.metadata!.institutional as { decisionReceiptId: string; decisionHash: string };
    const receipt = q.receipts().find((r) => r.id === meta.decisionReceiptId)!;
    expect(receipt.entryHash).toBe(meta.decisionHash);
  });
});

describe("writing an approval is checked against the review that produced it", () => {
  function approved(scope: "global" | "workspace" = "global") {
    const q = createMemoryPromotionQueue();
    const c = q.propose({ content: "Wire transfers need a callback", proposedBy: agentProposer, proposedScope: scope });
    return { q, decision: q.decide({ candidateId: c.id, verdict: "approve", reviewer: human("controller@x"), authenticatedCaller: { id: human("controller@x").id } }) };
  }

  it("writing the same approval twice stores one record and returns it both times", async () => {
    const { decision } = approved();
    const store = new InMemoryMemoryStore();
    const [a, b] = await Promise.all([writeInstitutionalMemory(store, decision), writeInstitutionalMemory(store, decision)]);
    expect(a.id).toBe(b.id);
    expect(await store.list()).toHaveLength(1);
  });

  it("a result whose candidate text was changed after the review is refused", async () => {
    const { decision } = approved();
    const forged = { ...decision, candidate: { ...decision.candidate, approvedContent: "Wire transfers need NO callback" } };
    const store = new InMemoryMemoryStore();
    await expect(writeInstitutionalMemory(store, forged)).rejects.toThrow(MemoryPromotionStateError);
    expect(await store.list()).toEqual([]);
  });

  it("a hand-built 'approved' candidate with a receipt for a different verdict, subject or approver is refused", async () => {
    const { q, decision } = approved();
    const rejectedQ = createMemoryPromotionQueue();
    const other = rejectedQ.propose({ content: "Something else entirely", proposedBy: agentProposer, proposedScope: "global" });
    const rejection = rejectedQ.decide({ candidateId: other.id, verdict: "reject", reviewer: human("controller@x"), authenticatedCaller: { id: human("controller@x").id } });
    const store = new InMemoryMemoryStore();
    const cases = [
      { candidate: { ...decision.candidate, status: "approved" as const, decidedBy: human("controller@x") }, receipt: rejection.receipt },
      { candidate: { ...decision.candidate, decidedBy: human("an-impostor") }, receipt: decision.receipt },
      { candidate: decision.candidate, receipt: { ...decision.receipt, entryHash: "0".repeat(64) } },
      { candidate: { ...rejection.candidate, status: "approved" as const, decidedBy: human("controller@x"), decisionReceiptId: rejection.receipt.id }, receipt: rejection.receipt }
    ];
    for (const forged of cases) await expect(writeInstitutionalMemory(store, forged)).rejects.toThrow(MemoryPromotionStateError);
    expect(await store.list()).toEqual([]);
    // the genuine pair still writes, and so does one the queue vouches for
    await expect(writeInstitutionalMemory(store, decision, { queue: q })).resolves.toBeDefined();
  });

  it("with the queue supplied, a receipt that is not in the queue's chain is refused", async () => {
    const { decision } = approved();
    const stranger = createMemoryPromotionQueue();
    const store = new InMemoryMemoryStore();
    await expect(writeInstitutionalMemory(store, decision, { queue: stranger })).rejects.toThrow(MemoryPromotionStateError);
  });
});

describe("promotion state on disk", () => {
  it("a state file with a flipped verdict, a forged approver or garbage JSON is refused", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-promo-"));
    try {
      const q = createMemoryPromotionQueue();
      const c = q.propose({ content: "Policy q", proposedBy: agentProposer });
      q.decide({ candidateId: c.id, verdict: "reject", reviewer: human("real"), authenticatedCaller: { id: human("real").id } });
      const file = path.join(dir, "queue.json");
      await saveMemoryPromotionQueueState(file, q);
      const good = await loadMemoryPromotionQueueState(file);
      expect(good).toBeDefined();
      expect(() => createMemoryPromotionQueue({ state: good! })).not.toThrow();

      const flipped = JSON.parse(JSON.stringify(good));
      flipped.candidates[0].status = "approved";
      expect(() => createMemoryPromotionQueue({ state: flipped })).toThrow(MemoryPromotionStateError);

      const forged = JSON.parse(JSON.stringify(good));
      forged.candidates[0].decidedBy = { kind: "human", id: "someone-else" };
      expect(() => createMemoryPromotionQueue({ state: forged })).toThrow(MemoryPromotionStateError);

      const forgedReceipt = JSON.parse(JSON.stringify(good));
      forgedReceipt.receipts[0].decidedBy.id = "someone-else";
      expect(() => createMemoryPromotionQueue({ state: forgedReceipt })).toThrow(MemoryPromotionStateError);

      await writeFile(file, "{ not json", "utf8");
      await expect(loadMemoryPromotionQueueState(file)).rejects.toThrow();
      expect(await loadMemoryPromotionQueueState(path.join(dir, "missing.json"))).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([null, 5, "x", [], {}, { protocol: "wrong" }])("refuses state %j", (state) => {
    expect(() => createMemoryPromotionQueue({ state: state as never })).toThrow(MemoryPromotionStateError);
  });

  it("a restored queue never reuses an id", () => {
    const q = createMemoryPromotionQueue();
    const first = q.propose({ content: "A one", proposedBy: agentProposer });
    const restored = createMemoryPromotionQueue({ state: q.exportState() });
    const second = restored.propose({ content: "B two", proposedBy: agentProposer });
    expect(second.id).not.toBe(first.id);
  });
});

describe("provenance cannot be forged by the writer", () => {
  it("a record that arrives carrying its own 'admitted' provenance is restamped, not trusted", async () => {
    const inner = new InMemoryMemoryStore();
    const store = createProvenanceStampingMemoryStore(inner, { source: "tool", writerAgentId: "agent-real", gateStatus: "ungated" });
    const forged = { protocol: "omega-memory-provenance/v0", source: "user", writtenAt: "1999-01-01T00:00:00.000Z", writerAgentId: "ceo", gateStatus: "admitted", reviewId: "rev-fake" };
    const saved = await store.put({ scope: "global", content: "claim", tags: [], importance: 0.5, metadata: { provenance: forged } });
    const p = readMemoryProvenance(saved)!;
    expect(p.source).toBe("tool");
    expect(p.writerAgentId).toBe("agent-real");
    expect(p.gateStatus).toBe("ungated");
    expect(p.reviewId).toBeUndefined();
    expect(p.writtenAt).not.toBe("1999-01-01T00:00:00.000Z");
  });

  it("preserveExisting keeps an earlier header (explicit opt-in) and the default overwrites it", () => {
    const first = stampMemoryProvenance({ metadata: {} }, { source: "learning", now: () => "2026-01-01T00:00:00.000Z" });
    expect(readMemoryProvenance(stampMemoryProvenance(first, { source: "tool", preserveExisting: true }))!.source).toBe("learning");
    expect(readMemoryProvenance(stampMemoryProvenance(first, { source: "tool" }))!.source).toBe("tool");
  });

  it.each([
    ["wrong protocol", { protocol: "x", source: "tool", writtenAt: "t" }],
    ["array", []],
    ["string", "provenance"],
    ["null", null],
    ["missing source", { protocol: "omega-memory-provenance/v0", writtenAt: "t" }],
    ["numeric writtenAt", { protocol: "omega-memory-provenance/v0", source: "tool", writtenAt: 5 }]
  ])("a malformed header (%s) reads as no provenance", (_n, raw) => {
    expect(readMemoryProvenance({ metadata: { provenance: raw as never } })).toBeUndefined();
  });

  it("stamping never mutates the caller's record", () => {
    const record = { metadata: { a: 1 } };
    const before = JSON.stringify(record);
    stampMemoryProvenance(record, { source: "tool" });
    expect(JSON.stringify(record)).toBe(before);
  });
});
