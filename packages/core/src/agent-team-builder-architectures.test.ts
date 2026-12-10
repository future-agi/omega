import { describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { buildAgentTeam } from "./agent-team-builder.js";
import { createAgentFlow } from "./agent-flow.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const member = (id: string) => ({ id, description: `Role ${id}`, instructions: `Answer as ${id}.` });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function fixture(reply: unknown, respond: (request: ModelRequest) => ModelResponse | Promise<ModelResponse> = (request) => ({ content: `${request.agent.name} answered` })) {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "team-script", supports: ["text"],
    async generate(request) {
      calls.push(request);
      if (request.agent.id === "planner") return { content: JSON.stringify(reply) };
      return respond(request);
    }
  };
  const app = createOmega({ providers: [provider], agents: [{ id: "planner", name: "Planner", model: provider.id, instructions: "Plan a team.", tools: [] }] });
  return { app, calls, provider, options: { app, plannerAgentId: "planner", maxAgents: 3 } };
}

describe("buildAgentTeam flow and group-chat", () => {
  it("runs a flow plan through createAgentFlow: b and c in parallel after a", async () => {
    const plan = { architecture: "flow", agents: [member("a"), member("b"), member("c")], flow: "a -> b, c" };
    const startedB = deferred<void>(), startedC = deferred<void>();
    const finishB = deferred<ModelResponse>(), finishC = deferred<ModelResponse>();
    const { options, calls, app } = fixture(plan, async (request) => {
      if (request.agent.name === "b") { startedB.resolve(); return finishB.promise; }
      if (request.agent.name === "c") { startedC.resolve(); return finishC.promise; }
      return { content: `${request.agent.name} answered` };
    });
    const built = await buildAgentTeam("Solve", { ...options, architectures: ["flow"] });
    expect(built.plan).toEqual(plan);
    const running = built.team.run("input");
    try {
      await Promise.all([startedB.promise, startedC.promise]);
      expect(calls.map((r) => r.agent.name)).toEqual(["Planner", "a", "b", "c"]);
      for (const request of calls.slice(2)) expect(JSON.stringify(request.messages)).toContain("a answered");
    } finally {
      finishB.resolve({ content: "b done" }); finishC.resolve({ content: "c done" });
    }
    const result = await running;
    expect(result).toMatchObject({ status: "succeeded" });
    expect(JSON.stringify(result.output)).toContain("b done");
    expect(JSON.stringify(result.output)).toContain("c done");
    // Members are never registered on the caller's app.
    for (const { executionId } of built.team.members) expect(() => app.getAgent(executionId)).toThrow(/Unknown agent/);
  });

  it("runs a group-chat plan through createGroupChat and returns its transcript", async () => {
    const plan = { architecture: "group-chat", agents: [member("a"), member("b")] };
    const { options, app } = fixture(plan, (request) => ({
      content: JSON.stringify({ score: request.agent.name === "b" ? 0.6 : 0.5, message: `${request.agent.name} speaks` })
    }));
    const built = await buildAgentTeam("Discuss", { ...options, architectures: ["group-chat"], maxMessages: 2, execute: true });
    expect(built.plan).toEqual(plan);
    const executionId = (id: string) => built.team.members.find((entry) => entry.id === id)!.executionId;
    expect(built.result).toMatchObject({ stopReason: "maxMessages", transcript: [{ agentId: executionId("b"), message: "b speaks" }, { agentId: executionId("a"), message: "a speaks" }] });
    for (const { executionId } of built.team.members) expect(() => app.getAgent(executionId)).toThrow(/Unknown agent/);
  });

  it("runs group-chat bids with the strict tool allowlist", async () => {
    // A member that lists tools is not made strict by app.runJson itself.
    const plan = { architecture: "group-chat", agents: [{ ...member("a"), tools: ["lookup"] }] };
    const { options, app } = fixture(plan, () => ({ content: JSON.stringify({ score: 0.5, message: "hi" }) }));
    app.tools.register({ name: "lookup", description: "Look up", inputSchema: { type: "object", properties: {} }, async execute() { return "found"; } });
    const run = vi.spyOn(app.runtime, "run");
    await buildAgentTeam("Discuss", { ...options, architectures: ["group-chat"], allowedTools: ["lookup"], execute: true });
    const memberRuns = run.mock.calls.filter(([agent]) => agent.id !== "planner");
    expect(memberRuns).toHaveLength(1);
    expect(memberRuns[0]![2]).toMatchObject({ strictToolAllowlist: true });
  });

  it("returns a reusable team spec", async () => {
    const plan = { architecture: "flow", agents: [member("a"), member("b")], flow: "a -> b" };
    const { options, provider } = fixture(plan);
    const { spec } = await buildAgentTeam("Solve", { ...options, architectures: ["flow"] });
    expect(spec).toEqual({
      architecture: "flow", flow: "a -> b",
      agents: [
        { id: "a", name: "a", description: "Role a", instructions: "Answer as a.", model: "team-script", tools: [] },
        { id: "b", name: "b", description: "Role b", instructions: "Answer as b.", model: "team-script", tools: [] }
      ]
    });
    const reused = createAgentFlow({ flow: spec.flow!, agents: spec.agents, options: { providers: [provider] } });
    await expect(reused.run({ input: "again" })).resolves.toMatchObject({ status: "succeeded", output: "b answered" });
  });

  it("still rejects a flow that is not a valid flow over generated ids", async () => {
    const { AgentTeamBuilderError } = await import("./agent-team-builder.js");
    const { options } = fixture({ architecture: "flow", agents: [member("a"), member("b")], flow: "a -> b, b" });
    await expect(buildAgentTeam("Solve", { ...options, architectures: ["flow"] })).rejects.toBeInstanceOf(AgentTeamBuilderError);
  });
});
