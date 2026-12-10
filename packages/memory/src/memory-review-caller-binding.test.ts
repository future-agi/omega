// Review authority is the authenticated caller (known issue "Review authority is only as good as the identity you pass").
// A reviewer that declares kind "human" is not enough once the call binds who the host authenticated.
import { describe, expect, it } from "vitest";

import { buildMemoryContradictionQueue } from "./memory-contradiction-review.js";
import { resolveMemoryContradiction } from "./memory-contradiction-resolve.js";
import { createMemoryPromotionQueue } from "./memory-promotion-queue.js";
import type { MemoryReviewer } from "./memory-review-authority.js";
import { createBitemporalEnvelope } from "./temporal/envelope.js";
import { openTemporalContradictionDecision, resolveTemporalContradictionDecision } from "./temporal/decision.js";
import type { MemoryRecord } from "./types.js";

const ALICE: MemoryReviewer = { kind: "human", id: "alice@example.com" };

function queue() {
  let tick = 0;
  return createMemoryPromotionQueue({ now: () => new Date(Date.UTC(2026, 6, 28, 0, 0, (tick += 1))).toISOString() });
}
function queueRequiring() {
  let tick = 0;
  return createMemoryPromotionQueue({ now: () => new Date(Date.UTC(2026, 6, 28, 0, 0, (tick += 1))).toISOString() });
}
function rec(id: string, content: string, updatedAt: string): MemoryRecord {
  return { id, scope: "org", content, tags: [], importance: 0.8, createdAt: updatedAt, updatedAt };
}
const brief = () => buildMemoryContradictionQueue([
  rec("old", "the vendor payment limit is 100 thousand dollars", "2026-03-01T00:00:00.000Z"),
  rec("new", "the vendor payment limit is 500 thousand dollars", "2026-07-01T00:00:00.000Z")
])[0]!;
const decision = () => {
  const envelope = createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", coverage: "asserted" });
  return openTemporalContradictionDecision({
    id: "d1", scopeKey: "workspace:acme", openedAt: "2026-02-01T00:00:00.000Z", basis: "explicit", subjectKey: "refunds",
    held: { id: "held", authority: "human", envelope }, incoming: { id: "incoming", authority: "unverified", envelope },
    heldSummary: "held", incomingSummary: "incoming"
  });
};
const resolution = { at: "2026-02-02T00:00:00.000Z", by: "alice@example.com", verdict: "keep-held" as const, rationale: "checked" };

describe("review authority is the authenticated caller", () => {
  it("a promotion decision whose reviewer is not the authenticated caller is refused, and the candidate stays pending", () => {
    const q = queue();
    const candidate = q.propose({ content: "a policy", proposedBy: { kind: "agent", id: "agent-1" } });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: ALICE, authenticatedCaller: { id: "mallory@example.com" } }))
      .toThrowError(expect.objectContaining({ code: "memory_review_unauthenticated" }));
    expect(q.get(candidate.id)!.status).toBe("pending");
    expect(q.receipts()).toHaveLength(0);
  });

  it("a queue that requires an authenticated caller refuses a declared human with none bound", () => {
    const q = queueRequiring();
    const candidate = q.propose({ content: "a policy", proposedBy: { kind: "agent", id: "agent-1" } });
    expect(() => q.decide({ candidateId: candidate.id, verdict: "approve", reviewer: ALICE }))
      .toThrowError(expect.objectContaining({ code: "memory_review_unauthenticated" }));
    expect(q.get(candidate.id)!.status).toBe("pending");
  });

  it("a contradiction resolution is refused when the reviewer is not the authenticated caller, or none is bound", () => {
    expect(() => resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older", authenticatedCaller: { id: "mallory@example.com" } }))
      .toThrowError(expect.objectContaining({ code: "memory_review_unauthenticated" }));
    expect(() => resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older" }))
      .toThrowError(expect.objectContaining({ code: "memory_review_unauthenticated" }));
  });

  it("a temporal decision is refused when the principal is not the authenticated caller, or none is bound", () => {
    expect(() => resolveTemporalContradictionDecision(decision(), resolution, { authenticatedCaller: "mallory@example.com" }))
      .toThrowError(expect.objectContaining({ code: "MTEMP_DECISION_UNAUTHENTICATED" }));
    expect(() => resolveTemporalContradictionDecision(decision(), resolution))
      .toThrowError(expect.objectContaining({ code: "MTEMP_DECISION_UNAUTHENTICATED" }));
  });

  it("control: a reviewer that is the authenticated caller decides", () => {
    const q = queue();
    const a = q.propose({ content: "policy one", proposedBy: { kind: "agent", id: "agent-1" } });
    expect(q.decide({ candidateId: a.id, verdict: "approve", reviewer: ALICE, authenticatedCaller: { id: "alice@example.com" } }).candidate.status).toBe("approved");
    const b = q.propose({ content: "policy two", proposedBy: { kind: "agent", id: "agent-1" } });
    expect(q.decide({ candidateId: b.id, verdict: "approve", reviewer: ALICE, authenticatedCaller: { id: "alice@example.com" } }).candidate.status).toBe("approved");
    expect(resolveTemporalContradictionDecision(decision(), resolution, { authenticatedCaller: "alice@example.com" }).status).toBe("resolved");
    expect(resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older", authenticatedCaller: { id: "alice@example.com" } }).receipt.decidedBy.id)
      .toBe("alice@example.com");
  });
});
