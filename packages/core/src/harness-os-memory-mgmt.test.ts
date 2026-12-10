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
} from "./harness-os-contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "./harness-os-memory-event-log.js";
import {
  MemoryMgmtError,
  OMEGA_MEMORY_EXPORT_FORMAT_VERSION,
  applyRetentionPolicy,
  exportScope,
  importBundle,
  runConsolidationCycle,
  type MemoryExportBundle,
  type MemoryMgmtErrorCode
} from "./harness-os-memory-mgmt.js";

// --- fixtures ----------------------------------------------------------------------------------

function agentScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}
function sessionScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-session-s1", scope: "session", orgId: "acme", agentId: "a1", sessionId: "s1" });
}

function producer() {
  return { id: "worker-1", source: "learning" as const, agentId: "a1" };
}

function promoteDecision(subjectId: string): PromotionDecision {
  const contract = createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    requiredEvidenceRefs: ["exec-log"]
  });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: subjectId },
    contract,
    verifier: { id: "exec-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "exec-check", status: "passed", assertions: ["re-derived under execution"], evidenceRefs: ["exec-log"] }]
  });
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "memory", id: subjectId },
    reason: "execution oracle re-derived the claim",
    groundTruthReceipts: [receipt]
  });
}

function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, targetId: string): void {
  log.append({ kind: "promote", scope, producer: producer(), targetEventId: targetId, promotionDecision: promoteDecision(targetId) });
}

function fixedClock(): () => string {
  let tick = 0;
  return () => `2026-07-02T00:00:${String(tick++ % 60).padStart(2, "0")}.000Z`;
}

function fileLog(now?: () => string): { log: MemoryEventLog; filePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "omega-mmg-"));
  const filePath = join(dir, "events.jsonl");
  return { log: createMemoryEventLog({ filePath, ...(now !== undefined ? { now } : {}) }), filePath };
}

function observe(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string, data?: Record<string, string>) {
  return log.append({ kind: "observe", scope, producer: producer(), content: { text, ...(data !== undefined ? { data } : {}) } });
}

