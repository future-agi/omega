// Test helper: apply a proposal with held-out results the gate promotes, to read the new spec.
import { applyAgentSpecModification, type AgentSpec, type AgentSpecModificationProposal } from "@omega/core";

export function promoted(spec: AgentSpec, proposal: AgentSpecModificationProposal): AgentSpec {
  const applied = applyAgentSpecModification(spec, proposal, {
    baseline: { q1: { passed: false } },
    candidate: { q1: { passed: true } }
  });
  if (applied.decision !== "promote") throw new Error("expected the gate to promote");
  return applied.spec;
}

export function main() {
  return promoted;
}
