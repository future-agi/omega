import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import { explainMemoryRecall } from "./memory-explain.js";
import {
  createMemoryPromotionQueue,
  formatMemoryPromotionQueue,
  INSTITUTIONAL_IMPORTANCE,
  MemoryPromotionStateError,
  MemoryPromotionTenancyError,
  memoryPromotionFingerprint,
  OMEGA_MEMORY_PROMOTION_PROTOCOL,
  writeInstitutionalMemory
} from "./memory-promotion-queue.js";
import { MemoryReviewAuthorityError, MemoryReviewIdentityError, verifyMemoryReviewChain } from "./memory-review-authority.js";
import type { MemoryReviewer } from "./memory-review-authority.js";

const HUMAN: MemoryReviewer = { kind: "human", id: "tomasz@example.com", displayName: "Tomasz", role: "controller" };
const AGENT: MemoryReviewer = { kind: "agent", id: "agent-finance" };

function queue(): ReturnType<typeof createMemoryPromotionQueue> {
  let tick = 0;
  return createMemoryPromotionQueue({ now: () => new Date(Date.UTC(2026, 6, 28, 0, 0, (tick += 1))).toISOString() });
}

describe("promotion queue — only a person may approve", () => {
  it("REFUSES an agent's approval, and the candidate stays pending", () => {
    const q = queue();
    const candidate = q.propose({ content: "Vendor invoices above 50000 require two approvers", proposedBy: { kind: "agent", id: "agent-finance" } });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: AGENT, authenticatedCaller: { id: AGENT.id } })).toThrow(MemoryReviewAuthorityError);
    expect(q.get(candidate.id)!.status).toBe("pending");
    // And no receipt was minted for the refused attempt.
    expect(q.receipts()).toHaveLength(0);
  });

  it("REFUSES a system actor too — there is no service-account escape hatch", () => {
    const q = queue();
    const candidate = q.propose({ content: "a policy", proposedBy: { kind: "system", id: "cron" } });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "system", id: "cron" }, authenticatedCaller: { id: "cron" } })).toThrow(MemoryReviewAuthorityError);
  });

  it("REFUSES an agent's REJECTION as well: deciding is human-only in both directions", () => {
    const q = queue();
    const candidate = q.propose({ content: "a policy", proposedBy: AGENT });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "reject", reviewer: AGENT, authenticatedCaller: { id: AGENT.id } })).toThrow(MemoryReviewAuthorityError);
  });

  it("REFUSES an anonymous human — an unattributable approval is not auditable", () => {
    const q = queue();
    const candidate = q.propose({ content: "a policy", proposedBy: AGENT });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "  " }, authenticatedCaller: { id: "  " } })).toThrow(MemoryReviewIdentityError);
  });

  it("accepts a human's approval and records who they were", () => {
    const q = queue();
    const candidate = q.propose({ content: "Vendor invoices above 50000 require two approvers", proposedBy: AGENT });
    const result = q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, note: "confirmed with finance", authenticatedCaller: { id: HUMAN.id } });
    expect(result.candidate.status).toBe("approved");
    expect(result.candidate.decidedBy?.id).toBe("tomasz@example.com");
    expect(result.receipt.verdict).toBe("approve");
    expect(result.receipt.note).toBe("confirmed with finance");
  });
});

