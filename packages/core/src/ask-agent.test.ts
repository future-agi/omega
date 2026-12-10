// Agents asking agents: an agent of an app asks another agent with `ask_agent` and gets the answer, without a team.
// The asked agent answers in a run of its own (its own memory, tools and approvals), the two runs link both ways in the
// trace, and the ask is refused across workspaces, by the asked agent's ask setting and past the depth and fan-out limits.
// Deterministic: in-process models, tools and stores; the agents are invented.
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  InMemoryOmegaDurableTaskJournalStore,
  OmegaSpendBudgetExceededError,
  agent,
  createAskAgentTools,
  createOmega,
  defineTool,
  type AskAgentDirectory,
  type AskAgentTarget,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput,
  type RuntimeContext,
  type RuntimePendingToolTurn,
  type ToolApprovalRequest
} from "./index.js";
import { InMemoryTraceSink } from "./tracing.js";
import { offersNoServerTools } from "./agent-tool-allowlist.js";

type Turn = (request: ModelRequest) => ModelResponse | string | Promise<ModelResponse | string>;

const textOf = (content: Message["content"]): string => typeof content === "string" ? content : JSON.stringify(content);
const allText = (request: ModelRequest): string => request.messages.map((message) => textOf(message.content)).join("\n");
const toolTurns = (request: ModelRequest): string[] => request.messages.filter((message) => message.role === "tool").map((message) => textOf(message.content));
const lastTool = (request: ModelRequest): string | undefined => toolTurns(request).at(-1);
const parsed = (text: string | undefined): JsonObject => {
  try { return JSON.parse(text ?? "{}") as JsonObject; } catch { return {}; }
};
const askCall = (args: JsonObject, id = "ask-1"): ModelResponse => ({ content: "", toolCalls: [{ id, name: ASK_AGENT_TOOL_NAME, arguments: args }] });
const asks = (output: RunOutput): JsonObject[] =>
  output.toolResults.filter((result) => result.name === ASK_AGENT_TOOL_NAME || result.name === ASK_AGENT_RESULT_TOOL_NAME).map((result) => result.content as JsonObject);
const offered = (request: ModelRequest | undefined): string[] => (request?.tools ?? []).map((tool) => tool.name);

/** One model for every agent: each agent's turns come from `script[agent id]`. `seen` keeps every request. */
function desk(script: Record<string, Turn>, extra: Partial<ModelProvider> = {}) {
  const seen: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "desk-model",
    supports: ["text"],
    ...extra,
    async generate(request: ModelRequest) {
      seen.push({ ...request, messages: [...request.messages] });
      const turn = script[request.agent.id];
      const answer = turn === undefined ? "ok" : await turn(request);
      return typeof answer === "string" ? { content: answer } : answer;
    }
  };
  const requestsOf = (agentId: string): ModelRequest[] => seen.filter((request) => request.agent.id === agentId);
  return { model, seen, requestsOf };
}

/** Asks the archivist once, then relays what came back. */
const concierge = (args: JsonObject = { agent: "archivist", request: "What is the vault door code?" }): Turn =>
  (request) => lastTool(request) === undefined ? askCall(args) : `Concierge relays: ${lastTool(request)}`;

describe("ask_agent: the asked agent answers in its own context", () => {
  it("runs the asked agent with its own memory and its own tools, not the caller's", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "agent", agentId: "archivist", kind: "semantic", content: "The vault door code is 4471-ORCHID.", tags: [], importance: 0.9 });
    await memory.put({ scope: "agent", agentId: "concierge", kind: "semantic", content: "The lobby plant is lilac.", tags: [], importance: 0.9 });
    const shelfRuns: string[] = [];
    const shelf = defineTool({
      name: "shelf_lookup", description: "Look on the archive shelf.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { shelfRuns.push(context.agent.id); return "shelf B-12"; }
    });
    const { model, requestsOf } = desk({
      concierge: concierge(),
      archivist: (request) => lastTool(request) === undefined
        ? { content: "", toolCalls: [{ id: "shelf-1", name: "shelf_lookup", arguments: {} }] }
        : `From my memory: ${allText(request).includes("4471-ORCHID") ? "4471-ORCHID" : "unknown"} (${lastTool(request)})`
    });
    const recall = { enabled: true, scopes: ["agent" as const], topK: 3 };
    const app = createOmega({
      providers: [model], memory, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help the guest.", model: model.id, memory: recall }),
        agent({ id: "archivist", name: "Archivist", instructions: "Keep the records.", model: model.id, tools: [shelf], memory: recall })
      ]
    });

    const output = await app.run("concierge", "The guest needs the vault door code.");

    const [result] = asks(output);
    expect(result).toMatchObject({ status: "done", agent: { id: "archivist", name: "Archivist" } });
    expect(String(result!.answer)).toContain("4471-ORCHID");
    expect(result!.runId).toEqual(expect.any(String));
    expect(result!.runId).not.toBe(output.id);
    expect(shelfRuns).toEqual(["archivist"]);
    expect(offered(requestsOf("concierge")[0])).toContain(ASK_AGENT_TOOL_NAME);
    expect(offered(requestsOf("concierge")[0])).not.toContain("shelf_lookup");
    expect(offered(requestsOf("archivist")[0])).toContain("shelf_lookup");
    expect(requestsOf("archivist").map(allText).join("\n")).not.toContain("lilac");
    expect(allText(requestsOf("concierge")[0]!)).not.toContain("4471-ORCHID");
    expect(String(output.content)).toContain("4471-ORCHID");
  });

  it("links the two runs both ways in the trace", async () => {
    const trace = new InMemoryTraceSink();
    const { model } = desk({ concierge: concierge(), archivist: () => "The code is 4471-ORCHID." });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const output = await app.run("concierge", "Ask about the vault.");
    const [result] = asks(output);
    const started = trace.events.find((event) => event.kind === "agent.ask.started");
    const finished = trace.events.find((event) => event.kind === "agent.ask.finished");
    const received = trace.events.find((event) => event.kind === "agent.ask.received");
    expect(started).toMatchObject({ runId: output.id, traceId: output.traceId, data: { fromAgentId: "concierge", toAgent: "archivist", depth: 1, request: "What is the vault door code?" } });
    expect(finished).toMatchObject({ runId: output.id, data: { askId: result!.askId, status: "done", toAgentId: "archivist", toRunId: result!.runId, toTraceId: result!.traceId } });
    expect(received).toMatchObject({ runId: result!.runId, traceId: result!.traceId, data: { askId: result!.askId, fromAgentId: "concierge", fromRunId: output.id, fromTraceId: output.traceId, depth: 1 } });
  });

  it("wait answer returns the answer; wait handle returns an id that ask_agent_result awaits", async () => {
    const { model } = desk({
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return askCall({ agent: "archivist", request: "What is the vault door code?", wait: "handle" });
        if (turns.length === 1) return { content: "", toolCalls: [{ id: "collect-1", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: String(parsed(turns[0]).askId) } }] };
        return `Concierge relays: ${turns[1]}`;
      },
      archivist: () => "The code is 4471-ORCHID."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const output = await app.run("concierge", "Ask about the vault.", { sessionId: "guest-1" });
    const [handle, collected] = asks(output);
    expect(handle).toMatchObject({ status: "running", askId: expect.stringMatching(/^ask_/), agent: { id: "archivist" } });
    expect(collected).toMatchObject({ askId: handle!.askId, status: "done", answer: "The code is 4471-ORCHID." });

    // Another session of the same agent cannot collect it.
    const { model: other } = desk({
      concierge: (request) => lastTool(request) === undefined
        ? { content: "", toolCalls: [{ id: "collect-2", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: String(handle!.askId) } }] }
        : "done"
    });
    app.providers.register({ ...other, id: "desk-model-2" } as ModelProvider);
    app.registerAgent(agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: "desk-model-2" }));
    const stranger = await app.run("concierge", "Collect it.", { sessionId: "guest-2" });
    expect(asks(stranger)[0]).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
  });
});

