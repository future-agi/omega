// Review authority is bound to the authenticated caller BY DEFAULT: a declared human reviewer with no bound caller is refused.
import { describe, expect, it } from "vitest";

import { buildMemoryContradictionQueue } from "./memory-contradiction-review.js";
import { resolveMemoryContradiction } from "./memory-contradiction-resolve.js";
import { createMemoryPromotionQueue } from "./memory-promotion-queue.js";
import {
  assertHumanReviewAuthority, assertRecordedHumanReviewer, MemoryReviewUnauthenticatedError, type MemoryReviewer
} from "./memory-review-authority.js";
import { createBitemporalEnvelope } from "./temporal/envelope.js";
import {
  adjudicateTemporalWrite, openTemporalContradictionDecision, resolveTemporalContradictionDecision, withdrawTemporalContradictionDecision
} from "./temporal/decision.js";
import { InMemoryTemporalDecisionStore } from "./temporal/decision-store.js";
import type { MemoryRecord } from "./types.js";

const ALICE: MemoryReviewer = { kind: "human", id: "alice@example.com" };
const AGENT: MemoryReviewer = { kind: "agent", id: "bot" };

function queue() {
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
const envelope = () => createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", coverage: "asserted" });
const open = () => openTemporalContradictionDecision({
  id: "d1", scopeKey: "workspace:acme", openedAt: "2026-02-01T00:00:00.000Z", basis: "explicit", subjectKey: "refunds",
  held: { id: "held", authority: "human", envelope: envelope() }, incoming: { id: "incoming", authority: "unverified", envelope: envelope() },
  heldSummary: "held", incomingSummary: "incoming"
});
const resolution = { at: "2026-02-02T00:00:00.000Z", by: "alice@example.com", verdict: "keep-held" as const, rationale: "checked" };

describe("review authority requires an authenticated caller by default", () => {
  it("refuses a promotion decision that binds no caller", () => {
    const q = queue();
    const c = q.propose({ content: "Deploys need two approvals.", proposedBy: { kind: "agent", id: "a" } });
    expect(() => q.decide({ candidateId: c.id, verdict: "approve", reviewer: ALICE })).toThrow(MemoryReviewUnauthenticatedError);
  });
  it("accepts a promotion decision by the authenticated caller and refuses a different declared reviewer", () => {
    const q = queue();
    const c = q.propose({ content: "Deploys need two approvals.", proposedBy: { kind: "agent", id: "a" } });
    expect(() => q.decide({ candidateId: c.id, verdict: "approve", reviewer: ALICE, authenticatedCaller: { id: "mallory@example.com" } }))
      .toThrow(MemoryReviewUnauthenticatedError);
    expect(q.decide({ candidateId: c.id, verdict: "approve", reviewer: ALICE, authenticatedCaller: { id: ALICE.id } }).candidate.status).toBe("approved");
  });
  it("has no per-queue or per-call switch that turns the requirement off", () => {
    const off = createMemoryPromotionQueue({ requireAuthenticatedCaller: false } as never);
    const c = off.propose({ content: "Deploys need two approvals.", proposedBy: { kind: "agent", id: "a" } });
    expect(() => off.decide({ candidateId: c.id, verdict: "approve", reviewer: ALICE })).toThrow(MemoryReviewUnauthenticatedError);
    expect(() => assertHumanReviewAuthority("x", ALICE, { requireAuthenticatedCaller: false } as never)).toThrow(MemoryReviewUnauthenticatedError);
    expect(() => resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older", requireAuthenticatedCaller: false } as never))
      .toThrow(MemoryReviewUnauthenticatedError);
  });
  it("refuses a contradiction resolution with no bound caller, and binds the caller when given", () => {
    expect(() => resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older" })).toThrow(MemoryReviewUnauthenticatedError);
    expect(() => resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older", authenticatedCaller: { id: "mallory@example.com" } }))
      .toThrow(MemoryReviewUnauthenticatedError);
    expect(resolveMemoryContradiction({ brief: brief(), reviewer: ALICE, resolution: "newer_supersedes_older", authenticatedCaller: { id: ALICE.id } }).receipt.decidedBy.id).toBe(ALICE.id);
  });
  it("refuses a temporal resolution or withdrawal by a named principal with no bound caller", () => {
    expect(() => resolveTemporalContradictionDecision(open(), resolution)).toThrow(/MTEMP_DECISION_UNAUTHENTICATED|authenticated caller/);
    expect(() => withdrawTemporalContradictionDecision(open(), resolution)).toThrow(/MTEMP_DECISION_UNAUTHENTICATED|authenticated caller/);
    expect(() => resolveTemporalContradictionDecision(open(), resolution, { authenticatedCaller: "mallory@example.com" })).toThrow(/authenticated caller/);
    expect(resolveTemporalContradictionDecision(open(), resolution, { authenticatedCaller: "alice@example.com" }).status).toBe("resolved");
    expect(withdrawTemporalContradictionDecision(open(), resolution, { authenticatedCaller: "alice@example.com" }).status).toBe("withdrawn");
  });
  it("keeps the automatic system succession and stored-decision replay working without a caller", async () => {
    const held = { id: "held", authority: "human" as const, envelope: createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z", coverage: "asserted" }) };
    const incoming = { id: "inc", authority: "human" as const, envelope: createBitemporalEnvelope({ validFrom: "2026-03-01T00:00:00.000Z", recordedAt: "2026-03-01T00:00:00.000Z", coverage: "asserted" }) };
    const { decision } = adjudicateTemporalWrite({ id: "d2", scopeKey: "w", openedAt: "2026-03-01T00:00:00.000Z", basis: "explicit", subjectKey: "s", held, incoming, heldSummary: "h", incomingSummary: "i" });
    expect(decision.status === "resolved" || decision.status === "open").toBe(true);
    const store = new InMemoryTemporalDecisionStore();
    await store.put(open());
    await store.put(resolveTemporalContradictionDecision(open(), resolution, { authenticatedCaller: "alice@example.com" }));
    expect((await store.get("d1"))?.status).toBe("resolved");
  });
  it("re-verifies a recorded reviewer without minting a decision, and still refuses a non-human", () => {
    expect(assertRecordedHumanReviewer("Render", ALICE).id).toBe(ALICE.id);
    expect(() => assertRecordedHumanReviewer("Render", AGENT)).toThrow(/HUMAN/);
  });
});
