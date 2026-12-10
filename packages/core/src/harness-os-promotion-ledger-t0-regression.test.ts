import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGroundTruthReceipt, createMemoryScopeRef, createPromotionDecision } from "./harness-os-contracts.js";
import { decideRollback } from "./harness-os-promotion-kernel.js";
import { createMemoryEventLog } from "./harness-os-memory-event-log.js";
import { createRealityHarness, createRealityOracle } from "./harness-os-reality-harness.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createHarnessOsPromotionApi, readEffectivePromotionStatus } from "./harness-os/runtime/promotion-rollback.js";
import { createVerifiedMemoryPromotion } from "./harness-os/runtime/verified-memory-promotion.js";

const NOW = new Date(1_700_000_000_000).toISOString();
const clock = () => NOW;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function file() { const dir = mkdtempSync(join(tmpdir(), "hpromo-t0-")); dirs.push(dir); return join(dir, "decisions.jsonl"); }
function promote(id: string) {
  const subject = { kind: "tool", id };
  return createPromotionDecision({
    decision: "promote", subject, reason: "fixture evidence", decidedAt: NOW,
    groundTruthReceipts: [createGroundTruthReceipt({
      generatedAt: NOW, subject,
      verifier: { id: "objective-check", kind: "execution", trustTier: "strong", independent: true },
      checks: [{ id: "check", status: "passed", assertions: ["fixture assertion"] }]
    })]
  });
}