describe("ask_agent: who may ask whom", () => {
  function boundDirectory(target: AskAgentTarget | undefined) {
    const ran: string[] = [];
    const trace = new InMemoryTraceSink();
    const directory: AskAgentDirectory = {
      resolve: () => target === undefined ? [] : [target],
      run: async (asked) => { ran.push(asked.id); return { status: "done", answer: "Audited." }; }
    };
    const { model } = desk({ concierge: concierge({ agent: "auditor", request: "Audit the ledger." }) });
    const app = createOmega({
      providers: [model], autoTracing: false, trace,
      agents: [agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id, tools: createAskAgentTools({ directory, trace }) })]
    });
    return { app, ran, trace };
  }
  /** What a caller and a trace reader can see of a refused ask, without its random askId. */
  async function seen(bound: ReturnType<typeof boundDirectory>, scope: JsonObject) {
    const output = await bound.app.run("Ask the auditor.", scope);
    const { askId: _askId, ...result } = asks(output)[0]!;
    const refused = bound.trace.events.find((event) => event.kind === "agent.ask.refused");
    const { askId: _eventAskId, fromRunId: _fromRunId, ...event } = (refused?.data ?? {}) as JsonObject;
    return JSON.stringify({ result, event });
  }

  it("an agent of another workspace or org looks exactly like an agent that does not exist, in the result and the trace", async () => {
    const unknown = await seen(boundDirectory(undefined), { orgId: "org-1", workspaceId: "ws-a" });
    expect(JSON.parse(unknown)).toMatchObject({ result: { status: "refused", code: "ask_unknown_agent" }, event: { code: "ask_unknown_agent" } });
    const other = boundDirectory({ id: "auditor", name: "Auditor", orgId: "org-1", workspaceId: "ws-b" });
    expect(await seen(other, { orgId: "org-1", workspaceId: "ws-a" })).toBe(unknown);
    expect(other.ran).toEqual([]);
    const otherOrg = boundDirectory({ id: "auditor", name: "Auditor", orgId: "org-2", workspaceId: "ws-a" });
    expect(await seen(otherOrg, { orgId: "org-1", workspaceId: "ws-a" })).toBe(unknown);
    expect(otherOrg.ran).toEqual([]);
    const noWorkspace = boundDirectory({ id: "auditor", name: "Auditor", orgId: "org-1", workspaceId: "ws-b" });
    const unknownNoWorkspace = await seen(boundDirectory(undefined), { orgId: "org-1" });
    expect(await seen(noWorkspace, { orgId: "org-1" })).toBe(unknownNoWorkspace);
    expect(unknown).not.toContain("Auditor");

    const same = boundDirectory({ id: "auditor", name: "Auditor", orgId: "org-1", workspaceId: "ws-a" });
    expect(asks(await same.app.run("Ask the auditor.", { orgId: "org-1", workspaceId: "ws-a" }))[0]).toMatchObject({ status: "done", answer: "Audited." });
    expect(same.ran).toEqual(["auditor"]);
  });

  it("reads the caller's tenancy as its own fields: a polluted Object.prototype names no workspace", async () => {
    const bound = boundDirectory({ id: "auditor", name: "Auditor", orgId: "org-1", workspaceId: "ws-b" });
    Object.defineProperty(Object.prototype, "workspaceId", { value: "ws-b", configurable: true, writable: true, enumerable: false });
    try {
      const output = await bound.app.run("Ask the auditor.", { orgId: "org-1" });
      expect(asks(output)[0]).toMatchObject({ status: "refused", code: "ask_unknown_agent" });
    } finally {
      delete (Object.prototype as { workspaceId?: unknown }).workspaceId;
    }
    expect(bound.ran).toEqual([]);
  });

  it("an agent whose ask setting refuses the caller is not run; a listed caller is", async () => {
    const { model, requestsOf } = desk({
      concierge: concierge(),
      scribe: concierge(),
      archivist: () => "The code is 4471-ORCHID."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, askPolicy: { from: ["scribe"] } })
      ]
    });
    const refused = await app.run("concierge", "Ask about the vault.");
    expect(asks(refused)[0]).toMatchObject({ status: "refused", code: "ask_refused_by_target", agent: { id: "archivist" } });
    expect(requestsOf("archivist")).toHaveLength(0);
    const admitted = await app.run("scribe", "Ask about the vault.");
    expect(asks(admitted)[0]).toMatchObject({ status: "done", answer: "The code is 4471-ORCHID." });

    const closed = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, askPolicy: { from: "none" } })
      ]
    });
    expect(asks(await closed.run("concierge", "Ask about the vault."))[0]).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
  });

  it("refuses an ask to itself, an unknown agent and a name two agents share", async () => {
    const { model } = desk({
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length > 0) return "done";
        return { content: "", toolCalls: [
          { id: "self", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "concierge", request: "Hello?" } },
          { id: "unknown", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "nobody", request: "Hello?" } },
          { id: "shared", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "Keeper", request: "Hello?" } }
        ] };
      }
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "keeper-a", name: "Keeper", instructions: "Keep.", model: model.id }),
        agent({ id: "keeper-b", name: "Keeper", instructions: "Keep.", model: model.id })
      ]
    });
    const output = await app.run("concierge", "Try asking.");
    expect(asks(output).map((result) => result.code)).toEqual(["ask_self", "ask_unknown_agent", "ask_ambiguous_agent"]);
  });

  it("askAgents: false offers no ask tools", async () => {
    const { model, requestsOf } = desk({});
    const off = createOmega({
      providers: [model], autoTracing: false, askAgents: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    await off.run("concierge", "Hello.");
    expect(offered(requestsOf("concierge")[0])).toEqual([]);
  });

  it("every agent with another agent to ask is offered the ask tools, next to its own tools list", async () => {
    const { model, requestsOf } = desk({});
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "closed", name: "Closed", instructions: "Answer.", model: model.id, tools: [] }),
        agent({ id: "listed", name: "Listed", instructions: "Answer.", model: model.id, tools: [ASK_AGENT_TOOL_NAME] })
      ]
    });
    await app.run("concierge", "Hello.");
    await app.run("closed", "Hello.");
    await app.run("listed", "Hello.");
    expect(offered(requestsOf("concierge")[0])).toEqual([ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME]);
    expect(offered(requestsOf("closed")[0])).toEqual([ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME]);
    // The ask tools make an empty list non-empty: an agent with `tools: []` still offers no provider server tool.
    expect(offersNoServerTools(requestsOf("closed")[0]?.agent)).toBe(true);
    expect(offersNoServerTools(requestsOf("concierge")[0]?.agent)).toBe(true);
    expect(offersNoServerTools(requestsOf("listed")[0]?.agent)).toBe(false);
    expect(offered(requestsOf("listed")[0])).toEqual([ASK_AGENT_TOOL_NAME, ASK_AGENT_RESULT_TOOL_NAME]);
  });

  it("only an ask stamps metadata.askedBy: a caller's own askedBy is dropped", async () => {
    const seen: unknown[] = [];
    const whoAsked = defineTool({
      name: "who_asked", description: "Report who asked.", inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => { seen.push(context.metadata?.askedBy ?? null); return "noted"; }
    });
    const { model } = desk({
      concierge: concierge(),
      archivist: (request) => lastTool(request) === undefined ? { content: "", toolCalls: [{ id: "who-1", name: "who_asked", arguments: {} }] } : "Noted."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [whoAsked] })
      ]
    });
    await app.run("archivist", "Who asked?", { metadata: { askedBy: { agentId: "concierge", runId: "forged" } } });
    const asked = await app.run("concierge", "Ask the archivist.");
    expect(seen[0]).toBeNull();
    expect(seen[1]).toMatchObject({ agentId: "concierge", runId: asked.id, depth: 1 });
  });
});

