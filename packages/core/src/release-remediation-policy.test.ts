import { describe, expect, it } from "vitest";
import {
  applyReleaseRemediationPolicy,
  criticalReleaseRemediationActions,
  reconcileReleaseScorecardRemediation,
  releaseRemediationActionRequiredByPolicy,
  resolveReleaseRemediationPriority
} from "./release-remediation-policy.js";
import { OMEGA_AGENT_RELEASE_POLICIES, type AgentReleasePolicy } from "./releases.js";

const development = OMEGA_AGENT_RELEASE_POLICIES.development;
const enterprise = OMEGA_AGENT_RELEASE_POLICIES.enterprise;

const teamProtocolSection = {
  status: "missing",
  ready: false,
  recommendationCount: 2,
  nextAction: "attach_communication_profile",
  recommendations: [
    { action: "attach_communication_profile", priority: "critical", summary: "Attach profile evidence." },
    { action: "attach_communication_policy", priority: "critical", summary: "Attach a communication policy." }
  ]
};

describe("release remediation policy", () => {
  it("treats evidence the policy does not require as advice, not a blocker", () => {
    expect(releaseRemediationActionRequiredByPolicy("attach_communication_profile", development)).toBe(false);
    expect(resolveReleaseRemediationPriority("attach_communication_profile", "critical", development)).toBe("warning");
  });

  it("keeps critical for evidence the policy does require", () => {
    expect(releaseRemediationActionRequiredByPolicy("attach_communication_profile", enterprise)).toBe(true);
    expect(resolveReleaseRemediationPriority("attach_communication_profile", "critical", enterprise)).toBe("critical");
  });

  it("leaves an unmapped action at its declared severity", () => {
    expect(releaseRemediationActionRequiredByPolicy("review_team_protocol", development)).toBe(true);
    expect(resolveReleaseRemediationPriority("review_team_protocol", "critical", development)).toBe("critical");
  });

  it("never raises a priority the producer did not declare", () => {
    expect(resolveReleaseRemediationPriority("attach_communication_profile", "info", enterprise)).toBe("info");
    expect(resolveReleaseRemediationPriority("attach_communication_policy", "warning", enterprise)).toBe("warning");
  });

  it("rewrites a whole scorecard section by policy", () => {
    const development_ = applyReleaseRemediationPolicy(teamProtocolSection, development);
    const enterprise_ = applyReleaseRemediationPolicy(teamProtocolSection, enterprise);

    expect(criticalReleaseRemediationActions([development_])).toEqual([]);
    expect(criticalReleaseRemediationActions([enterprise_])).toEqual([
      "attach_communication_profile",
      "attach_communication_policy"
    ]);
    // Nothing else about the section changes.
    expect(development_.status).toBe("missing");
    expect(development_.nextAction).toBe("attach_communication_profile");
  });

  it("returns a section without recommendations untouched", () => {
    const section = { status: "ready", ready: true };
    expect(applyReleaseRemediationPolicy(section, development)).toBe(section);
  });

  it("refuses 100/promotable while a critical remediation item stands", () => {
    const reconciled = reconcileReleaseScorecardRemediation({
      score: 100,
      readiness: "promotable",
      sections: [applyReleaseRemediationPolicy(teamProtocolSection, enterprise)]
    });

    expect(reconciled.adjusted).toBe(true);
    expect(reconciled.score).toBeLessThan(100);
    expect(reconciled.readiness).toBe("needs_review");
    expect(reconciled.criticalRemediationActions).toHaveLength(2);
  });

  it("leaves a consistent scorecard alone", () => {
    const reconciled = reconcileReleaseScorecardRemediation({
      score: 100,
      readiness: "promotable",
      sections: [applyReleaseRemediationPolicy(teamProtocolSection, development)]
    });

    expect(reconciled.adjusted).toBe(false);
    expect(reconciled.score).toBe(100);
    expect(reconciled.readiness).toBe("promotable");
  });

  it("does not rewrite a terminal readiness", () => {
    for (const readiness of ["promoted", "rolled_back", "archived"]) {
      const reconciled = reconcileReleaseScorecardRemediation({
        score: 100,
        readiness,
        sections: [applyReleaseRemediationPolicy(teamProtocolSection, enterprise)]
      });
      expect(reconciled.readiness, readiness).toBe(readiness);
      expect(reconciled.adjusted, readiness).toBe(false);
    }
  });

  it("reads flags off a custom policy object", () => {
    const custom = { id: "custom", requireWorkflowCommunicationPolicyEvidence: true } as unknown as AgentReleasePolicy;

    expect(releaseRemediationActionRequiredByPolicy("attach_communication_policy", custom)).toBe(true);
    expect(releaseRemediationActionRequiredByPolicy("attach_communication_profile", custom)).toBe(false);
  });
});
