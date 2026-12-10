import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import {
  MemoryEventLogError,
  OMEGA_MEMORY_CONTEXT_VIEW_PROTOCOL,
  OMEGA_MEMORY_EVENT_GENESIS_HASH,
  OMEGA_MEMORY_EVENT_PROTOCOL,
  createMemoryEventLog,
  createMemorySqliteEventStore,
  createMemoryTranslator,
  scopeContains,
  type MemoryEventKind,
  type MemoryEventLog,
  type MemoryEventLogErrorCode
} from "./harness-os-memory-event-log.js";

// --- fixtures --------------------------------------------------------------

function agentScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}
function orgScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-org", scope: "org", orgId: "acme" });
}
function sessionScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-session", scope: "session", orgId: "acme", agentId: "a1", sessionId: "s1" });
}
function siblingAgentScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a2", scope: "agent", orgId: "acme", agentId: "a2" });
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

function fixedClock(): () => string {
  let tick = 0;
  return () => `2026-07-01T00:00:${String(tick++).padStart(2, "0")}.000Z`;
}

function defaultTranslator(scope: OmegaMemoryScopeRef) {
  return createMemoryTranslator({ id: "ctx", version: "v1", scope });
}

function appendClaim(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string) {
  return log.append({ kind: "claim", scope, producer: producer(), content: { text } });
}

function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, targetId: string): PromotionDecision {
  const decision = promoteDecision(targetId);
  log.append({ kind: "promote", scope, producer: producer(), targetEventId: targetId, promotionDecision: decision });
  return decision;
}