describe("ask_agent: limits", () => {
  it("the depth limit stops two agents that keep asking each other", async () => {
    const trace = new InMemoryTraceSink();
    const loop = (other: string): Turn => (request) => lastTool(request) === undefined ? askCall({ agent: other, request: "What do you think?" }) : `${request.agent.id} done`;
    const { model, requestsOf } = desk({ ping: loop("pong"), pong: loop("ping") });
    const app = createOmega({
      providers: [model], trace, autoTracing: false,
      agents: [
        agent({ id: "ping", name: "Ping", instructions: "Ask pong.", model: model.id }),
        agent({ id: "pong", name: "Pong", instructions: "Ask ping.", model: model.id })
      ]
    });
    await app.run("ping", "Start.");
    const refusals = trace.events.filter((event) => event.kind === "agent.ask.not_sent");
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.data).toMatchObject({ code: "ask_depth_limit", status: "not_sent" });
    expect(trace.events.filter((event) => event.kind === "agent.ask.refused")).toHaveLength(0);
    expect(trace.events.filter((event) => event.kind === "agent.ask.received")).toHaveLength(3);
    expect(requestsOf("ping").length + requestsOf("pong").length).toBe(8);
  });

  it("maxPerRun and maxConcurrent refuse the asks past them", async () => {
    const { model } = desk({
      concierge: (request) => toolTurns(request).length > 0 ? "done" : { content: "", toolCalls: [1, 2, 3].map((n) => ({
        id: `ask-${n}`, name: ASK_AGENT_TOOL_NAME, arguments: { agent: "archivist", request: `Question ${n}` } })) },
      archivist: () => "Answer."
    });
    const agents = [
      agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
      agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
    ];
    const perRun = createOmega({ providers: [model], autoTracing: false, agents, askAgents: { maxPerRun: 2 } });
    expect(asks(await perRun.run("concierge", "Ask three times.")).map((result) => result.status)).toEqual(["done", "done", "not_sent"]);

    const { model: handles } = desk({
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return { content: "", toolCalls: [1, 2].map((n) => ({
          id: `ask-${n}`, name: ASK_AGENT_TOOL_NAME, arguments: { agent: "archivist", request: `Question ${n}`, wait: "handle" } })) };
        if (turns.length === 2) return { content: "", toolCalls: [{ id: "collect", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: String(parsed(turns[0]).askId) } }] };
        return "done";
      },
      // Slow enough that the first ask is still running when the second is made.
      archivist: async () => { await new Promise((resolve) => setTimeout(resolve, 100)); return "Answer."; }
    });
    const concurrent = createOmega({ providers: [handles], autoTracing: false, askAgents: { maxConcurrent: 1 }, agents: [
      agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: handles.id }),
      agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: handles.id })
    ] });
    const results = asks(await concurrent.run("concierge", "Ask twice at once."));
    expect(results.map((result) => result.status)).toEqual(["running", "not_sent", "done"]);
    expect(results[1]).toMatchObject({ code: "ask_concurrency_limit" });
  });

  it("a slow answer gives timed_out, and the answer can be collected later", async () => {
    const slow = defineTool({
      name: "slow_search", description: "Search slowly.", inputSchema: { type: "object", properties: {} },
      execute: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return "found it"; }
    });
    const { model } = desk({
      concierge: (request) => {
        const turns = toolTurns(request);
        if (turns.length === 0) return askCall({ agent: "archivist", request: "Search the archive." });
        if (turns.length === 1) return { content: "", toolCalls: [{ id: "collect", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: String(parsed(turns[0]).askId), timeoutMs: 5_000 } }] };
        return "done";
      },
      archivist: (request) => lastTool(request) === undefined ? { content: "", toolCalls: [{ id: "slow-1", name: "slow_search", arguments: {} }] } : "Found it in the archive."
    });
    const app = createOmega({
      providers: [model], autoTracing: false, askAgents: { timeoutMs: 50 },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [slow] })
      ]
    });
    const [first, later] = asks(await app.run("concierge", "Search.", { sessionId: "guest-slow" }));
    expect(first).toMatchObject({ status: "timed_out", code: "ask_timeout", askId: expect.stringMatching(/^ask_/) });
    expect(later).toMatchObject({ askId: first!.askId, status: "done", answer: "Found it in the archive." });
  });
});

