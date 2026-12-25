import { describe, expect, it } from "vitest";
import { commandRiskLimit } from "./command-risk-limit.js";
import { gradeSandboxCommandApproval } from "./sandbox-command-risk.js";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
} from "./worker-command-approval.js";

/** `autoApproveMaxRisk` with a value that is no level counts as `"low"`, in both checks and in a sandbox. */

const NO_LEVEL: readonly unknown[] = [
  "medium",
  "High",
  " moderate",
  "",
  "none",
  "toString",
  "__proto__",
  2,
  Number.NaN,
  true,
  ["high"],
  {},
];
const LINES = [
  "ls",
  "npm install left-pad",
  "curl https://example.com",
  "git push",
  "node -p 1+1",
  "rm -rf build",
  "ls && npm install left-pad",
];
const policy = (value: unknown, rest: OmegaWorkerCommandApprovalPolicy = {}) =>
  ({ ...rest, autoApproveMaxRisk: value }) as OmegaWorkerCommandApprovalPolicy;
const RESTS: readonly OmegaWorkerCommandApprovalPolicy[] = [
  {},
  { allow: ["npm *"] },
  { defaultDecision: "requires_approval" },
];
const CHECKS = [createOmegaWorkerCommandApproval, gradeSandboxCommandApproval];

describe("autoApproveMaxRisk that is no level", () => {
  it.each(NO_LEVEL)('%j decides every line as "low" does', (value) => {
    for (const rest of RESTS)
      for (const check of CHECKS)
        for (const command of LINES) {
          const { decision } = check({ command, policy: policy(value, rest) });
          expect(decision, command).toBe(check({ command, policy: policy("low", rest) }).decision);
        }
    for (const check of CHECKS) {
      const held = check({ command: "npm install left-pad", policy: policy(value) });
      expect(held.decision).toBe("requires_approval");
      expect(held.reasons[0]).toMatch(
        /^risk moderate exceeds auto-approve max low \(autoApproveMaxRisk is .+, which is no level: use "low", "moderate", "high" or "critical"\)$/u,
      );
      expect(check({ command: "ls", policy: policy(value) }).decision).toBe("allowed");
    }
  });

  it("a level, and a limit that is not set, stay as they were", () => {
    for (const level of ["low", "moderate", "high", "critical"])
      expect(commandRiskLimit(policy(level))).toEqual({ level, note: "" });
    for (const unset of [undefined, {}, policy(undefined), policy(null)])
      expect(commandRiskLimit(unset)).toEqual({ level: "moderate", note: "" });
  });

  it("repeats only a plain word", () => {
    expect(commandRiskLimit(policy("medium")).note).toContain('is "medium", which');
    for (const value of ["a\u001b[31m", "a\nb", "x".repeat(41), ["high"]])
      expect(commandRiskLimit(policy(value)).note).toContain("is a value, which");
  });

  it("a sandbox holds the line, and its refusal names the value and the levels", async () => {
    const run = (value: unknown) =>
      new LocalSandbox({ mode: "local", commandApproval: policy(value) }).run({
        command: "node",
        args: ["-p", "1+1"],
      });
    await expect(run("medium")).rejects.toThrow(
      'exceeds auto-approve max low (autoApproveMaxRisk is "medium", which is no level: use "low", "moderate", "high" or "critical")',
    );
    expect((await run("high")).stdout.trim()).toBe("2");
  });
});
