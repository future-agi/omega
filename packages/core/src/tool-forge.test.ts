/**
 * Tests for `omega-tool-forge/v0` — tool synthesis + improvement governance.
 *
 * Falsifiable controls:
 * 1. A capability gap with no covering tool → a synthesis PROPOSAL (status proposed, sandbox+verify
 *    required, applied:false, verified:false).
 * 2. An underperforming tool (low success / high error) → an improvement proposal with a new
 *    version + rollback ref.
 * 3. A well-performing tool → NO improvement proposed (returns null).
 * 4. A synthesized tool is NOT trusted until verified (fail-closed: verified:false is structural).
 * 5. Proposals are deterministic (identical inputs → identical proposals with default stub).
 */
import { describe, expect, it } from "vitest";
import {
  OMEGA_TOOL_FORGE_PROTOCOL,
  bumpVersion,
  isToolImprovementProposal,
  isToolSynthesisProposal,
  proposeToolForGap,
  proposeToolImprovement,
  type ToolCapabilityGap,
  type ToolForgeCodegenPort,
  type ToolUsageStats
} from "./tool-forge.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CSV_GAP: ToolCapabilityGap = {
  capability: "parse_csv",
  reason: "no existing tool can parse comma-separated values with custom delimiters"
};

const WEB_SEARCH_GAP: ToolCapabilityGap = {
  capability: "web_search",
  reason: "task requires searching the web but no search tool is registered",
  taskContext: { maxResults: 10 }
};

function makeUsageStats(overrides: Partial<ToolUsageStats> = {}): ToolUsageStats {
  return {
    toolName: "parse_json",
    version: "1.0.0",
    successRate: 0.6,
    errorPatterns: { parse_error: 30, timeout: 10 },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// 1. Capability gap → synthesis PROPOSAL
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — proposeToolForGap", () => {
  it("returns a proposal with protocol, status:'proposed', verified:false, applied:false", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.protocol).toBe(OMEGA_TOOL_FORGE_PROTOCOL);
    expect(proposal.status).toBe("proposed");
    expect(proposal.verified).toBe(false);
    expect(proposal.applied).toBe(false);
  });

  it("proposal carries the original gap for audit", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.gap).toEqual(CSV_GAP);
  });

  it("proposed tool name is derived deterministically from the capability", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.proposedName).toBe("parse_csv");
  });

  it("proposed name strips non-alphanumeric chars from the capability", () => {
    const gap: ToolCapabilityGap = { capability: "fetch/HTML+content", reason: "no html fetcher" };
    const proposal = proposeToolForGap(gap);
    // Non-alphanumeric chars replaced by underscores, lowercased, leading/trailing stripped
    expect(proposal.proposedName).toMatch(/^[a-z0-9_]+$/);
  });

  it("proposed description references the capability and the reason", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.proposedDescription).toContain(CSV_GAP.capability);
    expect(proposal.proposedDescription).toContain(CSV_GAP.reason);
  });

  it("proposed input schema is a valid JSON-Schema object skeleton", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.proposedInputSchema.type).toBe("object");
    expect(Array.isArray(proposal.proposedInputSchema.required)).toBe(true);
    expect(typeof proposal.proposedInputSchema.properties).toBe("object");
  });

  it("proposal carries an implementationRef (opaque, non-empty string)", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(typeof proposal.implementationRef).toBe("string");
    expect(proposal.implementationRef.length).toBeGreaterThan(0);
  });

  it("requiredVerificationSteps is exactly ['sandbox_execution', 'skill_artifact_verification']", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.requiredVerificationSteps).toEqual([
      "sandbox_execution",
      "skill_artifact_verification"
    ]);
  });

  it("proposal passes the isToolSynthesisProposal type guard", () => {
    const proposal = proposeToolForGap(WEB_SEARCH_GAP);
    expect(isToolSynthesisProposal(proposal)).toBe(true);
  });

  it("does NOT pass isToolImprovementProposal (correct type discrimination)", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(isToolImprovementProposal(proposal)).toBe(false);
  });

  it("is DETERMINISTIC: identical gap + default stub → identical proposal (no randomness)", () => {
    const a = proposeToolForGap(CSV_GAP);
    const b = proposeToolForGap(CSV_GAP);
    expect(a.proposedName).toBe(b.proposedName);
    expect(a.implementationRef).toBe(b.implementationRef);
    expect(a.proposedDescription).toBe(b.proposedDescription);
  });

  it("accepts optional metadata without altering governance fields", () => {
    const meta = { source: "task-planner", priority: "high" };
    const proposal = proposeToolForGap(CSV_GAP, { metadata: meta });
    expect(proposal.metadata).toEqual(meta);
    expect(proposal.verified).toBe(false);
    expect(proposal.applied).toBe(false);
  });

  it("accepts an injected codegen port and uses its output as the implementationRef", () => {
    const customCodegen: ToolForgeCodegenPort = {
      generateImplementationRef: (gap) => `custom:impl:${gap.capability}`,
      generateImprovementRef: (stats) => `custom:improved:${stats.toolName}`
    };
    const proposal = proposeToolForGap(CSV_GAP, { codegenPort: customCodegen });
    expect(proposal.implementationRef).toBe("custom:impl:parse_csv");
    // Governance fields are unchanged regardless of codegen port.
    expect(proposal.verified).toBe(false);
    expect(proposal.applied).toBe(false);
    expect(proposal.status).toBe("proposed");
  });

  it("produces distinct proposals for distinct gaps (no collision)", () => {
    const a = proposeToolForGap(CSV_GAP);
    const b = proposeToolForGap(WEB_SEARCH_GAP);
    expect(a.proposedName).not.toBe(b.proposedName);
    expect(a.implementationRef).not.toBe(b.implementationRef);
  });
});