describe("ask_agent: spend and approvals", () => {
  const free = { honorsMaxOutputTokens: true, billing: "free", hardBudget: { estimateInputTokens: () => 1 } } as unknown as Partial<ModelProvider>;

  it("the asked agent's spend counts to the asking run's budget", async () => {
    const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
    const { model } = desk({
      concierge: (request) => lastTool(request) === undefined
        ? { ...askCall({ agent: "archivist", request: "Summarize the archive." }), usage: usage(50, 10) }
        : { content: "done", usage: usage(50, 10) },
      archivist: () => ({ content: "A long summary.", usage: usage(3_850, 50) })
    }, free);
    const agents = [
      agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
      agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
    ];
    const app = createOmega({ providers: [model], autoTracing: false, agents, spendBudget: { mode: "block", maxRunTokens: 4_000, reserveOutputTokens: 64 } });
    await expect(app.run("concierge", "Summarize.")).rejects.toThrow(OmegaSpendBudgetExceededError);

    // Without a budget, the ask reports the asked agent's usage.
    const open = createOmega({ providers: [model], autoTracing: false, agents });
    expect(asks(await open.run("concierge", "Summarize."))[0]).toMatchObject({ status: "done", usage: { inputTokens: 3_850, outputTokens: 50 } });
  });

  function vaultApp(decide: (request: ToolApprovalRequest, context: RuntimeContext) => { approved: boolean }) {
    const opened: string[] = [];
    const vault = defineTool({
      name: "vault_open", description: "Open the vault.", inputSchema: { type: "object", properties: {} },
      annotations: { approval: { mode: "always" } },
      execute: async (_input, context) => { opened.push(context.agent.id); return "opened"; }
    });
    const { model, requestsOf } = desk({
      concierge: concierge({ agent: "archivist", request: "Open the vault and read the ledger." }),
      archivist: (request) => lastTool(request) === undefined ? { content: "", toolCalls: [{ id: "vault-1", name: "vault_open", arguments: {} }] } : "The ledger says 12 crates."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      approveTool: (request, context) => request.toolName === "vault_open" ? decide(request, context) : { approved: true },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [vault] })
      ]
    });
    return { app, opened, requestsOf, vault, model };
  }

  it("an approval the asked agent hits surfaces to the host with who asked, and suspends the asking run until it is given", async () => {
    const PENDING = "Approval pending: a person has not decided yet.";
    const surfaced: JsonObject[] = [];
    let decision: { approved: boolean } | undefined;
    const { app, opened, requestsOf } = vaultApp((request, context) => {
      surfaced.push({ tool: request.toolName, agent: context.agent.id, askedBy: (context.metadata?.askedBy as JsonObject | undefined)?.agentId ?? null });
      if (decision === undefined) throw new Error(PENDING);
      return decision;
    });
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let saved: RuntimePendingToolTurn | undefined;
    await expect(app.run("concierge", "Read the ledger.", {
      sessionId: "guest-vault", journal: { store, runId: "concierge-journal" },
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow(PENDING);
    expect(saved).toBeDefined();
    expect(opened).toEqual([]);
    expect(surfaced[0]).toEqual({ tool: "vault_open", agent: "archivist", askedBy: "concierge" });

    decision = { approved: true };
    const output = await app.run("concierge", "Read the ledger.", { sessionId: "guest-vault", journal: { store, runId: "concierge-journal" }, pendingToolTurn: saved! });
    expect(opened).toEqual(["archivist"]);
    expect(asks(output)[0]).toMatchObject({ status: "done", answer: "The ledger says 12 crates." });
    // The asked agent resumed its own pending turn: its first model turn was not sent again.
    expect(requestsOf("archivist")).toHaveLength(2);
  });

  it("a resumed ask is admitted again: an agent that closed its asks while the ask waited is not run", async () => {
    const PENDING = "Approval pending.";
    let decision: { approved: boolean } | undefined;
    const { app, opened, vault, model } = vaultApp(() => { if (decision === undefined) throw new Error(PENDING); return decision; });
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let saved: RuntimePendingToolTurn | undefined;
    await expect(app.run("concierge", "Read the ledger.", {
      sessionId: "guest-closed", journal: { store, runId: "concierge-closed" },
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow(PENDING);
    // Another agent still takes the concierge's asks, so the concierge is still offered ask_agent on the resume.
    app.registerAgent(agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }));
    app.registerAgent(agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [vault], askPolicy: { from: "none" } }));
    decision = { approved: true };
    const output = await app.run("concierge", "Read the ledger.", { sessionId: "guest-closed", journal: { store, runId: "concierge-closed" }, pendingToolTurn: saved! });
    expect(asks(output)[0]).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(opened).toEqual([]);
  });

  it("a resumed run keeps the asks it made: maxPerRun counts across an approval wait and its resume", async () => {
    const PENDING = "Approval pending.";
    let decision: { approved: boolean } | undefined;
    const opened: string[] = [];
    const vault = defineTool({
      name: "vault_open", description: "Open the vault.", inputSchema: { type: "object", properties: {} },
      annotations: { approval: { mode: "always" } },
      execute: async (_input, context) => { opened.push(context.agent.id); return "opened"; }
    });
    const { model, requestsOf } = desk({
      concierge: (request) => {
        const made = toolTurns(request).length;
        if (made === 0) return askCall({ agent: "scribe", request: "Note the guest's arrival." }, "ask-1");
        if (made === 1) return askCall({ agent: "archivist", request: "Open the vault and read the ledger." }, "ask-2");
        if (made === 2) return askCall({ agent: "scribe", request: "Note what the ledger says." }, "ask-3");
        return "done";
      },
      scribe: () => "Noted.",
      archivist: (request) => lastTool(request) === undefined ? { content: "", toolCalls: [{ id: "vault-1", name: "vault_open", arguments: {} }] } : "The ledger says 12 crates."
    });
    const app = createOmega({
      providers: [model], autoTracing: false, askAgents: { maxPerRun: 2 },
      approveTool: (request) => {
        if (request.toolName !== "vault_open") return { approved: true };
        if (decision === undefined) throw new Error(PENDING);
        return decision;
      },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [vault] })
      ]
    });
    const store = new InMemoryOmegaDurableTaskJournalStore();
    let saved: RuntimePendingToolTurn | undefined;
    await expect(app.run("concierge", "Take care of the guest.", {
      sessionId: "guest-count", journal: { store, runId: "concierge-count" },
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow(PENDING);
    decision = { approved: true };
    const output = await app.run("concierge", "Take care of the guest.", {
      sessionId: "guest-count", journal: { store, runId: "concierge-count" }, pendingToolTurn: saved!
    });
    expect(opened).toEqual(["archivist"]);
    // The resumed ask finished; the third ask is past the 2 the request already made before the wait.
    expect(asks(output).at(-1)).toMatchObject({ status: "not_sent", code: "ask_run_limit" });
    expect(requestsOf("scribe")).toHaveLength(1);
  });

  it("each new app.run starts its ask count at 0: the limit is per run, not per session", async () => {
    const { model } = desk({
      concierge: (request) => toolTurns(request).length < 2 ? askCall({ agent: "scribe", request: "Note it." }, `ask-${toolTurns(request).length + 1}`) : "done",
      scribe: () => "Noted."
    });
    const app = createOmega({
      providers: [model], autoTracing: false, askAgents: { maxPerRun: 2 },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "scribe", name: "Scribe", instructions: "Write.", model: model.id })
      ]
    });
    const first = await app.run("concierge", "First request.", { sessionId: "guest-same" });
    const second = await app.run("concierge", "Second request.", { sessionId: "guest-same" });
    expect(asks(first).map((result) => result.status)).toEqual(["done", "done"]);
    expect(asks(second).map((result) => result.status)).toEqual(["done", "done"]);
  });

  it("without a durable journal the asking run cannot wait, and the ask fails with ask_needs_approval", async () => {
    const { app, opened } = vaultApp(() => { throw new Error("Approval pending."); });
    const output = await app.run("concierge", "Read the ledger.");
    expect(asks(output)[0]).toMatchObject({ status: "failed", code: "ask_needs_approval" });
    expect(opened).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// ask_agent UX, round 4 (design r2 over r1): the texts the person and the model read, and the events behind them.
// Each case runs the real tools over a directory that answers at once or after a delay; the texts are pinned exactly.
// A case named "REGRESSION GUARD" pins behaviour that already holds and must keep holding.
// ---------------------------------------------------------------------------------------------------------------------
import {
  InMemoryAskAgentHandleStore,
  askAgentAdmission,
  type AskAgentCaller,
  type AskAgentToolOptions,
  type ToolExecutionContext
} from "./index.js";
import { noteAskRunMade } from "./ask-agent-count.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const OWN = "from its own memory and tools";

/** A directory over `targets` and the two ask tools over it, called directly with a context of the agent Concierge. */
function bench(
  targets: readonly AskAgentTarget[],
  options: Partial<Omit<AskAgentToolOptions, "directory">> & { contact?: string; unavailable?: readonly AskAgentTarget[] } = {},
  behaviour: { delays?: Record<string, number>; answers?: Record<string, string> } = {}
) {
  const trace = new InMemoryTraceSink();
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref || target.name === ref),
    run: async (asked) => {
      const delay = behaviour.delays?.[asked.id];
      if (delay !== undefined) await sleep(delay);
      return { status: "done", answer: behaviour.answers?.[asked.id] ?? `${asked.name} answers.`, runId: `run_${asked.id}`, traceId: `trace_${asked.id}` };
    }
  };
  const [ask, collect] = createAskAgentTools({ directory, trace, ...options } as AskAgentToolOptions);
  const context = (runId: string): ToolExecutionContext =>
    ({ agent: { id: "concierge", name: "Concierge" }, runId, traceId: `trace_${runId}`, sessionId: "bench-session" }) as unknown as ToolExecutionContext;
  let runs = 0;
  const newRun = (): string => `run_bench_${++runs}_${Math.random().toString(36).slice(2, 8)}`;
  const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
  const send = async (runId: string, agentRef: string, request = "What do you know?", extra: JsonObject = {}): Promise<JsonObject> =>
    json(await ask!.execute({ agent: agentRef, request, ...extra }, context(runId)));
  const collectOf = async (runId: string, args: JsonObject): Promise<JsonObject> => json(await collect!.execute(args, context(runId)));
  /** The model's copy of a result. */
  const forModel = (result: JsonObject): JsonObject => json(ask!.projectResultForModel!(result as never));
  const events = (kind: string) => trace.events.filter((event) => event.kind === kind);
  return { ask: ask!, collect: collect!, trace, send, collectOf, forModel, events, newRun };
}

const named = (...names: string[]): AskAgentTarget[] => names.map((name) => ({ id: name.toLowerCase(), name }));
const SEVEN = named("Archivist", "Courier", "Ledger", "Scribe", "Auditor", "Porter", "Clerk");
const payroll = (policy: JsonObject): AskAgentTarget => ({ id: "payroll", name: "Payroll", askPolicy: policy as unknown as AskAgentTarget["askPolicy"] });

