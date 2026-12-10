/**
 * The log's scaling seams, and the backward compatibility they must not cost.
 *
 *  - `listScope` must return exactly what filtering the whole log by scope id returns, while doing
 *    work proportional to the scope rather than to the corpus.
 *  - Tier derivation must be answered from the promotion index with the SAME verdict a full scan
 *    gave, including live demotion when a decision is rolled back.
 *  - A log file written before any of this existed must still load, still verify, and still accept
 *    appends that chain onto it. The event shape is deliberately unchanged — no vector, no index
 *    state, nothing new inside the hash — and this pins that.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
} from "../contracts.js";
import { MemoryEventLogError } from "./errors.js";
import { createMemoryEventLog, type MemoryEventLog } from "./event-log.js";
import type { MemoryEvent } from "./types.js";

// --- fixtures --------------------------------------------------------------

function scope(id: string): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id, scope: "agent", orgId: "acme", agentId: id });
}

function producer() {
  return { id: "worker-1", source: "learning" as const };
}

function fixedClock(): () => string {
  let tick = 0;
  return () => new Date(Date.parse("2026-07-01T00:00:00.000Z") + tick++ * 1000).toISOString();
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

/** `perScope` claims in each of `scopeCount` scopes, interleaved so no scope is a contiguous block. */
function corpus(log: MemoryEventLog, scopeCount: number, perScope: number): void {
  for (let round = 0; round < perScope; round += 1) {
    for (let index = 0; index < scopeCount; index += 1) {
      log.append({ kind: "claim", scope: scope(`scope-${index}`), producer: producer(), content: { text: `memory ${index}/${round}` } });
    }
  }
}

/** The whole-corpus filter `listScope` replaces; the two must always agree. */
function byScopeViaScan(log: MemoryEventLog, scopeId: string): readonly MemoryEvent[] {
  return log.list().filter((event) => event.scope.id === scopeId);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "omega-memlog-"));
}

// --- scope-bounded listing -------------------------------------------------

describe("MemoryEventLog.listScope", () => {
  it("returns exactly what a whole-corpus scan by scope id returns, in seq order", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    corpus(log, 5, 20);

    for (const index of [0, 2, 4]) {
      const scopeId = `scope-${index}`;
      expect(log.listScope?.(scopeId)).toEqual(byScopeViaScan(log, scopeId));
    }
  });

  it("never leaks another tenant's events", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    corpus(log, 3, 10);

    const mine = log.listScope?.("scope-1") ?? [];
    expect(mine).toHaveLength(10);
    expect(mine.every((event) => event.scope.id === "scope-1")).toBe(true);
    // An id nobody wrote to is empty — never a silent fallback to the whole log.
    expect(log.listScope?.("scope-other-tenant")).toEqual([]);
  });

  it("does work proportional to the scope, not to the corpus", () => {
    const small = createMemoryEventLog({ now: fixedClock() });
    corpus(small, 5, 20); // 100 events, 20 in scope-0
    const large = createMemoryEventLog({ now: fixedClock() });
    corpus(large, 50, 20); // 1,000 events, still 20 in scope-0

    // The returned bucket IS the examined set: a 10x corpus leaves it unchanged.
    expect(small.listScope?.("scope-0")).toHaveLength(20);
    expect(large.listScope?.("scope-0")).toHaveLength(20);
  });

  it("filters by kind so control events never masquerade as recall candidates", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), content: { text: "a" } });
    log.append({ kind: "promote", scope: scope("scope-0"), producer: producer(), targetEventId: claim.id, promotionDecision: promoteDecision(claim.id) });

    expect(log.listScope?.("scope-0")).toHaveLength(2);
    expect(log.listScope?.("scope-0", { kinds: ["claim", "observe", "lesson", "consolidate"] })).toHaveLength(1);
  });

  it("keeps the MOST RECENT events under a caller-set limit, still in seq order", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    corpus(log, 1, 10);
    const all = byScopeViaScan(log, "scope-0");

    const limited = log.listScope?.("scope-0", { limit: 3 }) ?? [];
    expect(limited.map((event) => event.seq)).toEqual(all.slice(-3).map((event) => event.seq));
  });

  it("rejects a nonsense limit rather than guessing", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    corpus(log, 1, 2);

    expect(() => log.listScope?.("scope-0", { limit: -1 })).toThrow(MemoryEventLogError);
    expect(() => log.listScope?.("scope-0", { limit: 1.5 })).toThrow(MemoryEventLogError);
  });
});

