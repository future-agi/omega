import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef,
  type PromotionDecision
} from "./harness-os-contracts.js";
import { createMemoryEventLog, type MemoryEvent, type MemoryEventLog } from "./harness-os-memory-event-log.js";
import {
  MemoryReadError,
  OMEGA_MEMORY_PACK_PROTOCOL,
  buildCitation,
  packContext,
  renderCitation,
  renderCitations,
  scoreMemoryEvent,
  type MemoryPackedContext,
  type MemoryReadErrorCode
} from "./harness-os-memory-read.js";

// --- fixtures --------------------------------------------------------------

const NOW = "2026-07-02T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

function scope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}

function producer() {
  return { id: "worker-1", source: "learning" as const, agentId: "a1" };
}

function passingReceipt(subjectId: string) {
  const contract = createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    requiredEvidenceRefs: ["exec-log"]
  });
  return createGroundTruthReceipt({
    subject: { kind: "memory", id: subjectId },
    contract,
    verifier: { id: "exec-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "exec-check", status: "passed", assertions: ["re-derived under execution"], evidenceRefs: ["exec-log"] }]
  });
}

function promoteDecision(subjectId: string): PromotionDecision {
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "memory", id: subjectId },
    reason: "execution oracle re-derived the claim",
    groundTruthReceipts: [passingReceipt(subjectId)]
  });
}

function appendClaim(log: MemoryEventLog, text: string, recordedAt: string, extra: { tags?: readonly string[]; receiptRef?: string } = {}) {
  return log.append({
    kind: "claim",
    scope: scope(),
    producer: producer(),
    recordedAt,
    content: { text },
    ...(extra.tags !== undefined ? { tags: extra.tags } : {}),
    ...(extra.receiptRef !== undefined ? { groundTruthReceiptRef: extra.receiptRef } : {})
  });
}

function promote(log: MemoryEventLog, targetId: string): void {
  log.append({
    kind: "promote",
    scope: scope(),
    producer: producer(),
    targetEventId: targetId,
    promotionDecision: promoteDecision(targetId)
  });
}

function contentEvents(log: MemoryEventLog): readonly MemoryEvent[] {
  return log.list().filter((event) => ["observe", "claim", "lesson", "consolidate"].includes(event.kind));
}

function tierOf(log: MemoryEventLog, eventId: string) {
  return log.effectiveTier(eventId) ?? "unverified";
}

/** Learn one item's true token cost by packing it alone under a huge budget. */
function costOf(log: MemoryEventLog, event: MemoryEvent): number {
  return packContext([event], { tokenBudget: 1_000_000, now: NOW, log }).tokensUsed;
}

function tempLogPath(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-memory-read-")), "memory.jsonl");
}

