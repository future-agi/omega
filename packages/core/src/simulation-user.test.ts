import { describe, expect, it, vi } from "vitest";
import * as simulation from "./simulation.js";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool,
  type AgentSpec, type GuardrailCheckFunction, type ModelProvider, type ModelRequest, type ModelResponse,
  type RunOutput
} from "./index.js";

type UserScenario = simulation.UserSimulationScenario;
const scenario = (overrides: Record<string, unknown> = {}): UserScenario => ({
  id: "onboarding", kind: "simulatedUser", startingPrompt: "Hello",
  conversationPlan: "Ask about security, then pricing, then finish.",
  userModel: "simulated-user", maxTurns: 8,
  sessionId: "simulation-session", userId: "customer", workspaceId: "workspace",
  ...overrides
} as UserScenario);
const agent: AgentSpec = {
  id: "agent-under-test", name: "Support", instructions: "PRIVATE AGENT INSTRUCTIONS",
  model: "agent-provider", tools: [], sandbox: { mode: "none" }
};
function fixture(replies: Array<string | ModelResponse> = ["</finished>"]) {
  const userRequests: ModelRequest[] = [];
  const agentRequests: ModelRequest[] = [];
  const executed: string[] = [];
  const user: ModelProvider = {
    id: "simulated-user", supports: ["text"],
    async generate(request) {
      userRequests.push(request);
      const reply = replies[userRequests.length - 1];
      if (reply === undefined) throw new Error("Unexpected simulated-user request");
      return typeof reply === "string" ? { content: reply } : reply;
    }
  };
  const target: ModelProvider = {
    id: "agent-provider", supports: ["text"],
    async generate(request) {
      agentRequests.push(request);
      const last = [...request.messages].reverse().find((message) => message.role === "user");
      return { content: `handled: ${String(last?.content)}` };
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(target).register(user),
    trace: new InMemoryTraceSink(),
    tools: new ToolRegistry().register(defineTool({
      name: "private.delete", description: "Private tool", inputSchema: { type: "object" },
      execute() { executed.push("deleted"); return "done"; }
    }))
  });
  const runner = new simulation.SimulationRunner({ runtime, agent });
  return { runtime, runner, userRequests, agentRequests, executed };
}
function withInputGuardrail(f: ReturnType<typeof fixture>, check: GuardrailCheckFunction) {
  f.runtime.guardrailChecks.setAgentChecks(agent.id, [{ id: "protect-input", stages: ["input"], check }]);
  return new simulation.SimulationRunner({ runtime: f.runtime, agent: {
    ...agent, guardrails: [{ id: "protect-input", description: "Protect simulated input", severity: "block" }]
  } });
}
function run(runner: simulation.SimulationRunner, value: UserScenario) {
  return runner.runScenario(value);
}
function parse(value: unknown): UserScenario {
  return simulation.parseUserSimulationScenario(value);
}

