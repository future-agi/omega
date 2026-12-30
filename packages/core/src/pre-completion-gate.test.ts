import { describe, expect, it } from "vitest";
import { MutationLedger } from "./mutation-ledger.js";
import { PreCompletionVerificationGate } from "./pre-completion-gate.js";

describe("PreCompletionVerificationGate", () => {
  it("passes when git patch check and affected tests pass", async () => {
    const ledger = new MutationLedger({ now: () => 1_000 });
    ledger.recordMutation({ category: "file", action: "write", target: "src/util.ts" });

    const gate = new PreCompletionVerificationGate({
      ledger,
      checkGitPatch: () => ({ ok: true, detail: "git apply --check clean" }),
      runAffectedTests: async () => ({ ok: true, detail: "12/12 passed" }),
    });

    const res = await gate.evaluate();
    expect(res.passed).toBe(true);
    expect(res.checks).toHaveLength(3);
    expect(res.reviewPrompt).toContain("src/util.ts");
  });

  it("fails when affected tests fail", async () => {
    const ledger = new MutationLedger({ now: () => 1_000 });
    const gate = new PreCompletionVerificationGate({
      ledger,
      runAffectedTests: () => ({ ok: false, detail: "1 test failed" }),
    });

    const res = await gate.evaluate();
    expect(res.passed).toBe(false);
    expect(res.checks.find((c) => c.name === "affected_tests")?.passed).toBe(false);
  });
});