function expectMgmtCode(fn: () => unknown, code: MemoryMgmtErrorCode): void {
  try {
    fn();
    throw new Error(`expected MemoryMgmtError ${code} but no error was thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryMgmtError);
    expect((error as MemoryMgmtError).code).toBe(code);
  }
}

// --- 4D.1 consolidation ------------------------------------------------------------------------

describe("runConsolidationCycle - rest cycles over a real file-backed log", () => {
  it("emits ONE unverified candidate per repeated group with lineage and a receipt-shaped report", () => {
    const scope = agentScope();
    const { log } = fileLog(fixedClock());
    const a = observe(log, scope, "the build passes on node 23");
    const b = observe(log, scope, "the build passes on node 23");
    const c = observe(log, scope, "the build passes on node 23");
    observe(log, scope, "a one-off unique note");

    const report = runConsolidationCycle(log, { scope, now: fixedClock() });

    expect(report.cycleId).toMatch(/^mcyc_/);
    expect(report.scopeId).toBe(scope.id);
    expect(report.scanned).toBe(4);
    expect(report.startedAt).toBeTruthy();
    expect(report.finishedAt).toBeTruthy();
    expect(report.contradictionClusters).toHaveLength(0);
    expect(report.consolidatedCandidates).toHaveLength(1);

    const candidate = report.consolidatedCandidates[0]!;
    expect([...candidate.consolidatedFrom].sort()).toEqual([a.id, b.id, c.id].sort());

    const summary = log.getEvent(candidate.eventId);
    expect(summary?.kind).toBe("observe");
    expect(summary?.producer.source).toBe("consolidation");
    expect(summary?.metadata?.consolidatedFrom).toEqual(candidate.consolidatedFrom);
    expect(summary?.metadata?.cycle).toBe(report.cycleId);
    // THE LAW: consolidation never creates durable truth; the candidate starts unverified.
    expect(log.effectiveTier(candidate.eventId)).toBe("unverified");
  });

  it("is idempotent per cycle window, including across a hard restart (fresh log instance)", () => {
    const scope = agentScope();
    const { log, filePath } = fileLog(fixedClock());
    observe(log, scope, "repeated fact");
    observe(log, scope, "repeated fact");

    const first = runConsolidationCycle(log, { scope, now: fixedClock() });
    expect(first.consolidatedCandidates).toHaveLength(1);
    const lengthAfterFirst = log.list().length;

    const rerun = runConsolidationCycle(log, { scope, now: fixedClock() });
    expect(rerun.consolidatedCandidates).toHaveLength(0);
    expect(log.list().length).toBe(lengthAfterFirst);

    // Restart: rehydrate from the same file; lineage must survive and still suppress re-emission.
    const reloaded = createMemoryEventLog({ filePath });
    const afterRestart = runConsolidationCycle(reloaded, { scope, now: fixedClock() });
    expect(afterRestart.consolidatedCandidates).toHaveLength(0);
    expect(reloaded.list().length).toBe(lengthAfterFirst);
    expect(reloaded.verifyChain().ok).toBe(true);
  });

  it("re-opens a group when a late repeat arrives, citing the FULL group once", () => {
    const scope = agentScope();
    const { log } = fileLog(fixedClock());
    const a = observe(log, scope, "repeated fact");
    const b = observe(log, scope, "repeated fact");
    runConsolidationCycle(log, { scope, now: fixedClock() });

    const late = observe(log, scope, "repeated fact");
    const second = runConsolidationCycle(log, { scope, now: fixedClock() });
    expect(second.consolidatedCandidates).toHaveLength(1);
    expect([...second.consolidatedCandidates[0]!.consolidatedFrom].sort()).toEqual([a.id, b.id, late.id].sort());

    const third = runConsolidationCycle(log, { scope, now: fixedClock() });
    expect(third.consolidatedCandidates).toHaveLength(0);
  });

  it("reports contradiction clusters (conflicts_with) and withholds candidates for contested groups", () => {
    const scope = agentScope();
    const { log } = fileLog(fixedClock());
    const pass1 = observe(log, scope, "build passes on node 23", { subject: "build-status" });
    const pass2 = observe(log, scope, "build passes on node 23", { subject: "build-status" });
    const fail1 = observe(log, scope, "build FAILS on node 23", { subject: "build-status" });
    const before = log.list().length;

    const report = runConsolidationCycle(log, { scope, now: fixedClock() });

    expect(report.contradictionClusters).toHaveLength(1);
    const cluster = report.contradictionClusters[0]!;
    expect(cluster.subjectKey).toBe("build-status");
    expect(cluster.relation).toBe("conflicts_with");
    expect(cluster.eventIds).toEqual([pass1.id, pass2.id, fail1.id]);
    expect(cluster.fingerprints).toHaveLength(2);

    // Contested groups resolve first: no candidate emitted, nothing appended.
    expect(report.consolidatedCandidates).toHaveLength(0);
    expect(log.list().length).toBe(before);
  });

  it("never consolidates deleted or redacted inputs (no resurrection channel)", () => {
    const scope = agentScope();
    const { log } = fileLog(fixedClock());
    const keep = observe(log, scope, "secret-ish repeated");
    const gone = observe(log, scope, "secret-ish repeated");
    log.append({ kind: "delete", scope, producer: producer(), targetEventId: gone.id, reason: "cleanup" });
    const hidden = observe(log, scope, "secret-ish repeated");
    log.append({ kind: "redact", scope, producer: producer(), targetEventId: hidden.id, reason: "pii" });

    const report = runConsolidationCycle(log, { scope, now: fixedClock() });
    // Only `keep` remains eligible - a group of one emits nothing.
    expect(report.consolidatedCandidates).toHaveLength(0);
    expect(log.getEvent(keep.id)).toBeDefined();
  });

  it("candidates reach durable ONLY through a real promotion (the gate stays the gate)", () => {
    const scope = agentScope();
    const { log } = fileLog(fixedClock());
    observe(log, scope, "verified pattern");
    observe(log, scope, "verified pattern");
    const report = runConsolidationCycle(log, { scope, now: fixedClock() });
    const candidateId = report.consolidatedCandidates[0]!.eventId;

    expect(log.effectiveTier(candidateId)).toBe("unverified");
    promote(log, scope, candidateId);
    expect(log.effectiveTier(candidateId)).toBe("durable");
  });
});

// --- 4D.6 retention ----------------------------------------------------------------------------

describe("applyRetentionPolicy - governed sweeps via the log's own tombstone verbs", () => {
  const NOW = "2026-07-02T12:00:00.000Z";
  const OLD = "2026-01-01T00:00:00.000Z";
  const DAY_MS = 24 * 60 * 60 * 1000;

  function agedLog() {
    const { log, filePath } = fileLog();
    const scope = agentScope();
    const old = log.append({ kind: "observe", scope, producer: producer(), recordedAt: OLD, content: { text: "stale note" } });
    const fresh = log.append({ kind: "observe", scope, producer: producer(), recordedAt: NOW, content: { text: "fresh note" } });
    return { log, filePath, scope, old, fresh };
  }

  it("dry run reports the exact partition without mutating the log", () => {
    const { log, old, fresh } = agedLog();
    const before = log.list().length;

    const report = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * DAY_MS } } }, { now: () => NOW, dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.examined).toEqual([old.id, fresh.id]);
    expect(report.tombstoned).toEqual([old.id]);
    expect(report.skipped).toEqual([fresh.id]);
    expect(report.exempt).toEqual([]);
    expect(log.list().length).toBe(before);
    expect(log.isDeleted(old.id)).toBe(false);
    expect(log.listTombstones()).toHaveLength(0);
  });

  it("real run tombstones past-retention events and the deletion survives a hard restart", () => {
    const { log, filePath, old, fresh } = agedLog();

    const report = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * DAY_MS } } }, { now: () => NOW });

    expect(report.dryRun).toBe(false);
    expect(report.tombstoned).toEqual([old.id]);
    expect(log.isDeleted(old.id)).toBe(true);
    expect(log.isDeleted(fresh.id)).toBe(false);
    const tombstone = log.listTombstones().find((entry) => entry.targetEventId === old.id);
    expect(tombstone?.kind).toBe("delete");
    expect(tombstone?.reason).toContain("retention policy (agent)");
    expect(tombstone?.reason).toContain("maxAgeMs");

    const reloaded = createMemoryEventLog({ filePath });
    expect(reloaded.isDeleted(old.id)).toBe(true);
    expect(reloaded.verifyChain().ok).toBe(true);
  });

  it("exempts promoted (durable) events by default and sweeps them only under includePromoted", () => {
    const { log } = fileLog();
    const durable = log.append({ kind: "claim", scope: agentScope(), producer: producer(), recordedAt: OLD, content: { text: "verified old truth" } });
    promote(log, agentScope(), durable.id);
    const stale = log.append({ kind: "observe", scope: agentScope(), producer: producer(), recordedAt: OLD, content: { text: "unverified old note" } });

    const policy = { rules: { agent: { maxAgeMs: 30 * DAY_MS } } };
    const report = applyRetentionPolicy(log, policy, { now: () => NOW });
    expect(report.exempt).toEqual([durable.id]);
    expect(report.tombstoned).toEqual([stale.id]);
    expect(log.isDeleted(durable.id)).toBe(false);
    expect(log.isDeleted(stale.id)).toBe(true);

    // Explicit compliance-schedule override: promoted knowledge is now in scope.
    const override = applyRetentionPolicy(log, { ...policy, includePromoted: true }, { now: () => NOW });
    expect(override.tombstoned).toEqual([durable.id]);
    expect(log.isDeleted(durable.id)).toBe(true);
  });

  it("maxEvents keeps the newest N of each scope and sweeps the overflow", () => {
    const { log } = fileLog(fixedClock());
    const scope = sessionScope();
    const ids = [1, 2, 3, 4, 5].map((n) => observe(log, scope, `scratch ${n}`).id);

    const report = applyRetentionPolicy(log, { rules: { session: { maxEvents: 2 } } }, { now: () => NOW });
    expect(report.tombstoned).toEqual([ids[0], ids[1], ids[2]]);
    expect(report.skipped).toEqual([ids[3], ids[4]]);
    expect(log.isDeleted(ids[4]!)).toBe(false);
  });

  it("tierFloor durable sweeps unverified events while leaving durable ones retained", () => {
    const { log } = fileLog(fixedClock());
    const scope = agentScope();
    const durable = observe(log, scope, "durable fact");
    promote(log, scope, durable.id);
    const unverified = observe(log, scope, "unverified fact");

    const report = applyRetentionPolicy(log, { rules: { agent: { tierFloor: "durable" } } }, { now: () => NOW });
    expect(report.tombstoned).toEqual([unverified.id]);
    expect(report.skipped).toEqual([durable.id]); // at/above the floor: not past retention at all
    expect(log.isDeleted(durable.id)).toBe(false);
  });

  it("fails closed on an invalid policy", () => {
    const { log } = fileLog(fixedClock());
    expectMgmtCode(() => applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: -1 } } }, { now: () => NOW }), "MMG_INVALID_POLICY");
    expectMgmtCode(() => applyRetentionPolicy(log, { rules: { agent: { maxEvents: 1.5 } } }, { now: () => NOW }), "MMG_INVALID_POLICY");
  });
});

// --- 4D.5 export / backup ----------------------------------------------------------------------

describe("exportScope / importBundle - versioned bundles, fail-closed restore", () => {
  const SECRET = "leaked secret token abc123";

  function seededLog() {
    const { log, filePath } = fileLog(fixedClock());
    const scope = agentScope();
    const durable = log.append({ kind: "claim", scope, producer: producer(), content: { text: "verified: capital of France is Paris" } });
    promote(log, scope, durable.id);
    const plain = observe(log, scope, "plain working note");
    const secret = observe(log, scope, SECRET);
    log.append({ kind: "redact", scope, producer: producer(), targetEventId: secret.id, reason: "secret leaked" });
    const gone = observe(log, scope, "note to forget entirely");
    log.append({ kind: "delete", scope, producer: producer(), targetEventId: gone.id, reason: "erasure request" });
    return { log, filePath, scope, durable, plain, secret, gone };
  }

  it("exports a self-describing bundle: redacted stays redacted, deleted stays deleted, chain embedded", () => {
    const { log, scope, durable, plain, secret, gone } = seededLog();

    const bundle = exportScope(log, scope, { now: fixedClock() });
    expect(bundle.formatVersion).toBe(OMEGA_MEMORY_EXPORT_FORMAT_VERSION);
    expect(bundle.chainVerification.ok).toBe(true);
    expect(bundle.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.events.map((event) => event.id).sort()).toEqual([durable.id, plain.id].sort());
    expect(bundle.events.find((event) => event.id === durable.id)?.tier).toBe("durable");
    expect(bundle.tombstones.map((t) => t.targetEventId).sort()).toEqual([secret.id, gone.id].sort());
    expect(JSON.stringify(bundle)).not.toContain(SECRET);

    const withRedacted = exportScope(log, scope, { includeRedacted: true, now: fixedClock() });
    const redactedRecord = withRedacted.events.find((event) => event.id === secret.id);
    expect(redactedRecord?.redacted).toBe(true);
    expect(redactedRecord?.content).toBeUndefined();
    expect(JSON.stringify(withRedacted)).not.toContain(SECRET); // content NEVER resurrected
  });

  it("round-trips through import onto a fresh file-backed log as unverified write-path candidates", () => {
    const { log, scope, durable, secret } = seededLog();
    const bundle = exportScope(log, scope, { includeRedacted: true, now: fixedClock() });
    // A backup's life is a file: the bundle must survive a JSON round trip intact.
    const rehydrated = JSON.parse(JSON.stringify(bundle)) as MemoryExportBundle;

    const dir = mkdtempSync(join(tmpdir(), "omega-mmg-sink-"));
    const sinkPath = join(dir, "restored.jsonl");
    const sink = createMemoryEventLog({ filePath: sinkPath, now: fixedClock() });

    const report = importBundle(sink, rehydrated, { as: "restore", now: fixedClock() });
    expect(report.importedEventIds).toHaveLength(2);
    expect(report.skippedRedacted).toEqual([secret.id]);
    expect(report.tombstoneAttestations).toBe(2);

    for (const id of report.importedEventIds) {
      const event = sink.getEvent(id)!;
      expect(event.producer.source).toBe("import");
      // THE LAW: tiers never travel; even the source-durable claim re-enters unverified.
      expect(sink.effectiveTier(id)).toBe("unverified");
      expect((event.metadata?.importedFrom as unknown as { sourceEventId?: string })?.sourceEventId).toBeTruthy();
    }
    const sourceIds = report.importedEventIds.map(
      (id) => (sink.getEvent(id)!.metadata?.importedFrom as unknown as { sourceEventId: string }).sourceEventId
    );
    expect(sourceIds).toContain(durable.id);
    expect(sink.verifyChain().ok).toBe(true);

    // Restart the sink: restored candidates persist and the secret is nowhere in the file.
    const reloaded = createMemoryEventLog({ filePath: sinkPath });
    expect(reloaded.list()).toHaveLength(2);
    expect(reloaded.verifyChain().ok).toBe(true);
    expect(readFileSync(sinkPath, "utf8")).not.toContain(SECRET);
  });

  it("refuses a tampered bundle fail-closed: nothing is appended to the sink", () => {
    const { log, scope } = seededLog();
    const bundle = exportScope(log, scope, { now: fixedClock() });
    const tampered = JSON.parse(JSON.stringify(bundle)) as { events: Array<{ content?: { text?: string } }> };
    tampered.events[0]!.content = { text: "TAMPERED CONTENT" };

    const sink = createMemoryEventLog({});
    expectMgmtCode(() => importBundle(sink, tampered as unknown as MemoryExportBundle, { as: "restore" }), "MMG_BUNDLE_TAMPERED");
    expect(sink.list()).toHaveLength(0);
  });

  it("refuses unsupported versions, unsupported modes, and a source chain broken at export time", () => {
    const { log, scope, filePath } = seededLog();
    const bundle = exportScope(log, scope, { now: fixedClock() });
    const sink = createMemoryEventLog({});

    expectMgmtCode(
      () => importBundle(sink, { ...bundle, formatVersion: "omega-memory-export/v999" } as unknown as MemoryExportBundle, { as: "restore" }),
      "MMG_UNSUPPORTED_FORMAT"
    );
    expectMgmtCode(
      () => importBundle(sink, bundle, { as: "copy" } as unknown as { as: "restore" }),
      "MMG_UNSUPPORTED_IMPORT_MODE"
    );

    // Tamper the SOURCE log's file, reload, export: the bundle honestly embeds the broken chain.
    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    const edited = JSON.parse(lines[0]!) as { content: { text: string } };
    edited.content.text = "SOURCE-TAMPERED";
    lines[0] = JSON.stringify(edited);
    writeFileSync(filePath, `${lines.join("\n")}\n`);
    const brokenLog = createMemoryEventLog({ filePath });
    const brokenBundle = exportScope(brokenLog, scope, { now: fixedClock() });
    expect(brokenBundle.chainVerification.ok).toBe(false);
    expectMgmtCode(() => importBundle(sink, brokenBundle, { as: "restore" }), "MMG_SOURCE_CHAIN_BROKEN");
    expect(sink.list()).toHaveLength(0);
  });
});
