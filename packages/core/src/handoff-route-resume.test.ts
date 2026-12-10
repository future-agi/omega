import { describe, expect, it } from "vitest";
import {
  OMEGA_HANDOFF_TOOL_NAME,
  InMemoryMemoryStore,
  OmegaSpendBudgetExceededError,
  agent,
  createOmega,
  defineTool,
  type HandoffPendingApproval,
  type HandoffRoutePolicy,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Known issue 66: a handoff that waited for approval and is resumed with `app.resumeHandoff` (or an `app.run` that
// continues a chain with `handoffResume`) runs its target under the route's `budget` and `contextLease`, as a routed
// hop does: the resumed run is the target's first run, so the limits apply there too.

type Route = Omit<HandoffRoutePolicy, "toAgentId" | "requireApproval">;
type Billing = "tool-pair" | "slow" | "answer";

async function rig(route: Route, billing: Billing) {
  const memory = new InMemoryMemoryStore();
  const first = await memory.createBlock({ label: "refund-rules", content: "Refunds close within five days.", scope: "agent" });
  const second = await memory.createBlock({ label: "vip-list", content: "Customer 42 is on the VIP list.", scope: "agent" });
  const calls = { billing: 0, lookups: 0 };
  const seen: string[] = [];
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
    id: "route-resume-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.agent.id === "triage") {
        return {
          content: "Billing question.",
          toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "invoice" } }]
        };
      }
      calls.billing += 1;
      seen.push(JSON.stringify(request.messages));
      if (billing === "slow") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: "billed" };
      }
      if (billing === "answer") return { content: "billed" };
      // Answer once a lookup has come back (the runtime's tool-free finalization turn ends on a system message).
      return request.messages.some((message) => message.role === "tool" && message.name === "lookup")
        ? { content: "billed" }
        : { content: "", toolCalls: [{ id: "a", name: "lookup", arguments: {} }, { id: "b", name: "lookup", arguments: {} }] };
    }
  };
  const triage = agent({
    id: "triage", name: "Triage", instructions: "Route.", model: model.id, tools: [],
    handoffs: ["billing"],
    handoffPolicies: [{ toAgentId: "billing", requireApproval: true, ...route }]
  });
  const biller = agent({
    id: "billing", name: "Billing", instructions: "Bill.", model: model.id, tools: [lookup],
    memory: { enabled: true, scopes: ["user", "workspace"], sharedBlockIds: [first.id, second.id] }
  });
  const app = createOmega({ providers: [model], memory, agents: [triage, biller], defaultAgent: "triage" });
  // No approveHandoff: the gated route is not routed, and the run hands back the record to resume it later.
  const output = await app.run("An invoice question.", { maxHandoffs: 1 });
  const record = output.metadata?.handoffPending as unknown as HandoffPendingApproval;
  const resume = () => app.resumeHandoff(JSON.parse(JSON.stringify(record)) as HandoffPendingApproval, { approved: true });
  return { app, calls, seen, record, resume };
}

describe("app.resumeHandoff runs the target under the route's limits", () => {
  it("budget maxToolCalls caps the resumed target's tool calls", async () => {
    const { calls, record, resume } = await rig({ budget: { maxToolCalls: 1 } }, "tool-pair");
    expect(record).toBeDefined();
    expect(calls.billing).toBe(0);
    await resume();
    expect(calls.lookups).toBe(1);
  });

  it("budget maxCostUsd stops a resumed target whose model has no known price", async () => {
    const { calls, resume } = await rig({ budget: { maxCostUsd: 5 } }, "tool-pair");
    const error = await resume().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    expect(calls.billing).toBe(1);
  });

  it("budget maxDurationMs aborts a resumed target that runs longer", async () => {
    const { resume } = await rig({ budget: { maxDurationMs: 20 } }, "slow");
    await expect(resume()).rejects.toThrow();
  });

  it("contextLease maxRefs limits the shared blocks the resumed target reads", async () => {
    const { seen, resume } = await rig({ contextLease: { maxRefs: 2 } }, "answer");
    await resume();
    expect(seen[0]).toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("a contextLease without read lends the resumed target no shared blocks", async () => {
    const { seen, resume } = await rig({ contextLease: { permissions: ["cite"] } }, "answer");
    await resume();
    expect(seen[0]).not.toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("contextLease ttlMs aborts a resumed target that runs longer", async () => {
    const { resume } = await rig({ contextLease: { ttlMs: 20 } }, "slow");
    await expect(resume()).rejects.toThrow();
  });
});

describe("app.run with handoffResume runs the resumed agent under the route's limits", () => {
  it("budget maxToolCalls caps the resumed agent's tool calls", async () => {
    const { app, calls } = await rig({ budget: { maxToolCalls: 1 } }, "tool-pair");
    await app.run("billing", "An invoice question.", { maxHandoffs: 1, handoffResume: { chain: ["triage"] } });
    expect(calls.lookups).toBe(1);
  });
});
