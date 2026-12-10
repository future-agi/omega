// `askPolicy: null` on one agent: refused where the agent is defined or registered, with a named error, and a null that
// reaches the app's agents another way (a spec changed after it was registered) admits nobody instead of failing the
// runs of the other agents. Deterministic: one scripted in-process model answers every agent by its id.
import { describe, expect, it } from "vitest";
import {
  ASK_AGENT_TOOL_NAME,
  agent,
  createOmega,
  parseAgentSpec,
  validateAgentSpec,
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

type Turn = (request: ModelRequest) => ModelResponse | string;

const NULL_POLICY_MESSAGE = 'Agent "ledger": askPolicy must be an object or left out. Leave it out to take asks from any agent of the workspace, or set askPolicy: { from: "none" } to take none.';

const textOf = (content: Message["content"]): string => typeof content === "string" ? content : JSON.stringify(content);
const toolTurns = (request: ModelRequest): string[] => request.messages.filter((message) => message.role === "tool").map((message) => textOf(message.content));

function desk(script: Record<string, Turn>) {
  const seen: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "null-policy-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      seen.push({ ...request, messages: [...request.messages] });
      const turn = script[request.agent.id];
      const answer = turn === undefined ? "ok" : turn(request);
      return typeof answer === "string" ? { content: answer } : answer;
    }
  };
  const offered = (agentId: string): string[] => (seen.find((request) => request.agent.id === agentId)?.tools ?? []).map((tool) => tool.name);
  return { model, seen, offered };
}

function thrown(build: () => unknown): { name?: string; code?: string; message?: string } {
  try {
    build();
  } catch (error) {
    const e = error as { name?: string; code?: string; message?: string };
    return { name: e.name, code: e.code, message: e.message };
  }
  return {};
}

const ledgerSpec = (askPolicy: unknown): AgentSpec =>
  ({ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "null-policy-model", tools: [], askPolicy } as unknown as AgentSpec);

describe("askPolicy: null", () => {
  it("agent() refuses askPolicy: null with InvalidAskPolicyError (invalid_ask_policy) naming the agent", () => {
    expect(thrown(() => agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", askPolicy: null } as never)))
      .toEqual({ name: "InvalidAskPolicyError", code: "invalid_ask_policy", message: NULL_POLICY_MESSAGE });
  });

  it("agent() refuses an askPolicy that is not an object (a string, an array) with the same error", () => {
    for (const askPolicy of ["none", ["concierge"], 3]) {
      expect(thrown(() => agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", askPolicy } as never)))
        .toMatchObject({ name: "InvalidAskPolicyError", code: "invalid_ask_policy" });
    }
  });

  it("agent() keeps an object askPolicy and an absent one", () => {
    expect(agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", askPolicy: { from: "none" } }).spec.askPolicy).toEqual({ from: "none" });
    expect("askPolicy" in agent({ id: "ledger", name: "Ledger", instructions: "Keep the books." }).spec).toBe(false);
  });

  it("createOmega({ agents }) and app.registerAgent refuse a plain spec with askPolicy: null", () => {
    const { model } = desk({});
    expect(thrown(() => createOmega({ providers: [model], autoTracing: false, agents: [ledgerSpec(null)] })))
      .toEqual({ name: "InvalidAskPolicyError", code: "invalid_ask_policy", message: NULL_POLICY_MESSAGE });
    const app = createOmega({ providers: [model], autoTracing: false });
    expect(thrown(() => app.registerAgent(ledgerSpec(null))))
      .toEqual({ name: "InvalidAskPolicyError", code: "invalid_ask_policy", message: NULL_POLICY_MESSAGE });
    expect(() => app.getAgent("ledger")).toThrow("Unknown agent: ledger");
  });

  it("validateAgentSpec and parseAgentSpec refuse a spec file's askPolicy: null (or another non-object) at $.askPolicy", () => {
    const issue = { path: "$.askPolicy", message: 'must be an object or left out. Leave it out to take asks from any agent of the workspace, or set askPolicy: { from: "none" } to take none.' };
    for (const askPolicy of [null, "none", ["concierge"]]) {
      const spec = { id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "echo", tools: [], askPolicy };
      expect(validateAgentSpec(spec)).toMatchObject({ ok: false, issues: [issue] });
      expect(() => parseAgentSpec(spec)).toThrow(`Invalid AgentSpec:\n$.askPolicy: ${issue.message}`);
    }
    expect(validateAgentSpec({ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: "echo", tools: [], askPolicy: { from: "none" } })).toMatchObject({ ok: true, issues: [] });
  });

  it("a null askPolicy that reaches the app's agents admits nobody: another agent's run does not throw, and its ask to that agent is refused", async () => {
    const { model, offered, seen } = desk({
      concierge: (request): ModelResponse | string => toolTurns(request).length === 0
        ? { content: "", toolCalls: [{ id: "ask-1", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "ledger", request: "What is the balance?" } as JsonObject }] }
        : "Concierge relays.",
      archivist: () => "Archived."
    });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    // A spec changed after it was registered: what an object built without agent() or registerAgent could hold.
    (app.getAgent("ledger") as { askPolicy?: unknown }).askPolicy = null;

    const run = await app.run("concierge", "Ask the ledger for the balance.");
    expect(run.content).toBe("Concierge relays.");
    expect(offered("concierge")).toContain(ASK_AGENT_TOOL_NAME);
    const result = JSON.parse(toolTurns(seen.filter((request) => request.agent.id === "concierge").at(-1)!)[0]!) as JsonObject;
    expect(result).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(seen.some((request) => request.agent.id === "ledger")).toBe(false);

    await expect(app.run("archivist", "File this.")).resolves.toMatchObject({ content: "Archived." });
  });

  it("with only a null-policy peer, the other agent's run does not throw and is not offered ask_agent", async () => {
    const { model, offered } = desk({ concierge: () => "Done." });
    const app = createOmega({
      providers: [model], autoTracing: false,
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "ledger", name: "Ledger", instructions: "Keep the books.", model: model.id })
      ]
    });
    (app.getAgent("ledger") as { askPolicy?: unknown }).askPolicy = null;
    await expect(app.run("concierge", "Hello.")).resolves.toMatchObject({ content: "Done." });
    expect(offered("concierge")).not.toContain(ASK_AGENT_TOOL_NAME);
  });
});
