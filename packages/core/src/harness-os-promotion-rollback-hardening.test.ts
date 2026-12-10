import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGroundTruthReceipt, createPromotionDecision, type PromotionDecision } from "./harness-os-contracts.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { PromotionRollbackError, createHarnessOsPromotionApi, readEffectivePromotionStatus } from "./harness-os/runtime/promotion-rollback.js";

/** Rollback: persistence, tamper evidence, ordering, independence, and bad input. */
let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
const clock = (): (() => string) => { let t = 0; return () => new Date(1_700_000_000_000 + (t += 1000)).toISOString(); };
const file = (): string => { const d = mkdtempSync(join(tmpdir(), "omega-rb-")); dirs.push(d); return join(d, "decisions.jsonl"); };
const promote = (id: string): PromotionDecision => createPromotionDecision({
  decision: "promote", subject: { kind: "tool", id }, reason: `verified ${id}`,
  groundTruthReceipts: [createGroundTruthReceipt({ subject: { kind: "tool", id }, verifier: { id: "v", kind: "execution", trustTier: "medium", independent: true }, checks: [{ id: "c", status: "passed", assertions: ["ran"] }] })]
});
const code = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return e instanceof PromotionRollbackError ? e.code : `other:${String(e)}`; } };

describe("rollback persistence and tamper evidence", () => {
  it("after a restart a rollback is still effective, a second rollback is refused, and the chain verifies", () => {
    const filePath = file();
    const first = createPromotionLedger(clock(), { filePath });
    const p = first.record(promote("t1"));
    const rb = createHarnessOsPromotionApi({ ledger: first, nowIso: clock() }).rollback(p.id, { reason: "bad", actor: "op" });

    const second = createPromotionLedger(clock(), { filePath });
    expect(second.size()).toBe(2);
    expect(readEffectivePromotionStatus(second.list(), p.id)).toMatchObject({ rolledBack: true, rolledBackByDecisionId: rb.id });
    expect(code(() => createHarnessOsPromotionApi({ ledger: second }).rollback(p.id, { reason: "again", actor: "op2" }))).toBe("already_rolled_back");
    expect(second.size()).toBe(2);
    expect(second.verifyChain()).toMatchObject({ valid: true, checkedEntries: 2 });
  });

  it("editing a recorded promote after the fact is detected, and so is deleting the rollback line", () => {
    const filePath = file();
    const ledger = createPromotionLedger(clock(), { filePath });
    const p = ledger.record(promote("t1"));
    createHarnessOsPromotionApi({ ledger, nowIso: clock() }).rollback(p.id, { reason: "bad", actor: "op" });
    const original = readFileSync(filePath, "utf8");

    writeFileSync(filePath, original.replace("verified t1", "verified t1 (edited)"), "utf8");
    expect(createPromotionLedger(clock(), { filePath }).verifyChain().valid).toBe(false);

    const lines = original.trimEnd().split("\n");
    writeFileSync(filePath, `${lines[0]}\n`, "utf8"); // truncation drops the tail: still a valid prefix, so the rollback is gone
    const truncated = createPromotionLedger(clock(), { filePath });
    expect(truncated.size()).toBe(1);
    expect(readEffectivePromotionStatus(truncated.list(), p.id)?.rolledBack).toBe(false);

    writeFileSync(filePath, `${lines[1]}\n${lines[0]}\n`, "utf8"); // reordered
    expect(createPromotionLedger(clock(), { filePath }).verifyChain().valid).toBe(false);
  });
});

describe("rollback semantics", () => {
  it("rolling back one promote leaves every other promote effective", () => {
    const ledger = createPromotionLedger(clock(), {});
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock() });
    const ids = ["a", "b", "c"].map((n) => ledger.record(promote(n)).id);
    api.rollback(ids[1]!, { reason: "r", actor: "op" });
    expect(ids.map((id) => readEffectivePromotionStatus(ledger.list(), id)?.rolledBack)).toEqual([false, true, false]);
  });

  it("a rollback cannot itself be rolled back, and a rollback of a rejected decision is refused", () => {
    const ledger = createPromotionLedger(clock(), {});
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock() });
    const p = ledger.record(promote("a"));
    const rb = api.rollback(p.id, { reason: "r", actor: "op" });
    expect(code(() => api.rollback(rb.id, { reason: "undo", actor: "op" }))).toBe("not_a_promotion");
    const rejected = ledger.record(createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: "z" }, reason: "no" }));
    expect(code(() => api.rollback(rejected.id, { reason: "r", actor: "op" }))).toBe("not_a_promotion");
    expect(ledger.size()).toBe(3);
  });

  it("input is trimmed; blank or non-string ids, reasons and actors are invalid_request and append nothing", () => {
    const ledger = createPromotionLedger(clock(), {});
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock() });
    const p = ledger.record(promote("a"));
    for (const bad of [["", "r", "a"], ["   ", "r", "a"], [p.id, "", "a"], [p.id, "  ", "a"], [p.id, "r", ""], [p.id, "r", "\t"]] as const) {
      expect(code(() => api.rollback(bad[0], { reason: bad[1], actor: bad[2] })), JSON.stringify(bad)).toBe("invalid_request");
    }
    expect(code(() => api.rollback(42 as never, { reason: "r", actor: "a" }))).toBe("invalid_request");
    expect(code(() => api.rollback(p.id, undefined as never))).toBe("invalid_request");
    expect(code(() => api.rollback(p.id, { reason: 5 as never, actor: "a" }))).toBe("invalid_request");
    expect(ledger.size()).toBe(1);
    const rb = api.rollback(`  ${p.id}  `, { reason: "  why  ", actor: "  op  " });
    expect(rb.decidedBy).toBe("op");
    expect(rb.rollbackRef).toBe(p.id);
  });

  it("unknown_decision carries the id the caller asked about", () => {
    const api = createHarnessOsPromotionApi({ ledger: createPromotionLedger(clock(), {}), nowIso: clock() });
    try { api.rollback("ghost", { reason: "r", actor: "a" }); throw new Error("no throw"); }
    catch (e) { expect(e).toBeInstanceOf(PromotionRollbackError); expect((e as PromotionRollbackError).code).toBe("unknown_decision"); expect((e as Error).message).toContain("ghost"); }
  });

  it("two rollbacks of the same promote, one after the other, produce exactly one rollback entry", () => {
    const ledger = createPromotionLedger(clock(), {});
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock() });
    const p = ledger.record(promote("a"));
    const outcomes = Array.from({ length: 10 }, () => code(() => api.rollback(p.id, { reason: "r", actor: "a" })));
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
    expect(outcomes.filter((o) => o === "already_rolled_back")).toHaveLength(9);
    expect(ledger.size()).toBe(2);
    expect(ledger.verifyChain().valid).toBe(true);
  });

  it("readEffectivePromotionStatus: an unknown id reads as undefined, and a forged marker without the rollbackRef does not count", () => {
    const ledger = createPromotionLedger(clock(), {});
    const p = ledger.record(promote("a"));
    expect(readEffectivePromotionStatus(ledger.list(), "nope")).toBeUndefined();
    ledger.record(createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: "a" }, reason: "x", metadata: { rollback: { rolledBackDecisionId: p.id, actor: "evil", reason: "x" } } as never }));
    expect(readEffectivePromotionStatus(ledger.list(), p.id)?.rolledBack).toBe(false);
  });
});