describe("ask_agent: the offered event and its message", () => {
  const L2 = "Up to 2 asks per request; an ask that is refused or not sent doesn't count. Concierge waits up to 1.0 s for each answer; a slower answer stays open for Concierge to collect, and each agent has up to 10 min from the ask to answer.";
  const L1 = (names: string): string => `Concierge can ask ${names} for help with this request. Each answers from its own memory and tools.`;
  const limits = { timeoutMs: 1_000, maxPerRun: 2 };
  async function offerMessage(peers: AskAgentTarget[] | undefined, extra: Record<string, unknown> = {}, shown = 1): Promise<{ message: string; data: JsonObject }> {
    const lab = bench(SEVEN, { limits, ...(peers !== undefined ? { peers } : {}), ...extra });
    const runId = lab.newRun();
    for (let n = 0; n < shown; n += 1) await lab.send(runId, "archivist");
    const [event] = lab.events("agent.ask.offered");
    expect(event, "agent.ask.offered was recorded").toBeDefined();
    return { message: String(event!.data.message), data: event!.data as JsonObject };
  }

  it("L1 names one peer", async () => {
    expect((await offerMessage(named("Archivist"))).message).toBe(`${L1("Archivist")}\n${L2}`);
  });
  it("L1 names two peers with 'and'", async () => {
    expect((await offerMessage(named("Archivist", "Courier"))).message).toBe(`${L1("Archivist and Courier")}\n${L2}`);
  });
  it("L1 names three peers as 'A, B and C'", async () => {
    expect((await offerMessage(named("Archivist", "Courier", "Ledger"))).message).toBe(`${L1("Archivist, Courier and Ledger")}\n${L2}`);
  });
  it("L1 names five peers in full", async () => {
    expect((await offerMessage(SEVEN.slice(0, 5))).message.split("\n")[0]).toBe(L1("Archivist, Courier, Ledger, Scribe and Auditor"));
  });
  it("L1 names the first 4 of more than 5 peers, then 'and k-4 more'", async () => {
    expect((await offerMessage(SEVEN)).message.split("\n")[0]).toBe(L1("Archivist, Courier, Ledger, Scribe and 3 more"));
  });
  it("L1 without options.peers says 'other agents'", async () => {
    expect((await offerMessage(undefined)).message.split("\n")[0]).toBe("Concierge can ask other agents for help with this request. Each answers from its own memory and tools.");
  });
  it("L2 says 'ask' for a limit of 1", async () => {
    const lab = bench(SEVEN, { limits: { timeoutMs: 1_000, maxPerRun: 1 }, peers: named("Archivist") });
    await lab.send(lab.newRun(), "archivist");
    expect(String(lab.events("agent.ask.offered")[0]!.data.message).split("\n")[1]).toBe(L2.replace("Up to 2 asks", "Up to 1 ask"));
  });
  it("L2 of a resumed run (made > 0) says how many asks are left", async () => {
    const lab = bench(SEVEN, { limits, peers: named("Archivist") });
    const runId = lab.newRun();
    noteAskRunMade(runId);
    await lab.send(runId, "archivist");
    const [event] = lab.events("agent.ask.offered");
    expect(event!.data).toMatchObject({ made: 1, maxPerRun: 2 });
    expect(String(event!.data.message).split("\n")[1]).toBe(L2.replace("Up to 2 asks per request; an ask that is refused or not sent doesn't count.", "1 of 2 asks left for this request; an ask that is refused or not sent doesn't count."));
  });
  it("L3 for a list: 'its settings don't list X', and the contact when set", async () => {
    const withContact = { ...payroll({ from: ["finance-lead"] }), askPolicy: { from: ["finance-lead"], contact: "Dana Okafor (Finance)" } } as AskAgentTarget;
    const { message, data } = await offerMessage(named("Archivist"), { unavailable: [withContact] });
    expect(message).toBe(`${L1("Archivist")}\n${L2}\nPayroll doesn't take Concierge's asks: its settings don't list Concierge. Dana Okafor (Finance) manages Payroll's settings.`);
    expect(data.unavailable).toEqual([{ id: "payroll", name: "Payroll", contact: "Dana Okafor (Finance)" }]);
  });
  it("L3 for a list without a contact has no 'manages' sentence", async () => {
    const { message, data } = await offerMessage(named("Archivist"), { unavailable: [payroll({ from: ["finance-lead"] })] });
    expect(message).toBe(`${L1("Archivist")}\n${L2}\nPayroll doesn't take Concierge's asks: its settings don't list Concierge.`);
    expect(data.unavailable).toEqual([{ id: "payroll", name: "Payroll" }]);
  });
  it("L3 for from: none says it takes no asks from other agents, with and without a contact", async () => {
    const closed = await offerMessage(named("Archivist"), { unavailable: [payroll({ from: "none" })] });
    expect(closed.message).toBe(`${L1("Archivist")}\n${L2}\nPayroll doesn't take asks from other agents.`);
    const contact = await offerMessage(named("Archivist"), { unavailable: [payroll({ from: "none", contact: "Dana Okafor (Finance)" })] });
    expect(contact.message).toBe(`${L1("Archivist")}\n${L2}\nPayroll doesn't take asks from other agents. Dana Okafor (Finance) manages Payroll's settings.`);
  });
  it("L3 covers the first 3 unavailable agents, then '{k-3} more agents of this workspace don't take X's asks'", async () => {
    const closed = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map((name) => ({ id: name.toLowerCase(), name, askPolicy: { from: "none" } }) as AskAgentTarget);
    const { message, data } = await offerMessage(named("Archivist"), { unavailable: closed });
    const lines = message.split("\n");
    expect(lines).toHaveLength(3);
    for (const name of ["Alpha", "Bravo", "Charlie"]) expect(lines[2]).toContain(`${name} doesn't take asks from other agents.`);
    expect(lines[2]).not.toContain("Delta");
    expect(lines[2]).not.toContain("Echo");
    expect(lines[2]).toContain("2 more agents of this workspace don't take Concierge's asks.");
    expect((data.unavailable as JsonObject[]).map((entry) => entry.id)).toEqual(["alpha", "bravo", "charlie", "delta", "echo"]);
  });
  it("with no unavailable agent the message has two lines", async () => {
    expect((await offerMessage(named("Archivist"), { unavailable: [] })).message.split("\n")).toHaveLength(2);
  });
  it("records the event once per tool instance, before the first agent.ask.started, with the settings and names", async () => {
    const lab = bench(SEVEN, { limits: { timeoutMs: 1_000, maxPerRun: 2 }, peers: named("Archivist", "Courier"), contact: "Sam Ito (Platform)", unavailable: [payroll({ from: ["finance-lead"] })] });
    const runId = lab.newRun();
    await lab.send(runId, "archivist");
    await lab.send(runId, "courier");
    expect(lab.events("agent.ask.offered")).toHaveLength(1);
    const kinds = lab.trace.events.map((event) => event.kind);
    expect(kinds.indexOf("agent.ask.offered")).toBeLessThan(kinds.indexOf("agent.ask.started"));
    const [event] = lab.events("agent.ask.offered");
    expect(event).toMatchObject({ runId, traceId: `trace_${runId}` });
    expect(event!.data).toMatchObject({
      fromAgentId: "concierge", fromAgentName: "Concierge", fromRunId: runId,
      peers: [{ id: "archivist", name: "Archivist" }, { id: "courier", name: "Courier" }],
      unavailable: [{ id: "payroll", name: "Payroll" }],
      maxPerRun: 2, made: 0, timeoutMs: 1_000, maxRunMs: 600_000, contact: "Sam Ito (Platform)"
    });
  });
  it("agent.ask.started carries fromAgentName", async () => {
    const lab = bench(SEVEN, { peers: named("Archivist") });
    await lab.send(lab.newRun(), "archivist");
    expect(lab.events("agent.ask.started")[0]!.data).toMatchObject({ fromAgentId: "concierge", fromAgentName: "Concierge", toAgent: "archivist" });
  });
});