describe("LLM-backed simulated users", () => {
  it("runs three actual user turns, judges each turn, and stops on finished", async () => {
    const f = fixture(["What about security?", "And pricing?", "</finished>"]);
    const calls = vi.spyOn(f.runtime, "run");
    const result = await run(f.runner, scenario({
      judges: [
        { kind: "output.contains", params: { text: "handled:" }, weight: 2 },
        { kind: "trace.excludes", params: { kinds: ["run.failed"] } }
      ], metadata: { evidenceClass: "simulation" }
    }));
    expect(result.turnResults.map((turn) => turn.input)).toEqual(["Hello", "What about security?", "And pricing?"]);
    expect(result).toMatchObject({ passed: true, score: 1, passedTurns: 3, failedTurns: 0,
      sessionId: "simulation-session", metadata: { simulatedUser: true, stopReason: "finished", evidenceClass: "simulation" } });
    expect(f.agentRequests).toHaveLength(3);
    expect(f.userRequests).toHaveLength(3);
    expect(new Set(result.turnResults.map((turn) => turn.id)).size).toBe(3);
    for (const turn of result.turnResults) {
      expect(turn.judgeResults).toHaveLength(2);
      expect(turn.output.sessionId).toBe("simulation-session");
      expect(turn.traceEvents.some((event) => event.kind === "model.requested")).toBe(true);
    }
    for (const call of calls.mock.calls) {
      expect(call[0]).toBe(agent);
      expect(call[1]).toMatchObject({ sessionId: "simulation-session", userId: "customer", workspaceId: "workspace" });
    }
  });

  it("runs every simulated agent turn on the scripted path: same ids, no supplied history", async () => {
    const f = fixture(["The second option", "Yes, confirm it", "</finished>"]);
    const calls = vi.spyOn(f.runtime, "run");
    const result = await run(f.runner, scenario());
    expect(result.turnResults.map((turn) => turn.input)).toEqual(["Hello", "The second option", "Yes, confirm it"]);
    expect(calls.mock.calls).toHaveLength(3);
    for (const call of calls.mock.calls) {
      expect(Object.hasOwn(call[1], "history")).toBe(false);
      expect(call[1]).toMatchObject({ sessionId: "simulation-session", userId: "customer", workspaceId: "workspace" });
    }
    expect(f.agentRequests.map((request) => request.messages.filter((message) => message.role !== "system"))).toEqual([
      [{ role: "user", content: "Hello" }],
      [{ role: "user", content: "The second option" }],
      [{ role: "user", content: "Yes, confirm it" }]
    ]);
  });

  it.each([
    ["redacted", "starting"], ["redacted", "generated"], ["blocked", "starting"], ["blocked", "generated"]
  ])("never sends %s %s input text to a later agent request, while keeping it as evidence", async (action, source) => {
    const secret = "SIMULATION_PRIVATE_TOKEN";
    const original = `Use ${secret} for this request`;
    const f = fixture(source === "starting" ? ["Follow up", "</finished>"] : [original, "Follow up", "</finished>"]);
    const runner = withInputGuardrail(f, ({ text }) => !text.includes(secret)
      ? { action: "pass" }
      : action === "redacted"
        ? { action: "redact", text: text.replaceAll(secret, "[REDACTED]") }
        : { action: "block", reason: "Fixture input withheld", message: "Please send a different request." });
    const calls = vi.spyOn(f.runtime, "run");
    const result = await run(runner, scenario(source === "starting" ? { startingPrompt: original } : {}));
    const guardedTurn = source === "starting" ? 0 : 1;
    expect(result.turnResults[guardedTurn]?.input).toBe(original);
    expect(result.turnResults[guardedTurn]?.output.guardrails).toEqual([
      expect.objectContaining({ stage: "input", action })
    ]);
    expect(result.turnResults[guardedTurn + 1]?.input).toBe("Follow up");
    expect(calls.mock.calls.every((call) => !Object.hasOwn(call[1], "history"))).toBe(true);
    expect(JSON.stringify(f.agentRequests)).not.toContain(secret);
    expect(f.agentRequests.at(-1)?.messages.filter((message) => message.role !== "system")).toEqual([
      { role: "user", content: "Follow up" }
    ]);
    expect(JSON.stringify(f.userRequests[guardedTurn]?.messages)).toContain(original);
  });

  it("sends no assistant message to the agent when an output guardrail redacts an answer to empty text", async () => {
    const f = fixture(["Follow up", "</finished>"]);
    f.runtime.guardrailChecks.setAgentChecks(agent.id, [{ id: "empty-output", stages: ["output"],
      check: ({ text }) => text.startsWith("handled: Hello") ? { action: "redact", text: "" } : { action: "pass" } }]);
    const runner = new simulation.SimulationRunner({ runtime: f.runtime, agent: {
      ...agent, guardrails: [{ id: "empty-output", description: "Empty output", severity: "block" }]
    } });
    const result = await run(runner, scenario());
    expect(result.turnResults.map((turn) => turn.output.content)).toEqual(["", "handled: Follow up"]);
    expect(result.metadata).toMatchObject({ stopReason: "finished" });
    for (const request of f.agentRequests) {
      expect(request.messages.some((message) => message.role === "assistant")).toBe(false);
    }
  });

  it("keeps scripted turns independent when an input guardrail redacts a prior turn", async () => {
    const original = "SIMULATION_SCRIPTED_INPUT";
    const f = fixture();
    const runner = withInputGuardrail(f, ({ text }) => text === original
      ? { action: "redact", text: "[REDACTED]" }
      : { action: "pass" });
    const calls = vi.spyOn(f.runtime, "run");
    const result = await runner.runScenario({
      id: "scripted-guardrail", turns: [{ id: "first", input: original }, { id: "second", input: "Follow up" }]
    });
    expect(result.turnResults.map((turn) => turn.input)).toEqual([original, "Follow up"]);
    expect(result.turnResults.map((turn) => turn.output.content)).toEqual(["handled: [REDACTED]", "handled: Follow up"]);
    expect(calls.mock.calls.every((call) => !Object.hasOwn(call[1], "history"))).toBe(true);
    expect(f.agentRequests.map((request) => request.messages.filter((message) => message.role !== "system"))).toEqual([
      [{ role: "user", content: "[REDACTED]" }], [{ role: "user", content: "Follow up" }]
    ]);
    expect(f.userRequests).toHaveLength(0);
  });

  it("preserves weighted scoring, thresholds and required judges", async () => {
    const f = fixture(["Second", "</finished>"]);
    const result = await run(f.runner, scenario({ passThreshold: 0.5, judges: [
      { kind: "output.contains", params: { text: "handled:" }, weight: 3 },
      { kind: "output.contains", params: { text: "missing" }, weight: 1, required: true }
    ] }));
    expect(result).toMatchObject({ score: 0.75, passed: false, passedTurns: 0, failedTurns: 2 });
    expect(result.turnResults.every((turn) => turn.score === 0.75 && !turn.passed)).toBe(true);
  });

  it("does not send a finished reply to the agent", async () => {
    const f = fixture([" \n</finished>\n"]);
    const result = await run(f.runner, scenario());
    expect(result.turnResults.map((turn) => turn.input)).toEqual(["Hello"]);
    expect(result.metadata?.stopReason).toBe("finished");
  });

  it("treats embedded stop tokens and a starting stop token as user text", async () => {
    const f = fixture(["Not </finished> yet", "</finished>"]);
    const result = await run(f.runner, scenario({ startingPrompt: "</finished>" }));
    expect(result.turnResults.map((turn) => turn.input)).toEqual(["</finished>", "Not </finished> yet"]);
  });

  it.each([1, 2, 50])("stops at maxTurns=%i without an extra user-model call", async (maxTurns) => {
    const f = fixture(Array.from({ length: maxTurns }, () => "Continue"));
    const result = await run(f.runner, scenario({ maxTurns, metadata: { simulatedUser: false, stopReason: "forged" } }));
    expect(result.turnResults).toHaveLength(maxTurns);
    expect(f.userRequests).toHaveLength(maxTurns - 1);
    expect(f.agentRequests).toHaveLength(maxTurns);
    expect(result.metadata).toMatchObject({ simulatedUser: true, stopReason: "maxTurns" });
  });

  it.each([0, 1])("stops later turns on agent failure after %i completed turns", async (completed) => {
    const f = fixture(["Follow up", "Should never be generated"]);
    const original = f.runtime.run.bind(f.runtime);
    let calls = 0;
    vi.spyOn(f.runtime, "run").mockImplementation(async (...args) => {
      if (calls++ === completed) throw new Error("PRIVATE FAILURE DETAIL");
      return original(...args);
    });
    const result = await run(f.runner, scenario());
    expect(result).toMatchObject({ passed: false, failedTurns: 1, passedTurns: completed,
      score: completed / (completed + 1), metadata: { simulatedUser: true, stopReason: "agentError" } });
    expect(result.turnResults).toHaveLength(completed);
    expect(f.userRequests).toHaveLength(completed);
    expect(JSON.stringify(result)).not.toContain("PRIVATE FAILURE DETAIL");
  });

  it("stops on a real runtime provider failure and keeps its failure trace", async () => {
    const f = fixture();
    vi.spyOn(f.runtime.providers.get("agent-provider"), "generate").mockRejectedValue(new Error("PRIVATE FAILURE"));
    const result = await run(f.runner, scenario());
    expect(result).toMatchObject({ passed: false, score: 0, failedTurns: 1, turnResults: [], metadata: { stopReason: "agentError" } });
    expect((f.runtime.trace as InMemoryTraceSink).events.some((event) => event.kind === "run.failed")).toBe(true);
    expect(f.userRequests).toHaveLength(0);
  });

  it.each(["run.started", "run.finished"])("counts a runtime %s trace rejection as agentError and stops", async (kind) => {
    const f = fixture(["Never generated"]);
    const trace = f.runtime.trace as InMemoryTraceSink;
    const original = trace.record.bind(trace);
    const calls = vi.spyOn(f.runtime, "run");
    vi.spyOn(trace, "record").mockImplementation((event) => {
      if (event.kind === kind) throw new Error("PRIVATE TRACE FAILURE");
      return original(event);
    });
    const result = await run(f.runner, scenario());
    expect(result).toMatchObject({ passed: false, score: 0, failedTurns: 1, passedTurns: 0,
      turnResults: [], metadata: { stopReason: "agentError" } });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(f.userRequests).toHaveLength(0);
    expect(trace.events.map((event) => event.kind)).toEqual(expect.arrayContaining(["simulation.started", "simulation.finished"]));
    expect(JSON.stringify(result)).not.toContain("PRIVATE TRACE FAILURE");
  });

  it("propagates simulation trace failures rather than mislabelling them agentError", async () => {
    const f = fixture();
    const trace = f.runtime.trace as InMemoryTraceSink;
    const original = trace.record.bind(trace);
    vi.spyOn(trace, "record").mockImplementation((event) => {
      if (event.kind === "simulation.turn.finished") throw new Error("simulation trace unavailable");
      return original(event);
    });
    await expect(run(f.runner, scenario())).rejects.toThrow("simulation trace unavailable");
    expect(f.userRequests).toHaveLength(0);
  });

  it("gives the user model only its plan, persona and visible conversation, with no tools or agent internals", async () => {
    const f = fixture([
      { content: "Follow up", toolCalls: [{ id: "bad", name: "private.delete", arguments: {} }] },
      "</finished>"
    ]);
    const original = f.runtime.run.bind(f.runtime);
    vi.spyOn(f.runtime, "run").mockImplementation(async (...args) => {
      const output = await original(...args);
      return { ...output, messages: [...output.messages,
        { role: "system", content: "PRIVATE MEMORY" },
        { role: "tool", content: "PRIVATE TOOL RESULT", toolCallId: "private" }
      ] };
    });
    await run(f.runner, scenario({ persona: { id: "skeptic", description: "Skeptical buyer", goals: ["Audit safety"] } }));
    for (const request of f.userRequests) {
      expect(request.tools).toEqual([]);
      expect(request.agent.model).toBe("simulated-user");
      expect(request.agent.tools).toEqual([]);
      expect(request.agent.memory).toBeUndefined();
      const text = JSON.stringify(request);
      for (const visible of ["Ask about security", "Skeptical buyer", "Audit safety", "Hello", "handled: Hello"]) {
        expect(text).toContain(visible);
      }
      for (const hidden of ["PRIVATE AGENT INSTRUCTIONS", "PRIVATE MEMORY", "PRIVATE TOOL RESULT", "private.delete"]) {
        expect(text).not.toContain(hidden);
      }
    }
    expect(JSON.stringify(f.userRequests[1])).toContain("handled: Follow up");
    expect(f.executed).toEqual([]);
  });

  it.each(["startingPrompt", "generated"])("throws a typed overlength error for %s before agent dispatch", async (source) => {
    const f = fixture(["x".repeat(8001)]);
    let error: unknown;
    try { await run(f.runner, scenario(source === "startingPrompt" ? { startingPrompt: "x".repeat(8001) } : {})); }
    catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: "SimulationUserMessageTooLongError", limit: 8000, length: 8001 });
    expect(error).toBeInstanceOf(simulation.SimulationUserMessageTooLongError);
    expect(f.agentRequests).toHaveLength(source === "startingPrompt" ? 0 : 1);
  });

  it("accepts exactly 8000 characters without truncating the input", async () => {
    const f = fixture(["x".repeat(8000), "</finished>"]);
    const result = await run(f.runner, scenario({ startingPrompt: "s".repeat(8000) }));
    expect(result.turnResults.map((turn) => (turn.input as string).length)).toEqual([8000, 8000]);
  });

  it("rejects an unregistered user model before running the agent", async () => {
    const f = fixture();
    await expect(run(f.runner, scenario({ userModel: "missing-user-provider" }))).rejects.toThrow("Unknown model provider");
    expect(f.agentRequests).toHaveLength(0);
  });

  it("propagates user-provider failures instead of mislabelling them agentError", async () => {
    const f = fixture([]);
    await expect(run(f.runner, scenario())).rejects.toThrow("Unexpected simulated-user request");
    expect(f.agentRequests).toHaveLength(1);
  });

  it.each([
    { content: "", decline: { kind: "content_blocked", providerReason: "PRIVATE REASON" } },
    { content: "Continue", decline: { kind: "content_blocked", providerReason: "PRIVATE REASON" } },
    { content: "</finished>", decline: { kind: "content_blocked", providerReason: "PRIVATE REASON" } },
    { content: "I cannot continue", decline: { kind: "classifier_refusal", providerReason: "PRIVATE REASON" } }
  ] satisfies ModelResponse[])("rejects user-provider decline before dispatch: %j", async (reply) => {
    const f = fixture([reply]);
    const pending = run(f.runner, scenario({ maxTurns: 2 }));
    await expect(pending).rejects.toThrow("Simulated user model declined generation.");
    expect((f.runtime.trace as InMemoryTraceSink).events.at(-1)).toMatchObject({ kind: "simulation.finished", data: { passed: false, error: "Simulated user model declined generation." } });
    await expect(pending).rejects.not.toThrow("PRIVATE REASON");
    expect(f.agentRequests).toHaveLength(1);
    expect(f.userRequests).toHaveLength(1);
  });

  it.each([
    { content: "" }, { content: " \n\t " }, { content: [] },
    { content: [{ type: "text", text: "" }] },
    { content: [{ type: "text", text: " " }, { type: "text", text: "\n" }] },
    { content: [{ type: "image", uri: "https://example.invalid/image.png" }] }
  ] satisfies ModelResponse[])("rejects empty or non-text user content before dispatch: %j", async (reply) => {
    const f = fixture([reply]);
    await expect(run(f.runner, scenario({ maxTurns: 2 }))).rejects.toThrow(/Simulated user model must return/);
    expect(f.agentRequests).toHaveLength(1);
    expect(f.userRequests).toHaveLength(1);
  });

  it("accepts valid text parts and keeps their text intact", async () => {
    const f = fixture([{ content: [{ type: "text", text: "Follow up" }, { type: "text", text: "Please" }] }, "</finished>"]);
    const result = await run(f.runner, scenario());
    expect(result.turnResults.map((turn) => turn.input)).toEqual(["Hello", "Follow up\nPlease"]);
    expect(result.metadata?.stopReason).toBe("finished");
  });

  it("does not read inherited user-response content, decline or text-part fields", async () => {
    const valid = Object.assign(Object.create({ decline: { kind: "content_blocked", providerReason: "INHERITED" } }), { content: "Continue" });
    const f = fixture([valid, "</finished>"]);
    expect((await run(f.runner, scenario())).turnResults).toHaveLength(2);
    for (const reply of [
      Object.create({ content: "Inherited message" }),
      { content: [Object.create({ type: "text", text: "Inherited text" })] },
      { content: [Object.assign(Object.create({ text: "Inherited text" }), { type: "text" })] }
    ]) {
      const invalid = fixture([reply]);
      await expect(run(invalid.runner, scenario({ maxTurns: 2 }))).rejects.toThrow(/Simulated user model must return/);
      expect(invalid.agentRequests).toHaveLength(1);
    }
  });

  it("exports an additive parser without widening the legacy parser", () => {
    expect(parse(scenario())).toMatchObject(scenario());
    simulation.assertUserSimulationScenario(scenario());
    expect(() => simulation.assertUserSimulationScenario(scenario({ maxTurns: 0 }))).toThrow(/maxTurns/);
    expect(() => simulation.parseSimulationScenario(scenario())).toThrow("at least one turn");
    expect(() => simulation.assertSimulationScenario(scenario())).toThrow("at least one turn");
  });

  it.each([undefined, null, 0, -1, 1.5, 51, Infinity, NaN, "3"])("rejects invalid maxTurns %s", async (maxTurns) => {
    const f = fixture();
    await expect(run(f.runner, scenario({ maxTurns }))).rejects.toThrow(/maxTurns/);
    expect(f.agentRequests).toHaveLength(0);
    expect(f.userRequests).toHaveLength(0);
  });

  it.each(["id", "startingPrompt", "conversationPlan", "userModel"])("rejects missing or blank %s", async (field) => {
    const f = fixture();
    for (const value of [undefined, "", "  ", 1]) {
      await expect(run(f.runner, scenario({ [field]: value }))).rejects.toThrow(new RegExp(field));
    }
    expect(f.agentRequests).toHaveLength(0);
  });

  it("rejects nonobjects and unknown kinds with the additive parser", () => {
    for (const value of [null, [], "scenario", {}, scenario({ kind: "unknown" })]) {
      expect(() => parse(value)).toThrow();
    }
  });

  it("does not read inherited required or optional settings", async () => {
    const f = fixture();
    for (const key of ["kind", "startingPrompt", "conversationPlan", "userModel", "maxTurns", "persona"]) {
      const value = { ...scenario() } as unknown as Record<string, unknown>;
      const inherited = value[key] ?? { id: "INHERITED PERSONA" };
      delete value[key];
      Object.setPrototypeOf(value, { [key]: inherited });
      await expect(run(f.runner, value as unknown as UserScenario)).rejects.toThrow();
    }
    expect(f.agentRequests).toHaveLength(0);
    expect(f.userRequests).toHaveLength(0);
  });

  it("rejects malformed judges and optional settings before a model call", async () => {
    const f = fixture();
    for (const invalid of [
      { judges: [{ kind: "output.typo" }] }, { passThreshold: NaN }, { passThreshold: 2 },
      { persona: "buyer" }, { persona: { id: "buyer", goals: "goal" } }, { sessionId: 42 }
    ]) await expect(run(f.runner, scenario(invalid))).rejects.toThrow();
    expect(f.agentRequests).toHaveLength(0);
    expect(f.userRequests).toHaveLength(0);
  });

  it("ignores Object.prototype maxTurns and conversationPlan and restores them before assertions", async () => {
    const f = fixture();
    const saved = new Map(["maxTurns", "conversationPlan"].map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)]));
    const errors: unknown[] = [];
    try {
      Object.defineProperty(Object.prototype, "maxTurns", { configurable: true, value: 4, writable: true });
      Object.defineProperty(Object.prototype, "conversationPlan", { configurable: true, value: "INHERITED PLAN", writable: true });
      for (const key of ["maxTurns", "conversationPlan"]) {
        const value = { ...scenario() } as unknown as Record<string, unknown>;
        delete value[key];
        try { await run(f.runner, value as unknown as UserScenario); } catch (error) { errors.push(error); }
      }
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
    expect(errors).toHaveLength(2);
    expect(String(errors[0])).toContain("maxTurns");
    expect(String(errors[1])).toContain("conversationPlan");
    expect(f.agentRequests).toHaveLength(0);
    expect(f.userRequests).toHaveLength(0);
  });

  it("preserves exact scripted result parity even with colliding unknown variant fields", async () => {
    const runtime = new OmegaRuntime({ trace: { record() {} } });
    const output: RunOutput = { id: "run-fixed", agentId: agent.id, sessionId: "session-fixed", traceId: "trace-fixed",
      content: "handled", messages: [], toolResults: [], learningItems: [], memoriesWritten: [] };
    vi.spyOn(runtime, "run").mockResolvedValue(output);
    const runner = new simulation.SimulationRunner({ runtime, agent });
    const legacy = { id: "legacy", sessionId: "session-fixed", turns: [{ id: "t1", input: "Hi" }], metadata: { unchanged: true } };
    const expected = await runner.runScenario(legacy);
    for (const extras of [scenario(), { kind: "simulatedUser", maxTurns: -1, conversationPlan: null }]) {
      const collision = { ...extras, ...legacy };
      expect(simulation.parseSimulationScenario(collision)).toBe(collision);
      simulation.assertSimulationScenario(collision);
      expect(await runner.runScenario(collision)).toEqual(expected);
    }
    expect(expected).toEqual({ id: "legacy", sessionId: "session-fixed", passed: true, score: 1, passedTurns: 1, failedTurns: 0,
      metadata: { unchanged: true }, turnResults: [{ id: "t1", input: "Hi", passed: true, score: 1,
        runId: "run-fixed", traceId: "trace-fixed", output, judgeSpecs: [], judgeResults: [], traceEvents: [] }] });
  });
});

