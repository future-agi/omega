import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import {
  createOmegaWorkerCommandApproval,
  type OmegaWorkerCommandApprovalPolicy,
  type OmegaWorkerCommandDecision
} from "./worker-command-approval.js";

interface PolicyCase {
  readonly name: string;
  readonly policy: OmegaWorkerCommandApprovalPolicy;
  readonly decision: OmegaWorkerCommandDecision;
}

// Omitted optionals are absent, not explicitly undefined (exactOptionalPropertyTypes).
const emptyAllowCases: readonly PolicyCase[] = [
  { name: "denied", policy: { allow: [], defaultDecision: "denied" }, decision: "denied" },
  { name: "requires_approval", policy: { allow: [], defaultDecision: "requires_approval" }, decision: "requires_approval" },
  { name: "allowed", policy: { allow: [], defaultDecision: "allowed" }, decision: "allowed" },
  { name: "omitted", policy: { allow: [] }, decision: "denied" }
];
const omittedAllowCases: readonly PolicyCase[] = [
  { name: "denied", policy: { defaultDecision: "denied" }, decision: "denied" },
  { name: "requires_approval", policy: { defaultDecision: "requires_approval" }, decision: "requires_approval" },
  { name: "allowed", policy: { defaultDecision: "allowed" }, decision: "allowed" },
  { name: "omitted", policy: {}, decision: "allowed" }
];

// C01274: an empty list matches nothing. An explicit default also decides an unmatched
// command without an allow list; only absent allow AND absent default stay unconstrained.
describe("C01274: unmatched worker commands honor the policy default", () => {
  it.each(emptyAllowCases)("empty allow, default $name", ({ policy, decision }) => {
    const approval = createOmegaWorkerCommandApproval({ command: "echo safe", policy });
    expect(approval.riskLevel).toBe("low");
    expect(approval.decision).toBe(decision);
    expect(approval.matchedRule).toBeUndefined();
    expect(approval.reasons).toEqual([`no allow rule matched; default ${decision}`]);
  });

  it.each(omittedAllowCases)("omitted allow, default $name", ({ name, policy, decision }) => {
    const approval = createOmegaWorkerCommandApproval({ command: "echo safe", policy });
    expect(approval.riskLevel).toBe("low");
    expect(approval.decision).toBe(decision);
    expect(approval.matchedRule).toBeUndefined();
    expect(approval.reasons).toEqual([
      name === "omitted" ? "no deny/approval/allow constraint; risk within limit" : `no allow rule matched; default ${decision}`
    ]);
  });

  it("keeps the no-policy low-risk default permissive", () => {
    expect(createOmegaWorkerCommandApproval({ command: "echo safe" }).decision).toBe("allowed");
  });


});

describe("C01274: existing deny, approval, risk and allow precedence", () => {
  // These low-risk commands match no allow rule, regardless of whether the list is
  // empty, absent or nonempty. A matched rule still decides before the default.
  for (const policy of [{ allow: [] }, {}, { allow: ["echo other"] }] satisfies OmegaWorkerCommandApprovalPolicy[]) {
    it(`deny beats approval and an allowed default (${JSON.stringify(policy)})`, () => {
      const approval = createOmegaWorkerCommandApproval({
        command: "echo safe",
        policy: { ...policy, deny: ["echo"], requireApprovalFor: ["echo"], defaultDecision: "allowed" }
      });
      expect(approval.decision).toBe("denied");
      expect(approval.matchedRule).toEqual({ kind: "deny", rule: "echo" });
    });

    it(`approval beats a denied default (${JSON.stringify(policy)})`, () => {
      const approval = createOmegaWorkerCommandApproval({
        command: "echo safe",
        policy: { ...policy, requireApprovalFor: ["echo"], defaultDecision: "denied" }
      });
      expect(approval.decision).toBe("requires_approval");
      expect(approval.matchedRule).toEqual({ kind: "require_approval", rule: "echo" });
    });

    it(`risk beats a denied default (${JSON.stringify(policy)})`, () => {
      const approval = createOmegaWorkerCommandApproval({
        command: "rm -rf build/",
        policy: { ...policy, defaultDecision: "denied" }
      });
      expect(approval.decision).toBe("requires_approval");
      expect(approval.riskLevel).toBe("high");
      expect(approval.matchedRule).toBeUndefined();
      expect(approval.reasons).toContain("risk high exceeds auto-approve max moderate");
    });
  }

  it("deny and explicit approval still beat risk and a matching allow rule", () => {
    const input = {
      command: "rm -rf build/",
      policy: { allow: ["rm"], requireApprovalFor: ["rm"], defaultDecision: "allowed" as const }
    };
    const denied = createOmegaWorkerCommandApproval({ ...input, policy: { ...input.policy, deny: ["rm"] } });
    expect(denied.decision).toBe("denied");
    expect(denied.matchedRule).toEqual({ kind: "deny", rule: "rm" });
    const approval = createOmegaWorkerCommandApproval(input);
    expect(approval.decision).toBe("requires_approval");
    expect(approval.matchedRule).toEqual({ kind: "require_approval", rule: "rm" });
    const risky = createOmegaWorkerCommandApproval({ command: input.command, policy: { allow: ["rm"] } });
    expect(risky.decision).toBe("requires_approval");
    expect(risky.matchedRule).toBeUndefined();
  });

  it("matching a nonempty allow list still beats its default and must cover every command", () => {
    const policy: OmegaWorkerCommandApprovalPolicy = { allow: ["echo safe"], defaultDecision: "denied" };
    const allowed = createOmegaWorkerCommandApproval({ command: "echo safe", policy });
    expect(allowed.decision).toBe("allowed");
    expect(allowed.matchedRule).toEqual({ kind: "allow", rule: "echo safe" });
    expect(createOmegaWorkerCommandApproval({ command: "echo safe; echo other", policy }).decision).toBe("denied");
  });
});

describe("C01274: sandbox inspection consumes the whole-line decision without running", () => {
  let root: string;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-empty-allow-")));
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  for (const [label, cases] of [["empty", emptyAllowCases], ["omitted", omittedAllowCases]] as const) {
    it.each(cases)(`${label} allow, default $name`, async ({ policy, decision }) => {
      const sandbox = new LocalSandbox({ mode: "local", root, tempDirectory: "shared", commandApproval: policy });
      const inspection = await sandbox.inspectCommand({ command: "sh", args: ["-c", "echo unexpected > marker.txt"] });
      if (decision === "allowed") {
        expect(inspection.refusal).toBeUndefined();
      } else {
        expect(inspection.refusal).toContain(`Sandbox command-approval ${decision} (risk low):`);
        expect(inspection.refusal).toContain(`no allow rule matched; default ${decision}`);
      }
      expect(inspection.unresolved).toEqual([]);
      expect(existsSync(path.join(root, "marker.txt"))).toBe(false);
    });
  }

  it.each(["denied", "requires_approval"] as const)("inspection never asks the approver for default %s", async (defaultDecision) => {
    const commandApprover = vi.fn(() => true);
    const sandbox = new LocalSandbox({
      mode: "local", root, tempDirectory: "shared", commandApproval: { allow: [], defaultDecision }, commandApprover
    });
    const inspection = await sandbox.inspectCommand({ command: "echo", args: ["safe"] });
    if (defaultDecision === "denied") {
      expect(inspection.refusal).toContain("Sandbox command-approval denied");
    } else {
      expect(inspection.refusal).toBeUndefined();
    }
    expect(commandApprover).not.toHaveBeenCalled();
  });
});