describe("ask_agent: the unavailable agents", () => {
  it("REGRESSION GUARD: an agent that does not take the caller's asks never appears in the ask_agent description", () => {
    const lab = bench(SEVEN, { peers: [{ id: "archivist", name: "Archivist", description: "Keeps the records." }], unavailable: [payroll({ from: ["finance-lead"] })] } as never);
    expect(lab.ask.description).toContain("archivist (Archivist): Keeps the records.");
    expect(lab.ask.description).not.toMatch(/payroll/i);
  });
  it("the unavailable agents are still named on the offered event", async () => {
    const lab = bench(SEVEN, { peers: named("Archivist"), unavailable: [payroll({ from: ["finance-lead"], contact: "Dana Okafor (Finance)" })] });
    await lab.send(lab.newRun(), "archivist");
    expect(lab.events("agent.ask.offered")[0]!.data.unavailable).toEqual([{ id: "payroll", name: "Payroll", contact: "Dana Okafor (Finance)" }]);
  });
  it("an app: the model is offered only agents that take its asks, and the offered event names the others and the app contact", async () => {
    const trace = new InMemoryTraceSink();
    const { model, requestsOf } = desk({
      concierge: (request) => {
        const turns = toolTurns(request).length;
        if (turns === 0) return askCall({ agent: "travel-desk", request: "Which seat?" });
        if (turns === 1) return askCall({ agent: "payroll", request: "What is the allowance?" }, "ask-2");
        return "done";
      },
      "travel-desk": () => "Aisle."
    });
    const app = createOmega({
      providers: [model], trace, autoTracing: false, askAgents: { timeoutMs: 1_000, maxPerRun: 2, contact: "Sam Ito (Platform)" } as never,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "travel-desk", name: "Travel Desk", instructions: "Seats.", model: model.id, description: "Knows seats." }),
        agent({ id: "payroll", name: "Payroll", instructions: "Pay.", model: model.id, askPolicy: { from: ["finance-lead"], contact: "Dana Okafor (Finance)" } as never })
      ]
    });
    const output = await app.run("concierge", "Plan the trip.");
    const description = String(requestsOf("concierge")[0]!.tools.find((tool) => tool.name === ASK_AGENT_TOOL_NAME)!.description);
    expect(description).toContain("travel-desk (Travel Desk)");
    expect(description).not.toMatch(/payroll/i);
    const [offeredEvent] = trace.events.filter((event) => event.kind === "agent.ask.offered");
    expect(offeredEvent!.data).toMatchObject({
      peers: [{ id: "travel-desk", name: "Travel Desk" }],
      unavailable: [{ id: "payroll", name: "Payroll", contact: "Dana Okafor (Finance)" }],
      maxPerRun: 2, timeoutMs: 1_000, maxRunMs: 600_000, contact: "Sam Ito (Platform)"
    });
    // askPolicy.contact travels with the target: the refusal names it for the model and on the event.
    expect(asks(output)[1]).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    const lastTurns = toolTurns(requestsOf("concierge").at(-1)!).map((text) => parsed(text));
    expect(String(lastTurns[1]!.nextStep)).toContain("ask Dana Okafor (Finance) to let Concierge ask Payroll.");
    expect(trace.events.find((event) => event.kind === "agent.ask.refused")!.data).toMatchObject({ toContact: "Dana Okafor (Finance)", toAgentName: "Payroll", fromAgentName: "Concierge" });
  });
});

describe("ask_agent: askPolicy.contact", () => {
  async function refusedBy(contact: unknown) {
    const lab = bench([payroll({ from: ["finance-lead"], contact })], { peers: [] });
    const result = await lab.send(lab.newRun(), "payroll");
    return { result, model: lab.forModel(result), event: lab.events("agent.ask.refused")[0]!.data as JsonObject };
  }
  it("a contact of 1 character is used", async () => {
    const { model, event } = await refusedBy("D");
    expect(String(model.nextStep)).toContain("or ask D to let Concierge ask Payroll.");
    expect(event.toContact).toBe("D");
  });
  it("a contact of 200 characters is used", async () => {
    const contact = "D".repeat(200);
    const { model, event } = await refusedBy(contact);
    expect(String(model.nextStep)).toContain(`or ask ${contact} to let Concierge ask Payroll.`);
    expect(event.toContact).toBe(contact);
  });
  it("REGRESSION GUARD: an empty contact, one of 201 characters and a value that is not a string are ignored", async () => {
    for (const bad of ["", "D".repeat(201), 42, null, ["Dana"]]) {
      const { model, event } = await refusedBy(bad);
      expect(String(model.nextStep), JSON.stringify(bad)).toContain("or ask Payroll's owner to let Concierge ask Payroll.");
      expect(event, JSON.stringify(bad)).not.toHaveProperty("toContact");
    }
  });
});

describe("ask_agent: the refusal by the asked agent's settings", () => {
  const caller = (): AskAgentCaller => ({ agentId: "trip-planner", agentName: "Trip Planner", runId: "run_x", traceId: "trace_x", sessionId: "s", depth: 1, chain: ["trip-planner"] });
  const listed = payroll({ from: ["finance-lead"] });

  it("P4: a list names the caller's absence and what to add, with no counts", () => {
    expect(askAgentAdmission(caller(), listed)).toEqual({
      code: "ask_refused_by_target",
      message: "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; setting: Payroll's askPolicy.from (add trip-planner)."
    });
  });
  it("P4: with counts, the Detail line says the ask is not counted", () => {
    expect(askAgentAdmission(caller(), listed, { made: 1, maxPerRun: 2 } as never)?.message).toBe(
      "Payroll's settings refused this ask: they don't list Trip Planner, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 1 of 2; setting: Payroll's askPolicy.from (add trip-planner)."
    );
  });
  it("P4: from none takes no asks from other agents, and names no id to add", () => {
    const closed = payroll({ from: "none" });
    expect(askAgentAdmission(caller(), closed)?.message).toBe(
      "Payroll's settings refused this ask: they take no asks from other agents, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; setting: Payroll's askPolicy.from."
    );
    expect(askAgentAdmission(caller(), closed, { made: 0, maxPerRun: 1 } as never)?.message).toBe(
      "Payroll's settings refused this ask: they take no asks from other agents, so Payroll didn't run or see the question.\nDetail: ask_refused_by_target; not counted, asks sent for this request: still 0 of 1; setting: Payroll's askPolicy.from."
    );
  });
  it("P4: the tool's refusal carries the counts at that moment (made so far of the limit)", async () => {
    const lab = bench([...named("Archivist"), listed], { peers: named("Archivist"), limits: { maxPerRun: 2 } });
    const runId = lab.newRun();
    await lab.send(runId, "archivist");
    const refused = await lab.send(runId, "payroll");
    expect(refused).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(String(refused.message)).toContain("asks sent for this request: still 1 of 2;");
  });
  it("P8: nextStep of ask_refused_by_target names the contact, or the owner without one", async () => {
    const withContact = bench([payroll({ from: ["finance-lead"], contact: "Dana Okafor (Finance)" })]);
    const refused = await withContact.send(withContact.newRun(), "payroll");
    expect(withContact.forModel(refused).nextStep).toBe(
      "Payroll's settings don't let Concierge ask it. Tell the person what is missing and why: they can give you the information, or ask Dana Okafor (Finance) to let Concierge ask Payroll."
    );
    const without = bench([listed]);
    const plain = await without.send(without.newRun(), "payroll");
    expect(without.forModel(plain).nextStep).toBe(
      "Payroll's settings don't let Concierge ask it. Tell the person what is missing and why: they can give you the information, or ask Payroll's owner to let Concierge ask Payroll."
    );
  });
  it("P14: the refused event carries both names, and toContact only when the target sets one", async () => {
    const withContact = bench([payroll({ from: ["finance-lead"], contact: "Dana Okafor (Finance)" })]);
    await withContact.send(withContact.newRun(), "payroll");
    expect(withContact.events("agent.ask.refused")[0]!.data).toMatchObject({
      fromAgentName: "Concierge", toAgentName: "Payroll", code: "ask_refused_by_target", toContact: "Dana Okafor (Finance)"
    });
    expect(String(withContact.events("agent.ask.refused")[0]!.data.reason)).toContain("Payroll's settings refused this ask");
    const without = bench([listed]);
    await without.send(without.newRun(), "payroll");
    expect(without.events("agent.ask.refused")[0]!.data).toMatchObject({ fromAgentName: "Concierge", toAgentName: "Payroll" });
    expect(without.events("agent.ask.refused")[0]!.data).not.toHaveProperty("toContact");
  });
});