describe("simulated-user transcript replay", () => {
  it("carries the agent's earlier turns to later agent requests when transcript is replay", async () => {
    const f = fixture(["Follow up", "</finished>"]);
    const calls = vi.spyOn(f.runtime, "run");
    const result = await run(f.runner, scenario({ transcript: "replay" }));
    expect(calls.mock.calls).toHaveLength(2);
    expect(calls.mock.calls[0]?.[1].history).toEqual([]);
    expect(calls.mock.calls[1]?.[1].history).toEqual(result.turnResults[0]!.output.messages.slice(1));
    expect(f.agentRequests[1]?.messages.filter((message) => message.role !== "system")).toEqual([
      { role: "user", content: "Hello" },
      expect.objectContaining({ role: "assistant", content: "handled: Hello" }),
      { role: "user", content: "Follow up" }
    ]);
    for (const call of calls.mock.calls) {
      expect(call[1]).toMatchObject({ sessionId: "simulation-session", userId: "customer", workspaceId: "workspace" });
    }
  });

  it("rejects an invalid transcript mode before any model call", async () => {
    for (const value of ["bogus", "", 1, null, "REPLAY"]) {
      const f = fixture(["Follow up", "</finished>"]);
      await expect(run(f.runner, scenario({ transcript: value }))).rejects.toThrow(/transcript/);
      expect(() => parse(scenario({ transcript: value }))).toThrow(/transcript/);
      expect(f.agentRequests).toHaveLength(0);
      expect(f.userRequests).toHaveLength(0);
    }
  });

  it.each(["blocked", "redacted"] as const)(
    "replays guarded turns as the agent produced them, without the raw input (%s)", async (action) => {
      const secret = "SIMULATION_PRIVATE_TOKEN";
      const original = `Use ${secret} for this request`;
      const f = fixture(["Follow up", "</finished>"]);
      const runner = withInputGuardrail(f, ({ text }) => !text.includes(secret)
        ? { action: "pass" }
        : action === "redacted"
          ? { action: "redact", text: text.replaceAll(secret, "[REDACTED]") }
          : { action: "block", reason: "Fixture input withheld", message: "Please send a different request." });
      const calls = vi.spyOn(f.runtime, "run");
      const result = await run(runner, scenario({ startingPrompt: original, transcript: "replay" }));
      expect(JSON.stringify(f.agentRequests)).not.toContain(secret);
      if (action === "redacted") {
        expect(calls.mock.calls[1]?.[1].history).toEqual(result.turnResults[0]!.output.messages.slice(1));
      } else {
        expect(f.agentRequests.at(-1)?.messages.filter((message) => message.role !== "system")).toEqual([
          { role: "assistant", content: "Please send a different request." },
          { role: "user", content: "Follow up" }
        ]);
      }
    }
  );

  it("treats an explicit independent transcript like the default", async () => {
    const replies = ["Follow up", "</finished>"];
    const fExplicit = fixture(replies);
    const fDefault = fixture(replies);
    const callsExplicit = vi.spyOn(fExplicit.runtime, "run");
    const callsDefault = vi.spyOn(fDefault.runtime, "run");
    const resExplicit = await run(fExplicit.runner, scenario({ transcript: "independent" }));
    const resDefault = await run(fDefault.runner, scenario());
    expect(resExplicit.turnResults.map((turn) => turn.input)).toEqual(resDefault.turnResults.map((turn) => turn.input));
    const stripSystem = (requests: readonly ModelRequest[]) =>
      requests.map((request) => request.messages.filter((message) => message.role !== "system"));
    expect(stripSystem(fExplicit.agentRequests)).toEqual(stripSystem(fDefault.agentRequests));
    expect(callsExplicit.mock.calls.every((call) => !Object.hasOwn(call[1], "history"))).toBe(true);
    expect(callsDefault.mock.calls.every((call) => !Object.hasOwn(call[1], "history"))).toBe(true);
  });

  it("gives the user model the same request in both modes", async () => {
    const replies = ["Follow up", "</finished>"];
    const fReplay = fixture(replies);
    const fDefault = fixture(replies);
    await run(fReplay.runner, scenario({ transcript: "replay" }));
    await run(fDefault.runner, scenario());
    expect(fReplay.userRequests.map((request) => request.messages)).toEqual(fDefault.userRequests.map((request) => request.messages));
    for (const request of [...fReplay.userRequests, ...fDefault.userRequests]) {
      expect(request.tools).toEqual([]);
    }
  });

  it("stops with agentError on a thrown replay turn", async () => {
    const f = fixture(["Follow up", "</finished>"]);
    const originalRun = f.runtime.run.bind(f.runtime);
    let count = 0;
    vi.spyOn(f.runtime, "run").mockImplementation((...args) => {
      count += 1;
      if (count === 2) return Promise.reject(new Error("agent crashed"));
      return originalRun(...args);
    });
    const result = await run(f.runner, scenario({ transcript: "replay" }));
    expect(result.metadata?.stopReason).toBe("agentError");
    expect(result.turnResults).toHaveLength(1);
    expect(result.failedTurns).toBe(1);
  });
});