function expectCode(fn: () => unknown, code: MemoryReadErrorCode): void {
  try {
    fn();
    throw new Error(`expected MemoryReadError ${code} but no error was thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryReadError);
    expect((error as MemoryReadError).code).toBe(code);
  }
}

// --- decay ordering (4C.4) ---------------------------------------------------

describe("memory-read decay - ordering across tiers and ages", () => {
  it("orders durable > executed > observed > unverified at equal age", () => {
    const log = createMemoryEventLog();
    const at = daysAgo(3);
    const durable = appendClaim(log, "durable fact", at);
    promote(log, durable.id);
    const executed = appendClaim(log, "receipt-backed fact", at, { receiptRef: "gtr_exec_1" });
    const observed = log.append({ kind: "observe", scope: scope(), producer: producer(), recordedAt: at, content: { text: "observed fact" } });
    const bare = appendClaim(log, "bare claim", at);

    const scores = [durable, executed, observed, bare].map((event) =>
      scoreMemoryEvent(event, { now: NOW, tier: tierOf(log, event.id) })
    );
    expect(scores[0]!.evidenceClass).toBe("durable");
    expect(scores[1]!.evidenceClass).toBe("executed");
    expect(scores[2]!.evidenceClass).toBe("observed");
    expect(scores[3]!.evidenceClass).toBe("unverified");
    expect(scores[0]!.score).toBeGreaterThan(scores[1]!.score);
    expect(scores[1]!.score).toBeGreaterThan(scores[2]!.score);
    expect(scores[2]!.score).toBeGreaterThan(scores[3]!.score);
  });

  it("discounts age within a tier and decays unverified faster than durable", () => {
    const log = createMemoryEventLog();
    const freshClaim = appendClaim(log, "fresh claim", daysAgo(0));
    const staleClaim = appendClaim(log, "stale claim", daysAgo(30));
    const staleDurable = appendClaim(log, "stale durable", daysAgo(30));
    promote(log, staleDurable.id);

    const fresh = scoreMemoryEvent(freshClaim, { now: NOW, tier: "unverified" });
    const stale = scoreMemoryEvent(staleClaim, { now: NOW, tier: "unverified" });
    const durable = scoreMemoryEvent(staleDurable, { now: NOW, tier: tierOf(log, staleDurable.id) });

    expect(fresh.score).toBeGreaterThan(stale.score);
    // 30 days is >4 unverified half-lives but only 1/3 of a durable half-life.
    expect(durable.recencyFactor).toBeGreaterThan(stale.recencyFactor);
    // Tier/age crossover: an old durable fact still outranks a brand-new bare claim.
    expect(durable.score).toBeGreaterThan(fresh.score);
  });

  it("reinforces on validated use only: count boosts, lastValidatedAt resets the clock", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "validated guidance", daysAgo(30));

    const base = scoreMemoryEvent(claim, { now: NOW, tier: "unverified" });
    const boosted = scoreMemoryEvent(claim, { now: NOW, tier: "unverified", usage: { validatedUseCount: 3 } });
    const revalidated = scoreMemoryEvent(claim, {
      now: NOW,
      tier: "unverified",
      usage: { validatedUseCount: 3, lastValidatedAt: daysAgo(1) }
    });

    expect(boosted.score).toBeGreaterThan(base.score);
    expect(boosted.accessBoost).toBeCloseTo(0.25 * Math.log2(4), 10);
    expect(revalidated.ageMs).toBe(1 * DAY_MS);
    expect(revalidated.score).toBeGreaterThan(boosted.score);
  });

  it("is deterministic and fails closed on malformed inputs", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "any", daysAgo(2));
    const a = scoreMemoryEvent(claim, { now: NOW, tier: "unverified", usage: { validatedUseCount: 2 } });
    const b = scoreMemoryEvent(claim, { now: NOW, tier: "unverified", usage: { validatedUseCount: 2 } });
    expect(a).toEqual(b);

    expectCode(() => scoreMemoryEvent(claim, { now: "not-a-time", tier: "unverified" }), "MEMREAD_INVALID_TIMESTAMP");
    expectCode(() => scoreMemoryEvent(claim, { now: NOW, tier: "unverified", usage: { validatedUseCount: -1 } }), "MEMREAD_INVALID_USAGE");
    expectCode(
      () => scoreMemoryEvent(claim, { now: NOW, tier: "unverified", config: { halfLifeMsByTier: { unverified: 0 } } }),
      "MEMREAD_INVALID_CONFIG"
    );
  });
});

// --- citation (4C.5) ---------------------------------------------------------

describe("memory-read citation - no anonymous memory", () => {
  it("builds a complete provenance line from a stored event", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "cited fact", daysAgo(1), { tags: ["build"], receiptRef: "gtr_exec_9" });
    promote(log, claim.id);

    const citation = buildCitation(claim, { tier: tierOf(log, claim.id) });
    expect(citation.eventId).toBe(claim.id);
    expect(citation.tier).toBe("durable");
    expect(citation.producedBy).toBe("worker-1");
    expect(citation.at).toBe(claim.recordedAt);
    expect(citation.sourceRefs).toEqual(["scope:scope-agent-a1", "source:learning", "tag:build"]);
    expect(citation.receiptRef).toBe("gtr_exec_9");
    expect(citation.redacted).toBeUndefined();

    const line = renderCitation(citation);
    expect(line).toContain(claim.id);
    expect(line).toContain("tier=durable");
    expect(line).toContain("receipt=gtr_exec_9");
  });

  it("defaults tier to unverified (fail-closed) and marks existing-but-redacted", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "sensitive", daysAgo(1));
    const citation = buildCitation(claim, { redacted: true });
    expect(citation.tier).toBe("unverified");
    expect(citation.redacted).toBe(true);
    expect(renderCitation(citation)).toContain("redacted=true");
  });

  it("rejects control events and renders one line per citation", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "target", daysAgo(1));
    promote(log, claim.id);
    const promoteEvent = log.list().find((event) => event.kind === "promote")!;
    expectCode(() => buildCitation(promoteEvent), "MEMREAD_NOT_CONTENT");

    const other = appendClaim(log, "other", daysAgo(2));
    const block = renderCitations([buildCitation(claim, { tier: "durable" }), buildCitation(other)]);
    const lines = block.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(claim.id);
    expect(lines[1]).toContain(other.id);
  });
});

// --- packer (4C.6) against the REAL event log ---------------------------------

describe("memory-read packer - redaction-aware budgeted packing over the real log", () => {
  it("never packs redacted content and drops tombstoned events, with honest reasons", () => {
    const filePath = tempLogPath();
    const log = createMemoryEventLog({ filePath });
    const keep = appendClaim(log, "safe operational fact", daysAgo(1));
    const secret = appendClaim(log, "SECRET-TOKEN-XYZ must never resurface", daysAgo(1));
    const gone = appendClaim(log, "obsolete fact", daysAgo(1));
    log.append({ kind: "redact", scope: scope(), producer: producer(), targetEventId: secret.id, reason: "pii" });
    log.append({ kind: "delete", scope: scope(), producer: producer(), targetEventId: gone.id, reason: "superseded" });

    const pack = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log });
    expect(pack.protocol).toBe(OMEGA_MEMORY_PACK_PROTOCOL);
    expect(pack.items).toHaveLength(1);
    expect(pack.items[0]!.content).toContain("safe operational fact");
    expect(pack.items[0]!.citation.eventId).toBe(keep.id);
    expect(pack.dropped).toEqual([
      { eventId: secret.id, reason: "redacted" },
      { eventId: gone.id, reason: "tombstoned" }
    ]);
    // The erased content must be absent from the ENTIRE pack, not just from items.
    expect(JSON.stringify(pack)).not.toContain("SECRET-TOKEN-XYZ");
    expect(JSON.stringify(pack)).not.toContain("obsolete fact");
  });

  it("survives a restart: a rehydrated log packs byte-identically (determinism + durability)", () => {
    const filePath = tempLogPath();
    const log = createMemoryEventLog({ filePath });
    const durable = appendClaim(log, "promoted truth", daysAgo(10));
    promote(log, durable.id);
    const secret = appendClaim(log, "REDACT-ME-42", daysAgo(2));
    log.append({ kind: "redact", scope: scope(), producer: producer(), targetEventId: secret.id, reason: "pii" });
    appendClaim(log, "fresh note", daysAgo(0));

    const before = packContext(contentEvents(log), { tokenBudget: 500, now: NOW, log });

    // Hard-kill simulation: a brand-new process would rebuild the log from the file alone.
    const reloaded = createMemoryEventLog({ filePath });
    const after = packContext(contentEvents(reloaded), { tokenBudget: 500, now: NOW, log: reloaded });

    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(JSON.stringify(after)).not.toContain("REDACT-ME-42");
    // Repeating the same pack on the same inputs is also identical.
    const again = packContext(contentEvents(reloaded), { tokenBudget: 500, now: NOW, log: reloaded });
    expect(JSON.stringify(again)).toBe(JSON.stringify(after));
  });

  it("respects the token budget with whole-item drops in rank order", () => {
    const log = createMemoryEventLog();
    const durable = appendClaim(log, "top-ranked durable fact", daysAgo(1));
    promote(log, durable.id);
    const mid = appendClaim(log, "middling fresh claim", daysAgo(0));
    const low = appendClaim(log, "old low-value claim", daysAgo(20));

    const budget = costOf(log, durable);
    const pack = packContext(contentEvents(log), { tokenBudget: budget, now: NOW, log });

    expect(pack.items.map((item) => item.citation.eventId)).toEqual([durable.id]);
    expect(pack.tokensUsed).toBeLessThanOrEqual(pack.tokenBudget);
    expect(pack.dropped).toEqual([
      { eventId: mid.id, reason: "budget" },
      { eventId: low.id, reason: "budget" }
    ]);
    // Content is packed whole, never truncated.
    expect(pack.items[0]!.content).toBe("top-ranked durable fact");

    // With a generous budget nothing is dropped and ranking is durable-first.
    const wide = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log });
    expect(wide.dropped).toEqual([]);
    expect(wide.items.map((item) => item.citation.eventId)).toEqual([durable.id, mid.id, low.id]);
    expect(wide.items.every((item) => item.citation.eventId.length > 0)).toBe(true);
  });

  it("drops decayed items as stale only when the caller sets a floor", () => {
    const log = createMemoryEventLog();
    const ancient = appendClaim(log, "ancient claim", daysAgo(400));
    const fresh = appendClaim(log, "fresh claim", daysAgo(0));

    const noFloor = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log });
    expect(noFloor.items).toHaveLength(2);
    expect(noFloor.dropped).toEqual([]);

    const floored = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log, staleScoreFloor: 0.01 });
    expect(floored.items.map((item) => item.citation.eventId)).toEqual([fresh.id]);
    expect(floored.dropped).toEqual([{ eventId: ancient.id, reason: "stale" }]);
  });

  it("accounts for every candidate: items + dropped partition the input", () => {
    const log = createMemoryEventLog();
    for (let index = 0; index < 6; index += 1) {
      appendClaim(log, `fact number ${index} with some padding text`, daysAgo(index));
    }
    const victim = contentEvents(log)[2]!;
    log.append({ kind: "delete", scope: scope(), producer: producer(), targetEventId: victim.id, reason: "cleanup" });

    const pack = packContext(contentEvents(log), { tokenBudget: 40, now: NOW, log });
    expect(pack.items.length + pack.dropped.length).toBe(6);
    const reasons = new Set(pack.dropped.map((drop) => drop.reason));
    for (const reason of reasons) {
      expect(["tombstoned", "redacted", "stale", "budget"]).toContain(reason);
    }
    expect(pack.dropped.find((drop) => drop.eventId === victim.id)?.reason).toBe("tombstoned");
  });

  it("uses validated-use stats to re-rank the pack", () => {
    const log = createMemoryEventLog();
    const older = appendClaim(log, "older but battle-tested", daysAgo(5));
    const newer = appendClaim(log, "newer but never validated", daysAgo(1));

    const plain = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log });
    expect(plain.items.map((item) => item.citation.eventId)).toEqual([newer.id, older.id]);

    const usage = new Map([[older.id, { validatedUseCount: 10, lastValidatedAt: daysAgo(0) }]]);
    const informed = packContext(contentEvents(log), { tokenBudget: 10_000, now: NOW, log, usage });
    expect(informed.items.map((item) => item.citation.eventId)).toEqual([older.id, newer.id]);
  });

  it("fails closed on malformed inputs", () => {
    const log = createMemoryEventLog();
    const claim = appendClaim(log, "any", daysAgo(1));
    promote(log, claim.id);
    const promoteEvent = log.list().find((event) => event.kind === "promote")!;

    expectCode(() => packContext([claim], { tokenBudget: 0, now: NOW, log }), "MEMREAD_INVALID_BUDGET");
    expectCode(() => packContext([claim], { tokenBudget: 100, now: "garbage", log }), "MEMREAD_INVALID_TIMESTAMP");
    expectCode(() => packContext([promoteEvent], { tokenBudget: 100, now: NOW, log }), "MEMREAD_NOT_CONTENT");
    expectCode(() => packContext([claim, claim], { tokenBudget: 100, now: NOW, log }), "MEMREAD_DUPLICATE_CANDIDATE");
    expectCode(() => packContext([claim], { tokenBudget: 100, now: NOW, log, staleScoreFloor: -1 }), "MEMREAD_INVALID_CONFIG");
    expectCode(
      () => packContext([claim], { tokenBudget: 100, now: NOW, log: {} as unknown as MemoryEventLog }),
      "MEMREAD_INVALID_PORT"
    );
  });

  it("is a pure function of the candidate set, not its arrival order", () => {
    const log = createMemoryEventLog();
    appendClaim(log, "first", daysAgo(2));
    appendClaim(log, "second", daysAgo(1));
    appendClaim(log, "third", daysAgo(0));
    const events = contentEvents(log);

    const forward: MemoryPackedContext = packContext(events, { tokenBudget: 10_000, now: NOW, log });
    const reversed: MemoryPackedContext = packContext([...events].reverse(), { tokenBudget: 10_000, now: NOW, log });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));
  });
});
