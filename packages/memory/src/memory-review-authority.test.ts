import { describe, expect, it } from "vitest";

import {
  appendMemoryReviewReceipt,
  assertHumanReviewAuthority,
  computeMemoryReviewReceiptHash,
  describeMemoryReviewer,
  MemoryReviewAuthorityError,
  MemoryReviewIdentityError,
  OMEGA_MEMORY_REVIEW_GENESIS_HASH,
  OMEGA_MEMORY_REVIEW_PROTOCOL,
  reviewerToJson,
  verifyMemoryReviewChain,
  type MemoryReviewReceipt,
  type MemoryReviewer
} from "./memory-review-authority.js";

const HUMAN: MemoryReviewer = { kind: "human", id: "tomasz@example.com", displayName: "Tomasz", role: "controller" };

function chainOf(count: number): MemoryReviewReceipt[] {
  const chain: MemoryReviewReceipt[] = [];
  for (let index = 0; index < count; index += 1) {
    chain.push(
      appendMemoryReviewReceipt(chain, {
        id: `r${index}`,
        subjectId: `subject-${index}`,
        action: "memory.promotion.decide",
        verdict: "approve",
        decidedBy: HUMAN,
        decidedAt: new Date(Date.UTC(2026, 6, 28, 0, 0, index)).toISOString()
      })
    );
  }
  return chain;
}

describe("review authority — the one gate", () => {
  it("admits a human with an id", () => {
    const reviewer = assertHumanReviewAuthority("test", HUMAN, { authenticatedCaller: { id: HUMAN.id } });
    expect(reviewer.kind).toBe("human");
    expect(reviewer.id).toBe("tomasz@example.com");
  });

  it("trims the id, so whitespace cannot manufacture a distinct approver", () => {
    expect(assertHumanReviewAuthority("test", { kind: "human", id: "  a@b.com  " }, { authenticatedCaller: { id: "a@b.com" } }).id).toBe("a@b.com");
  });

  it("refuses every non-human kind", () => {
    for (const kind of ["agent", "system"] as const) {
      expect(() => assertHumanReviewAuthority("test", { kind, id: "x" })).toThrow(MemoryReviewAuthorityError);
    }
  });

  it("refuses a human with no id", () => {
    expect(() => assertHumanReviewAuthority("test", { kind: "human", id: "" })).toThrow(MemoryReviewIdentityError);
    expect(() => assertHumanReviewAuthority("test", { kind: "human", id: "   " })).toThrow(MemoryReviewIdentityError);
  });

  it("says WHY in the message, including that there is no override", () => {
    try {
      assertHumanReviewAuthority("Approving X", { kind: "agent", id: "agent-1" });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(String(error)).toContain("requires a HUMAN reviewer");
      expect(String(error)).toContain("There is no override");
    }
  });
});

describe("review authority — the decision chain", () => {
  it("anchors at genesis and links every receipt", () => {
    const chain = chainOf(3);
    expect(chain[0]!.prevHash).toBe(OMEGA_MEMORY_REVIEW_GENESIS_HASH);
    expect(chain[1]!.prevHash).toBe(chain[0]!.entryHash);
    expect(chain[2]!.prevHash).toBe(chain[1]!.entryHash);
    expect(chain[0]!.protocol).toBe(OMEGA_MEMORY_REVIEW_PROTOCOL);
    expect(verifyMemoryReviewChain(chain)).toEqual({ ok: true, checked: 3 });
  });

  it("is key-order independent: the hash covers content, not JSON layout", () => {
    const chain = chainOf(1);
    const reordered = JSON.parse(JSON.stringify({ ...chain[0]!, entryHash: undefined })) as Record<string, unknown>;
    delete reordered.entryHash;
    const shuffled = Object.fromEntries(Object.entries(reordered).reverse());
    expect(computeMemoryReviewReceiptHash({ ...(shuffled as unknown as MemoryReviewReceipt), entryHash: "x" })).toBe(chain[0]!.entryHash);
  });

  it("detects an edit, an insertion, a deletion and a reorder", () => {
    const chain = chainOf(4);
    expect(verifyMemoryReviewChain(chain.map((r, i) => (i === 2 ? { ...r, verdict: "reject" } : r))).reason).toBe("content_hash_mismatch");
    expect(verifyMemoryReviewChain(chain.filter((_, i) => i !== 1)).ok).toBe(false);
    const inserted = [...chain];
    inserted.splice(2, 0, { ...chain[1]!, id: "forged" });
    expect(verifyMemoryReviewChain(inserted).ok).toBe(false);
    const reordered = [...chain];
    [reordered[1], reordered[2]] = [{ ...reordered[2]!, seq: 1 }, { ...reordered[1]!, seq: 2 }];
    expect(verifyMemoryReviewChain(reordered).ok).toBe(false);
  });

  it("accepts an empty chain", () => {
    expect(verifyMemoryReviewChain([])).toEqual({ ok: true, checked: 0 });
  });

  it("renders and serializes a reviewer for receipts and record metadata", () => {
    expect(describeMemoryReviewer(HUMAN)).toBe("Tomasz <tomasz@example.com> (controller)");
    expect(reviewerToJson(HUMAN)).toEqual({ kind: "human", id: "tomasz@example.com", displayName: "Tomasz", role: "controller" });
    expect(reviewerToJson({ kind: "agent", id: "a" })).toEqual({ kind: "agent", id: "a" });
  });
});