describe("promotion queue — review load stays proportional to distinct knowledge", () => {
  it("deduplicates thirty identical proposals into ONE candidate with occurrences 30", () => {
    const q = queue();
    for (let index = 0; index < 30; index += 1) {
      q.propose({ content: "  AVOID: file_list  failed with PERMISSION denied ", proposedBy: AGENT, sourceRecordIds: [`mem_${index}`] });
    }
    const candidates = q.list();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.occurrences).toBe(30);
    expect(candidates[0]!.sourceRecordIds).toHaveLength(30);
  });

  it("fingerprints case- and whitespace-insensitively", () => {
    expect(memoryPromotionFingerprint("Net-45   Terms")).toBe(memoryPromotionFingerprint("net-45 terms"));
    expect(memoryPromotionFingerprint("net-45 terms")).not.toBe(memoryPromotionFingerprint("net-30 terms"));
  });

  it("re-proposing a DECIDED candidate does not reopen a person's verdict", () => {
    const q = queue();
    const candidate = q.propose({ content: "policy X", proposedBy: AGENT });
    q.decide({ candidateId: candidate.id, verdict: "reject", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    const again = q.propose({ content: "policy X", proposedBy: AGENT });
    expect(again.status).toBe("rejected");
    expect(again.occurrences).toBe(2);
  });

  it("refuses to silently re-decide a closed candidate; reopening is explicit and receipted", () => {
    const q = queue();
    const candidate = q.propose({ content: "policy Y", proposedBy: AGENT });
    q.decide({ candidateId: candidate.id, verdict: "reject", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } })).toThrow(MemoryPromotionStateError);
    const reopened = q.decide({ candidateId: candidate.id, verdict: "reopen", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    expect(reopened.candidate.status).toBe("pending");
    const approved = q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    expect(approved.candidate.status).toBe("approved");
    expect(q.receipts().map((receipt) => receipt.verdict)).toEqual(["reject", "reopen", "approve"]);
  });
});

describe("promotion queue — the decision log is tamper-evident", () => {
  it("chains every decision and verifies", () => {
    const q = queue();
    for (const content of ["a policy", "b policy", "c policy"]) {
      const candidate = q.propose({ content, proposedBy: AGENT });
      q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    }
    expect(q.verify().ok).toBe(true);
    expect(q.verify().checked).toBe(3);
  });

  it("detects an edited decision (someone changing who approved it)", () => {
    const q = queue();
    const candidate = q.propose({ content: "a policy", proposedBy: AGENT });
    q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    const forged = q.receipts().map((receipt) => ({ ...receipt, decidedBy: { kind: "human" as const, id: "someone-else@example.com" } }));
    const verification = verifyMemoryReviewChain(forged);
    expect(verification.ok).toBe(false);
    expect(verification.reason).toBe("content_hash_mismatch");
  });

  it("detects a deleted decision (a rejection erased from history)", () => {
    const q = queue();
    for (const content of ["a", "b", "c"]) {
      const candidate = q.propose({ content, proposedBy: AGENT });
      q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    }
    const pruned = q.receipts().filter((_, index) => index !== 1);
    expect(verifyMemoryReviewChain(pruned).ok).toBe(false);
  });
});

describe("promotion queue — approval is what makes the record institutional", () => {
  it("refuses to write an unapproved candidate", async () => {
    const q = queue();
    const store = new InMemoryMemoryStore();
    const candidate = q.propose({ content: "a policy", proposedBy: AGENT });
    const result = q.decide({ candidateId: candidate.id, verdict: "request_changes", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    await expect(writeInstitutionalMemory(store, result, { tenancy: { orgId: "acme" } })).rejects.toThrow(MemoryPromotionStateError);
    expect(await store.list()).toHaveLength(0);
  });

  it("refuses a tenant scope with no tenant id — an unrecallable record is silent data loss", async () => {
    const q = queue();
    const store = new InMemoryMemoryStore();
    const candidate = q.propose({ content: "a policy", proposedBy: AGENT, proposedScope: "org" });
    const result = q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    await expect(writeInstitutionalMemory(store, result, { tenancy: {} })).rejects.toThrow(MemoryPromotionTenancyError);
    expect(await store.list()).toHaveLength(0);
  });

  it("writes an approved candidate carrying the approver and the decision hash", async () => {
    const q = queue();
    const store = new InMemoryMemoryStore();
    const candidate = q.propose({
      content: "Vendor invoices above 50000 require two approvers",
      proposedBy: AGENT,
      proposedScope: "org",
      proposedTags: ["policy", "vendor"],
      proposedKind: "semantic"
    });
    const result = q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    const record = await writeInstitutionalMemory(store, result, { tenancy: { orgId: "acme" } });

    expect(record.scope).toBe("org");
    expect(record.orgId).toBe("acme");
    expect(record.importance).toBe(INSTITUTIONAL_IMPORTANCE);
    expect(record.tags).toContain("institutional");
    const institutional = record.metadata!.institutional as Record<string, unknown>;
    expect(institutional.protocol).toBe(OMEGA_MEMORY_PROMOTION_PROTOCOL);
    expect((institutional.approvedBy as Record<string, unknown>).id).toBe("tomasz@example.com");
    expect(institutional.decisionHash).toBe(result.receipt.entryHash);
  });

  it("stores the reviewer's EDIT, not the agent's proposal, when they edited it", async () => {
    const q = queue();
    const store = new InMemoryMemoryStore();
    const candidate = q.propose({ content: "invoices over 50000 need approval", proposedBy: AGENT, proposedScope: "org" });
    const result = q.decide({
      candidateId: candidate.id,
      verdict: "approve",
      reviewer: HUMAN,
      editedContent: "Vendor invoices over USD 50,000 require two named approvers from Finance."
  , authenticatedCaller: { id: HUMAN.id } });
    const record = await writeInstitutionalMemory(store, result, { tenancy: { orgId: "acme" } });
    expect(record.content).toBe("Vendor invoices over USD 50,000 require two named approvers from Finance.");
  });

  it("END TO END: before approval nothing institutional is recallable; after approval memory.explain names the approver", async () => {
    const q = queue();
    const store = new InMemoryMemoryStore();
    const query = { text: "vendor invoice approvers", scopes: ["org" as const], orgId: "acme", retrieval: { mode: "hybrid" as const } };

    const candidate = q.propose({ content: "Vendor invoices above 50000 require two approvers", proposedBy: AGENT, proposedScope: "org", proposedTags: ["policy"] });
    // The candidate exists in the QUEUE and is invisible to recall — the point of the queue.
    expect(await store.search(query)).toHaveLength(0);

    const result = q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: HUMAN, authenticatedCaller: { id: HUMAN.id } });
    await writeInstitutionalMemory(store, result, { tenancy: { orgId: "acme" } });

    const explanation = await explainMemoryRecall(store, query);
    expect(explanation.surfaced).toHaveLength(1);
    const institutional = explanation.surfaced[0]!.institutional as Record<string, unknown>;
    expect((institutional.approvedBy as Record<string, unknown>).id).toBe("tomasz@example.com");
    expect(institutional.decisionHash).toBe(result.receipt.entryHash);
  });

  it("renders a queue a person can read", () => {
    const q = queue();
    q.propose({ content: "policy A", proposedBy: AGENT });
    expect(formatMemoryPromotionQueue(q.list())).toContain("[pending]");
    expect(formatMemoryPromotionQueue([])).toBe("promotion queue: (empty)");
  });
});