function expectCode(fn: () => unknown, code: MemoryEventLogErrorCode): void {
  try {
    fn();
    throw new Error(`expected MemoryEventLogError ${code} but no error was thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryEventLogError);
    expect((error as MemoryEventLogError).code).toBe(code);
  }
}

// --- append-only core ------------------------------------------------------

describe("MemoryEventLog - append-only core", () => {
  it("records a claim at tier unverified and hides it from the default view", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "the build passes on node 23");

    expect(claim.protocol).toBe(OMEGA_MEMORY_EVENT_PROTOCOL);
    expect(claim.seq).toBe(0);
    expect(claim.prevEventHash).toBe(OMEGA_MEMORY_EVENT_GENESIS_HASH);
    expect(log.effectiveTier(claim.id)).toBe("unverified");
    expect(defaultTranslator(scope).translate(log).entries).toHaveLength(0);
  });

  it("promotes a claim to durable only via a real, subject-matched PromotionDecision", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "capital of France is Paris");
    const decision = promote(log, scope, claim.id);

    expect(log.effectiveTier(claim.id)).toBe("durable");
    const [entry, ...rest] = defaultTranslator(scope).translate(log).entries;
    expect(rest).toHaveLength(0);
    expect(entry?.eventId).toBe(claim.id);
    expect(entry?.tier).toBe("durable");
    expect(entry?.promotionDecisionId).toBe(decision.id);
    expect(entry?.labels).toEqual([]);
    expect(entry?.redacted).toBe(false);
  });

  it("rejects an unknown event kind", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    expectCode(() => log.append({ kind: "frobnicate" as MemoryEventKind, scope: agentScope(), producer: producer(), content: { text: "x" } }), "MEV_UNKNOWN_KIND");
  });

  it("requires content on content events", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    expectCode(() => log.append({ kind: "observe", scope: agentScope(), producer: producer() }), "MEV_MISSING_CONTENT");
  });

  it("rejects a duplicate caller-supplied id (append-only)", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), id: "mev_fixed", content: { text: "a" } });
    expectCode(() => log.append({ kind: "observe", scope, producer: producer(), id: "mev_fixed", content: { text: "b" } }), "MEV_DUPLICATE_ID");
  });

  it("handles an empty log", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    expect(log.list()).toHaveLength(0);
    expect(defaultTranslator(agentScope()).translate(log).entries).toHaveLength(0);
    expect(log.verifyChain()).toEqual({ ok: true, checkedEvents: 0 });
    expect(log.loadReport()).toBeUndefined();
  });
});

// --- promotion validation --------------------------------------------------

describe("MemoryEventLog - promotion validation (fail closed)", () => {
  it("rejects a decision that does not allow promotion", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "unverified assertion");
    const keepTrying = createPromotionDecision({ decision: "keep_trying", subject: { kind: "memory", id: claim.id }, reason: "oracle not yet run" });
    expectCode(() => log.append({ kind: "promote", scope, producer: producer(), targetEventId: claim.id, promotionDecision: keepTrying }), "MEV_DECISION_NOT_PROMOTING");
    expect(log.effectiveTier(claim.id)).toBe("unverified");
  });

  it("rejects a promotion that the governing ledger resolver reports as ineffective", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({
      now: fixedClock(),
      isPromotionDecisionEffective: () => false
    });
    const claim = appendClaim(log, scope, "a decision outside the governing ledger");
    expectCode(
      () => log.append({
        kind: "promote",
        scope,
        producer: producer(),
        targetEventId: claim.id,
        promotionDecision: promoteDecision(claim.id)
      }),
      "MEV_DECISION_NOT_EFFECTIVE"
    );
    expect(log.effectiveTier(claim.id)).toBe("unverified");
  });

  it("fails closed when the governing promotion resolver throws", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({
      now: fixedClock(),
      isPromotionDecisionEffective: () => { throw new Error("ledger unavailable"); }
    });
    const claim = appendClaim(log, scope, "promotion status cannot be established");
    expectCode(
      () => log.append({
        kind: "promote",
        scope,
        producer: producer(),
        targetEventId: claim.id,
        promotionDecision: promoteDecision(claim.id)
      }),
      "MEV_DECISION_NOT_EFFECTIVE"
    );
  });

  it("rejects a cross-subject promotion (decision subject does not name the target)", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "target claim");
    const wrongSubject = promoteDecision("some-other-memory");
    expectCode(() => log.append({ kind: "promote", scope, producer: producer(), targetEventId: claim.id, promotionDecision: wrongSubject }), "MEV_PROMOTION_SUBJECT_MISMATCH");
    expect(log.effectiveTier(claim.id)).toBe("unverified");
  });

  it("rejects a promote with no decision and a promote-before-claim", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "a claim");
    expectCode(() => log.append({ kind: "promote", scope, producer: producer(), targetEventId: claim.id }), "MEV_MISSING_DECISION");
    expectCode(() => log.append({ kind: "promote", scope, producer: producer(), targetEventId: "mev_missing", promotionDecision: promoteDecision("mev_missing") }), "MEV_TARGET_NOT_FOUND");
  });

  it("rejects a control event targeting a non-content event", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "claim");
    promote(log, scope, claim.id);
    const promoteEvent = log.list().find((event) => event.kind === "promote");
    expect(promoteEvent).toBeDefined();
    expectCode(() => log.append({ kind: "delete", scope, producer: producer(), targetEventId: promoteEvent!.id, reason: "nope" }), "MEV_TARGET_NOT_CONTENT");
  });
});

// --- removal semantics (delete vs redact differ) ---------------------------

describe("MemoryEventLog - removal semantics", () => {
  it("delete fully tombstones: excluded from views, listed with reason", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const observed = log.append({ kind: "observe", scope, producer: producer(), content: { text: "temp note" } });
    expect(defaultTranslator(scope).translate(log).entries).toHaveLength(1);

    log.append({ kind: "delete", scope, producer: producer(), targetEventId: observed.id, reason: "GDPR erasure request" });
    expect(log.isDeleted(observed.id)).toBe(true);
    expect(defaultTranslator(scope).translate(log).entries).toHaveLength(0);

    const [tombstone] = log.listTombstones();
    expect(tombstone).toMatchObject({ targetEventId: observed.id, kind: "delete", reason: "GDPR erasure request" });
  });

  it("redact keeps existence + provenance but removes content and labels it", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "leaked secret token abc123");
    promote(log, scope, claim.id);
    expect(log.effectiveTier(claim.id)).toBe("durable");

    log.append({ kind: "redact", scope, producer: producer(), targetEventId: claim.id, reason: "secret leaked into memory" });
    expect(log.isRedacted(claim.id)).toBe(true);
    expect(log.isDeleted(claim.id)).toBe(false);

    const [entry] = defaultTranslator(scope).translate(log).entries;
    expect(entry?.eventId).toBe(claim.id);
    expect(entry?.redacted).toBe(true);
    expect(entry?.text).toBeUndefined();
    expect(entry?.data).toBeUndefined();
    expect(entry?.labels).toContain("redacted");
    expect(entry?.tier).toBe("durable");
    expect(entry?.producerId).toBe("worker-1");
    expect(log.listTombstones().map((t) => t.kind)).toContain("redact");
  });

  it("rejects double-delete and any control op on a deleted target", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "to be deleted");
    log.append({ kind: "delete", scope, producer: producer(), targetEventId: claim.id, reason: "wrong lesson" });

    expectCode(() => log.append({ kind: "delete", scope, producer: producer(), targetEventId: claim.id, reason: "again" }), "MEV_TARGET_DELETED");
    expectCode(() => log.append({ kind: "redact", scope, producer: producer(), targetEventId: claim.id, reason: "after delete" }), "MEV_TARGET_DELETED");
    expectCode(() => log.append({ kind: "promote", scope, producer: producer(), targetEventId: claim.id, promotionDecision: promoteDecision(claim.id) }), "MEV_TARGET_DELETED");
  });

  it("allows escalating a redacted memory to a full delete", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const observed = log.append({ kind: "observe", scope, producer: producer(), content: { text: "content then gone" } });
    log.append({ kind: "redact", scope, producer: producer(), targetEventId: observed.id, reason: "hide content" });
    expect(defaultTranslator(scope).translate(log).entries).toHaveLength(1);
    log.append({ kind: "delete", scope, producer: producer(), targetEventId: observed.id, reason: "forget entirely" });
    expect(defaultTranslator(scope).translate(log).entries).toHaveLength(0);
  });

  it("requires a reason on delete and redact", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "note");
    expectCode(() => log.append({ kind: "delete", scope, producer: producer(), targetEventId: claim.id }), "MEV_MISSING_REASON");
    expectCode(() => log.append({ kind: "redact", scope, producer: producer(), targetEventId: claim.id }), "MEV_MISSING_REASON");
  });
});

// --- hash chain (tamper evidence) ------------------------------------------

describe("MemoryEventLog - hash chain", () => {
  it("chains every event and verifies clean", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "fact");
    promote(log, scope, claim.id);
    log.append({ kind: "lesson", scope, producer: producer(), content: { text: "a lesson" } });

    const events = log.list();
    expect(events[0]?.prevEventHash).toBe(OMEGA_MEMORY_EVENT_GENESIS_HASH);
    expect(events[1]?.prevEventHash).toBe(events[0]?.eventHash);
    expect(events[2]?.prevEventHash).toBe(events[1]?.eventHash);
    expect(log.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
  });

  it("detects content tampering of an interior line on reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();
    const log = createMemoryEventLog({ filePath, now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "first" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "second" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "third" } });

    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    const tampered = JSON.parse(lines[1]!);
    tampered.content.text = "SECOND-TAMPERED";
    lines[1] = JSON.stringify(tampered);
    writeFileSync(filePath, `${lines.join("\n")}\n`);

    const reloaded = createMemoryEventLog({ filePath });
    const verdict = reloaded.verifyChain();
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe("content_hash_mismatch");
    expect(verdict.brokenAtSeq).toBe(1);
  });

  it("detects a dropped interior line as a broken chain", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();
    const log = createMemoryEventLog({ filePath, now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "first" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "second" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "third" } });

    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    writeFileSync(filePath, `${lines[0]}\n${lines[2]}\n`); // drop the middle event

    const reloaded = createMemoryEventLog({ filePath });
    expect(reloaded.list()).toHaveLength(2);
    const verdict = reloaded.verifyChain();
    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toBe("non_contiguous_seq");
    expect(verdict.brokenAtSeq).toBe(2);
  });
});

// --- translator determinism + scope hierarchy ------------------------------

describe("MemoryTranslator - deterministic scoped view", () => {
  it("produces byte-identical output for two translators of the same version", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "durable fact");
    promote(log, scope, claim.id);
    log.append({ kind: "lesson", scope, producer: producer(), content: { text: "prefer node 23", data: { severity: "info" } } });

    const a = createMemoryTranslator({ id: "ctx", version: "v1", scope }).translate(log);
    const b = createMemoryTranslator({ id: "ctx", version: "v1", scope }).translate(log);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.protocol).toBe(OMEGA_MEMORY_CONTEXT_VIEW_PROTOCOL);
  });

  it("orders entries by append seq", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "first" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "second" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "third" } });
    const view = defaultTranslator(scope).translate(log);
    expect(view.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(view.entries.map((e) => e.text)).toEqual(["first", "second", "third"]);
  });

  it("includes and labels unverified claims only when includeUnverified is set", () => {
    const scope = agentScope();
    const log = createMemoryEventLog({ now: fixedClock() });
    const claim = appendClaim(log, scope, "maybe true");

    expect(createMemoryTranslator({ id: "ctx", version: "v1", scope }).translate(log).entries).toHaveLength(0);
    const shown = createMemoryTranslator({ id: "ctx", version: "v1", scope, includeUnverified: true }).translate(log);
    expect(shown.entries).toHaveLength(1);
    expect(shown.entries[0]?.eventId).toBe(claim.id);
    expect(shown.entries[0]?.tier).toBe("unverified");
    expect(shown.entries[0]?.labels).toContain("unverified");
  });
});

describe("MemoryTranslator - scope hierarchy", () => {
  it("scopeContains follows identity-field subsumption", () => {
    expect(scopeContains(orgScope(), agentScope())).toBe(true); // org is an ancestor of agent-a1
    expect(scopeContains(agentScope(), sessionScope())).toBe(true); // agent-a1 is an ancestor of its session
    expect(scopeContains(agentScope(), agentScope())).toBe(true); // reflexive
    expect(scopeContains(siblingAgentScope(), agentScope())).toBe(false); // sibling a2 is not an ancestor of a1
    expect(scopeContains(sessionScope(), agentScope())).toBe(false); // narrower session is not an ancestor of agent
  });

  it("hierarchy mode inherits ancestor scopes but not siblings or descendants", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    const agentObs = log.append({ kind: "observe", scope: agentScope(), producer: producer(), content: { text: "agent note" } });
    const orgObs = log.append({ kind: "observe", scope: orgScope(), producer: producer(), content: { text: "org policy" } });
    log.append({ kind: "observe", scope: siblingAgentScope(), producer: producer(), content: { text: "sibling" } });
    log.append({ kind: "observe", scope: sessionScope(), producer: producer(), content: { text: "session-specific" } });

    const view = createMemoryTranslator({ id: "ctx", version: "v1", scope: agentScope() }).translate(log);
    const ids = view.entries.map((e) => e.eventId);
    expect(ids).toContain(agentObs.id);
    expect(ids).toContain(orgObs.id);
    expect(ids).toHaveLength(2);
  });

  it("exact mode matches only the primary and declared parent scope ids", () => {
    const log = createMemoryEventLog({ now: fixedClock() });
    const agentObs = log.append({ kind: "observe", scope: agentScope(), producer: producer(), content: { text: "agent note" } });
    const orgObs = log.append({ kind: "observe", scope: orgScope(), producer: producer(), content: { text: "org policy" } });

    const withoutParent = createMemoryTranslator({ id: "ctx", version: "v1", scope: agentScope(), scopeInheritance: "exact" }).translate(log);
    expect(withoutParent.entries.map((e) => e.eventId)).toEqual([agentObs.id]);

    const withParent = createMemoryTranslator({ id: "ctx", version: "v1", scope: agentScope(), scopeInheritance: "exact", parentScopes: [orgScope()] }).translate(log);
    expect(withParent.entries.map((e) => e.eventId).sort()).toEqual([agentObs.id, orgObs.id].sort());
  });
});

// --- persistence -----------------------------------------------------------

describe("MemoryEventLog - JSONL persistence", () => {
  it("persists and reloads into a new log with identical views and an intact chain", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();

    const log = createMemoryEventLog({ filePath, now: fixedClock() });
    const durable = appendClaim(log, scope, "durable claim");
    promote(log, scope, durable.id);
    const removed = log.append({ kind: "observe", scope, producer: producer(), content: { text: "to be removed" } });
    log.append({ kind: "delete", scope, producer: producer(), targetEventId: removed.id, reason: "cleanup" });
    const redacted = appendClaim(log, scope, "secret");
    promote(log, scope, redacted.id);
    log.append({ kind: "redact", scope, producer: producer(), targetEventId: redacted.id, reason: "pii" });
    log.append({ kind: "lesson", scope, producer: producer(), content: { text: "a lesson" } });

    expect(existsSync(filePath)).toBe(true);
    const originalView = defaultTranslator(scope).translate(log);

    const reloaded = createMemoryEventLog({ filePath });
    expect(reloaded.list()).toHaveLength(log.list().length);
    expect(reloaded.effectiveTier(durable.id)).toBe("durable");
    expect(reloaded.isDeleted(removed.id)).toBe(true);
    expect(reloaded.isRedacted(redacted.id)).toBe(true);
    expect(reloaded.verifyChain()).toEqual({ ok: true, checkedEvents: log.list().length });
    expect(defaultTranslator(scope).translate(reloaded)).toEqual(originalView);
  });

  it("appends across two log instances sharing one file (reboot-safe)", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();

    const first = createMemoryEventLog({ filePath, now: fixedClock() });
    first.append({ kind: "observe", scope, producer: producer(), content: { text: "before reboot" } });

    const second = createMemoryEventLog({ filePath, now: fixedClock() });
    const after = second.append({ kind: "observe", scope, producer: producer(), content: { text: "after reboot" } });
    expect(second.list()).toHaveLength(2);
    expect(after.seq).toBe(1);
    expect(after.prevEventHash).toBe(second.list()[0]?.eventHash);
    expect(second.verifyChain().ok).toBe(true);
  });

  it("quarantines a torn trailing line on open and truncates it on the next append, rather than crashing", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();
    const log = createMemoryEventLog({ filePath, now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "committed" } });
    // Simulate a crash mid-append: a partial line with no terminating newline.
    appendFileSync(filePath, '{"protocol":"omega-memory-event/v0","id":"mev_torn"');

    const reloaded = createMemoryEventLog({ filePath });
    const report = reloaded.loadReport();
    expect(report?.truncatedTornTail).toBe(false); // opening never writes
    expect(report?.quarantined).toHaveLength(1);
    expect(report?.quarantined[0]?.code).toBe("torn_trailing");
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.verifyChain().ok).toBe(true);

    // The first append truncates the fragment off: the next load is clean.
    reloaded.append({ kind: "observe", scope, producer: producer(), content: { text: "after" } });
    expect(reloaded.loadReport()?.truncatedTornTail).toBe(true);
    const again = createMemoryEventLog({ filePath });
    expect(again.loadReport()?.quarantined).toHaveLength(0);
    expect(again.loadReport()?.truncatedTornTail).toBe(false);
    expect(again.list()).toHaveLength(2);
  });

  it("quarantines an interior corrupt line and reports the chain break", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();
    const log = createMemoryEventLog({ filePath, now: fixedClock() });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "first" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "second" } });
    log.append({ kind: "observe", scope, producer: producer(), content: { text: "third" } });

    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    lines[1] = "GARBAGE-NOT-JSON";
    writeFileSync(filePath, `${lines.join("\n")}\n`);

    const reloaded = createMemoryEventLog({ filePath });
    expect(reloaded.loadReport()?.quarantined[0]?.code).toBe("invalid_json");
    expect(reloaded.list()).toHaveLength(2);
    expect(reloaded.verifyChain().reason).toBe("non_contiguous_seq");
  });

  it("strictLoad fails closed on any quarantined line", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    writeFileSync(filePath, "not json\n");
    expectCode(() => createMemoryEventLog({ filePath, strictLoad: true }), "MEV_CORRUPT_PERSISTENCE");
  });

  it("strictLoad on a torn tail throws without changing the file's bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath, fsync: false });
    log.append({ kind: "observe", scope: agentScope(), producer: producer(), content: { text: "one" } });
    appendFileSync(filePath, '{"protocol":"omega-memory-event');
    const before = readFileSync(filePath);
    expectCode(() => createMemoryEventLog({ filePath, strictLoad: true }), "MEV_CORRUPT_PERSISTENCE");
    expect(readFileSync(filePath).equals(before)).toBe(true);
  });

  it("readOnly reports a torn tail without truncating it and refuses appends", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath, fsync: false });
    log.append({ kind: "observe", scope: agentScope(), producer: producer(), content: { text: "one" } });
    appendFileSync(filePath, '{"protocol":"omega-memory-event');
    const before = readFileSync(filePath);
    const inspected = createMemoryEventLog({ filePath, readOnly: true });
    expect(inspected.loadReport()?.quarantined.map((line) => line.code)).toEqual(["torn_trailing"]);
    expect(inspected.loadReport()?.truncatedTornTail).toBe(false);
    expect(inspected.verifyChain().ok).toBe(true);
    expect(readFileSync(filePath).equals(before)).toBe(true);
    expectCode(
      () => inspected.append({ kind: "observe", scope: agentScope(), producer: producer(), content: { text: "two" } }),
      "MEV_INVALID_PERSISTENCE"
    );
  });

  it("loads an empty file cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    writeFileSync(filePath, "");
    const log = createMemoryEventLog({ filePath });
    expect(log.list()).toHaveLength(0);
    expect(log.loadReport()?.loadedEvents).toBe(0);
  });

  it("reloads a large log and keeps the chain intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-"));
    const filePath = join(dir, "events.jsonl");
    const scope = agentScope();
    const clock = fixedClock();
    const log = createMemoryEventLog({ filePath, now: clock, fsync: false });
    const count = 1000;
    for (let i = 0; i < count; i += 1) {
      log.append({ kind: "observe", scope, producer: producer(), content: { text: `note ${i}` } });
    }

    const reloaded = createMemoryEventLog({ filePath });
    expect(reloaded.list()).toHaveLength(count);
    expect(reloaded.verifyChain()).toEqual({ ok: true, checkedEvents: count });
    expect(defaultTranslator(scope).translate(reloaded).entries).toHaveLength(count);
  });
});

describe("MemoryEventLog - SQLite persistence", () => {
  it("persists, indexes, and rehydrates the same hash-chained memory events", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mev-sqlite-"));
    const databasePath = join(dir, "memory.sqlite");
    const scope = agentScope();

    const first = createMemoryEventLog({
      eventStore: createMemorySqliteEventStore({ databasePath }),
      now: fixedClock()
    });
    const claim = appendClaim(first, scope, "sqlite-backed memory fact");
    promote(first, scope, claim.id);
    first.append({ kind: "redact", scope, producer: producer(), targetEventId: claim.id, reason: "remove sensitive text" });
    expect(first.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
    first.close?.();

    expect(existsSync(join(dir, "events.jsonl"))).toBe(false);

    const second = createMemoryEventLog({
      eventStore: createMemorySqliteEventStore({ databasePath }),
      now: fixedClock()
    });
    expect(second.loadReport()).toMatchObject({ totalLines: 3, loadedEvents: 3, truncatedTornTail: false });
    expect(second.verifyChain()).toEqual({ ok: true, checkedEvents: 3 });
    expect(second.effectiveTier(claim.id)).toBe("durable");
    expect(second.isRedacted(claim.id)).toBe(true);
    expect(second.list().map((event) => event.kind)).toEqual(["claim", "promote", "redact"]);
    second.close?.();
  });
});