describe("HPROMO T0 ledger ordering and evidence integrity", () => {
  it("two already-open ledger writers cannot fork the same promotion chain", () => {
    const filePath = file();
    const first = createPromotionLedger(clock, { filePath });
    const second = createPromotionLedger(clock, { filePath });
    first.record(promote("proposal-a"));
    second.record(promote("proposal-b"));
    first.record(promote("proposal-c"));
    const reloaded = createPromotionLedger(clock, { filePath });
    expect(reloaded.size()).toBe(3);
    expect(reloaded.verifyChain()).toMatchObject({ valid: true, checkedEntries: 3 });
  });
  it("detects tampering with an interior receipt check after restart", () => {
    const filePath = file();
    const ledger = createPromotionLedger(clock, { filePath });
    ledger.record(promote("proposal-a"));
    ledger.record(promote("proposal-b"));
    const records = readFileSync(filePath, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    records[0].decision.groundTruthReceipts[0].checks[0].assertions = ["changed fixture assertion"];
    writeFileSync(filePath, records.map(row => JSON.stringify(row)).join("\n") + "\n");
    expect(createPromotionLedger(clock, { filePath }).verifyChain()).toMatchObject({ valid: false, brokenAtSeq: 0, reason: "content_hash_mismatch" });
  });
  it("does not apply a rollback marker recorded before its target promotion", () => {
    const ledger = createPromotionLedger(clock);
    const target = promote("proposal-a");
    ledger.record(decideRollback({ subject: target.subject, rolledBackDecisionId: target.id, actor: "reviewer", reason: "earlier marker", now: clock }));
    ledger.record(target);
    expect(readEffectivePromotionStatus(ledger.list(), target.id)?.rolledBack).toBe(false);
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
    const rollback = api.rollback(target.id, { actor: "reviewer", reason: "later revocation" });
    expect(readEffectivePromotionStatus(ledger.list(), target.id)).toMatchObject({ rolledBack: true, rolledBackByDecisionId: rollback.id });
    expect(ledger.size()).toBe(3);
    expect(ledger.verifyChain().valid).toBe(true);
    expect(() => api.rollback(target.id, { actor: "reviewer", reason: "duplicate revocation" })).toThrow(/already rolled back/);
    expect(ledger.size()).toBe(3);
  });
  it("the rollback API can revoke a promotion even when its id was preplayed", () => {
    const ledger = createPromotionLedger(clock);
    const target = promote("proposal-preplay");
    ledger.record(decideRollback({ subject: target.subject, rolledBackDecisionId: target.id, actor: "reviewer", reason: "earlier marker", now: clock }));
    ledger.record(target);
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
    const rollback = api.rollback(target.id, { actor: "reviewer", reason: "actual later revocation" });
    expect(readEffectivePromotionStatus(ledger.list(), target.id)).toMatchObject({ rolledBack: true, rolledBackByDecisionId: rollback.id });
    expect(ledger.list().map(entry => entry.decision.id)).toEqual([ledger.list()[0]!.decision.id, target.id, rollback.id]);
    expect(ledger.verifyChain()).toMatchObject({ valid: true, checkedEntries: 3 });
  });
  it("a later rollback revokes only the named promotion and retains the receipt", () => {
    const ledger = createPromotionLedger(clock);
    const first = ledger.record(promote("proposal-a"));
    const second = ledger.record(promote("proposal-a"));
    createHarnessOsPromotionApi({ ledger, nowIso: clock }).rollback(first.id, { actor: "reviewer", reason: "refuted revision" });
    expect(readEffectivePromotionStatus(ledger.list(), first.id)?.rolledBack).toBe(true);
    expect(readEffectivePromotionStatus(ledger.list(), second.id)?.rolledBack).toBe(false);
    expect(ledger.list()[0]!.decision.groundTruthReceipts).toHaveLength(1);
    expect(ledger.verifyChain().valid).toBe(true);
  });
});

function memoryFixture(onVerify?: (id: string) => void) {
  const memory = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "fixture-scope", scope: "session", sessionId: "fixture-session" });
  const producer = { id: "writer", source: "runtime" as const };
  const accepted = memory.append({ kind: "observe", scope, producer, content: { text: "fixture accepted claim" } });
  const refused = memory.append({ kind: "observe", scope, producer, content: { text: "fixture refused claim" } });
  const ledger = createPromotionLedger(clock);
  const reality = createRealityHarness({ now: () => Date.parse(NOW), oracles: [createRealityOracle({
    id: "objective-memory-check", kind: "execution", trustTier: "strong", independent: true,
    run: async ({ subject }) => {
      onVerify?.(subject.id);
      await Promise.resolve();
      return { checks: [{ id: "check", status: subject.id === accepted.id ? "passed" : "failed", assertions: ["fixture-only check"] }] };
    }
  })] });
  return { memory, scope, producer, accepted, refused, ledger, promote: createVerifiedMemoryPromotion({ memory, ledger, reality, nowIso: clock }) };
}

describe("HPROMO T0 verified-memory interleavings (fixture oracles, no subprocess)", () => {
  it("concurrent accepted and refused proposals cannot exchange decisions or memory tiers", async () => {
    const f = memoryFixture();
    const attempt = (eventId: string) => f.promote({ eventId, producer: { id: "promoter" }, verifyCommand: ["fixture-only"] });
    const outcomes = await Promise.allSettled([attempt(f.accepted.id), attempt(f.refused.id)]);
    expect(outcomes.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(f.memory.effectiveTier(f.accepted.id)).toBe("durable");
    expect(f.memory.effectiveTier(f.refused.id)).toBe("unverified");
    expect(f.ledger.size()).toBe(2);
    expect(f.ledger.verifyChain().valid).toBe(true);
  });
  it("deletion while verification is in flight prevents a successful promotion return", async () => {
    const f = memoryFixture();
    const pending = f.promote({ eventId: f.accepted.id, producer: { id: "promoter" }, verifyCommand: ["fixture-only"] });
    f.memory.append({ kind: "delete", scope: f.scope, producer: f.producer, targetEventId: f.accepted.id, reason: "fixture deletion during await" });
    await expect(pending).rejects.toThrow();
    expect(f.memory.isDeleted(f.accepted.id)).toBe(true);
    expect(f.memory.list().filter(event => event.kind === "promote")).toHaveLength(0);
  });
});
