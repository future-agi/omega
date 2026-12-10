import { fstatSync, fsyncSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import { createGroundTruthReceipt, type PromotionDecision } from "./harness-os-contracts.js";
import { readJsonlSync, runWithPersistenceSyncIoForTest } from "./harness-os/runtime/persistence.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createHarnessOsPromotionApi } from "./harness-os/runtime/promotion-rollback.js";

const clock = (): string => "2026-10-01T00:00:00.000Z";
const subject = { kind: "release", id: "candidate" };
const producer = { id: "producer" };

function withTempLedger(run: (filePath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "omega-promotion-tail-"));
  try {
    run(join(dir, "ledger.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function passingReceipt() {
  return createGroundTruthReceipt({
    id: "tail-recovery-receipt",
    subject,
    generatedAt: clock(),
    verifier: { id: "independent-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "release-check", status: "passed", assertions: ["deterministic fixture"] }]
  });
}

function expectRecovered(filePath: string, decisions: readonly PromotionDecision[], skipped: number): void {
  const reopened = createPromotionLedger(clock, { filePath });
  const entries = reopened.list();
  expect(isDeepStrictEqual(entries.map((entry) => entry.decision), decisions), "a fresh ledger recovers every acknowledged decision").toBe(true);
  expect(entries.every((entry, index) => entry.v === 2 && entry.seq === index), "recovered sequence numbers are contiguous").toBe(true);
  expect(entries.every((entry, index) => entry.prevHash === (index === 0 ? "genesis" : entries[index - 1]?.hash)), "the chain links across restarts").toBe(true);
  const verification = reopened.verifyChain();
  expect(verification.valid && verification.checkedEntries === decisions.length && verification.legacyPrefix === 0, "the recovered hash chain verifies").toBe(true);
  expect(readJsonlSync(filePath).skipped === skipped, "only the pre-existing torn fragment is skipped").toBe(true);
}

describe("promotion ledger torn-tail conservation", () => {
  it("P01 conserves the research repro refusal on a fresh ledger", () => {
    withTempLedger((filePath) => {
      writeFileSync(filePath, '{"v":2,', "utf8");
      const ledger = createPromotionLedger(clock, { filePath });
      const decision = createHarnessOsPromotionApi({ ledger }).decide({
        subject: { kind: "release", id: "candidate" },
        producer: { id: "producer" },
        receipts: []
      });
      expect(decision.decision === "needs_human", "missing evidence produces a refusal").toBe(true);
      expectRecovered(filePath, [decision], 1);
      expect(readFileSync(filePath, "utf8").startsWith('{"v":2,\n'), "the torn fragment is preserved on its own line").toBe(true);
    });
  });

  it("P02 conserves a promote immediately after the same torn tail", () => {
    withTempLedger((filePath) => {
      writeFileSync(filePath, '{"v":2,', "utf8");
      const ledger = createPromotionLedger(clock, { filePath });
      const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
      const decision = api.decide({ subject, producer, receipts: [passingReceipt()] });
      expect(decision.decision === "promote", "independent passing evidence permits promotion").toBe(true);
      expectRecovered(filePath, [decision], 1);
    });
  });

  it("P03 conserves multiple decisions and keeps chaining after reopening", () => {
    withTempLedger((filePath) => {
      writeFileSync(filePath, '{"v":2,', "utf8");
      const ledger = createPromotionLedger(clock, { filePath });
      const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
      const refusal = api.decide({ subject, producer, receipts: [] });
      const promotion = api.decide({ subject, producer, receipts: [passingReceipt()] });
      expect(refusal.decision === "needs_human" && promotion.decision === "promote", "both decision kinds are exercised").toBe(true);
      expectRecovered(filePath, [refusal, promotion], 1);

      const restarted = createPromotionLedger(clock, { filePath });
      const next = createHarnessOsPromotionApi({ ledger: restarted, nowIso: clock }).decide({ subject, producer, receipts: [] });
      expectRecovered(filePath, [refusal, promotion, next], 1);
    });
  });

  for (const initial of [undefined, "", '{"v":2,']) {
    const id = initial === undefined ? "P04 missing" : initial === "" ? "P05 empty" : "P06 torn";
    it(`${id}: both refusal and promote fsync before acknowledgment`, () => {
      withTempLedger((filePath) => {
        if (initial !== undefined) writeFileSync(filePath, initial, "utf8");
        const ledger = createPromotionLedger(clock, { filePath });
        const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
        const events: string[] = [];
        const decisions = runWithPersistenceSyncIoForTest({
          fsyncSync(fd) {
            const target = fstatSync(fd).isFile() ? "file" : "directory";
            fsyncSync(fd);
            events.push(target);
          }
        }, () => {
          const refusal = api.decide({ subject, producer, receipts: [] });
          events.push("refusal-ack");
          const promotion = api.decide({ subject, producer, receipts: [passingReceipt()] });
          events.push("promote-ack");
          return [refusal, promotion];
        });
        const firstSyncs = initial === undefined && process.platform !== "win32" ? ["file", "directory"] : ["file"];
        expect(isDeepStrictEqual(events, [...firstSyncs, "refusal-ack", "file", "promote-ack"]), "each decision waits for its required syncs").toBe(true);
        expect(decisions[0]?.decision === "needs_human" && decisions[1]?.decision === "promote", "both sync paths mint the expected decisions").toBe(true);
        expectRecovered(filePath, decisions, initial === '{"v":2,' ? 1 : 0);
      });
    });
  }

  it("P07 a file fsync error prevents acknowledgment and in-memory admission", () => {
    withTempLedger((filePath) => {
      writeFileSync(filePath, '{"v":2,', "utf8");
      const ledger = createPromotionLedger(clock, { filePath });
      const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
      const failure = new Error("injected file sync failure");
      let acknowledged = false;
      let propagated = false;
      try {
        runWithPersistenceSyncIoForTest({ fsyncSync: () => { throw failure; } }, () => {
          api.decide({ subject, producer, receipts: [] });
          acknowledged = true;
        });
      } catch (error) {
        propagated = error === failure;
      }
      expect(propagated && !acknowledged, "file sync failure is propagated before acknowledgment").toBe(true);
      expect(ledger.size() === 0 && ledger.list().length === 0, "failed durability is not admitted to memory").toBe(true);
      // Bytes may already be present after a failed sync; this is not a claim that the append rolled back.
    });
  });

  it.skipIf(process.platform === "win32")("P08 a first-create directory fsync error prevents acknowledgment", () => {
    withTempLedger((filePath) => {
      const ledger = createPromotionLedger(clock, { filePath });
      const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
      const failure = new Error("injected directory sync failure");
      let fileSynced = false;
      let acknowledged = false;
      let propagated = false;
      try {
        runWithPersistenceSyncIoForTest({
          fsyncSync(fd) {
            if (fstatSync(fd).isDirectory()) throw failure;
            fsyncSync(fd);
            fileSynced = true;
          }
        }, () => {
          api.decide({ subject, producer, receipts: [] });
          acknowledged = true;
        });
      } catch (error) {
        propagated = error === failure;
      }
      expect(fileSynced && propagated && !acknowledged, "directory sync failure follows file sync and prevents acknowledgment").toBe(true);
      expect(ledger.size() === 0 && ledger.list().length === 0, "failed first-create durability is not admitted to memory").toBe(true);
    });
  });
});