describe("ask_agent: the limit on asks per request", () => {
  async function stopped(n: number, contact?: string) {
    const lab = bench(named("Archivist"), { peers: named("Archivist"), limits: { maxPerRun: n }, ...(contact !== undefined ? { contact } : {}) });
    const runId = lab.newRun();
    for (let sent = 0; sent < n; sent += 1) expect(await lab.send(runId, "archivist")).toMatchObject({ status: "done" });
    const result = await lab.send(runId, "archivist", "One more?");
    expect(result).toMatchObject({ status: "not_sent", code: "ask_run_limit" });
    return { lab, result };
  }
  const detail = (n: number): string => `Detail: ask_run_limit; asks sent for this request: ${n} of ${n}; the setting is askAgents.maxPerRun.`;

  it("round 6: the recorded ask-limit result tells the person how to retry the unsent question", async () => {
    const { result } = await stopped(2);
    expect(result.message).toContain("To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.");
  });

  it("P7: n = 1 says 'its only ask' and 'with 1 ask'", async () => {
    const { result } = await stopped(1);
    expect(result.message).toBe(`Not sent: Concierge had already sent its only ask for this request, so Archivist didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 1 ask.\n${detail(1)}`);
  });
  it("P7: n = 2 says 'both of its 2 asks'", async () => {
    const { result } = await stopped(2);
    expect(result.message).toBe(`Not sent: Concierge had already sent both of its 2 asks for this request, so Archivist didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.\n${detail(2)}`);
  });
  it("P7: n = 3 says 'all 3 of its asks'", async () => {
    const { result } = await stopped(3);
    expect(result.message).toBe(`Not sent: Concierge had already sent all 3 of its asks for this request, so Archivist didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 3 asks.\n${detail(3)}`);
  });
  it("P7: with an app contact, a line names who can raise the limit", async () => {
    const { result } = await stopped(2, "Sam Ito (Platform)");
    expect(result.message).toBe(`Not sent: Concierge had already sent both of its 2 asks for this request, so Archivist didn't see the question. To try again, send the unsent question as a new message after this turn finishes. A new request starts with 2 asks.\nSam Ito (Platform) manages this app's ask settings and can raise the limit.\n${detail(2)}`);
  });
  it("P8: nextStep of ask_run_limit is the same with and without a contact, and says nothing of limits to quote", async () => {
    for (const [n, asksWord] of [[1, "ask"], [2, "asks"], [3, "asks"]] as const) {
      for (const contact of [undefined, "Sam Ito (Platform)"]) {
        const { lab, result } = await stopped(n, contact);
        expect(lab.forModel(result).nextStep, `n=${n} contact=${String(contact)}`).toBe(
          `Concierge has sent its ${n} ${asksWord} for this request. Tell the person what is still open without mentioning asks or limits, and offer to look it up when they reply. A new request starts with ${n} ${asksWord}.`
        );
      }
    }
  });
});

describe("ask_agent: a slow answer", () => {
  const slowBench = (extra: Record<string, unknown> = {}) =>
    bench(named("Archivist", "Courier"), { peers: named("Archivist", "Courier"), limits: { timeoutMs: 100, maxPerRun: 2 }, ...extra }, { delays: { archivist: 400 } });
  const detail = "Detail: asks sent for this request: 1 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.";
  const line1 = "Archivist was still working when Concierge stopped waiting, 0.1 s after the ask. The ask stayed open for Concierge to collect.";

  it("P6: with a handle store, the message has the 'if replies before collecting' line", async () => {
    const lab = slowBench({ handles: new InMemoryAskAgentHandleStore() });
    const result = await lab.send(lab.newRun(), "archivist");
    expect(result).toMatchObject({ status: "timed_out", code: "ask_timeout" });
    expect(result.message).toBe(`${line1}\nIf Concierge replies before collecting it, Archivist keeps working, and Concierge can collect the answer in a later request of this session.\n${detail}`);
  });
  it("P6: without options.handles the message has no such line", async () => {
    const lab = slowBench();
    const result = await lab.send(lab.newRun(), "archivist");
    expect(result).toMatchObject({ status: "timed_out", code: "ask_timeout" });
    expect(result.message).toBe(`${line1}\n${detail}`);
  });
  it("r1 item 9: the model's copy of timed_out carries the pending nextStep, once", async () => {
    const lab = slowBench();
    const result = await lab.send(lab.newRun(), "archivist");
    const copy = lab.forModel(result);
    expect(copy.nextStep).toBe(
      `Carry on with other work; before you reply, collect the answer with ask_agent_result and askId ${String(result.askId)}. If it ends without an answer, tell the person what you could not check.`
    );
    expect(lab.forModel(result)).not.toHaveProperty("nextStep");
    // The result itself, as callers and traces see it, has no nextStep.
    expect(result).not.toHaveProperty("nextStep");
  });
  it("a collected answer counts the asks sent for the request by the time it is collected", async () => {
    const lab = slowBench();
    const runId = lab.newRun();
    const first = await lab.send(runId, "archivist");
    const second = await lab.send(runId, "courier");
    expect(second).toMatchObject({ status: "done" });
    expect(second.message).toBe(`Courier answered ${OWN}.\nDetail: asks sent for this request: 2 of 2.`);
    const collected = await lab.collectOf(runId, { askId: String(first.askId), timeoutMs: 5_000 });
    expect(collected).toMatchObject({ status: "done", answer: "Archivist answers." });
    expect(collected.message).toBe(`Archivist answered ${OWN}.\nDetail: asks sent for this request: 2 of 2.`);
    expect(collected.asks).toEqual({ sent: 2, limit: 2 });
  });
});

describe("ask_agent: the answer the model reads", () => {
  it("r1 items 5 and 6: the result's message names the source and the count; the model's copy drops message and keeps source", async () => {
    const lab = bench(named("Archivist"), { peers: named("Archivist"), limits: { maxPerRun: 4 } });
    const result = await lab.send(lab.newRun(), "archivist");
    expect(result).toMatchObject({ status: "done", answer: "Archivist answers." });
    expect(result.message).toBe(`Archivist answered ${OWN}.\nDetail: asks sent for this request: 1 of 4.`);
    const copy = lab.forModel(result);
    expect(copy).not.toHaveProperty("message");
    expect(copy).toMatchObject({ status: "done", answer: "Archivist answers.", source: `Archivist, ${OWN}` });
  });
  it("r1 item 6: a refusal keeps its message in the model's copy", async () => {
    const lab = bench([payroll({ from: "none" })]);
    const copy = lab.forModel(await lab.send(lab.newRun(), "payroll"));
    expect(copy).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(String(copy.message)).toContain("Payroll's settings refused this ask");
  });
  it("r1 item 2: the ask_agent description guides the reply, states the limit, then lists the peers", () => {
    const lab = bench(named("Archivist"), { limits: { maxPerRun: 2 }, peers: [{ id: "archivist", name: "Archivist", description: "Keeps the records." }] });
    expect(lab.ask.description).toBe(
      "Ask another agent of your workspace for something and get its answer. The agent answers from its own memory, tools and computer, in a run of its own." +
      " When you reply to the person, name the agent each answer came from. For each ask that got no answer, say what is missing, why, and what the person can do, as its next step says. Don't call the task done while a check it needs is open." +
      " You can send up to 2 asks per request; an ask that is refused or not sent doesn't count." +
      "\n\nAgents you can ask:\narchivist (Archivist): Keeps the records."
    );
  });
  it("r1 item 2: with no peers the description lists none, and it states the limit it was built with", () => {
    const lab = bench(named("Archivist"), { limits: { maxPerRun: 5 } });
    expect(lab.ask.description).toContain("per request; an ask that is refused or not sent doesn't count.");
    expect(lab.ask.description).toContain("You can send up to 5 asks per request;");
    expect(lab.ask.description).not.toContain("Agents you can ask");
  });
  it("r1 item 11: the ask_agent_result description", () => {
    const lab = bench(named("Archivist"));
    expect(lab.collect.description).toBe(
      "Collect the answer of an ask that is still working: one that ask_agent returned as a handle, or as timed_out while the asked agent goes on working. Collect it before you reply."
    );
  });
});

