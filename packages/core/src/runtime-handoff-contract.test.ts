import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OMEGA_AGENT_CONTRACT_POLICIES,
  OmegaRuntime,
  createOmega,
  defineTeam,
  type AgentSpec
} from "./index.js";

async function sandboxedAgent(id: string, handoffs?: readonly string[]): Promise<AgentSpec> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-handoff-contract-"));
  return {
    id,
    name: id,
    instructions: "Answer briefly.",
    model: "echo",
    sandbox: { mode: "local", root },
    ...(handoffs !== undefined ? { handoffs: [...handoffs] } : {})
  };
}

describe("handoff targets under a contract policy", () => {
  it("passes the release policy when the handoff target is one of the run's agents", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace, contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release });
    const billing = await sandboxedAgent("billing");
    const triage = await sandboxedAgent("triage", ["billing"]);

    const output = await runtime.run(triage, { input: "hello" }, { agents: [triage, billing] });

    expect(output.agentId).toBe("triage");
    const policy = trace.events.find((event) => event.kind === "agent.contract.policy.evaluated")?.data.policy;
    expect(policy).toMatchObject({ policyId: "release" });
    expect((policy as { status?: string }).status).not.toBe("failed");
    expect(JSON.stringify(policy)).not.toContain("policy.handoff_unresolved");
  });

  it("refuses a handoff target that is not one of the run's agents with handoff.missing_agent", async () => {
    const runtime = new OmegaRuntime({ contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release });
    const triage = await sandboxedAgent("triage", ["billing"]);

    await expect(runtime.run(triage, { input: "hello" }, { agents: [triage] })).rejects.toThrow(
      "No handoff target agent is available for 'billing'."
    );
  });

  it("keeps targets declared without a contract policy, so an unregistered target does not block", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace });
    const triage = await sandboxedAgent("triage", ["billing"]);

    await runtime.run(triage, { input: "hello" }, { agents: [triage] });

    const contract = trace.events.find((event) => event.kind === "agent.contract.evaluated")?.data.contract;
    expect(JSON.stringify(contract)).not.toContain("handoff.missing_agent");
  });

  it("app.run resolves handoffs against the app's registered agents under the release policy", async () => {
    const billing = await sandboxedAgent("billing");
    const triage = await sandboxedAgent("triage", ["billing"]);
    const app = createOmega({ agents: [triage, billing], contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release });

    const output = await app.run("triage", { input: "hello" });

    expect(output.agentId).toBe("triage");
  });

  it("a workflow step resolves handoffs against the workflow's agents under the release policy", async () => {
    const billing = await sandboxedAgent("billing");
    const triage = await sandboxedAgent("triage", ["billing"]);
    const app = createOmega({ agents: [triage, billing], contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release });

    const result = await app.runWorkflow(defineTeam({ name: "Desk", agents: [triage, billing] }), "hello");

    expect(result.status).toBe("succeeded");
  });
});
