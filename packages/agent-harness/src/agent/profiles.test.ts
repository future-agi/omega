import { describe, expect, it } from "vitest";
import {
  OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
} from "@omega/core";
import { createHarnessResolvedRuntimeManifest } from "./parity.js";
import {
  ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
  ALPHA_PARITY_PROFILE_ID,
  alphaParityProfile,
  fullProfile,
  leanProfile,
  longHorizonProfile,
  resolveProfile,
  societyProfile
} from "./profiles.js";
import { createAlphaParityRuntimeComposition } from "./runtime-composition.js";

describe("flagship full profile turn cap", () => {
  it("defaults fullProfile to 10,000 turns", () => {
    expect(fullProfile().maxTurns).toBe(10_000);
  });

  it("resolves the CLI's default full profile to 10,000 turns", () => {
    expect(resolveProfile("full").maxTurns).toBe(10_000);
  });

  it("inherits 10,000 turns in full ablations and society", () => {
    expect(resolveProfile("full~no-foraging").maxTurns).toBe(10_000);
    expect(societyProfile().maxTurns).toBe(10_000);
  });

  it("preserves explicit overrides and other profile caps", () => {
    expect(fullProfile({ maxTurns: 24 }).maxTurns).toBe(24);
    expect(fullProfile({ maxTurns: 3 }).maxTurns).toBe(3);
    expect(leanProfile().maxTurns).toBe(1_000);
    expect(longHorizonProfile().maxTurns).toBe(100_000);
    expect(alphaParityProfile().maxTurns).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("does not introduce a default spend ceiling", () => {
    expect(fullProfile().governance.spendBudget).toBeUndefined();
  });
});

describe("alpha parity profile", () => {
  it("pins the first release-safe parity composition without a practical hard turn cap", () => {
    expect(alphaParityProfile()).toEqual({
      id: ALPHA_PARITY_PROFILE_ID,
      maxTurns: Number.MAX_SAFE_INTEGER,
      toolConcurrency: 4,
      completionInstructions: ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
      verificationMode: "executed-spec-audit",
      webSearch: true,
      organs: {
        contextManager: {
          metacognition: true,
          engageMinTokens: 8_000
        },
        curiosity: { baseSeed: 1 },
        toolSkill: true,
        toolForgeHints: true,
        toolForgeEngine: false,
        foraging: false,
        pressure: true,
        embodiment: true,
        embodiedCuriosity: true,
        rotDetector: true,
        adversarialVerify: {
          mode: "executed_spec",
          maxRetries: 3,
          onError: "block",
          // Release posture is DECLARED here; it is never inferred from `id`.
          isolationUnavailable: "block"
        }
      },
      governance: {
        approval: "auto-approve",
        preActionDeny: false,
        syscallAudit: false
      },
      memory: {},
      society: false
    });
  });

  it("resolves the stable alpha-parity-v1 id", () => {
    expect(resolveProfile(ALPHA_PARITY_PROFILE_ID)).toEqual(alphaParityProfile());
  });

  it("requires contract-derived verification beyond a narrow happy path", () => {
    const instructions = alphaParityProfile().completionInstructions;

    expect(instructions).toBe(ALPHA_PARITY_COMPLETION_INSTRUCTIONS);
    expect(instructions).toMatch(/derive verification cases from the task contract/i);
    expect(instructions).toMatch(/inspect that exact contract source before implementing/i);
    expect(instructions).toMatch(/signature, optional parameter and default/i);
    expect(instructions).toMatch(/implementation-specific convenience methods/i);
    expect(instructions).toMatch(/requirement-to-evidence matrix/i);
    expect(instructions).toMatch(/positive cases and expected negative or error cases/i);
    expect(instructions).toMatch(/preservation and no-op behavior/i);
    expect(instructions).toMatch(/parser or runtime's canonical semantics/i);
    expect(instructions).toMatch(/fail-closed structural allowlist/i);
    expect(instructions).toMatch(/self-written verifier must be independent/i);
    expect(instructions).toMatch(/malformed, nested, case-varied, encoded/i);
    expect(instructions).toMatch(/never fabricate a format-valid recovery or reconstruction answer/i);
    expect(instructions).toMatch(/source provenance linking it to the actual artifact/i);
    expect(instructions).toMatch(/real dependencies, runtime, interfaces, configuration, and output environment/i);
    expect(instructions).toMatch(/reload or restart.*actual final consumer/i);
    expect(instructions).toMatch(/claimed behavior and metrics persist.*producer-side or in-memory state/i);
    expect(instructions).toMatch(/installed dependencies and runnable entrypoints end to end in a fresh process/i);
    expect(instructions).toMatch(/run every required command unconditionally and require its real exit status/i);
    expect(instructions).toMatch(/do not mask failures with shell conditionals or fallbacks/i);
    expect(instructions).toMatch(/do not treat parsing, importing, setup, compilation, or process startup as proof/i);
    expect(instructions).toMatch(/dependency, version, runtime, or entrypoint/i);
    expect(instructions).toMatch(/installation and successful execution through that exact named path separately/i);
    expect(instructions).toMatch(/synthesized outputs or a substitute algorithm satisfy neither requirement/i);
    expect(instructions).toMatch(/explicitly named transport, API, CLI, hostname, identity, path, and caller boundary/i);
    expect(instructions).toMatch(/direct filesystem or in-process access does not prove the required external interface/i);
    expect(instructions).toMatch(/adversarial edge cases/i);
    expect(instructions).toMatch(/restore the contract-required final state/i);
    expect(instructions).toMatch(/postcondition, not the pre-task snapshot/i);
    expect(instructions).toMatch(/leave a stated post-completion workflow unable to run/i);
    expect(instructions).toMatch(/after the last mutation/i);
    expect(instructions).toMatch(/leaves the required state intact/i);
    expect(instructions).toMatch(/inspect final artifacts directly/i);
    expect(instructions).toMatch(/single happy-path check as sufficient/i);
    expect(instructions).toMatch(/proof is absent or incomplete/i);
    expect(instructions).toMatch(/continue using tools to verify and repair/i);
    expect(alphaParityProfile().verificationMode).toBe("executed-spec-audit");
  });

  it("records the executed completion audit in the resolved adversarial verifier organ", () => {
    const profile = alphaParityProfile();
    const manifest = createHarnessResolvedRuntimeManifest({
      profile,
      runtimeOrgans: { adversarialVerify: {} },
      approvalMode: profile.governance.approval,
      riskThreshold: "high",
      memoryMode: "fresh-in-memory",
      durability: "ephemeral",
      sandboxKind: "local",
      policyMode: "none",
      budgetMode: OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
    });

    expect(manifest.organs).toEqual([{
      id: "adversarialVerify",
      config: {
        maxRetries: 3,
        onError: "block",
        verificationMode: "executed-spec-audit",
        isolationUnavailable: "block",
        verifierImplementationId: "omega-executed-verifier/unavailable/v1"
      }
    }]);
  });

  it("keeps the alpha profile's static composition reference deterministic", () => {
    const profile = alphaParityProfile();
    const first = createAlphaParityRuntimeComposition();
    const second = createAlphaParityRuntimeComposition();

    expect(alphaParityProfile()).toEqual(profile);
    expect(first.reference).toEqual(second.reference);
    expect(first.reference.compositionFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.reference.executedVerification).toEqual({
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1"
    });
    expect(Object.keys(first.reference)).not.toContain("run");
    expect(Object.keys(first.reference)).not.toContain("verifier");
  });
});
