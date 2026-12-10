import { describe, expect, it } from "vitest";
import {
  OMEGA_HANDOFF_TOOL_NAME,
  OmegaRunLimitExceededError,
  OmegaSpendBudgetExceededError,
  agent,
  createOmega,
  defineTeam,
  defineTool,
  type HandoffRoutePolicy,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Known issue 66: a handoff route's `budget` is enforced on the target's run, in app.run and in a
// workflow (team) step, not only recorded.

type Billing = "tool-pair" | "loop" | "slow";

function rig(billing: Billing, budget: HandoffRoutePolicy["budget"], route = true) {
  const calls = { billing: 0, lookups: 0 };
  const lookup = defineTool({
    name: "lookup",
    description: "look something up",
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      calls.lookups += 1;
      return "found";
    }
  });
  const model: ModelProvider = {
    id: "route-budget-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.agent.id === "triage") {
        return !route ? { content: "triaged" } : {
          content: "Billing question.",
          toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "invoice" } }]
        };
      }
      calls.billing += 1;
      if (billing === "slow") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: "billed" };
      }
      if (billing === "loop") {
        return { content: "", toolCalls: [{ id: `l${calls.billing}`, name: "lookup", arguments: {} }] };
      }
      // Answer once a lookup has come back: the runtime's tool-free finalization turn ends on a system
      // message, not the tool results, so the last message alone does not say the tools ran.
      return request.messages.some((message) => message.role === "tool" && message.name === "lookup")
        ? { content: "billed" }
        : { content: "", toolCalls: [{ id: "a", name: "lookup", arguments: {} }, { id: "b", name: "lookup", arguments: {} }] };
    }
  };
  const triage = agent({
    id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [],
    handoffs: ["billing"],
    handoffPolicies: [{ toAgentId: "billing", ...(budget === undefined ? {} : { budget }) }]
  });
  const biller = agent({ id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [lookup] });
  const app = createOmega({ providers: [model], agents: [triage, biller], defaultAgent: "triage" });
  return { app, calls, triage, biller };
}

async function teamRun(billing: Billing, budget: HandoffRoutePolicy["budget"]) {
  const { app, calls, triage, biller } = rig(billing, budget, false);
  const run = await app.runWorkflow(defineTeam({ name: "Desk", agents: [triage, biller] }), "An invoice question.");
  return { run, calls };
}

describe("handoff route budget on app.run", () => {
  it("maxToolCalls caps the target's tool calls", async () => {
    const { app, calls } = rig("tool-pair", { maxToolCalls: 1 });
    await app.run("An invoice question.", { maxHandoffs: 1 });
    expect(calls.lookups).toBe(1);
  });

  it("maxModelCalls stops the target before a call past the limit", async () => {
    const { app, calls } = rig("loop", { maxModelCalls: 2 });
    const error = await app.run("An invoice question.", { maxHandoffs: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(calls.billing).toBe(2);
  });

  it("maxCostUsd stops a target whose model has no known price", async () => {
    const { app, calls } = rig("tool-pair", { maxCostUsd: 5 });
    const error = await app.run("An invoice question.", { maxHandoffs: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(calls.billing).toBe(1);
  });

  it("maxDurationMs aborts a target that runs longer", async () => {
    const { app } = rig("slow", { maxDurationMs: 20 });
    await expect(app.run("An invoice question.", { maxHandoffs: 1 })).rejects.toThrow();
  });

  it("a budget limit that is not a positive number fails the hop", async () => {
    const { app } = rig("tool-pair", { maxToolCalls: 0 });
    await expect(app.run("An invoice question.", { maxHandoffs: 1 })).rejects.toThrow(/maxToolCalls/);
  });
});

describe("handoff route budget in a team run", () => {
  it("maxToolCalls caps the next agent's tool calls", async () => {
    const { run, calls } = await teamRun("tool-pair", { maxToolCalls: 1 });
    expect(run.status).toBe("succeeded");
    expect(calls.lookups).toBe(1);
  });

  it("maxModelCalls fails the step before a call past the limit", async () => {
    const { run, calls } = await teamRun("loop", { maxModelCalls: 2 });
    expect(run.status).toBe("failed");
    expect(calls.billing).toBe(2);
  });

  it("maxDurationMs fails a step that runs longer", async () => {
    const { run } = await teamRun("slow", { maxDurationMs: 20 });
    expect(run.status).toBe("failed");
    expect(JSON.stringify(run.steps)).toContain("maxDurationMs");
  });
});
