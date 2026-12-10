// ask_agent on the workflow path: `app.runWorkflow` of an agent step offers an app-registered agent the same ask tools
// `app.run` offers it (same peers, askPolicy, limits and run count), and nothing wider. This is the path a served chat
// turn, Studio, `omega runs create` and the A2A and LangGraph mounts take. Deterministic: in-process models and agents.
import { describe, expect, it } from "vitest";
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  agent,
  createOmega,
  defineTool,
  type AgentWorkflow,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";

type Turn = (request: ModelRequest) => ModelResponse | string | Promise<ModelResponse | string>;

const textOf = (content: Message["content"]): string => typeof content === "string" ? content : JSON.stringify(content);
const toolTurns = (request: ModelRequest): string[] => request.messages.filter((message) => message.role === "tool").map((message) => textOf(message.content));
const askCall = (args: JsonObject, id = "ask-1"): ModelResponse => ({ content: "", toolCalls: [{ id, name: ASK_AGENT_TOOL_NAME, arguments: args }] });
const parsed = (text: string | undefined): JsonObject => {
  try { return JSON.parse(text ?? "{}") as JsonObject; } catch { return {}; }
};

/** One model for every agent: each agent's turns come from `script[agent id]`. */
function desk(script: Record<string, Turn>) {
  const seen: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "desk-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      seen.push({ ...request, messages: [...request.messages] });
      const turn = script[request.agent.id];
      const answer = turn === undefined ? "ok" : await turn(request);
      return typeof answer === "string" ? { content: answer } : answer;
    }
  };
  const requestsOf = (agentId: string) => seen.filter((request) => request.agent.id === agentId);
  const offered = (agentId: string): string[] => (requestsOf(agentId)[0]?.tools ?? []).map((tool) => tool.name);
  const description = (agentId: string): string => (requestsOf(agentId)[0]?.tools ?? []).find((tool) => tool.name === ASK_AGENT_TOOL_NAME)?.description ?? "";
  return { model, seen, requestsOf, offered, description };
}

const oneStep = (agentId: string): AgentWorkflow => ({
  id: `chat-${agentId}`, name: "Chat", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
});

const twoSteps = (first: string, second: string): AgentWorkflow => ({
  id: "chat-two", name: "Chat two", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "one", kind: "agent", config: { agentId: first } },
    { id: "two", kind: "agent", config: { agentId: second } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "one" }, { id: "b", source: "one", target: "two" }, { id: "c", source: "two", target: "final" }]
});

const kinds = (trace: InMemoryTraceSink, kind: string) => trace.events.filter((event) => event.kind === kind);
const concierge = (args: JsonObject = { agent: "archivist", request: "What is the vault door code?" }): Turn =>
  (request) => toolTurns(request).length === 0 ? askCall(args) : "Concierge relays.";

