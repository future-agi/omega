import { describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  OMEGA_HANDOFF_TOOL_NAME,
  OmegaStructuredOutputError,
  agent,
  buildAgentTeam,
  createGroupChat,
  createOmega,
  defineTool,
  jsonObjectOutput,
  type HandoffRoutePolicy,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/**
 * app.runJson and session.runJson route a requested handoff as app.run does, and the output contract of the agent
 * that answers last decides the result: triage hands a billing question to billing, and billing's reply is checked
 * against billing's own schema. Repair turns go to that agent only; a refused or pending route is reported, never repaired.
 */
interface Seen { readonly agent: string; readonly system: string; readonly tools: readonly string[]; readonly handoffFrom: unknown }

const handOff = (to: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `handoff-${to}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: to, reason: "billing question" } }]
});

function desk(script: Record<string, ModelResponse[]>, options: { readonly policies?: readonly HandoffRoutePolicy[]; readonly streaming?: "off" } = {}) {
  const seen: Seen[] = [];
  const provider: ModelProvider = {
    id: "runjson-handoff-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const system = request.messages.find((message) => message.role === "system");
      seen.push({
        agent: request.agent.id,
        system: typeof system?.content === "string" ? system.content : "",
        tools: request.tools.map((tool) => tool.name),
        handoffFrom: request.metadata?.handoffFrom
      });
      const next = script[request.agent.id]?.shift();
      if (next === undefined) throw new Error(`unexpected dispatch for ${request.agent.id}`);
      return next;
    }
  };
  const app = createOmega({
    providers: [provider],
    autoTracing: false,
    ...(options.streaming === undefined ? {} : { streaming: options.streaming }),
    agents: [
      agent({
        id: "triage", name: "Triage", instructions: "Route billing questions to billing.", model: provider.id, tools: [],
        handoffs: ["billing"], ...(options.policies === undefined ? {} : { handoffPolicies: options.policies })
      }),
      agent({
        id: "billing", name: "Billing", instructions: "Resolve billing requests.", model: provider.id, tools: [],
        output: jsonObjectOutput({ refund: "boolean" }, { required: ["refund"], additionalProperties: false })
      })
    ],
    defaultAgent: "triage"
  });
  return { app, seen };
}

describe("runJson routes handoffs", () => {
  it("runJson routes triage→billing and validates billing's output contract", async () => {
    const { app, seen } = desk({ triage: [handOff("billing"), handOff("billing")], billing: [{ content: '{"refund":true}' }, { content: '{"refund":false}' }] });
    const result = await app.runJson("triage", "I was charged twice.");
    expect(result.value).toEqual({ refund: true });
    expect(result.repairs).toBe(0);
    expect(seen.slice(0, 2).map((entry) => entry.agent)).toEqual(["triage", "billing"]);
    expect(seen[1]!.system).toContain('"refund"');
    expect(seen[1]!.handoffFrom).toEqual(["triage"]);
    expect(result.run.agentId).toBe("billing");
    expect(result.run.metadata?.handoffChain).toEqual(["triage", "billing"]);

    const viaSession = await app.session({ userId: "ada" }).runJson("triage", "I was charged twice.");
    expect(viaSession.value).toEqual({ refund: false });
    expect(viaSession.run.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(seen.map((entry) => entry.agent)).toEqual(["triage", "billing", "triage", "billing"]);
  });

  it("repair turn goes to the last agent, not the source", async () => {
    const { app, seen } = desk({ triage: [handOff("billing")], billing: [{ content: "Refund issued." }, { content: '{"refund":true}' }] });
    const result = await app.runJson("triage", "I was charged twice.");
    expect(result.value).toEqual({ refund: true });
    expect(result.repairs).toBe(1);
    expect(seen.map((entry) => entry.agent)).toEqual(["triage", "billing", "billing"]);
    expect(result.run.metadata?.handoffChain).toEqual(["triage", "billing"]);
  });

  it("maxHandoffs 0 keeps today's empty-failure behaviour", async () => {
    const routed = desk({ triage: [handOff("billing")], billing: [{ content: '{"refund":true}' }] });
    const value = await routed.app.runJson("triage", "I was charged twice.");
    expect(value.value).toEqual({ refund: true });

    const { app, seen } = desk({ triage: [handOff("billing")] });
    const error = await app.runJson("triage", "I was charged twice.", { maxHandoffs: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect((error as OmegaStructuredOutputError).kind).toBe("empty");
    expect((error as OmegaStructuredOutputError).repairs).toBe(0);
    expect((error as OmegaStructuredOutputError).run.handoff?.toAgentId).toBe("billing");
    expect(seen.map((entry) => entry.agent)).toEqual(["triage"]);
  });

  it("approval-gated route without handler returns includeRaw raw.metadata.handoffPending, no repair", async () => {
    const { app, seen } = desk({ triage: [handOff("billing")] }, { policies: [{ toAgentId: "billing", requireApproval: true }] });
    const result = await app.runJson("triage", "I was charged twice.", { includeRaw: true, maxRepairs: 2 });
    expect(result.parsed).toBeNull();
    expect(result.parsingError?.kind).toBe("empty");
    expect(result.parsingError?.repairs).toBe(0);
    expect(result.raw.metadata?.handoffPending).toMatchObject({ fromAgentId: "triage", toAgentId: "billing", chain: ["triage"] });
    expect(result.parsingError?.message)
      .toBe("Structured output expected JSON, but the run ended on a handoff to billing that waits for approval (metadata.handoffPending).");
    expect(seen.map((entry) => entry.agent)).toEqual(["triage"]);
  });

  it("a refused route throws kind empty with run.metadata.handoffBlocked and no repair", async () => {
    const { app, seen } = desk({ triage: [handOff("billing")] }, { policies: [{ toAgentId: "billing", requireApproval: true }] });
    const error = await app.runJson("triage", "I was charged twice.", { maxRepairs: 2, approveHandoff: () => ({ approved: false, reason: "after hours" }) })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect((error as OmegaStructuredOutputError).kind).toBe("empty");
    expect((error as OmegaStructuredOutputError).repairs).toBe(0);
    expect((error as OmegaStructuredOutputError).run.metadata?.handoffBlocked).toMatchObject({ toAgentId: "billing", reason: "after hours" });
    expect((error as OmegaStructuredOutputError).message)
      .toBe("Structured output expected JSON, but the run ended on a handoff to billing that was not routed: after hours (metadata.handoffBlocked).");
    expect(seen.map((entry) => entry.agent)).toEqual(["triage"]);
  });

  it("strategy tool: a hop that hands off is not made to answer, and the agent that answers calls final_answer", async () => {
    const { app, seen } = desk({
      triage: [handOff("billing")],
      billing: [{ content: "", toolCalls: [{ id: "final", name: "final_answer", arguments: { refund: true } }] }]
    }, { streaming: "off" });
    const result = await app.runJson("triage", "I was charged twice.", { strategy: "tool" });
    expect(result.value).toEqual({ refund: true });
    expect(seen.map((entry) => entry.agent)).toEqual(["triage", "billing"]);
    expect(seen[1]!.tools).toContain("final_answer");
    expect(result.run.metadata?.handoffChain).toEqual(["triage", "billing"]);
  });

  it("strategy tool: an agent with its own final_answer scope hands off, and the agent it hands to answers", async () => {
    const { app, seen } = desk({
      triage: [{ ...handOff("billing"), usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } }],
      billing: [{ content: "", toolCalls: [{ id: "final", name: "final_answer", arguments: { refund: true } }], usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } }]
    }, { streaming: "off" });
    const result = await app.runJson("triage", "I was charged twice.", {
      strategy: "tool",
      output: jsonObjectOutput({ refund: "boolean" }, { required: ["refund"], additionalProperties: false })
    });
    expect(seen[0]!.tools).toContain("final_answer");
    expect(seen[0]!.tools).toContain(OMEGA_HANDOFF_TOOL_NAME);
    expect(result.value).toEqual({ refund: true });
    expect(seen.map((entry) => entry.agent)).toEqual(["triage", "billing"]);
    expect(result.run.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("usage adds up every hop of a routed call, on the result and on the error", async () => {
    const triageUsage = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
    const billingUsage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 };
    const { app } = desk({
      triage: [{ ...handOff("billing"), usage: triageUsage }, { ...handOff("billing"), usage: triageUsage }],
      billing: [{ content: '{"refund":true}', usage: billingUsage }, { content: '{"refund":"yes"}', usage: billingUsage }]
    });
    const result = await app.runJson("triage", "I was charged twice.");
    expect(result.value).toEqual({ refund: true });
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });

    const error = await app.runJson("triage", "I was charged twice.", { maxRepairs: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaStructuredOutputError);
    expect((error as OmegaStructuredOutputError).kind).toBe("validation");
    expect((error as OmegaStructuredOutputError).usage).toMatchObject({ inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  });

  it("internal runJson callers pass maxHandoffs 0", async () => {
    const provider: ModelProvider = {
      id: "internal-callers", supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id === "planner") {
          const member = (id: string) => ({ id, description: `Role ${id}`, instructions: `Answer as ${id}.` });
          return { content: JSON.stringify({ architecture: "sequential", agents: [member("A"), member("B")] }) };
        }
        return { content: JSON.stringify({ score: request.agent.id === "x" ? 0.9 : 0.8, message: `${request.agent.id} speaks` }) };
      }
    };
    const app = createOmega({
      providers: [provider], autoTracing: false,
      agents: [
        { id: "planner", name: "Planner", model: provider.id, instructions: "Plan a team.", tools: [] },
        { id: "x", name: "X", model: provider.id, instructions: "You are X.", tools: [] },
        { id: "y", name: "Y", model: provider.id, instructions: "You are Y.", tools: [] }
      ]
    });
    const spy = vi.spyOn(app, "runJson");
    await buildAgentTeam("task", { app, plannerAgentId: "planner", maxAgents: 2 });
    await createGroupChat({ app, members: ["x", "y"], maxMessages: 1 }).run("Plan together");
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    for (const call of spy.mock.calls) {
      const options = call[2] as { readonly maxHandoffs?: number } | undefined;
      expect(options?.maxHandoffs, `runJson(${String(call[0])}) pins maxHandoffs`).toBe(0);
    }
  });
});

// runJson shares app.run's handoff routing, so a route's budget, its context lease and the limits of a resumed route
// bind the target's run there too (known issue 66), as handoff-route-budget, -lease and -resume show for app.run.
type LimitRoute = Omit<HandoffRoutePolicy, "toAgentId">;
type LimitBilling = "tool-pair" | "loop" | "slow" | "answer";
const BILLED = '{"billed":true}';

async function limitDesk(route: LimitRoute, billing: LimitBilling) {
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
  const provider: ModelProvider = {
    id: "runjson-route-limits-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      if (request.agent.id === "triage") return handOff("billing");
      calls.billing += 1;
      seen.push(JSON.stringify(request.messages));
      if (billing === "slow") {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: BILLED };
      }
      if (billing === "answer") return { content: BILLED };
      if (billing === "loop") return { content: "", toolCalls: [{ id: `l${calls.billing}`, name: "lookup", arguments: {} }] };
      // Answer once a lookup has come back (the runtime's tool-free finalization turn ends on a system message).
      return request.messages.some((message) => message.role === "tool" && message.name === "lookup")
        ? { content: BILLED }
        : { content: "", toolCalls: [{ id: "a", name: "lookup", arguments: {} }, { id: "b", name: "lookup", arguments: {} }] };
    }
  };
  const app = createOmega({
    providers: [provider],
    memory,
    autoTracing: false,
    streaming: "off",
    agents: [
      agent({
        id: "triage", name: "Triage", instructions: "Route billing questions to billing.", model: provider.id, tools: [],
        handoffs: ["billing"], handoffPolicies: [{ toAgentId: "billing", ...route }]
      }),
      agent({
        id: "billing", name: "Billing", instructions: "Resolve billing requests.", model: provider.id, tools: [lookup],
        memory: { enabled: true, scopes: ["user", "workspace"], sharedBlockIds: [first.id, second.id] },
        output: jsonObjectOutput({ billed: "boolean" }, { required: ["billed"], additionalProperties: false })
      })
    ],
    defaultAgent: "triage"
  });
  return { app, calls, seen };
}

describe("runJson enforces a route's budget, context lease and resumed-route limits on the target's run", () => {
  it("budget: maxToolCalls caps the routed target's tool calls", async () => {
    const { app, calls } = await limitDesk({ budget: { maxToolCalls: 1 } }, "tool-pair");
    const result = await app.runJson("triage", "An invoice question.", { maxHandoffs: 1 });
    expect(result.value).toEqual({ billed: true });
    expect(result.run.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(calls.lookups).toBe(1);
  });

  it("budget: maxModelCalls stops the routed target before a call past the limit", async () => {
    const { app, calls } = await limitDesk({ budget: { maxModelCalls: 2 } }, "loop");
    const error = await app.runJson("triage", "An invoice question.", { maxHandoffs: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(calls.billing).toBe(2);
  });

  it("budget: maxDurationMs aborts a routed target that runs longer", async () => {
    const { app } = await limitDesk({ budget: { maxDurationMs: 20 } }, "slow");
    await expect(app.runJson("triage", "An invoice question.", { maxHandoffs: 1 })).rejects.toThrow();
  });

  it("context lease: maxRefs limits the shared blocks the routed target reads", async () => {
    const { app, seen } = await limitDesk({ contextLease: { maxRefs: 2 } }, "answer");
    const result = await app.runJson("triage", "An invoice question.", { maxHandoffs: 1 });
    expect(result.value).toEqual({ billed: true });
    expect(seen[0]).toContain("Refunds close within five days.");
    expect(seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("context lease: ttlMs aborts a routed target that runs longer", async () => {
    const { app } = await limitDesk({ contextLease: { ttlMs: 20 } }, "slow");
    await expect(app.runJson("triage", "An invoice question.", { maxHandoffs: 1 })).rejects.toThrow();
  });

  it("resumed route: handoffResume runs the resumed target under the route's budget and context lease", async () => {
    const budgeted = await limitDesk({ budget: { maxToolCalls: 1 } }, "tool-pair");
    const result = await budgeted.app.runJson("billing", "An invoice question.", { maxHandoffs: 1, handoffResume: { chain: ["triage"] } });
    expect(result.value).toEqual({ billed: true });
    expect(budgeted.calls.lookups).toBe(1);

    const leased = await limitDesk({ contextLease: { maxRefs: 2 } }, "answer");
    await leased.app.runJson("billing", "An invoice question.", { maxHandoffs: 1, handoffResume: { chain: ["triage"] } });
    expect(leased.seen[0]).toContain("Refunds close within five days.");
    expect(leased.seen[0]).not.toContain("Customer 42 is on the VIP list.");
  });

  it("resumed route: maxDurationMs aborts a resumed target that runs longer", async () => {
    const { app } = await limitDesk({ budget: { maxDurationMs: 20 } }, "slow");
    await expect(app.runJson("billing", "An invoice question.", { maxHandoffs: 1, handoffResume: { chain: ["triage"] } })).rejects.toThrow();
  });
});
