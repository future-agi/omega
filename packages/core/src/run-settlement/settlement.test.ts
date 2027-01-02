import { describe, expect, it, vi } from "vitest";
import {
  ChangeLedger, compareAffectedTests, evaluateReproductionReceipt, evaluateScopeReview,
  mapSettlementToExitCode, reconcileWorkspaceClutter, settleRun, shouldRetryEmpty, type CheckReceipt,
} from "./index.js";

const pass: CheckReceipt = { command: "npm test", treeHash: "final", kind: "targeted", exitCode: 0, newlyFailing: [], timestampMs: 2 };
const good = { deliveredTreeHash: "final", changed: true, receipts: [pass] };

describe("run settlement", () => {
  it("distinguishes an empty suite from a legacy receipt", () => {
    const regression = { ...pass, kind: "regression" as const };
    expect(settleRun({ ...good, receipts: [regression] }).status).toBe("verified");
    for (const testsExecuted of [0, -1, NaN]) {
      expect(settleRun({ ...good, receipts: [{ ...regression, testsExecuted }] }))
        .toEqual({ status: "unverified", reason: "unchecked" });
    }
  });

  it("requires matching evidence after the last edit", () => {
    expect(settleRun(good).status).toBe("verified");
    expect(settleRun({ ...good, comparison: { complete: false, newlyFailing: [] } })).toMatchObject({ status: "unverified", reason: "unchecked" });
    expect(settleRun({ ...good, deliveredTreeHash: "edited" }).status).toBe("unverified");
    expect(settleRun({ ...good, receipts: [pass, { ...pass, newlyFailing: ["other"] }] })).toMatchObject({ reason: "regression" });
    expect(settleRun({ ...good, receipts: [{ ...pass, exitCode: 2 }] }).status).toBe("unverified");
    expect(settleRun({ ...good, receipts: [pass, { ...pass, kind: "regression", exitCode: 1 }] }).status).toBe("verified");
  });

  it("does not turn a refusal with text or a previous pass into success", () => {
    const evidence = { ...good, text: "declined", declined: true };
    expect(settleRun(evidence).status).toBe("refused");
    expect(shouldRetryEmpty(evidence, 0)).toBe(false);
    expect(mapSettlementToExitCode(settleRun(evidence))).toBe(0);
    expect(mapSettlementToExitCode(settleRun(evidence), { strictExitCodes: true })).toBe(3);
  });

  it("allows one retry only for silence", () => {
    expect(shouldRetryEmpty({ text: " " }, 0)).toBe(true);
    expect(shouldRetryEmpty({}, 1)).toBe(false);
    expect(settleRun({}).status).toBe("empty");
    for (const evidence of [{ toolCalls: 1 }, { changed: true }, { declined: true }, { deadline: true }, { failed: true }, { text: "answer" }]) {
      expect(shouldRetryEmpty(evidence, 0)).toBe(false);
    }
  });

  it("requires a behavioral reproduction even for a tiny fix", () => {
    const bugFix = { baseTreeHash: "base" };
    const base = { ...pass, kind: "reproduction" as const, treeHash: "base", exitCode: 1, timestampMs: 1 };
    const final = { ...pass, kind: "reproduction" as const };
    expect(settleRun({ ...good, bugFix })).toMatchObject({ reason: "reproduction" });
    expect(settleRun({ ...good, bugFix, receipts: [base, final] }).status).toBe("verified");
    expect(evaluateReproductionReceipt([base, { ...final, command: "different" }]).satisfied).toBe(false);
    expect(settleRun({ ...good, bugFix, receipts: [base, { ...final, treeHash: "old" }, pass] }).status).toBe("unverified");
    expect(settleRun({ ...good, bugFix: { ...bugFix, infeasibleReason: "Requires unavailable device" } }).status).toBe("verified");
  });

  it("isolates unreferenced artifacts and protects dirty, edited and ambiguous paths", () => {
    const ledger = new ChangeLedger(["mine"]);
    const scratch = { origin: "command_side_effect" as const, lastWriteHash: "a", currentHash: "a", created: true, referenced: false, userModified: false };
    for (const path of ["mine", "scratch", "modified", "owned", "changed", "../outside", "kept"]) ledger.record({ path, ...scratch });
    ledger.record({ path: "modified", ...scratch, userModified: true });
    ledger.record({ path: "modified", ...scratch });
    ledger.record({ path: "changed", ...scratch, currentHash: "b" });
    ledger.record({ path: "owned", ...scratch, origin: "agent_edit" });
    ledger.record({ path: "kept", ...scratch, referenced: true });
    expect(reconcileWorkspaceClutter(ledger.entries())).toEqual([{ action: "quarantine", path: "scratch", expectedHash: "a" }]);
  });

  it.each([[13, 1, 0], [1, 277, 0], [1, 1, 102400]])("offers one nonblocking review at %s files, %s lines, %s bytes", (files, lines, addedBytes) => {
    expect(evaluateScopeReview({ files, lines, addedBytes })).toMatchObject({ action: "justify_or_revert", blocking: false });
    expect(evaluateScopeReview({ files, lines, addedBytes, reviewed: true }).action).toBe("continue");
    expect(evaluateScopeReview({ files: 12, lines: 276, addedBytes: 102399 }).action).toBe("continue");
  });
});

describe("regression comparison", () => {
  it("requires passes by ID and excludes flaky results and pre-existing failures", async () => {
    const run = vi.fn(async (tree: string, _ids?: readonly string[]) => tree === "base"
      ? { passed: ["flake", "new"], failed: ["old"] } : { passed: ["flake"], failed: ["new"] });
    const result = await compareAffectedTests({ run }, { finalFailures: ["new", "old", "flake"], remainingMs: 2000, editedExistingTest: false });
    expect(result).toMatchObject({ complete: true, newlyFailing: ["new"], budgetMs: 300 });
    expect(run.mock.calls.map(call => call.slice(0, 2))).toEqual([["base", ["new", "old", "flake"]], ["final", ["new", "flake"]]]);
  });
  it("does not invent a passing base when the runner omits an ID", async () => {
    expect((await compareAffectedTests({ run: async () => ({ passed: [], failed: [] }) },
      { finalFailures: ["missing"], remainingMs: 1000, editedExistingTest: false })).complete).toBe(false);
  });
  it("cancels the host when a single shared budget expires", async () => {
    let signal: AbortSignal | undefined;
    const result = await compareAffectedTests({ run: (_, __, s) => { signal = s; return new Promise(() => {}); } },
      { remainingMs: 100, editedExistingTest: true });
    expect(result).toMatchObject({ complete: false, originalTestCheckRequired: true, budgetMs: 15 });
    expect(signal?.aborted).toBe(true);
  });
});
