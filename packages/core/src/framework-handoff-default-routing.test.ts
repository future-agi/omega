import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  createHierarchicalSwarm,
  createOmega,
  defineCrew,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaAppRunOptions
} from "./index.js";

// app.run routes a declared handoff when the caller leaves maxHandoffs unset, bounded by the number of
// registered agents (the bound createSwarm uses). An explicit 0 keeps the handoff surfaced, and the
// composed runners that treat a handoff as a failure pin 0 so their outcome does not move.

function handoffTo(target: string, reason: string): ModelResponse {
  return {
    content: `Handing off to ${target}.`,
    toolCalls: [{ id: `h-${target}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason } }]
  };
}

function desk(options: { readonly gated?: boolean } = {}) {
  const ran: string[] = [];
  const model: ModelProvider = {
    id: "desk-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      ran.push(request.agent.id);
      if (request.agent.id === "billing") return { content: "Refund issued for ACME-42." };
      return handoffTo("billing", "billing question");
    }
  };
  const app = createOmega({
    providers: [model],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Route billing questions.",
        model: model.id,
        handoffs: ["billing"],
        ...(options.gated === true ? { handoffPolicies: [{ toAgentId: "billing", requireApproval: true, purpose: "refunds" }] } : {})
      }),
      agent({ id: "billing", name: "Billing", instructions: "Resolve billing questions.", model: model.id })
    ],
    defaultAgent: "triage"
  });
  return { app, ran };
}

function ownMaxHandoffs(options: unknown): unknown {
  return options !== null && typeof options === "object" && Object.hasOwn(options, "maxHandoffs")
    ? (options as { maxHandoffs?: unknown }).maxHandoffs
    : "absent";
}

describe("app.run routes declared handoffs by default", () => {
  it("routes a declared handoff with maxHandoffs unset", async () => {
    const { app, ran } = desk();
    const output = await app.run("I was charged twice on ACME-42.");
    expect(ran).toEqual(["triage", "billing"]);
    expect(output.agentId).toBe("billing");
    expect(output.content).toBe("Refund issued for ACME-42.");
    expect(output.handoff).toBeUndefined();
    expect(output.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(output.metadata?.handoffBlocked).toBeUndefined();
  });

  it("a default-routed ping-pong stops after as many hops as registered agents with the last handoff surfaced", async () => {
    const ran: string[] = [];
    const model: ModelProvider = {
      id: "ping-pong",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        ran.push(request.agent.id);
        return handoffTo(request.agent.id === "alpha" ? "beta" : "alpha", "your turn");
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "alpha", name: "Alpha", instructions: "Pass it on.", model: model.id, handoffs: ["beta"] }),
        agent({ id: "beta", name: "Beta", instructions: "Pass it back.", model: model.id, handoffs: ["alpha"] }),
        agent({ id: "idle", name: "Idle", instructions: "Unused.", model: model.id })
      ],
      defaultAgent: "alpha"
    });
    const output = await app.run("Start.");
    // Three registered agents: three routed hops, then the fourth request stays on result.handoff.
    expect(ran).toEqual(["alpha", "beta", "alpha", "beta"]);
    expect(output.metadata?.handoffChain).toEqual(["alpha", "beta", "alpha", "beta"]);
    expect(output.agentId).toBe("beta");
    expect(output.handoff?.toAgentId).toBe("alpha");
    expect(output.metadata?.handoffBlocked).toBeUndefined();
  });

  it("explicit maxHandoffs 0 keeps the handoff surfaced", async () => {
    const routed = desk();
    expect((await routed.app.run("I was charged twice on ACME-42.")).agentId).toBe("billing");
    const { app, ran } = desk();
    const output = await app.run("I was charged twice on ACME-42.", { maxHandoffs: 0 });
    expect(ran).toEqual(["triage"]);
    expect(output.agentId).toBe("triage");
    expect(output.handoff?.toAgentId).toBe("billing");
    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(output.metadata?.handoffBlocked).toBeUndefined();
  });

  it("a gated route still waits for approveHandoff under the default", async () => {
    const { app, ran } = desk({ gated: true });
    const waiting = await app.run("I was charged twice on ACME-42.");
    expect(ran).toEqual(["triage"]);
    expect(waiting.agentId).toBe("triage");
    expect(waiting.handoff?.toAgentId).toBe("billing");
    expect(waiting.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing" });
    expect(waiting.metadata?.handoffPending).toMatchObject({ fromAgentId: "triage", toAgentId: "billing", chain: ["triage"], maxHandoffs: 2 });

    const approved = desk({ gated: true });
    const output = await approved.app.run("I was charged twice on ACME-42.", { approveHandoff: () => ({ approved: true, reviewerId: "lead" }) });
    expect(approved.ran).toEqual(["triage", "billing"]);
    expect(output.agentId).toBe("billing");
    expect(output.metadata?.handoffApprovals).toEqual([{ fromAgentId: "triage", toAgentId: "billing", approved: true, reviewerId: "lead" }]);
  });

  it("a crew task whose agent hands off still fails run_failed", async () => {
    const { app, ran } = desk();
    const run = vi.spyOn(app, "run");
    const crew = defineCrew({ app, tasks: [{ id: "refund", agent: "triage", description: "Handle {topic}", expectedOutput: "A resolution" }] });
    await expect(crew.kickoff({ topic: "a double charge" })).rejects.toMatchObject({ name: "CrewTaskError", taskId: "refund", code: "run_failed" });
    expect(ran).toEqual(["triage"]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(ownMaxHandoffs(run.mock.calls[0]![2])).toBe(0);
  });

  it("a hierarchical swarm worker handoff still reports HANDOFF", async () => {
    const ran: string[] = [];
    const decisions = [{ orders: [{ workerId: "worker", instruction: "Investigate" }] }, { done: true, answer: "Host-reviewed answer" }];
    let next = 0;
    const model: ModelProvider = {
      id: "swarm-model",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        ran.push(request.agent.id);
        if (request.agent.id === "director") return { content: JSON.stringify(decisions[next++]) };
        if (request.agent.id === "worker") return handoffTo("helper", "needs a specialist");
        return { content: "helper answer" };
      }
    };
    const app = createOmega({
      providers: [model],
      agents: [
        agent({ id: "director", name: "Director", instructions: "Plan.", model: model.id, tools: [] }),
        agent({ id: "worker", name: "Worker", instructions: "Work.", model: model.id, tools: [], handoffs: ["helper"] }),
        agent({ id: "helper", name: "Helper", instructions: "Help.", model: model.id, tools: [] })
      ]
    });
    const run = vi.spyOn(app, "run");
    const result = await createHierarchicalSwarm({ app, director: "director", workers: ["worker"], maxLoops: 2 }).run("Research");
    expect(result.loops[0]!.results[0]).toMatchObject({ workerId: "worker", ok: false, code: "HANDOFF" });
    expect(ran).not.toContain("helper");
    expect(run).toHaveBeenCalled();
    for (const call of run.mock.calls) expect(ownMaxHandoffs(call[2] as OmegaAppRunOptions)).toBe(0);
  });
});