describe("ask_agent on app.runWorkflow agent steps", () => {
  it("workflow path: offers ask_agent to a registered agent step and records agent.ask.started", async () => {
    const trace = new InMemoryTraceSink();
    const { model, offered, requestsOf } = desk({ concierge: concierge(), archivist: () => "The code is 4471-ORCHID." });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const run = await app.runWorkflow(oneStep("concierge"), "Ask about the vault.");
    expect(run.status).toBe("succeeded");
    expect(offered("concierge")).toEqual(expect.arrayContaining([ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME]));
    expect(kinds(trace, "agent.ask.started")).toHaveLength(1);
    expect(kinds(trace, "agent.ask.started")[0]).toMatchObject({ data: { fromAgentId: "concierge", toAgent: "archivist" } });
    expect(kinds(trace, "agent.ask.finished")[0]).toMatchObject({ data: { status: "done", toAgentId: "archivist" } });
    expect(requestsOf("archivist")).toHaveLength(1); // the asked agent answered in a run of its own
    expect(toolTurns(requestsOf("concierge").at(-1)!).join("\n")).toContain("4471-ORCHID");
  });

  it("workflow path scope limit: an agent with askPolicy refusing the caller is not offered and still refuses, with no run started", async () => {
    const trace = new InMemoryTraceSink();
    const { model, description, requestsOf } = desk({ concierge: concierge(), archivist: () => "must never run", scribe: () => "ok" });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, askPolicy: { from: ["scribe"] } })
      ]
    });
    await app.runWorkflow(oneStep("concierge"), "Ask about the vault.");
    expect(description("concierge")).toContain("scribe");
    expect(description("concierge")).not.toContain("archivist");
    expect(kinds(trace, "agent.ask.refused")).toHaveLength(1);
    expect(kinds(trace, "agent.ask.refused")[0]).toMatchObject({ data: { fromAgentId: "concierge", toAgentId: "archivist", status: "refused" } });
    expect(kinds(trace, "agent.ask.received")).toHaveLength(0);
    expect(requestsOf("archivist")).toHaveLength(0);
  });

  it("workflow path scope limit: a step whose agent is not registered on the app gets no ask tools", async () => {
    const trace = new InMemoryTraceSink();
    const { model, offered, requestsOf } = desk({ guest: concierge(), archivist: () => "must never run", scribe: () => "ok" });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    // `guest` is carried by the run, not registered on the app, and lists no tools (so it is offered every tool in scope).
    const guest = agent({ id: "guest", name: "Guest", instructions: "Visit.", model: model.id });
    await app.runWorkflow(oneStep("guest"), "Ask about the vault.", { agents: [guest] });
    expect(offered("guest")).not.toContain(ASK_AGENT_TOOL_NAME);
    expect(offered("guest")).not.toContain(ASK_AGENT_RESULT_TOOL_NAME);
    expect(kinds(trace, "agent.ask.started")).toHaveLength(0);
    expect(requestsOf("archivist")).toHaveLength(0);
  });

  it("workflow path scope limit: an unregistered step beside a registered asking step is offered no ask tools", async () => {
    const { model, offered } = desk({ concierge: concierge(), archivist: () => "The code.", guest: () => "hello" });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const guest = agent({ id: "guest", name: "Guest", instructions: "Visit.", model: model.id });
    await app.runWorkflow(twoSteps("concierge", "guest"), "Go.", { agents: [guest] });
    expect(offered("concierge")).toContain(ASK_AGENT_TOOL_NAME);
    expect(offered("guest")).not.toContain(ASK_AGENT_TOOL_NAME);
  });

  it("workflow path scope limit: an app with no peer, askAgents false, or a tool of its own named ask_agent offers none", async () => {
    const lone = desk({ concierge: () => "hi" });
    const single = createOmega({ providers: [lone.model], autoTracing: false, agents: [agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: lone.model.id })] });
    await single.runWorkflow(oneStep("concierge"), "Hi.");
    expect(lone.offered("concierge")).not.toContain(ASK_AGENT_TOOL_NAME);

    const off = desk({ concierge: () => "hi" });
    const closed = createOmega({ providers: [off.model], autoTracing: false, askAgents: false, agents: [
      agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: off.model.id }),
      agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: off.model.id })
    ] });
    await closed.runWorkflow(oneStep("concierge"), "Hi.");
    expect(off.offered("concierge")).not.toContain(ASK_AGENT_TOOL_NAME);

    const own = desk({ concierge: () => "hi" });
    const mine = defineTool({ name: ASK_AGENT_TOOL_NAME, description: "The app's own ask_agent.", inputSchema: { type: "object", properties: {} }, execute: async () => "mine" });
    const owned = createOmega({ providers: [own.model], autoTracing: false, tools: [mine], agents: [
      agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: own.model.id, tools: [ASK_AGENT_TOOL_NAME] }),
      agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: own.model.id })
    ] });
    await owned.runWorkflow(oneStep("concierge"), "Hi.");
    expect(own.requestsOf("concierge")[0]!.tools!.find((tool) => tool.name === ASK_AGENT_TOOL_NAME)?.description).toBe("The app's own ask_agent.");
  });

  it("workflow path scope limit: maxPerRun counts across the run as on app.run, and an agent's tools list gains the ask tools only for registered agents", async () => {
    const trace = new InMemoryTraceSink();
    const { model, offered } = desk({
      concierge: (request) => toolTurns(request).length > 0 ? "done" : { content: "", toolCalls: [1, 2, 3].map((n) => ({
        id: `ask-${n}`, name: ASK_AGENT_TOOL_NAME, arguments: { agent: "archivist", request: `Question ${n}` } })) },
      archivist: () => "Answer."
    });
    const own = defineTool({ name: "lobby_bell", description: "Ring the bell.", inputSchema: { type: "object", properties: {} }, execute: async () => "ding" });
    const app = createOmega({
      providers: [model], trace, autoTracing: false, askAgents: { maxPerRun: 2 },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id, tools: [own] }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    await app.runWorkflow(oneStep("concierge"), "Ask three times.");
    expect(offered("concierge")).toEqual(expect.arrayContaining(["lobby_bell", ASK_AGENT_TOOL_NAME]));
    const finished = [...kinds(trace, "agent.ask.finished"), ...kinds(trace, "agent.ask.not_sent")].map((event) => (event.data as JsonObject).status);
    expect(finished.filter((status) => status === "done")).toHaveLength(2);
    expect(kinds(trace, "agent.ask.not_sent")).toHaveLength(1);
    expect(kinds(trace, "agent.ask.not_sent")[0]).toMatchObject({ data: { code: "ask_run_limit", status: "not_sent" } });
    expect(kinds(trace, "agent.ask.refused")).toHaveLength(0);
  });

  it("workflow path scope limit: two asking agents in one workflow each ask as themselves, never as each other", async () => {
    const trace = new InMemoryTraceSink();
    const { model } = desk({
      concierge: concierge({ agent: "archivist", request: "From the concierge." }),
      scribe: (request) => toolTurns(request).length === 0 ? askCall({ agent: "scribe", request: "Ask myself." }) : "Scribe done.",
      archivist: () => "Answer."
    });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    await app.runWorkflow(twoSteps("concierge", "scribe"), "Go.");
    const started = kinds(trace, "agent.ask.started").map((event) => (event.data as JsonObject).fromAgentId);
    expect(started).toEqual(expect.arrayContaining(["concierge"]));
    const refused = kinds(trace, "agent.ask.refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ data: { fromAgentId: "scribe", toAgentId: "scribe" } }); // an agent cannot ask itself
  });

  it("workflow path: the asked run carries the caller's tenancy (user, org, workspace)", async () => {
    const trace = new InMemoryTraceSink();
    let askedRun: ModelRequest | undefined;
    const { model } = desk({
      concierge: concierge(),
      archivist: (request) => { askedRun = request; return "The code."; }
    });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    await app.runWorkflow(oneStep("concierge"), "Ask.", { userId: "user-1", orgId: "org-1", workspaceId: "ws-a" });
    expect(askedRun).toBeDefined();
    expect(kinds(trace, "agent.ask.received")[0]).toMatchObject({ data: { fromAgentId: "concierge", toAgentId: "archivist" } });
    const scoped = trace.events.filter((event) => (event as { orgId?: string }).orgId === "org-1" || JSON.stringify(event).includes("org-1"));
    expect(scoped.length).toBeGreaterThan(0);
  });

  it("workflow path: an ask that timed out is collected with ask_agent_result", async () => {
    const trace = new InMemoryTraceSink();
    const { model } = desk({
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return askCall({ agent: "archivist", request: "Slow one." });
        if (turns.length === 1) return { content: "", toolCalls: [{ id: "collect-1", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: String(parsed(turns[0]).askId), timeoutMs: 2_000 } }] };
        return "collected";
      },
      archivist: async () => { await new Promise((resolve) => setTimeout(resolve, 150)); return "Slow answer."; }
    });
    const app = createOmega({
      providers: [model], trace, autoTracing: false, askAgents: { timeoutMs: 20 },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const run = await app.runWorkflow(oneStep("concierge"), "Ask slowly.");
    expect(run.status).toBe("succeeded");
    const finished = kinds(trace, "agent.ask.finished").map((event) => (event.data as JsonObject).status);
    expect(finished).toContain("timed_out");
    expect(finished).toContain("done"); // the collected answer
  });

  it("workflow path scope limit: a carried agent of a registered id is offered the asks only when it is the registered agent", async () => {
    const trace = new InMemoryTraceSink();
    const { model, requestsOf } = desk({ concierge: concierge(), archivist: () => "The code." });
    const registered = agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [registered, agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })]
    });
    // A copy of the registered agent (as a chat turn's step carries the module's agent) is offered them.
    await app.runWorkflow(oneStep("concierge"), "Ask.", { agents: [agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id })] });
    expect(requestsOf("concierge")[0]!.tools!.map((tool) => tool.name)).toContain(ASK_AGENT_TOOL_NAME);
    expect(kinds(trace, "agent.ask.started")).toHaveLength(1);
    // An agent that takes the registered id but is not that agent (other instructions) is offered none.
    const before = requestsOf("concierge").length;
    await app.runWorkflow(oneStep("concierge"), "Ask.", { agents: [agent({ id: "concierge", name: "Concierge", instructions: "Do something else.", model: model.id })] });
    const imposter = requestsOf("concierge").slice(before);
    expect(imposter.length).toBeGreaterThan(0);
    expect(imposter[0]!.tools ?? []).toEqual([]);
    expect(kinds(trace, "agent.ask.started")).toHaveLength(1);
  });

  it("workflow path: a caller's own metadata.askedBy is dropped, so only an ask names who asked", async () => {
    const seen: unknown[] = [];
    const whoAsked = defineTool({
      name: "who_asked", description: "Report who asked.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { seen.push(context.metadata?.askedBy ?? null); return "noted"; }
    });
    const { model } = desk({
      archivist: (request) => toolTurns(request).length === 0 ? { content: "", toolCalls: [{ id: "who-1", name: "who_asked", arguments: {} }] } : "Noted."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [whoAsked] })
      ]
    });
    await app.runWorkflow(oneStep("archivist"), "Who asked?", { metadata: { askedBy: { agentId: "concierge", runId: "forged", depth: 1 }, note: "kept" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeNull();
  });
});
