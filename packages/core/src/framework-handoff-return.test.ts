import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  createOmega,
  jsonObjectOutput,
  type AgentSpec,
  type HandoffPendingApproval,
  type HandoffRoutePolicy,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RuntimePendingToolTurn
} from "./index.js";
import { validateAgentSpec } from "./schema.js";

// A handoff route can bring the target's answer back to the agent that routed to it: the lead's
// `handoffPolicies` entry sets `returnToSource: true`, the specialist names no way back, and `app.run`
// runs the lead again with the specialist's answer as one more hop.

const QUESTION = "Which city is the capital of France?";
const ANSWER = "Paris is the capital of France.";
const FINAL = "Lead: Paris, as the researcher found.";

const text = (content: unknown): string => (typeof content === "string" ? content : JSON.stringify(content));
const lastUser = (request: ModelRequest): string => text([...request.messages].reverse().find((message) => message.role === "user")?.content ?? "");
const handoffTo = (agentId: string, reason: string): ModelResponse => ({
  content: "",
  toolCalls: [{ id: `to-${agentId}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: agentId, reason } }]
});

type Route = Omit<HandoffRoutePolicy, "toAgentId">;

function team(route: Route) {
  const requests: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "return-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      // A snapshot: the runtime goes on appending to the request's message list after the call.
      requests.push({ ...request, messages: [...request.messages] });
      if (request.agent.id === "researcher") return { content: ANSWER };
      return lastUser(request).startsWith("The researcher agent answered:") ? { content: FINAL } : handoffTo("researcher", "Find the capital.");
    }
  };
  const agents: AgentSpec[] = [
    { id: "lead", name: "Lead", instructions: "You lead the research.", model: model.id, tools: [],
      handoffs: ["researcher"], handoffPolicies: [{ toAgentId: "researcher", ...route }] },
    { id: "researcher", name: "Researcher", instructions: "You research one question.", model: model.id, tools: [] }
  ];
  const app = createOmega({ providers: [model], autoTracing: false, streaming: "off", agents, defaultAgent: "lead" });
  const of = (agentId: string) => requests.filter((request) => request.agent.id === agentId);
  return { app, requests, of };
}

describe("app.run: a handoff route that returns to its source", () => {
  it("a returnToSource route brings the specialist answer back to the lead and the lead answers last", async () => {
    const t = team({ returnToSource: true });
    const out = await t.app.run("lead", QUESTION, { maxHandoffs: 2 });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(out.agentId).toBe("lead");
    expect(out.content).toBe(FINAL);
    expect(t.requests.map((request) => request.agent.id)).toEqual(["lead", "researcher", "lead"]);
    // The specialist is offered no way back: the route the lead declared brings the answer home.
    expect(t.of("researcher")[0]!.tools.map((tool) => tool.name)).not.toContain(OMEGA_HANDOFF_TOOL_NAME);
    const back = t.of("lead")[1]!;
    expect(lastUser(back)).toBe(`The researcher agent answered:\n\n${ANSWER}`);
    expect(back.metadata?.handoffFrom).toEqual(["lead", "researcher"]);
    expect(text(back.messages.find((message) => message.role === "system")?.content)).toContain("You lead the research.");
    expect(out.metadata !== undefined && Object.hasOwn(out.metadata, "handoffReturn")).toBe(false);
  });

  it("the return hop counts against maxHandoffs and reports handoffReturn when the limit is spent", async () => {
    const t = team({ returnToSource: true });
    const out = await t.app.run("lead", QUESTION, { maxHandoffs: 1 });
    expect(out.metadata?.handoffReturn).toEqual({ toAgentId: "lead", reason: "maxHandoffs reached" });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher"]);
    expect(out.agentId).toBe("researcher");
    expect(out.content).toBe(ANSWER);
    expect(t.of("lead")).toHaveLength(1);
  });

  it("contextMode last on the route carries only the request and answer on the return", async () => {
    const t = team({ returnToSource: true, contextMode: "last" });
    const out = await t.app.run("lead", QUESTION, { maxHandoffs: 2 });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    const back = t.of("lead")[1]!;
    const turns = back.messages.filter((message) => message.role !== "system").map((message) => ({ role: message.role, content: text(message.content) }));
    expect(turns).toEqual([
      { role: "user", content: QUESTION },
      { role: "assistant", content: ANSWER },
      { role: "user", content: `The researcher agent answered:\n\n${ANSWER}` }
    ]);
    expect(back.messages.some((message) => message.role === "tool" || (message.toolCalls?.length ?? 0) > 0)).toBe(false);
  });

  it("the return hop does not ask approveHandoff again", async () => {
    const t = team({ returnToSource: true, requireApproval: true });
    const asked: string[] = [];
    const out = await t.app.run("lead", QUESTION, {
      maxHandoffs: 2,
      approveHandoff: (request) => {
        asked.push(`${request.fromAgentId}->${request.toAgentId}`);
        return { approved: true };
      }
    });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(asked).toEqual(["lead->researcher"]);
    expect(out.metadata?.handoffApprovals).toHaveLength(1);
    expect(out.content).toBe(FINAL);
  });

  it("schema rejects a non-boolean returnToSource", () => {
    const spec = { id: "lead", name: "Lead", instructions: "Lead.", model: "openai:gpt-4o-mini", tools: [], handoffs: ["researcher"] };
    const rejected = validateAgentSpec({ ...spec, handoffPolicies: [{ toAgentId: "researcher", returnToSource: "yes" }] });
    expect(rejected.ok).toBe(false);
    expect(rejected.issues).toContainEqual({ path: "$.handoffPolicies[0].returnToSource", message: "must be a boolean." });
    expect(validateAgentSpec({ ...spec, handoffPolicies: [{ toAgentId: "researcher", returnToSource: true }] }).ok).toBe(true);
  });

  it("a returning route that waited for approval returns to the lead after resumeHandoff", async () => {
    const requests: ModelRequest[] = [];
    const model: ModelProvider = {
      id: "return-resume-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        requests.push({ ...request, messages: [...request.messages] });
        if (request.agent.id === "pricing") return { content: "Acme costs $12.50." };
        if (request.agent.id === "shipping") return { content: "Acme ships in 9 days." };
        const said = lastUser(request);
        if (said.startsWith("The shipping agent answered:")) return { content: "Acme: $12.50, 9 days." };
        if (said.startsWith("The pricing agent answered:")) return handoffTo("shipping", "Lead times.");
        return handoffTo("pricing", "Prices.");
      }
    };
    const app = createOmega({
      providers: [model], autoTracing: false, streaming: "off", defaultAgent: "lead",
      agents: [
        { id: "lead", name: "Lead", instructions: "You lead.", model: model.id, tools: [], handoffs: ["pricing", "shipping"],
          handoffPolicies: [{ toAgentId: "pricing", returnToSource: true }, { toAgentId: "shipping", returnToSource: true, requireApproval: true }] },
        { id: "pricing", name: "Pricing", instructions: "Price.", model: model.id, tools: [] },
        { id: "shipping", name: "Shipping", instructions: "Ship.", model: model.id, tools: [] }
      ]
    });
    const first = await app.run("lead", "Pick a supplier.", { maxHandoffs: 4 });
    expect(first.metadata?.handoffChain).toEqual(["lead", "pricing", "lead"]);
    const record = first.metadata?.handoffPending as unknown as HandoffPendingApproval;
    expect(record).toBeDefined();
    const resumed = await app.resumeHandoff(JSON.parse(JSON.stringify(record)) as HandoffPendingApproval, { approved: true });
    expect(resumed.metadata?.handoffChain).toEqual(["lead", "pricing", "lead", "shipping", "lead"]);
    expect(resumed.agentId).toBe("lead");
    expect(resumed.content).toBe("Acme: $12.50, 9 days.");
    expect(lastUser(requests.at(-1)!)).toBe("The shipping agent answered:\n\nAcme ships in 9 days.");
  });

  it("a lead suspended after a return resumes through app.run with the chain that returned to it", async () => {
    const counts = { gates: 0 };
    const seen: string[] = [];
    let suspend = true;
    const model: ModelProvider = {
      id: "return-suspend-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        seen.push(request.agent.id);
        if (request.agent.id === "researcher") return { content: ANSWER };
        if (!lastUser(request).startsWith("The researcher agent answered:")) return handoffTo("researcher", "Find the capital.");
        const gated = request.messages.some((message) => message.role === "tool" && message.toolCallId === "lead-gate");
        return gated ? { content: FINAL } : { content: "", toolCalls: [{ id: "lead-gate", name: "gate", arguments: {} }] };
      }
    };
    const app = createOmega({
      providers: [model], autoTracing: false, streaming: "off", defaultAgent: "lead",
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "handoff-return-suspend-run" },
      tools: [{ name: "gate", description: "An approval-gated effect.", inputSchema: { type: "object", properties: {} },
        annotations: { approval: { mode: "always" } }, execute: () => ({ count: ++counts.gates }) }],
      approveTool: () => {
        if (suspend) throw new Error("Approval suspended.");
        return { approved: true };
      },
      agents: [
        { id: "lead", name: "Lead", instructions: "You lead.", model: model.id, tools: ["gate"], sandbox: { mode: "none" },
          handoffs: ["researcher"], handoffPolicies: [{ toAgentId: "researcher", returnToSource: true }] },
        { id: "researcher", name: "Researcher", instructions: "Research.", model: model.id, tools: [] }
      ]
    });
    let saved: RuntimePendingToolTurn | undefined;
    await expect(app.run("lead", { input: QUESTION, sessionId: "return-suspend" }, {
      maxHandoffs: 2,
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow("Approval suspended.");
    expect(seen).toEqual(["lead", "researcher", "lead"]);
    expect(saved).toBeDefined();
    seen.length = 0;
    suspend = false;
    const out = await app.run("lead", { input: QUESTION, sessionId: "return-suspend" }, {
      pendingToolTurn: saved!, handoffResume: { chain: ["lead", "researcher"] }, maxHandoffs: 2
    });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(out.content).toBe(FINAL);
    expect(seen).toEqual(["lead"]);
    expect(counts.gates).toBe(1);
  });

  it("a contextMode last return runs the lead in its own journal epoch, so its identical call executes", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let effects = 0;
    const model: ModelProvider = {
      id: "return-journal-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const id = request.agent.id;
        const result = request.messages.find((message) => message.role === "tool" && message.toolCallId === `${id}-effect`);
        if (id === "lead" && !lastUser(request).startsWith("The researcher agent answered:")) return handoffTo("researcher", "Count once.");
        if (result === undefined) return { content: "", toolCalls: [{ id: `${id}-effect`, name: "effect", arguments: {} }] };
        return { content: text(result.content) };
      }
    };
    const app = createOmega({
      providers: [model], autoTracing: false, streaming: "off", defaultAgent: "lead",
      journal: { store, runId: "handoff-return-journal-run" },
      tools: [{ name: "effect", description: "Count an effect.", inputSchema: { type: "object", properties: {} },
        execute: (_input, context) => ({ count: ++effects, agent: context.agent.id }) }],
      agents: [
        { id: "lead", name: "Lead", instructions: "You lead.", model: model.id, tools: ["effect"], sandbox: { mode: "none" },
          handoffs: ["researcher"], handoffPolicies: [{ toAgentId: "researcher", returnToSource: true, contextMode: "last" }] },
        { id: "researcher", name: "Researcher", instructions: "Research.", model: model.id, tools: ["effect"], sandbox: { mode: "none" } }
      ]
    });
    const out = await app.run("lead", "Count.", { maxHandoffs: 2 });
    expect(out.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(effects).toBe(2);
    const own = out.toolResults.find((result) => result.name === "effect");
    expect(own).toMatchObject({ ok: true, content: { count: 2, agent: "lead" } });
    expect(own?.metadata?.replayed).not.toBe(true);
  });

  it("handoffResume refuses a step back that closes no returning route", async () => {
    // The lead's route returns, but this chain never went from the lead to the researcher: nothing returns to the lead.
    const t = team({ returnToSource: true });
    await expect(t.app.run("lead", QUESTION, { handoffResume: { chain: ["researcher"] }, maxHandoffs: 2 })).rejects.toThrow(TypeError);
    expect(t.requests).toHaveLength(0);
  });

  it("a target that lists its source returns by its own route's budget, live and on handoffResume", async () => {
    const counts = { lookups: 0 };
    const model: ModelProvider = {
      id: "return-own-route-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.agent.id === "researcher") return { content: ANSWER };
        if (!lastUser(request).startsWith("The researcher agent answered:")) return handoffTo("researcher", "Find the capital.");
        // Two lookups at once: the researcher's route to the lead allows one.
        return request.messages.some((message) => message.role === "tool" && message.name === "lookup")
          ? { content: FINAL }
          : { content: "", toolCalls: [{ id: "a", name: "lookup", arguments: {} }, { id: "b", name: "lookup", arguments: {} }] };
      }
    };
    const app = createOmega({
      providers: [model], autoTracing: false, streaming: "off", defaultAgent: "lead",
      tools: [{ name: "lookup", description: "Look something up.", inputSchema: { type: "object", properties: {} },
        execute: () => { counts.lookups += 1; return "found"; } }],
      agents: [
        { id: "lead", name: "Lead", instructions: "You lead.", model: model.id, tools: ["lookup"], sandbox: { mode: "none" },
          handoffs: ["researcher"], handoffPolicies: [{ toAgentId: "researcher", returnToSource: true }] },
        { id: "researcher", name: "Researcher", instructions: "Research.", model: model.id, tools: [],
          handoffs: ["lead"], handoffPolicies: [{ toAgentId: "lead", budget: { maxToolCalls: 1 } }] }
      ]
    });
    const live = await app.run("lead", QUESTION, { maxHandoffs: 2 });
    expect(live.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(live.content).toBe(FINAL);
    expect(counts.lookups).toBe(1);
    counts.lookups = 0;
    const resumed = await app.run("lead", `The researcher agent answered:\n\n${ANSWER}`, { handoffResume: { chain: ["lead", "researcher"] }, maxHandoffs: 2 });
    expect(resumed.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(resumed.content).toBe(FINAL);
    expect(counts.lookups).toBe(1);
  });
});

// runJson shares app.run's handoff routing, so a returnToSource route brings the specialist's answer back to the lead
// there too: the back hop runs through runJson's own dispatch, the lead's output contract checks its final answer, and
// the back hop's model usage is added to the call's usage like any other hop's.
describe("runJson: a handoff route that returns to its source", () => {
  it("runJson returns a returnToSource target's answer to its source and counts the back hop's usage", async () => {
    const requests: ModelRequest[] = [];
    const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 1, totalTokens: inputTokens + 1 });
    const model: ModelProvider = {
      id: "return-runjson-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        requests.push({ ...request, messages: [...request.messages] });
        if (request.agent.id === "researcher") return { content: ANSWER, usage: usage(20) };
        return lastUser(request).startsWith("The researcher agent answered:")
          ? { content: '{"city":"Paris"}', usage: usage(300) }
          : { ...handoffTo("researcher", "Find the capital."), usage: usage(4000) };
      }
    };
    const app = createOmega({
      providers: [model], autoTracing: false, streaming: "off", defaultAgent: "lead",
      agents: [
        agent({ id: "lead", name: "Lead", instructions: "You lead the research.", model: model.id, tools: [],
          handoffs: ["researcher"], handoffPolicies: [{ toAgentId: "researcher", returnToSource: true }],
          output: jsonObjectOutput({ city: "string" }, { required: ["city"], additionalProperties: false }) }),
        agent({ id: "researcher", name: "Researcher", instructions: "You research one question.", model: model.id, tools: [] })
      ]
    });
    const result = await app.runJson("lead", QUESTION, { maxHandoffs: 2 });
    expect(result.value).toEqual({ city: "Paris" });
    expect(result.run.agentId).toBe("lead");
    expect(result.run.metadata?.handoffChain).toEqual(["lead", "researcher", "lead"]);
    expect(requests.map((request) => request.agent.id)).toEqual(["lead", "researcher", "lead"]);
    const back = requests[2]!;
    expect(lastUser(back)).toBe(`The researcher agent answered:\n\n${ANSWER}`);
    expect(back.metadata?.handoffFrom).toEqual(["lead", "researcher"]);
    // 4000 (lead hands off) + 20 (researcher answers) + 300 (the back hop): the back hop's usage is counted.
    expect(result.usage).toMatchObject({ inputTokens: 4320, outputTokens: 3, totalTokens: 4323 });
  });
});