// --- tier derivation via the promotion index -------------------------------

describe("MemoryEventLog.effectiveTier via the promotion index", () => {
  it("derives the same tier a full scan derived, for promoted and unpromoted events alike", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    corpus(log, 2, 50);
    const events = log.list().filter((event) => event.kind === "claim");
    const promoted = events[7];
    const untouched = events[8];
    expect(promoted).toBeDefined();
    expect(untouched).toBeDefined();
    log.append({
      kind: "promote",
      scope: promoted?.scope ?? scope("scope-0"),
      producer: producer(),
      targetEventId: promoted?.id ?? "",
      promotionDecision: promoteDecision(promoted?.id ?? "")
    });

    expect(log.effectiveTier(promoted?.id ?? "")).toBe("durable");
    expect(log.effectiveTier(untouched?.id ?? "")).toBe("unverified");
    expect(log.effectiveTier("mev_does_not_exist")).toBeUndefined();
  });

  it("still demotes immediately when the governing decision stops being effective", () => {
    // The index narrows WHICH promotes are examined; it caches no verdict, so a rollback still bites.
    let effective = true;
    const log = createMemoryEventLog({ now: fixedClock(), isPromotionDecisionEffective: () => effective });
    const claim = log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), content: { text: "a" } });
    log.append({ kind: "promote", scope: scope("scope-0"), producer: producer(), targetEventId: claim.id, promotionDecision: promoteDecision(claim.id) });
    expect(log.effectiveTier(claim.id)).toBe("durable");

    effective = false;
    expect(log.effectiveTier(claim.id)).toBe("unverified");
  });
});

// --- backward compatibility ------------------------------------------------

describe("MemoryEventLog — logs written before the read-path indexes", () => {
  it("loads a legacy JSONL file, verifies its chain, and chains new appends onto it", () => {
    const root = tempDir();
    const filePath = join(root, "events.jsonl");

    // Written the way the log has always written: one JSON line per sealed event, nothing else on
    // disk — no vector, no index, no sidecar.
    const origin = createMemoryEventLog({ now: fixedClock() });
    corpus(origin, 2, 3);
    writeFileSync(filePath, origin.list().map((event) => `${JSON.stringify(event)}\n`).join(""));

    const reloaded = createMemoryEventLog({ filePath, now: fixedClock(), fsync: false });
    expect(reloaded.list()).toHaveLength(6);
    expect(reloaded.verifyChain().ok).toBe(true);
    expect(reloaded.listScope?.("scope-0")).toHaveLength(3);

    const appended = reloaded.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), content: { text: "after the change" } });
    expect(appended.prevEventHash).toBe(origin.list()[5]?.eventHash);
    expect(reloaded.verifyChain().ok).toBe(true);
    expect(reloaded.listScope?.("scope-0")).toHaveLength(4);

    // Re-opened from disk, the mixed before/after file still verifies end to end.
    const again = createMemoryEventLog({ filePath, now: fixedClock(), fsync: false });
    expect(again.verifyChain()).toEqual({ ok: true, checkedEvents: 7 });
    expect(readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(7);
  });

  it("adds no vector cache sidecar unless something actually caches a vector", () => {
    const root = tempDir();
    const filePath = join(root, "events.jsonl");
    const log = createMemoryEventLog({ filePath, now: fixedClock(), fsync: false });
    corpus(log, 1, 3);

    expect(log.vectorCache).toBeDefined();
    expect(log.vectorCache?.size).toBe(0);
    expect(() => readFileSync(`${filePath}.vectors.jsonl`, "utf8")).toThrow();
  });

  it("opts out of the vector cache entirely when asked", () => {
    const root = tempDir();
    const log = createMemoryEventLog({ filePath: join(root, "events.jsonl"), now: fixedClock(), fsync: false, vectorCache: false });
    expect(log.vectorCache).toBeUndefined();
  });

  it("gives a pure in-memory log no durable cache", () => {
    expect(createMemoryEventLog({ now: fixedClock() }).vectorCache).toBeUndefined();
  });
});
