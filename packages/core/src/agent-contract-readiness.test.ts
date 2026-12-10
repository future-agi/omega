import { describe, expect, it } from "vitest";
import {
  AgentContractNotReadyError,
  assertAgentContractReadiness,
  evaluateAgentContractReadiness,
  formatAgentContractReadiness,
  summarizeAgentContractReadiness
} from "./agent-contract-readiness.js";
import { OMEGA_AGENT_CONTRACT_POLICIES } from "./agent-contract.js";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { SkillRegistry } from "./skills.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec } from "./types.js";

const scaffold: AgentSpec = {
  id: "qa-agent",
  name: "QA Agent",
  instructions: "Review release readiness and support ticket triage with approval.",
  model: "echo",
  tools: ["search_docs", "lookup_account"],
  skills: ["support-triage", "customer-escalation"]
};

function providers(): ProviderRegistry {
  return new ProviderRegistry().register(new EchoModelProvider());
}

function toolRegistryWith(names: readonly string[]): ToolRegistry {
  let registry = new ToolRegistry();
  for (const name of names) {
    registry = registry.register(defineTool({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return {};
      }
    }));
  }
  return registry;
}

describe("agent contract readiness", () => {
  it("names every unregistered tool and skill that stops the agent running", () => {
    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: new ToolRegistry(),
      skills: new SkillRegistry()
    });

    expect(readiness.ready).toBe(false);
    expect(readiness.runnable).toBe(false);
    expect(readiness.status).toBe("blocked");
    expect(readiness.reasons.map((reason) => [reason.code, reason.path])).toEqual([
      ["tool.unregistered", "$.tools[0]"],
      ["tool.unregistered", "$.tools[1]"],
      ["skill.unregistered", "$.skills[0]"],
      ["skill.unregistered", "$.skills[1]"]
    ]);
  });

  it("is ready once every declared capability resolves", () => {
    let skills = new SkillRegistry();
    for (const id of ["support-triage", "customer-escalation"]) {
      skills = skills.register({ id, name: id, instructions: id });
    }

    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: toolRegistryWith(["search_docs", "lookup_account"]),
      skills
    });

    expect(readiness.ready).toBe(true);
    expect(readiness.runnable).toBe(true);
    expect(readiness.reasons).toEqual([]);
    // No blocking reason left; the spec declares no sandbox, so the contract
    // itself stays degraded. A warning must never block a release.
    expect(readiness.status).toBe("degraded");
    expect(readiness.contract.status).toBe("degraded");
  });

  it("reaches the same verdict a release path and a run path must share", () => {
    // Leaving the registries out is what release create used to do: every
    // capability reads as `declared`, so nothing blocks (OMEGA-QA-017).
    const withoutRegistries = evaluateAgentContractReadiness(scaffold, { providers: providers() });
    const withRegistries = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: new ToolRegistry(),
      skills: new SkillRegistry()
    });

    expect(withoutRegistries.ready).toBe(true);
    expect(withRegistries.ready).toBe(false);
    // The shared evaluator makes the difference visible and typed rather than
    // silently producing two answers for one spec.
    expect(withRegistries.reasons).toHaveLength(4);
  });

  it("blocks on a failed contract policy", () => {
    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: new ToolRegistry(),
      skills: new SkillRegistry(),
      contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.development
    });

    expect(readiness.contractPolicy?.status).toBe("failed");
    expect(readiness.reasons.some((reason) => reason.code === "contract_policy.failed")).toBe(true);
    expect(readiness.runnable).toBe(false);
  });

  it("blocks a release whose policy requires eval evidence when none is bound", () => {
    let skills = new SkillRegistry();
    for (const id of ["support-triage", "customer-escalation"]) {
      skills = skills.register({ id, name: id, instructions: id });
    }
    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: toolRegistryWith(["search_docs", "lookup_account"]),
      skills,
      requireEvalEvidence: true,
      passingEvalCount: 0
    });

    expect(readiness.ready).toBe(false);
    // The agent still runs; only the release is refused.
    expect(readiness.runnable).toBe(true);
    expect(readiness.reasons.map((reason) => reason.code)).toEqual(["evidence.evals_missing"]);
  });

  it("throws every blocking reason when asserted", () => {
    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: new ToolRegistry(),
      skills: new SkillRegistry()
    });

    expect(() => assertAgentContractReadiness(readiness)).toThrow(AgentContractNotReadyError);
    try {
      assertAgentContractReadiness(readiness);
    } catch (error) {
      expect(error).toBeInstanceOf(AgentContractNotReadyError);
      expect((error as AgentContractNotReadyError).blockingReasons).toHaveLength(4);
      expect((error as Error).message).toContain("No tool is registered for 'search_docs'.");
    }
  });

  it("summarizes and formats the verdict for receipts", () => {
    const readiness = evaluateAgentContractReadiness(scaffold, {
      providers: providers(),
      tools: new ToolRegistry(),
      skills: new SkillRegistry()
    });

    expect(summarizeAgentContractReadiness(readiness)).toMatchObject({
      ready: false,
      status: "blocked",
      runnable: false,
      reasonCount: 4
    });
    expect(formatAgentContractReadiness(readiness)).toContain("Runnable: no");
  });
});
