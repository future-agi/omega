import { describe, expect, it } from "vitest";
import {
  OMEGA_HANDOFF_TOOL_NAME,
  InMemoryMemoryStore,
  agent,
  createOmega,
  defineTeam,
  type HandoffRoutePolicy,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Known issue 66: a route's `trustLevel: "review_required"` needs an approval, and its `contextLease` binds the
// target's run (the shared memory blocks it reads, and its lifetime), in app.run and in a team run.

type Route = Omit<HandoffRoutePolicy, "toAgentId">;

async function rig(route: Route, options: { readonly handOff?: boolean; readonly slow?: boolean } = {}) {
  const memory = new InMemoryMemoryStore();
  const first = await memory.createBlock({ label: "refund-rules", content: "Refunds close within five days.", scope: "agent" });
  const second = await memory.createBlock({ label: "vip-list", content: "Customer 42 is on the VIP list.", scope: "agent" });
  const seen: string[] = [];
  const model: ModelProvider = {
    id: "route-lease-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.agent.id === "triage") {
        return options.handOff === false ? { content: "triaged" } : {
          content: "Billing question.",
          toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "invoice" } }]
        };
      }
      seen.push(JSON.stringify(request.messages));
      if (options.slow === true) await new Promise((resolve) => setTimeout(resolve, 200));
      return { content: "billed" };
    }
  };
  const triage = agent({
    id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [],
    handoffs: ["billing"],
    handoffPolicies: [{ toAgentId: "billing", ...route }]
  });
  const biller = agent({
    id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [],
    memory: { enabled: true, scopes: ["user", "workspace"], sharedBlockIds: [first.id, second.id] }
  });
  const app = createOmega({ providers: [model], memory, agents: [triage, biller], defaultAgent: "triage" });
  const team = () => app.runWorkflow(defineTeam({ name: "Desk", agents: [triage, biller] }), "An invoice question.");
  return { app, seen, team };
}

describe("a review_required route needs an approval", () => {
  it("app.run does not route it without an approval", async () => {
    const { app, seen } = await rig({ trustLevel: "review_required" });
    const output = await app.run("An invoice question.", { maxHandoffs: 1 });
    expect(output.agentId).toBe("triage");
    expect(output.metadata?.handoffBlocked).toBeDefined();
    expect(seen).toHaveLength(0);
  });

  it("a team run waits for the route's approval", async () => {
    const { team, seen } = await rig({ trustLevel: "review_required" }, { handOff: false });
    const run = await team();
    expect(run.status).toBe("waiting");
    expect(run.steps.find((step) => step.nodeId === "agent_2_billing")?.waiting?.approvalId).toBe("handoff:agent-1-agent-2");
    expect(seen).toHaveLength(0);
  });
});

describe("a route's context lease binds the target's run", () => {
  it("app.run: maxRefs limits the shared blocks the target reads", async () => {
    const { app, seen } = await rig({ contextLease: { maxRefs: 2 } });
    await app.run("An invoice question.", { maxHandoffs: 1 });
    expect(seen[0]).toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("team run: maxRefs limits the shared blocks the next agent reads", async () => {
    const { team, seen } = await rig({ contextLease: { maxRefs: 2 } }, { handOff: false });
    const run = await team();
    expect(run.status).toBe("succeeded");
    expect(seen[0]).toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("team run: a lease without read lends no shared blocks", async () => {
    const { team, seen } = await rig({ contextLease: { permissions: ["cite"] } }, { handOff: false });
    const run = await team();
    expect(run.status).toBe("succeeded");
    expect(seen[0]).not.toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("app.run: ttlMs aborts a target that runs longer", async () => {
    const { app } = await rig({ contextLease: { ttlMs: 20 } }, { slow: true });
    await expect(app.run("An invoice question.", { maxHandoffs: 1 })).rejects.toThrow();
  });

  it("team run: ttlMs fails a step that runs longer", async () => {
    const { team } = await rig({ contextLease: { ttlMs: 20 } }, { handOff: false, slow: true });
    const run = await team();
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run.steps)).toContain("ttlMs");
  });
});
