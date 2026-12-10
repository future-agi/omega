import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_AGENT_CONTRACT_POLICIES, type AgentContractPolicy } from "./agent-contract.js";
import type { AgentSpec, ModelProvider } from "./types.js";

const scripted: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate() {
    return { content: "done" };
  }
};

// Only the handoff rule, so the test is about handoff resolution and nothing else the release policy checks.
const handoffPolicy: AgentContractPolicy = { id: "handoffs-only", requireResolvedHandoffs: true };

function app(agents: AgentSpec[], contractPolicy?: AgentContractPolicy) {
  const trace = new InMemoryTraceSink();
  return {
    trace,
    omega: createOmega({
      providers: [scripted],
      memory: new InMemoryMemoryStore(),
      agents,
      trace,
      ...(contractPolicy !== undefined ? { contractPolicy } : {})
    })
  };
}

const triage: AgentSpec = { id: "triage", name: "Triage", instructions: "Route.", model: "scripted", handoffs: ["billing"] };
const billing: AgentSpec = { id: "billing", name: "Billing", instructions: "Bill.", model: "scripted" };

describe("contract policy resolves handoffs against the app's agents", () => {
  it("passes requireResolvedHandoffs when the handoff target is registered on the app", async () => {
    const { omega } = app([triage, billing], handoffPolicy);
    const result = await omega.run("triage", "hello");
    expect(result.content).toBe("done");
  });

  it("an agent registered after the app was built still counts", async () => {
    const { omega } = app([triage], handoffPolicy);
    omega.registerAgent(billing);
    await expect(omega.run("triage", "hello")).resolves.toMatchObject({ content: "done" });
  });

  it("still refuses a handoff to an agent the app does not have", async () => {
    const { omega } = app([triage], handoffPolicy);
    await expect(omega.run("triage", "hello")).rejects.toThrow(/billing/);
  });

  it("the built-in release policy passes an agent that hands off to a registered agent", async () => {
    const releaseTriage: AgentSpec = { ...triage, sandbox: { mode: "local" } };
    const releaseBilling: AgentSpec = { ...billing, sandbox: { mode: "local" } };
    const { omega } = app([releaseTriage, releaseBilling], OMEGA_AGENT_CONTRACT_POLICIES.release);
    await expect(omega.run("triage", "hello")).resolves.toMatchObject({ content: "done" });
    const { omega: missing } = app([releaseTriage], OMEGA_AGENT_CONTRACT_POLICIES.release);
    await expect(missing.run("triage", "hello")).rejects.toThrow(/billing/);
  });

  it("without a contract policy an unregistered handoff target does not block the run", async () => {
    const { omega } = app([triage]);
    await expect(omega.run("triage", "hello")).resolves.toMatchObject({ content: "done" });
  });

  it("a policy that does not require resolved handoffs leaves an unregistered target unchecked", async () => {
    const { omega, trace } = app([triage], { id: "lenient" });
    await expect(omega.run("triage", "hello")).resolves.toMatchObject({ content: "done" });
    const evaluated = trace.events.find((event) => event.kind === "agent.contract.evaluated");
    expect(JSON.stringify(evaluated?.data)).not.toContain("handoff.missing_agent");
  });
});