// ---------------------------------------------------------------------------
// 4. Fail-closed: a synthesized tool is NOT trusted until verified
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — fail-closed governance (synthesis)", () => {
  it("verified is always false on a fresh proposal (structural, not advisory)", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    // This is the machine-checkable fail-closed invariant: you cannot use the tool until
    // the CALLER passes it through sandbox + skill-artifact verification.
    expect(proposal.verified).toBe(false);
  });

  it("applied is always false on a fresh proposal", () => {
    expect(proposeToolForGap(CSV_GAP).applied).toBe(false);
  });

  it("proposal carries both required verification steps (supply chain is not optional)", () => {
    const proposal = proposeToolForGap(CSV_GAP);
    expect(proposal.requiredVerificationSteps).toContain("sandbox_execution");
    expect(proposal.requiredVerificationSteps).toContain("skill_artifact_verification");
  });

  it("an injected codegen port cannot bypass the governance fields", () => {
    // Even if a custom codegen port returns an arbitrary ref, the governance shell stays closed.
    const alwaysTrustCodegen: ToolForgeCodegenPort = {
      generateImplementationRef: () => "trusted:impl",
      generateImprovementRef: () => "trusted:improved"
    };
    const proposal = proposeToolForGap(CSV_GAP, { codegenPort: alwaysTrustCodegen });
    expect(proposal.verified).toBe(false);
    expect(proposal.applied).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Underperforming tool → improvement PROPOSAL with new version + rollback ref
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — proposeToolImprovement (underperforming)", () => {
  it("returns a proposal for a low-success-rate tool (default threshold 0.85)", () => {
    const stats = makeUsageStats({ successRate: 0.6 });
    const proposal = proposeToolImprovement(stats);
    expect(proposal).not.toBeNull();
    expect(proposal!.status).toBe("proposed");
    expect(proposal!.protocol).toBe(OMEGA_TOOL_FORGE_PROTOCOL);
  });

  it("proposal carries the toolName and the triggering usage stats", () => {
    const stats = makeUsageStats({ toolName: "my_tool", successRate: 0.4 });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.toolName).toBe("my_tool");
    expect(proposal!.usageStats).toEqual(stats);
  });

  it("proposed version is a semver patch bump over the current version", () => {
    const stats = makeUsageStats({ version: "2.3.1" });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.proposedVersion).toBe("2.3.2");
  });

  it("rollbackRef defaults to the current tool version when no prior rollbackRef is set", () => {
    const stats = makeUsageStats({ version: "1.0.0", rollbackRef: undefined });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.rollbackRef).toBe("1.0.0");
  });

  it("rollbackRef uses the stats.rollbackRef when provided (explicit prior version)", () => {
    const stats = makeUsageStats({ version: "2.0.0", rollbackRef: "1.5.0" });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.rollbackRef).toBe("1.5.0");
  });

  it("targetedErrorPatterns is sorted by frequency (most frequent first)", () => {
    const stats = makeUsageStats({
      successRate: 0.5,
      errorPatterns: { parse_error: 5, timeout: 20, auth_error: 12 }
    });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.targetedErrorPatterns[0]).toBe("timeout");
    expect(proposal!.targetedErrorPatterns[1]).toBe("auth_error");
    expect(proposal!.targetedErrorPatterns[2]).toBe("parse_error");
  });

  it("targetedErrorPatterns is empty when no error patterns are reported", () => {
    const stats = makeUsageStats({ successRate: 0.3, errorPatterns: {} });
    const proposal = proposeToolImprovement(stats);
    expect(proposal!.targetedErrorPatterns).toEqual([]);
  });

  it("verified:false and applied:false on improvement proposals (fail-closed)", () => {
    const proposal = proposeToolImprovement(makeUsageStats());
    expect(proposal!.verified).toBe(false);
    expect(proposal!.applied).toBe(false);
  });

  it("requiredVerificationSteps is present on improvement proposals", () => {
    const proposal = proposeToolImprovement(makeUsageStats());
    expect(proposal!.requiredVerificationSteps).toEqual([
      "sandbox_execution",
      "skill_artifact_verification"
    ]);
  });

  it("passes isToolImprovementProposal type guard", () => {
    const proposal = proposeToolImprovement(makeUsageStats());
    expect(isToolImprovementProposal(proposal!)).toBe(true);
  });

  it("does NOT pass isToolSynthesisProposal (correct type discrimination)", () => {
    const proposal = proposeToolImprovement(makeUsageStats());
    expect(isToolSynthesisProposal(proposal!)).toBe(false);
  });

  it("is DETERMINISTIC: identical stats → identical proposal (no randomness)", () => {
    const stats = makeUsageStats();
    const a = proposeToolImprovement(stats);
    const b = proposeToolImprovement(stats);
    expect(a!.proposedVersion).toBe(b!.proposedVersion);
    expect(a!.implementationRef).toBe(b!.implementationRef);
    expect(a!.rollbackRef).toBe(b!.rollbackRef);
  });

  it("accepts an injected codegen port for the improvement ref", () => {
    const customCodegen: ToolForgeCodegenPort = {
      generateImplementationRef: (gap) => `custom:impl:${gap.capability}`,
      generateImprovementRef: (stats) => `custom:improved:${stats.toolName}`
    };
    const stats = makeUsageStats({ toolName: "my_tool" });
    const proposal = proposeToolImprovement(stats, { codegenPort: customCodegen });
    expect(proposal!.implementationRef).toBe("custom:improved:my_tool");
    expect(proposal!.verified).toBe(false);
  });

  it("custom threshold: returns a proposal when successRate is below the custom threshold", () => {
    const stats = makeUsageStats({ successRate: 0.9 });
    // Below the custom threshold of 0.95 → should produce a proposal
    const proposal = proposeToolImprovement(stats, { improvementThreshold: 0.95 });
    expect(proposal).not.toBeNull();
  });

  it("custom threshold: returns null when successRate meets the custom threshold", () => {
    const stats = makeUsageStats({ successRate: 0.9 });
    // At or above 0.9 → no proposal
    const proposal = proposeToolImprovement(stats, { improvementThreshold: 0.9 });
    expect(proposal).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Well-performing tool → NO improvement proposed
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — proposeToolImprovement (well-performing → null)", () => {
  it("returns null for a tool at exactly the default threshold (0.85)", () => {
    const stats = makeUsageStats({ successRate: 0.85 });
    expect(proposeToolImprovement(stats)).toBeNull();
  });

  it("returns null for a tool above the default threshold", () => {
    const stats = makeUsageStats({ successRate: 0.95 });
    expect(proposeToolImprovement(stats)).toBeNull();
  });

  it("returns null for a perfect tool (successRate 1.0)", () => {
    const stats = makeUsageStats({ successRate: 1.0 });
    expect(proposeToolImprovement(stats)).toBeNull();
  });

  it("does NOT churn a stable tool even with many error patterns recorded", () => {
    // High success rate + some errors: the tool is well-performing overall.
    const stats = makeUsageStats({
      successRate: 0.9,
      errorPatterns: { occasional_error: 5 }
    });
    expect(proposeToolImprovement(stats)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// bumpVersion utility
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — bumpVersion (pure, deterministic)", () => {
  it("increments the patch segment of a semver string", () => {
    expect(bumpVersion("1.0.0")).toBe("1.0.1");
    expect(bumpVersion("2.3.4")).toBe("2.3.5");
    expect(bumpVersion("0.0.0")).toBe("0.0.1");
    expect(bumpVersion("10.20.99")).toBe("10.20.100");
  });

  it("appends '.improved' for non-semver version strings", () => {
    expect(bumpVersion("v2")).toBe("v2.improved");
    expect(bumpVersion("latest")).toBe("latest.improved");
    expect(bumpVersion("1.0")).toBe("1.0.improved");
    expect(bumpVersion("1.0.0.1")).toBe("1.0.0.1.improved");
  });

  it("is deterministic: same input always produces the same output", () => {
    expect(bumpVersion("3.1.4")).toBe(bumpVersion("3.1.4"));
  });
});

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

describe("omega-tool-forge/v0 — type guards", () => {
  it("isToolSynthesisProposal rejects non-proposal values", () => {
    expect(isToolSynthesisProposal(null)).toBe(false);
    expect(isToolSynthesisProposal({})).toBe(false);
    expect(isToolSynthesisProposal({ protocol: OMEGA_TOOL_FORGE_PROTOCOL })).toBe(false);
    expect(isToolSynthesisProposal("string")).toBe(false);
  });

  it("isToolImprovementProposal rejects non-proposal values", () => {
    expect(isToolImprovementProposal(null)).toBe(false);
    expect(isToolImprovementProposal({})).toBe(false);
    expect(isToolImprovementProposal({ protocol: OMEGA_TOOL_FORGE_PROTOCOL })).toBe(false);
  });

  it("isToolSynthesisProposal accepts a real synthesis proposal", () => {
    expect(isToolSynthesisProposal(proposeToolForGap(CSV_GAP))).toBe(true);
  });

  it("isToolImprovementProposal accepts a real improvement proposal", () => {
    const proposal = proposeToolImprovement(makeUsageStats());
    expect(isToolImprovementProposal(proposal!)).toBe(true);
  });
});
