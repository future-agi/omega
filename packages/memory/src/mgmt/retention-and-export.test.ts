/**
 * Retention (4D.6) and export / import (4D.5) on a real event log: the policy must delete exactly what
 * is past retention through the log's own tombstone verb, spare promoted events unless told otherwise,
 * and a backup must never resurrect redacted content or accept a tampered bundle.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef
} from "../contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import { canonicalSha256 } from "./types.js";
import { applyRetentionPolicy, exportScope, importBundle, MemoryMgmtError } from "./index.js";
import { withoutGeneratedTokens } from "../testing/strip-generated-tokens.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

const NOW = "2026-07-10T00:00:00.000Z";
const day = 86_400_000;
const producer = { id: "worker", source: "learning" as const, agentId: "a1" };
const agent = (id = "scope-a1"): OmegaMemoryScopeRef => createMemoryScopeRef({ id, scope: "agent", orgId: "acme", agentId: "a1" });
const session = (): OmegaMemoryScopeRef => createMemoryScopeRef({ id: "scope-s1", scope: "session", orgId: "acme", agentId: "a1", sessionId: "s1" });

function observe(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string, ageDays: number): string {
  return log.append({
    kind: "observe", scope, producer, content: { text },
    recordedAt: new Date(Date.parse(NOW) - ageDays * day).toISOString()
  }).id;
}
function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, id: string): void {
  const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["exec-log"] });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id }, contract,
    verifier: { id: "exec", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c", status: "passed", assertions: ["re-derived"], evidenceRefs: ["exec-log"] }]
  });
  log.append({
    kind: "promote", scope, producer, targetEventId: id,
    promotionDecision: createPromotionDecision({ decision: "promote", subject: { kind: "memory", id }, reason: "verified", groundTruthReceipts: [receipt] })
  });
}
const newLog = () => createMemoryEventLog({ now: () => NOW });

describe("applyRetentionPolicy", () => {
  it("tombstones only what is past maxAge, exempts promoted events, and a dry run reports the same partition without writing", () => {
    const log = newLog();
    const scope = agent();
    const old = observe(log, scope, "old scratch", 40);
    const fresh = observe(log, scope, "fresh note", 1);
    const oldPromoted = observe(log, scope, "old but verified", 90);
    promote(log, scope, oldPromoted);
    const sizeBefore = log.list().length;

    const dry = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * day } } }, { dryRun: true, now: () => NOW });
    expect(dry).toMatchObject({ dryRun: true, tombstoned: [old], exempt: [oldPromoted], skipped: [fresh] });
    expect(log.list()).toHaveLength(sizeBefore);
    expect(log.isDeleted(old)).toBe(false);

    const real = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * day } } }, { now: () => NOW });
    expect({ tombstoned: real.tombstoned, exempt: real.exempt, skipped: real.skipped }).toEqual({ tombstoned: [old], exempt: [oldPromoted], skipped: [fresh] });
    expect(log.isDeleted(old)).toBe(true);
    expect(log.isDeleted(oldPromoted)).toBe(false);
    expect(log.isDeleted(fresh)).toBe(false);
    expect(log.listTombstones().find((t) => t.targetEventId === old)?.reason).toContain("maxAgeMs");
    expect(log.verifyChain().ok).toBe(true);

    // The sweep is idempotent: a deleted event is never examined again.
    expect(applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 30 * day } } }, { now: () => NOW }).tombstoned).toEqual([]);
  });

  it("includePromoted:true is the explicit opt-in that sweeps verified knowledge too", () => {
    const log = newLog();
    const scope = agent();
    const promoted = observe(log, scope, "verified and old", 90);
    promote(log, scope, promoted);
    const report = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: day } }, includePromoted: true }, { now: () => NOW });
    expect(report.tombstoned).toEqual([promoted]);
    expect(log.isDeleted(promoted)).toBe(true);
  });

  it("maxEvents keeps the newest N of each scope, tierFloor sweeps unverified events, and scope kinds without a rule are never touched", () => {
    const log = newLog();
    const a = agent();
    const ids = [1, 2, 3, 4].map((n) => observe(log, a, `note ${n}`, 5 - n));
    const sessionEvent = observe(log, session(), "session note", 400);
    const capped = applyRetentionPolicy(log, { rules: { agent: { maxEvents: 2 } } }, { now: () => NOW });
    expect(capped.tombstoned.sort()).toEqual([ids[0]!, ids[1]!].sort());
    expect(log.isDeleted(ids[2]!)).toBe(false);
    expect(log.isDeleted(ids[3]!)).toBe(false);
    expect(log.isDeleted(sessionEvent)).toBe(false);

    const floor = applyRetentionPolicy(log, { rules: { agent: { tierFloor: "durable" } } }, { now: () => NOW });
    expect(floor.tombstoned.sort()).toEqual([ids[2]!, ids[3]!].sort());
  });

  it("control events are never examined, so the compliance trail outlives the content it deleted", () => {
    const log = newLog();
    const scope = agent();
    const id = observe(log, scope, "old", 100);
    applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: day } } }, { now: () => NOW });
    const second = applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 0 } } }, { now: () => NOW });
    expect(second.examined).toEqual([]);
    expect(log.list().filter((e) => e.kind === "delete")).toHaveLength(1);
    expect(log.isDeleted(id)).toBe(true);
  });

  it("an invalid policy or clock is refused with a typed error before anything is written", () => {
    const log = newLog();
    observe(log, agent(), "x", 100);
    const code = (fn: () => unknown) => {
      try { fn(); } catch (e) { return (e as MemoryMgmtError).code; }
      return "none";
    };
    expect(code(() => applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: -1 } } }))).toBe("MMG_INVALID_POLICY");
    expect(code(() => applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: Number.NaN } } }))).toBe("MMG_INVALID_POLICY");
    expect(code(() => applyRetentionPolicy(log, { rules: { agent: { maxEvents: 1.5 } } }))).toBe("MMG_INVALID_POLICY");
    expect(code(() => applyRetentionPolicy(log, { rules: { agent: { tierFloor: "gold" as never } } }))).toBe("MMG_INVALID_POLICY");
    expect(code(() => applyRetentionPolicy(log, undefined as never))).toBe("MMG_INVALID_POLICY");
    expect(code(() => applyRetentionPolicy(log, { rules: { agent: { maxAgeMs: 1 } } }, { now: () => "not a time" }))).toBe("MMG_INVALID_POLICY");
    expect(log.list().filter((e) => e.kind === "delete")).toEqual([]);
  });
});

describe("exportScope and importBundle", () => {
  function sourceLog() {
    const log = newLog();
    const scope = agent();
    const keep = observe(log, scope, "keep this fact", 3);
    const secret = observe(log, scope, "the vault code is 7741", 2);
    const gone = observe(log, scope, "deleted fact", 2);
    const other = observe(log, agent("scope-other"), "someone else's fact", 2);
    log.append({ kind: "redact", scope, producer, targetEventId: secret, reason: "pii" });
    log.append({ kind: "delete", scope, producer, targetEventId: gone, reason: "wrong" });
    promote(log, scope, keep);
    return { log, scope, keep, secret, gone, other };
  }

  it("exports one scope: deleted events omitted, redacted ones content-free and only on request, removals attested, chain proven", () => {
    const { log, scope, keep, secret, gone, other } = sourceLog();
    const bundle = exportScope(log, scope, { now: () => NOW });
    expect(bundle.events.map((e) => e.id)).toEqual([keep]);
    expect(bundle.events[0]).toMatchObject({ tier: "durable", content: { text: "keep this fact" }, redacted: false });
    expect(withoutGeneratedTokens(JSON.stringify(bundle))).not.toContain("7741");
    expect(JSON.stringify(bundle)).not.toContain("someone else");
    expect(bundle.tombstones.map((t) => t.targetEventId).sort()).toEqual([secret, gone].sort());
    expect(bundle.chainVerification.ok).toBe(true);
    expect(bundle.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(other).toBeDefined();

    const withRedacted = exportScope(log, scope, { now: () => NOW, includeRedacted: true });
    const redacted = withRedacted.events.find((e) => e.id === secret);
    expect(redacted).toMatchObject({ redacted: true });
    expect(redacted?.content).toBeUndefined();
    expect(withoutGeneratedTokens(JSON.stringify(withRedacted))).not.toContain("7741"); // even the raw chained line's content is not exported

    expect(() => exportScope(log, { ...scope, id: "  " })).toThrow(MemoryMgmtError);
  });

  it("import re-enters every event as a fresh unverified candidate with lineage; tiers never travel; redacted content stays withheld", () => {
    const { log, scope, keep } = sourceLog();
    const bundle = exportScope(log, scope, { now: () => NOW, includeRedacted: true });
    const sink = newLog();
    const report = importBundle(sink, JSON.parse(JSON.stringify(bundle)), { as: "restore", now: () => NOW });
    expect(report.importedEventIds).toHaveLength(1);
    expect(report.skippedRedacted).toHaveLength(1);
    expect(report.tombstoneAttestations).toBe(2);
    const imported = sink.getEvent(report.importedEventIds[0]!)!;
    expect(imported.content).toEqual({ text: "keep this fact" });
    expect(imported.id).not.toBe(keep);
    expect(sink.effectiveTier(imported.id)).toBe("unverified"); // was durable at the source
    expect(imported.producer.source).toBe("import");
    expect(imported.metadata).toMatchObject({ importedFrom: { sourceEventId: keep, sourceTier: "durable" } });
    expect(withoutGeneratedTokens(JSON.stringify(sink.list()))).not.toContain("7741");
  });

  it("refuses, writing nothing, a tampered bundle, a bundle cut from a broken chain, a wrong format, a wrong mode and a malformed bundle", () => {
    const { log, scope } = sourceLog();
    const bundle = exportScope(log, scope, { now: () => NOW });
    const sink = newLog();
    const code = (fn: () => unknown) => {
      try { fn(); } catch (e) { return (e as MemoryMgmtError).code; }
      return "none";
    };
    const tampered = JSON.parse(JSON.stringify(bundle));
    tampered.events[0].content = { text: "forged" };
    expect(code(() => importBundle(sink, tampered, { as: "restore" }))).toBe("MMG_BUNDLE_TAMPERED");
    expect(code(() => importBundle(sink, { ...bundle, formatVersion: 99 } as never, { as: "restore" }))).toBe("MMG_UNSUPPORTED_FORMAT");
    expect(code(() => importBundle(sink, bundle, { as: "merge" as never }))).toBe("MMG_UNSUPPORTED_IMPORT_MODE");
    expect(code(() => importBundle(sink, { events: [] } as never, { as: "restore" }))).toBe("MMG_INVALID_BUNDLE");
    expect(code(() => importBundle(sink, undefined as never, { as: "restore" }))).toBe("MMG_INVALID_BUNDLE");
    // Re-hash honestly so only the chain flag, not the integrity hash, is what refuses it.
    const { bundleHash: _drop, ...honest } = bundle;
    const brokenBody = { ...honest, chainVerification: { ok: false, reason: "hash mismatch", brokenAtSeq: 3 } };
    const broken = { ...brokenBody, bundleHash: canonicalSha256(brokenBody) };
    expect(code(() => importBundle(sink, broken as never, { as: "restore" }))).toBe("MMG_SOURCE_CHAIN_BROKEN");
    expect(sink.list()).toEqual([]);
  });

  it("a backup survives a file: export, write, read, import into a file-backed log, reload it", async () => {
    const { log, scope } = sourceLog();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-backup-"));
    dirs.push(dir);
    const file = path.join(dir, "bundle.json");
    await writeFile(file, JSON.stringify(exportScope(log, scope, { now: () => NOW })));
    const logFile = path.join(dir, "log.jsonl");
    const target = createMemoryEventLog({ filePath: logFile, now: () => NOW });
    const report = importBundle(target, JSON.parse(await readFile(file, "utf8")), { as: "restore" });
    expect(report.importedEventIds).toHaveLength(1);
    target.close?.();
    const reopened = createMemoryEventLog({ filePath: logFile, now: () => NOW });
    expect(reopened.list().map((e) => e.content)).toEqual([{ text: "keep this fact" }]);
    expect(reopened.verifyChain().ok).toBe(true);
  });
});