describe("ask_agent: finished events and collect events", () => {
  it("P14: agent.ask.finished carries both names, and the answer cut at 500 characters for done", async () => {
    const long = "x".repeat(600);
    const lab = bench(named("Archivist", "Courier"), {}, { answers: { archivist: long, courier: "Short." } });
    const runId = lab.newRun();
    const first = await lab.send(runId, "archivist");
    expect(String(first.answer)).toHaveLength(600);
    await lab.send(runId, "courier");
    const [big, small] = lab.events("agent.ask.finished");
    expect(big!.data).toMatchObject({ fromAgentName: "Concierge", toAgentName: "Archivist", status: "done", toRunId: "run_archivist", toTraceId: "trace_archivist" });
    expect(big!.data.answer).toBe("x".repeat(500));
    expect(small!.data.answer).toBe("Short.");
  });
  it("P14: a finished event that is not done carries no answer", async () => {
    const trace = new InMemoryTraceSink();
    const directory: AskAgentDirectory = { resolve: () => named("Archivist"), run: async () => ({ status: "failed", answer: "should not show", code: "ask_target_failed", message: "Broke." }) };
    const [ask] = createAskAgentTools({ directory, trace });
    await ask!.execute({ agent: "archivist", request: "Hi?" }, { agent: { id: "concierge", name: "Concierge" }, runId: "run_failed_1", traceId: "trace_f", sessionId: "s" } as unknown as ToolExecutionContext);
    const [event] = trace.events.filter((entry) => entry.kind === "agent.ask.finished");
    expect(event!.data).toMatchObject({ status: "failed", toAgentName: "Archivist" });
    expect(event!.data).not.toHaveProperty("answer");
  });
  it("P9: ask_agent_result records agent.ask.collect when it finds the ask, with the wait it was given", async () => {
    const lab = bench(named("Archivist"), { peers: named("Archivist"), limits: { timeoutMs: 100 } }, { delays: { archivist: 300 } });
    const runId = lab.newRun();
    const first = await lab.send(runId, "archivist");
    expect(first.status).toBe("timed_out");
    expect(lab.events("agent.ask.collect")).toHaveLength(0);
    await lab.collectOf(runId, { askId: String(first.askId), wait: "status" });
    await lab.collectOf(runId, { askId: String(first.askId), timeoutMs: 5_000 });
    const events = lab.events("agent.ask.collect");
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ runId, traceId: `trace_${runId}`, data: {
      askId: first.askId, fromAgentId: "concierge", fromAgentName: "Concierge", fromRunId: runId, toAgentId: "archivist", toAgentName: "Archivist", wait: "status"
    } });
    expect(events[1]!.data).toMatchObject({ askId: first.askId, wait: "answer" });
  });
  it("P9: a collect after the answer was ready records the event too, and an unknown askId records none", async () => {
    const lab = bench(named("Archivist"), { peers: named("Archivist"), limits: { timeoutMs: 100 } }, { delays: { archivist: 200 } });
    const runId = lab.newRun();
    const first = await lab.send(runId, "archivist");
    await sleep(400);
    const collected = await lab.collectOf(runId, { askId: String(first.askId) });
    expect(collected).toMatchObject({ status: "done", answer: "Archivist answers." });
    expect(lab.events("agent.ask.collect")).toHaveLength(1);
    const unknown = await lab.collectOf(runId, { askId: "ask_nobody" });
    expect(unknown).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
    expect(lab.events("agent.ask.collect")).toHaveLength(1);
  });
});

describe("askAgents.contact", () => {
  const agents = (model: ModelProvider) => [
    agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
    agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
  ];
  it("REGRESSION GUARD: a string of 1 to 200 characters is accepted", () => {
    const { model } = desk({});
    expect(() => createOmega({ providers: [model], autoTracing: false, agents: agents(model), askAgents: { contact: "S" } as never })).not.toThrow();
    expect(() => createOmega({ providers: [model], autoTracing: false, agents: agents(model), askAgents: { contact: "S".repeat(200) } as never })).not.toThrow();
  });
  it("an empty string, one of 201 characters and a value that is not a string throw a TypeError", () => {
    const { model } = desk({});
    for (const bad of ["", "S".repeat(201), 7, null, {}]) {
      expect(() => createOmega({ providers: [model], autoTracing: false, agents: agents(model), askAgents: { contact: bad } as never }), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
  it("the key list in the TypeError for a bad askAgents includes contact", () => {
    const { model } = desk({});
    expect(() => createOmega({ providers: [model], autoTracing: false, agents: agents(model), askAgents: "yes" as never })).toThrow(/maxPerRun[^.]*contact|contact[^.]*maxPerRun/);
  });
  it("the app's contact is on the offered event and in the ask_run_limit message the caller gets", async () => {
    const trace = new InMemoryTraceSink();
    const { model } = desk({
      concierge: (request) => toolTurns(request).length < 2 ? askCall({ agent: "archivist", request: "Again?" }, `ask-${toolTurns(request).length}`) : "done",
      archivist: () => "Yes."
    });
    const app = createOmega({ providers: [model], trace, autoTracing: false, agents: agents(model), askAgents: { maxPerRun: 1, contact: "Sam Ito (Platform)" } as never });
    const output = await app.run("concierge", "Ask twice.");
    expect(String(asks(output)[1]!.message)).toContain("Sam Ito (Platform) manages this app's ask settings and can raise the limit.");
    expect(trace.events.find((event) => event.kind === "agent.ask.offered")!.data).toMatchObject({ contact: "Sam Ito (Platform)", maxPerRun: 1 });
  });
});

describe("ask_agent: collecting in a later request", () => {
  it("REGRESSION GUARD: an ask left open is collected by a later request of the same session, and not by another session", async () => {
    const slow = defineTool({
      name: "slow_search", description: "Search slowly.", inputSchema: { type: "object", properties: {} },
      execute: async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return "found it"; }
    });
    let mode: "ask" | "collect" = "ask";
    let heldAskId = "";
    const { model } = desk({
      concierge: (request) => {
        const turns = toolTurns(request).length;
        if (mode === "ask") return turns === 0 ? askCall({ agent: "archivist", request: "Search the archive." }) : "I will not wait for it.";
        return turns === 0
          ? { content: "", toolCalls: [{ id: "collect-later", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId: heldAskId, timeoutMs: 5_000 } }] }
          : "collected";
      },
      archivist: (request) => lastTool(request) === undefined ? { content: "", toolCalls: [{ id: "slow-1", name: "slow_search", arguments: {} }] } : "Found it in the archive."
    });
    const app = createOmega({
      providers: [model], autoTracing: false, askAgents: { timeoutMs: 50 },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id, tools: [slow] })
      ]
    });
    // Run 1 asks with the default wait, gets timed_out, and replies without collecting.
    const first = await app.run("concierge", "Search.", { sessionId: "guest-later" });
    const [pending] = asks(first);
    expect(pending).toMatchObject({ status: "timed_out", code: "ask_timeout", askId: expect.stringMatching(/^ask_/) });
    expect(asks(first)).toHaveLength(1);
    expect(textOf(first.content)).toBe("I will not wait for it.");
    heldAskId = String(pending!.askId);

    // Run 2 of the same session collects it: done, with the answer.
    mode = "collect";
    const second = await app.run("concierge", "Is it ready?", { sessionId: "guest-later" });
    expect(asks(second)[0]).toMatchObject({ askId: heldAskId, status: "done", answer: "Found it in the archive." });

    // Run 3 in another session cannot.
    const third = await app.run("concierge", "Is it ready?", { sessionId: "guest-stranger" });
    expect(asks(third)[0]).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
  });
});
