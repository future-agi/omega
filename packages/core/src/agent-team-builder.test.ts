import { describe, expect, it, vi } from "vitest";
import { createOmega, type OmegaAppOptions } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { InMemoryForgedToolStore, makeForgedToolRecord } from "./forged-tool-persistence.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, RuntimeContext, ToolDefinition } from "./types.js";

// Keep RED failures attached to individual cases while the additive module is absent.
const modulePath = "./agent-team-builder.js";
const load = () => import(modulePath) as Promise<typeof import("./agent-team-builder.js")>;
const member = (id: string) => ({ id, description: `Role ${id}`, instructions: `Answer as ${id}.` });
const plan = (architecture = "sequential") => ({ architecture, agents: [member("A"), member("B")] });
const tool: ToolDefinition = {
  name: "lookup", description: "Look up a fact", inputSchema: { type: "object", properties: {} },
  async execute() { return "found"; }
};
function fixture(reply: unknown = plan(), respond?: (request: ModelRequest) => Promise<ModelResponse>, overrides: OmegaAppOptions = {}) {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "team-script", supports: ["text"],
    async generate(request) {
      calls.push(request);
      if (request.agent.id === "planner") {
        if (reply instanceof Error) throw reply;
        return { content: typeof reply === "string" ? reply : JSON.stringify(reply) };
      }
      return respond ? respond(request) : { content: `${request.agent.name} answered` };
    }
  };
  const app = createOmega({ providers: [provider], tools: [tool], agents: [{
    id: "planner", name: "Planner", model: provider.id, instructions: "Plan a team.", tools: []
  }], ...overrides });
  const options = { app, plannerAgentId: "planner", maxAgents: 2 };
  return { app, calls, options };
}
function writeFixture(architecture: string, policy: OmegaAppOptions = {}, annotations?: ToolDefinition["annotations"]) {
  const contexts: RuntimeContext[] = [];
  const execute = vi.fn<ToolDefinition["execute"]>((_input, context) => {
    contexts.push(context);
    return "written";
  });
  const write: ToolDefinition = {
    name: "write_record", description: "Write a record", inputSchema: { type: "object", properties: {} },
    execute, ...(annotations === undefined ? {} : { annotations })
  };
  const turns = new Map<string, number>();
  const f = fixture({ architecture, agents: ["A", "B"].map((id) => ({ ...member(id), tools: [write.name] })) }, async (request) => {
    const turn = turns.get(request.agent.id) ?? 0;
    turns.set(request.agent.id, turn + 1);
    if (turn === 0) return { content: "", toolCalls: [{ id: `write-${request.agent.id}`, name: write.name, arguments: {} }] };
    return { content: "Finished" };
  }, { ...policy, tools: [write] });
  f.app.registerAgent({ ...f.app.getAgent("planner"), id: "parent", tools: [write.name] });
  return { ...f, execute, contexts, options: { ...f.options, allowedTools: [write.name] } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("buildAgentTeam", () => {
  it("exports its public function and typed error from core", async () => {
    const builder = await load();
    const core = await import("./index.js");
    expect(core.buildAgentTeam).toBe(builder.buildAgentTeam);
    expect(core.AgentTeamBuilderError).toBe(builder.AgentTeamBuilderError);
  }, 30_000);

  it("builds without executing, then runs sequential agents in order with previous output", async () => {
    const { buildAgentTeam } = await load();
    const { calls, options } = fixture();
    const built = await buildAgentTeam("Solve this task", options);
    expect(built.plan).toEqual(plan());
    expect(built.result).toBeUndefined();
    expect(calls.map((r) => r.agent.id)).toEqual(["planner"]);
    const result = await built.team.run("first input");
    expect(result).toMatchObject({ status: "succeeded", output: "B answered" });
    expect(calls.map((r) => r.agent.name)).toEqual(["Planner", "A", "B"]);
    expect(calls.slice(1).map((r) => r.agent.id)).toEqual(built.team.members.map(({ executionId }) => executionId));
    expect(JSON.stringify(calls[1]!.messages)).toContain("first input");
    expect(JSON.stringify(calls[2]!.messages)).toContain("A answered");
  });

  it("starts parallel agents before either resolves and joins in roster order", async () => {
    const { buildAgentTeam } = await load();
    const startedA = deferred<void>(), startedB = deferred<void>();
    const finishA = deferred<ModelResponse>(), finishB = deferred<ModelResponse>();
    const { options, calls } = fixture(plan("parallel"), async (request) => {
      if (request.agent.name === "A") { startedA.resolve(); return finishA.promise; }
      startedB.resolve(); return finishB.promise;
    });
    const { team } = await buildAgentTeam("Compare", options);
    const running = team.run("shared input");
    try {
      await Promise.all([startedA.promise, startedB.promise]);
      expect(calls.map((r) => r.agent.name)).toEqual(["Planner", "A", "B"]);
      expect(calls.slice(1).map((r) => r.agent.id)).toEqual(team.members.map(({ executionId }) => executionId));
      for (const request of calls.slice(1)) expect(JSON.stringify(request.messages)).toContain("shared input");
      finishB.resolve({ content: "second" });
      finishA.resolve({ content: "first" });
      const result = await running;
      expect(result).toMatchObject({ status: "succeeded", output: { inputs: [{ content: "first" }, { content: "second" }] } });
    } finally {
      finishA.resolve({ content: "first" }); finishB.resolve({ content: "second" });
      await running;
    }
  });

  it.each([
    { architectures: ["swarm"] as const },
    { architectures: ["sequential", "swarm"] as const }
  ])("rejects requested swarm architecture $architectures before planning", async ({ architectures }) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(plan("swarm"));
    const planner = vi.spyOn(options.app, "runJson");
    const error = await buildAgentTeam("task", { ...options, architectures, execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "architecture" });
    expect(planner).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("excludes swarm from the planner schema and rejects a swarm plan", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(plan("swarm"));
    const planner = vi.spyOn(options.app, "runJson");
    const error = await buildAgentTeam("task", { ...options, execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "architecture" });
    expect(planner).toHaveBeenCalledWith("planner", expect.any(String), expect.objectContaining({
      output: expect.objectContaining({ schema: expect.objectContaining({
        properties: expect.objectContaining({ architecture: { type: "string", enum: ["sequential", "parallel"] } })
      }) })
    }));
    expect(calls.map((r) => r.agent.id)).toEqual(["planner"]);
  });

  it("revalidates and rejects a swarm plan even when runJson accepts it", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture();
    vi.spyOn(options.app, "runJson").mockResolvedValue({ value: plan("swarm") } as never);
    const error = await buildAgentTeam("task", { ...options, execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "architecture" });
    expect(calls).toHaveLength(0);
  });

  it.each(["sequential", "parallel"])("execute:true runs %s once and returns its result", async (architecture) => {
    const { buildAgentTeam } = await load();
    const { options, calls } = fixture(plan(architecture));
    const built = await buildAgentTeam("execute task", { ...options, execute: true });
    expect(built.result).toBeDefined();
    expect(calls.map((r) => r.agent.name)).toEqual(["Planner", "A", "B"]);
    expect(JSON.stringify(calls[1]!.messages)).toContain("execute task");
    await built.team.run("next task");
    expect(calls.length).toBe(5);
    const executionIds = built.team.members.map(({ executionId }) => executionId);
    expect(calls.slice(1).map((r) => r.agent.id)).toEqual([...executionIds, ...executionIds]);
  });

  it.each(["sequential", "parallel"])("inherits unannotatedTools:ask without an approver on execute:true for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const f = writeFixture(architecture, { unannotatedTools: "ask" });
    const parent = await f.app.run("parent", "write");
    expect(parent.toolResults[0]).toMatchObject({ ok: false, content: { approval: "rejected" } });
    expect(f.execute).not.toHaveBeenCalled();
    const { team, result } = await buildAgentTeam("write", { ...f.options, execute: true });
    expect(result).toBeDefined();
    expect(f.calls.filter((r) => r.agent.id !== "planner" && r.agent.id !== "parent").map((r) => r.agent.id).sort()).toEqual(team.members.flatMap(({ executionId }) => [executionId, executionId]).sort());
    expect(f.execute).not.toHaveBeenCalled();
    expect(team.app.runtime.unannotatedTools).toBe(f.app.runtime.unannotatedTools);
  });

  it.each(["sequential", "parallel"])("retains caller approvalRequired and its rejecting approver for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const approvalRequired = vi.fn(() => "Host sign-off required");
    const approveTool = vi.fn(() => ({ approved: false, reason: "Host refused" }));
    const f = writeFixture(architecture, { approvalRequired, approveTool });
    await f.app.run("parent", "write");
    expect(f.execute).not.toHaveBeenCalled();
    approvalRequired.mockClear(); approveTool.mockClear();
    await buildAgentTeam("write", { ...f.options, execute: true });
    expect(approvalRequired).toHaveBeenCalledTimes(2);
    expect(approveTool).toHaveBeenCalledTimes(2);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["sequential", "parallel"])("retains caller approvalRiskThreshold for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const f = writeFixture(architecture, { approvalRiskThreshold: "low" }, { risk: "low" });
    const parent = await f.app.run("parent", "write");
    expect(parent.toolResults[0]).toMatchObject({ ok: false, content: { approval: "rejected" } });
    await buildAgentTeam("write", { ...f.options, execute: true });
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["sequential", "parallel"])("retains caller preActionAuthorizer for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const authorize = vi.fn(() => ({ allowed: false, reason: "Host denied" }));
    const f = writeFixture(architecture, { preActionAuthorizer: { authorize } });
    await f.app.run("parent", "write");
    expect(f.execute).not.toHaveBeenCalled();
    authorize.mockClear();
    await buildAgentTeam("write", { ...f.options, execute: true });
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["sequential", "parallel"])("retains non-enumerable caller approval restrictions for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const approvalRequired = vi.fn(() => "Host approval required");
    const f = writeFixture(architecture, { approvalRequired });
    const app = createOmega(Object.defineProperty({
      providers: f.app.providers, tools: f.app.tools, agents: [f.app.getAgent("planner")]
    }, "approvalRequired", { value: approvalRequired, enumerable: false }));
    await buildAgentTeam("write", { ...f.options, app, execute: true });
    expect(approvalRequired).toHaveBeenCalledTimes(2);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["sequential", "parallel"])("retains caller model middleware restrictions for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const f = fixture(plan(architecture), undefined, { middleware: [{
      name: "caller-model-policy",
      beforeModel(request) {
        if (request.agent.id !== "planner") throw new Error("Host blocked generated model call");
      }
    }] });
    const { team } = await buildAgentTeam("task", f.options);
    expect(await team.run("run")).toMatchObject({ status: "failed" });
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
  });

  it.each(["sequential", "parallel"])("retains the planner guardrail declarations and attached checks for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const f = fixture(plan(architecture));
    f.app.registerAgent({ ...f.app.getAgent("planner"), guardrails: [{ id: "host-rule", description: "Host rule", severity: "block" }] });
    const checked: AgentSpec[] = [];
    f.app.runtime.guardrailChecks.setAgentChecks("planner", [{
      id: "host-rule", stages: ["input"], check: ({ agent }) => {
        checked.push(agent);
        return agent.id === "planner" ? { action: "pass" } : { action: "block", reason: "Host blocked generated input" };
      }
    }]);
    const { team } = await buildAgentTeam("task", f.options);
    await team.run("run");
    const generated = checked.filter((agent) => agent.id !== "planner");
    expect(generated.length).toBeGreaterThan(0);
    for (const agent of generated) expect(agent.guardrails).toEqual(f.app.getAgent("planner").guardrails);
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
  });

  it.each([["flow", "A -> B"], ["group-chat", undefined]] as const)("retains the planner guardrail declarations and attached checks for %s", async (architecture, flow) => {
    const { buildAgentTeam } = await load();
    const f = fixture({ ...plan(architecture), ...(flow === undefined ? {} : { flow }) });
    f.app.registerAgent({ ...f.app.getAgent("planner"), guardrails: [{ id: "host-rule", description: "Host rule", severity: "block" }] });
    const checked: AgentSpec[] = [];
    f.app.runtime.guardrailChecks.setAgentChecks("planner", [{
      id: "host-rule", stages: ["input"], check: ({ agent }) => {
        checked.push(agent);
        return agent.id === "planner" ? { action: "pass" } : { action: "block", reason: "Host blocked generated input" };
      }
    }]);
    const { team } = await buildAgentTeam("task", { ...f.options, architectures: [architecture] });
    await team.run("run").catch(() => undefined);
    const generated = checked.filter((agent) => agent.id !== "planner");
    expect(generated.length).toBeGreaterThan(0);
    for (const agent of generated) expect(agent.guardrails).toEqual(f.app.getAgent("planner").guardrails);
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
  });

  it.each([["flow", "A -> B"], ["group-chat", undefined]] as const)("runs every %s member with the strict tool allowlist", async (architecture, flow) => {
    const { buildAgentTeam } = await load();
    const f = fixture({ architecture, agents: [{ ...member("A"), tools: ["lookup"] }, member("B")], ...(flow === undefined ? {} : { flow }) },
      async (request) => ({ content: architecture === "group-chat" ? JSON.stringify({ score: 0.5, message: `${request.agent.name} says` }) : "ok" }));
    const run = vi.spyOn(f.app.runtime, "run");
    const { team } = await buildAgentTeam("task", { ...f.options, architectures: [architecture], allowedTools: ["lookup"] });
    await team.run("run");
    const memberRuns = run.mock.calls.filter(([agent]) => agent.id !== "planner");
    expect(memberRuns.length).toBeGreaterThanOrEqual(2);
    for (const call of memberRuns) expect(call[2]).toMatchObject({ strictToolAllowlist: true });
  });

  it.each([{ metadata: { trace: "x" } }, { traceParent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }])(
    "refuses group-chat input fields it cannot forward (%o) before any member runs", async (extra) => {
      const { buildAgentTeam, AgentTeamBuilderError } = await load();
      const f = fixture(plan("group-chat"), async () => ({ content: JSON.stringify({ score: 0.5, message: "hi" }) }));
      const { team } = await buildAgentTeam("task", { ...f.options, architectures: ["group-chat"] });
      const error = await team.run({ input: "run", ...extra }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AgentTeamBuilderError);
      expect(error).toMatchObject({ rule: "input" });
      expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
    });

  it("tags a group-chat team result with its architecture", async () => {
    const { buildAgentTeam } = await load();
    const f = fixture(plan("group-chat"), async (request) => ({ content: JSON.stringify({ score: 0.5, message: `${request.agent.name} says` }) }));
    const { result } = await buildAgentTeam("task", { ...f.options, architectures: ["group-chat"], execute: true });
    expect(result).toMatchObject({ architecture: "group-chat", stopReason: "maxMessages" });
  });

  it.each(["sequential", "parallel"])("preserves explicit ToolRegistry input validation for %s despite validateToolInput:false", async (architecture) => {
    const { buildAgentTeam } = await load();
    const execute = vi.fn(() => "written");
    const write: ToolDefinition = {
      name: "validated_write", description: "Write within an allowed scope",
      inputSchema: { type: "object", required: ["scope"], properties: { scope: { type: "string", enum: ["allowed"] } } },
      execute
    };
    const registry = new ToolRegistry({ validateInput: true }).register(write);
    const turns = new Map<string, number>();
    const f = fixture({ architecture, agents: ["A", "B"].map((id) => ({ ...member(id), tools: [write.name] })) }, async (request) => {
      const turn = turns.get(request.agent.id) ?? 0;
      turns.set(request.agent.id, turn + 1);
      return turn === 0
        ? { content: "", toolCalls: [{ id: `write-${request.agent.id}`, name: write.name, arguments: { scope: "denied" } }] }
        : { content: "Finished" };
    }, { tools: registry, validateToolInput: false });
    f.app.registerAgent({ ...f.app.getAgent("planner"), id: "parent", tools: [write.name] });
    const parent = await f.app.run("parent", "write");
    expect(parent.toolResults[0]).toMatchObject({ ok: false, content: null, error: expect.any(String) });
    expect(execute).not.toHaveBeenCalled();
    const { team, result } = await buildAgentTeam("write", { ...f.options, allowedTools: [write.name], execute: true });
    expect(result).toMatchObject({
      status: "succeeded",
      steps: expect.arrayContaining(team.members.map(({ executionId: agentId }) => expect.objectContaining({
        kind: "agent", output: expect.objectContaining({ agentId, toolResults: [{
          id: `write-${agentId}`, name: write.name, ok: false, content: null, error: parent.toolResults[0]!.error
        }] })
      })))
    });
    expect(execute).not.toHaveBeenCalled();
    expect(f.app.tools).toBe(registry);
  });

  it.each(["sequential", "parallel"])("enforces caller model middleware installed through a Proxy for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const f = fixture(plan(architecture));
    const middleware: NonNullable<OmegaAppOptions["middleware"]> = [{
      name: "caller-proxy-policy",
      beforeModel(request) {
        if (request.agent.id !== "planner") throw new Error("Host blocked generated model call");
      }
    }];
    const app = createOmega(new Proxy({
      providers: f.app.providers, tools: f.app.tools, agents: [f.app.getAgent("planner")], middleware: []
    }, {
      get(target, key, receiver) { return key === "middleware" ? middleware : Reflect.get(target, key, receiver); }
    }));
    app.registerAgent({ ...app.getAgent("planner"), id: "parent" });
    await expect(app.run("parent", "run")).rejects.toThrow("Host blocked generated model call");
    const { result } = await buildAgentTeam("task", { ...f.options, app, execute: true });
    expect(result).toMatchObject({ status: "failed" });
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
  });

  it.each(["sequential", "parallel"].flatMap((architecture) =>
    ["userId", "orgId", "workspaceId"].map((key) => [architecture, key] as const)
  ))("rejects trap-only tenancy for %s %s before generated model or tool calls", async (architecture, key) => {
    const { buildAgentTeam } = await load();
    const f = writeFixture(architecture);
    const { team } = await buildAgentTeam("task", f.options);
    const input = new Proxy({ input: "write", sessionId: "shared-session" }, {
      get(target, property, receiver) { return property === key ? "private-tenant-value" : Reflect.get(target, property, receiver); }
    });
    const error = await team.run(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect(String(error)).toContain(key);
    expect(String(error)).not.toContain("private-tenant-value");
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it.each(["sequential", "parallel"])("propagates descriptor-backed identity to every generated %s run and tool", async (architecture) => {
    const { buildAgentTeam } = await load();
    const observed: RuntimeContext[] = [];
    const f = writeFixture(architecture, { middleware: [{ name: "observe-identity", beforeModel(_request, context) { observed.push(context); } }] });
    const { team } = await buildAgentTeam("task", f.options);
    observed.length = 0;
    const input = Object.defineProperties({ input: "write", sessionId: "s" }, {
      userId: { value: "u" }, orgId: { value: "o" }, workspaceId: { value: "w" }
    });
    await team.run(new Proxy(input, {
      get(target, key, receiver) { return ["userId", "orgId", "workspaceId"].includes(String(key)) ? "trap-must-not-win" : Reflect.get(target, key, receiver); }
    }));
    expect(f.contexts.map((context) => context.agent.id).sort()).toEqual(team.members.map(({ executionId }) => executionId).sort());
    expect(new Set(observed.map((context) => context.agent.id))).toEqual(new Set(team.members.map(({ executionId }) => executionId)));
    for (const context of [...f.contexts, ...observed]) {
      expect(context).toMatchObject({ sessionId: "s", userId: "u", orgId: "o", workspaceId: "w" });
    }
  });

  it.each(["sequential", "parallel"])("uses the caller app without mutating its agents, tools, or default agent for %s", async (architecture) => {
    const { buildAgentTeam } = await load();
    const { app, options } = fixture(plan(architecture));
    const original = app.getAgent();
    const tools = app.tools.list();
    const { team } = await buildAgentTeam("task", options);
    expect(team.app).toBe(app);
    await team.run("run");
    expect(app.getAgent()).toBe(original);
    expect(app.tools.list()).toEqual(tools);
    expect(() => app.getAgent("A")).toThrow(/Unknown agent/);
    expect(() => app.getAgent("B")).toThrow(/Unknown agent/);
  });

  it("uses explicit per-agent tool lists, never all registered tools", async () => {
    const { buildAgentTeam } = await load();
    const { options, calls } = fixture({ architecture: "sequential", agents: [{ ...member("A"), tools: ["lookup"] }, member("B")] });
    await buildAgentTeam("task", { ...options, allowedTools: ["lookup"], execute: true });
    expect(calls[1]!.tools.map((t) => t.name)).toContain("lookup");
    expect(calls[2]!.tools.map((t) => t.name)).not.toContain("lookup");
    expect(calls[1]!.agent.tools).toEqual(["lookup"]);
    expect(calls[2]!.agent.tools).toEqual([]);
  });

  it.each(["sequential", "parallel"].flatMap((architecture) =>
    ["omitted", "empty", "nonempty"].map((tools) => ({ architecture, tools }))
  ))("keeps $tools member tools strict on a forge-enabled $architecture app", async ({ architecture, tools }) => {
    const { buildAgentTeam } = await load();
    const generate = vi.fn(() => { throw new Error("No code generation in this fixture"); });
    const forge = new RuntimeToolForge({
      codegen: { generate },
      store: new InMemoryForgedToolStore([makeForgedToolRecord({
        name: "stored_helper", description: "A deterministic stored helper", code: "function stored_helper() { return 'stored'; }"
      })])
    });
    const stored = vi.spyOn(forge.getRegisteredTool("stored_helper")!, "execute");
    const lookup = vi.fn(() => "found");
    const memberTools = tools === "nonempty" ? ["lookup"] : [];
    const turns = new Set<string>();
    const f = fixture({
      architecture,
      agents: ["A", "B"].map((id) => ({ ...member(id), ...(tools === "omitted" ? {} : { tools: memberTools }) }))
    }, async (request) => {
      if (turns.has(request.agent.id)) return { content: "Finished" };
      turns.add(request.agent.id);
      return { content: "", toolCalls: [
        { id: "forge", name: "forge_tool", arguments: { capability: "Return a fixture value" } },
        { id: "stored", name: "stored_helper", arguments: {} },
        { id: "lookup", name: "lookup", arguments: {} }
      ] };
    }, { toolForgeEngine: forge, tools: [{ ...tool, execute: lookup }] });
    const { team, result } = await buildAgentTeam("task", { ...f.options, allowedTools: memberTools, execute: true });
    expect(result?.status).toBe("succeeded");
    const generated = f.calls.filter((request) => request.agent.id !== "planner");
    expect(generated).toHaveLength(4);
    for (const request of generated) expect.soft(request.tools.map((entry) => entry.name)).toEqual(memberTools);
    expect(result?.steps.filter((step) => step.kind === "agent").map((step) => step.output)).toEqual(
      team.members.map(({ executionId }) => expect.objectContaining({ agentId: executionId, toolResults: [
        expect.objectContaining({ name: "forge_tool", ok: false, metadata: expect.objectContaining({ runtimeToolDenied: true }) }),
        expect.objectContaining({ name: "stored_helper", ok: false, metadata: expect.objectContaining({ runtimeToolDenied: true }) }),
        tools === "nonempty"
          ? expect.objectContaining({ name: "lookup", ok: true, content: "found" })
          : expect.objectContaining({ name: "lookup", ok: false, metadata: expect.objectContaining({ runtimeToolDenied: true }) })
      ] }))
    );
    expect(generate).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(tools === "nonempty" ? 2 : 0);
  });

  it.each(["sequential", "parallel"])("rejects a registered plan id without changing the caller agent or running members for %s", async (architecture) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { app, options, calls } = fixture({ architecture, agents: [{ ...member("A"), tools: ["lookup"] }, member("B")] });
    app.registerAgent({ ...app.getAgent("planner"), id: "A", instructions: "Caller instructions", tools: [] });
    const original = app.getAgent("A");
    const error = await buildAgentTeam("task", { ...options, allowedTools: ["lookup"], execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "duplicate_id" });
    expect(calls.map((request) => request.agent.id)).toEqual(["planner"]);
    expect(app.getAgent("A")).toBe(original);
    expect(app.getAgent("planner").instructions).toBe("Plan a team.");
  });

  it.each(["sequential", "parallel"])("keeps deferred %s members separate from a caller agent registered after build", async (architecture) => {
    const { buildAgentTeam } = await load();
    const checkedIds: string[] = [];
    const f = fixture(plan(architecture), undefined, { middleware: [{
      name: "protect-caller-A",
      beforeModel(request) {
        if (request.agent.id === "A") throw new Error("Caller A rejects generated work");
      }
    }] });
    const guardrails: NonNullable<AgentSpec["guardrails"]> = [{ id: "host-rule", description: "Host rule", severity: "block" }];
    f.app.registerAgent({ ...f.app.getAgent("planner"), guardrails });
    f.app.runtime.guardrailChecks.setAgentChecks("planner", [{
      id: "host-rule", stages: ["input"], check: ({ agent }) => {
        checkedIds.push(agent.id);
        return { action: "pass" };
      }
    }]);
    const { team } = await buildAgentTeam("task", { ...f.options, execute: false });
    f.app.registerAgent({ ...f.app.getAgent("planner"), id: "A", name: "Caller A", instructions: "Protected caller instructions" });
    const caller = f.app.getAgent("A");
    f.app.runtime.guardrailChecks.setAgentChecks("A", [{
      id: "host-rule", stages: ["input"], check: () => ({ action: "block", reason: "Caller A rejects generated work" })
    }]);
    const callerCheck = f.app.runtime.guardrailChecks.resolve("A", "host-rule");
    const result = await team.run("run");
    expect(result.status).toBe("succeeded");
    expect(f.calls.some((request) => request.agent.id === "A")).toBe(false);
    expect(f.calls.slice(1).map((request) => request.agent.name)).toEqual(["A", "B"]);
    expect(f.calls.slice(1).map((request) => request.agent.id)).toEqual(team.members.map(({ executionId }) => executionId));
    expect(result.steps.filter((step) => step.kind === "agent").map((step) => step.output)).toEqual(
      team.members.map(({ executionId }) => expect.objectContaining({ agentId: executionId }))
    );
    expect(checkedIds).toEqual(["planner", ...team.members.map(({ executionId }) => executionId)]);
    expect(f.app.getAgent("A")).toBe(caller);
    expect(f.app.runtime.guardrailChecks.resolve("A", "host-rule")).toBe(callerCheck);
    expect(f.app.getAgent("A").instructions).toBe("Protected caller instructions");
  });

  it.each(["sequential", "parallel"])("rejects an explicitly registered execution id before preparing %s member guardrails", async (architecture) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const f = fixture(plan(architecture));
    f.app.registerAgent({ ...f.app.getAgent("planner"), guardrails: [{ id: "host-rule", description: "Host rule", severity: "block" }] });
    f.app.runtime.guardrailChecks.setAgentChecks("planner", [{ id: "host-rule", stages: ["input"], check: () => ({ action: "pass" }) }]);
    const { team } = await buildAgentTeam("task", f.options);
    expect(team.members).toBeDefined();
    const executionId = team.members[0]!.executionId;
    f.app.registerAgent({ ...f.app.getAgent("planner"), id: executionId, instructions: "Caller instructions" });
    f.app.runtime.guardrailChecks.setAgentChecks(executionId, [{ id: "host-rule", stages: ["input"], check: () => ({ action: "block", reason: "Caller denied" }) }]);
    const caller = f.app.getAgent(executionId);
    const check = f.app.runtime.guardrailChecks.resolve(executionId, "host-rule");
    const error = await team.run("run").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "duplicate_id" });
    expect(f.calls.map((request) => request.agent.id)).toEqual(["planner"]);
    expect(f.app.getAgent(executionId)).toBe(caller);
    expect(f.app.runtime.guardrailChecks.resolve(executionId, "host-rule")).toBe(check);
  });

  it("keeps the next sequential member separate from a caller registered during the previous member", async () => {
    const { buildAgentTeam } = await load();
    const f = fixture({ architecture: "sequential", agents: [member("B"), member("A")] }, async (request) => {
      if (request.agent.name === "B") {
        f.app.registerAgent({ ...f.app.getAgent("planner"), id: "A", name: "Caller A", instructions: "Protected caller instructions" });
      }
      return { content: `${request.agent.name} answered` };
    }, { middleware: [{
      name: "protect-caller-A",
      beforeModel(request) {
        if (request.agent.id === "A") throw new Error("Caller A rejects generated work");
      }
    }] });
    const { team } = await buildAgentTeam("task", f.options);
    const result = await team.run("run");
    expect(result).toMatchObject({ status: "succeeded", output: "A answered" });
    expect(f.calls.some((request) => request.agent.id === "A")).toBe(false);
    expect(f.calls.slice(1).map((request) => request.agent.id)).toEqual(team.members.map(({ executionId }) => executionId));
    expect(f.app.getAgent("A").instructions).toBe("Protected caller instructions");
  });

  it.each(["sequential", "parallel"])("uses bounded unique execution ids across identical %s builds even for shared long prefixes", async (architecture) => {
    const { buildAgentTeam } = await load();
    const ids = [`${"a".repeat(63)}A`, `${"a".repeat(63)}B`];
    const reply = { architecture, agents: ids.map(member) };
    const f = fixture(reply);
    const first = await buildAgentTeam("task", f.options);
    const second = await buildAgentTeam("task", f.options);
    expect(first.team.members).toBeDefined();
    expect(second.team.members).toBeDefined();
    const executionIds = [...first.team.members, ...second.team.members].map(({ executionId }) => executionId);
    expect(new Set(executionIds).size).toBe(4);
    for (const executionId of executionIds) {
      expect(executionId).toMatch(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/);
      expect(ids).not.toContain(executionId);
    }
    for (const built of [first, second]) {
      expect(built.plan).toEqual(reply);
      expect(built.team.members.map(({ id }) => id)).toEqual(ids);
      expect(Object.isFrozen(built.team.members)).toBe(true);
      expect(built.team.members.every(Object.isFrozen)).toBe(true);
      expect(await built.team.run("run")).toMatchObject({ status: "succeeded" });
    }
    const generated = f.calls.filter((request) => request.agent.id !== "planner");
    expect(generated.map((request) => request.agent.id)).toEqual(executionIds);
    expect(generated.map((request) => request.agent.name)).toEqual([...ids, ...ids]);
  });

  it.each(["sequential", "parallel"])("rejects invalid %s run inputs through its promise", async (architecture) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(plan(architecture));
    const { team } = await buildAgentTeam("task", options);
    for (const input of [null, { input: 42 }]) {
      const error = await team.run(input as never).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(AgentTeamBuilderError);
      expect(error).toMatchObject({ rule: "input" });
    }
    expect(calls.map((request) => request.agent.id)).toEqual(["planner"]);
  });

  it("supplies the planner a strict bounded JSON schema through runJson", async () => {
    const { buildAgentTeam } = await load();
    const { app, options, calls } = fixture();
    const spy = vi.spyOn(app, "runJson");
    await buildAgentTeam("task", { ...options, architectures: ["sequential"], allowedTools: ["lookup"] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("planner", expect.any(String), expect.objectContaining({
      maxRepairs: 0,
      output: expect.objectContaining({ schema: expect.objectContaining({
        type: "object", additionalProperties: false, required: ["architecture", "agents"],
        properties: expect.objectContaining({ agents: expect.objectContaining({ minItems: 1, maxItems: 2 }) })
      }) })
    }));
    expect(JSON.stringify(calls[0]!.messages)).toContain("lookup");
  });

  it.each(["sequential", "parallel"].flatMap((architecture) =>
    ["planner", "parent"].map((alias) => [architecture, alias] as const)
  ))("rejects a %s member named after the registered caller agent %s before any member runs", async (architecture, alias) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const f = fixture({ architecture, agents: [member(alias), member("B")] });
    f.app.registerAgent({ ...f.app.getAgent("planner"), id: "parent", instructions: "Protected parent." });
    const error = await buildAgentTeam("task", { ...f.options, execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "duplicate_id", message: expect.stringContaining("duplicate_id") });
    expect(f.calls.map((r) => r.agent.id)).toEqual(["planner"]);
    expect(f.app.getAgent("parent").instructions).toBe("Protected parent.");
    expect(f.app.getAgent("planner").instructions).toBe("Plan a team.");
  });

  const invalidPlans: [string, unknown, string][] = [
    ["duplicate ids", { architecture: "sequential", agents: [member("A"), member("A")] }, "duplicate_id"],
    ["too many agents", { architecture: "sequential", agents: [member("A"), member("B"), member("C")] }, "agents"],
    ["empty roster", { architecture: "sequential", agents: [] }, "agents"],
    ["missing roster", { architecture: "sequential" }, "agents"],
    ["null agent", { architecture: "sequential", agents: [null] }, "schema"],
    ["invalid id", { architecture: "sequential", agents: [member("9bad")] }, "agent_id"],
    ["overlong id", { architecture: "sequential", agents: [member("a".repeat(65))] }, "agent_id"],
    ["missing instructions", { architecture: "sequential", agents: [{ id: "A", description: "role" }] }, "instructions"],
    ["empty instructions", { architecture: "sequential", agents: [{ ...member("A"), instructions: " " }] }, "instructions"],
    ["overlong instructions", { architecture: "sequential", agents: [{ ...member("A"), instructions: "x".repeat(16_001) }] }, "instructions"],
    ["wrong description type", { architecture: "sequential", agents: [{ ...member("A"), description: 42 }] }, "description"],
    ["unknown tool", { architecture: "sequential", agents: [{ ...member("A"), tools: ["unknown"] }] }, "tools"],
    ["registered but not allowed tool", { architecture: "sequential", agents: [{ ...member("A"), tools: ["lookup"] }] }, "tools"],
    ["tools is not an array", { architecture: "sequential", agents: [{ ...member("A"), tools: "lookup" }] }, "tools"],
    ["non-string tool", { architecture: "sequential", agents: [{ ...member("A"), tools: [42] }] }, "tools"],
    ["unknown architecture", plan("invented"), "architecture"],
    ["misplaced flow", { ...plan(), flow: "A -> B" }, "flow"],
    ["flow references unknown id", { ...plan("flow"), flow: "A -> missing" }, "flow"],
    ["missing flow", plan("flow"), "flow"],
    ["overlong flow", { ...plan("flow"), flow: "A".repeat(4097) }, "flow"],
    ["flow over 16 member references", { ...plan("flow"), flow: Array.from({ length: 9 }, () => "A, B").join(" -> ") }, "flow"],
    ["unsupported swarm", plan("swarm"), "architecture"],
    ["one-agent swarm", { architecture: "swarm", agents: [member("A")] }, "architecture"],
    ["extra top-level field", { ...plan(), surprise: true }, "schema"],
    ["extra agent field", { architecture: "sequential", agents: [{ ...member("A"), model: "other" }] }, "schema"],
    ["null plan", null, "schema"],
    ["array plan", [], "schema"],
    ["malformed JSON", "{ definitely not JSON", "planner_json"]
  ];
  it.each(invalidPlans)("rejects %s with a typed rule and no generated runs", async (_name, reply, rule) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(reply);
    const error = await buildAgentTeam("task", { ...options, architectures: ["sequential", "parallel", "flow", "group-chat"], execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule, message: expect.stringContaining(rule) });
    expect(calls.map((r) => r.agent.id)).toEqual(["planner"]);
    expect(() => options.app.getAgent("A")).toThrow(/Unknown agent/);
  });

  it("rejects disallowed architecture even when it is supported", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(plan("parallel"));
    const error = await buildAgentTeam("task", { ...options, architectures: ["sequential"], execute: true }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "architecture" });
    expect(calls).toHaveLength(1);
  });

  it.each([undefined, 0, -1, 1.5, 17, Infinity, NaN, "2"])("rejects invalid maxAgents %s before planning", async (maxAgents) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture();
    const error = await buildAgentTeam("task", { ...options, maxAgents } as typeof options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "max_agents" });
    expect(calls).toHaveLength(0);
  });

  it("ignores Object.prototype.maxAgents", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { app, calls } = fixture();
    const before = Object.getOwnPropertyDescriptor(Object.prototype, "maxAgents");
    let error: unknown;
    try {
      Object.defineProperty(Object.prototype, "maxAgents", { configurable: true, value: 2 });
      error = await buildAgentTeam("task", { app, plannerAgentId: "planner" } as Parameters<typeof buildAgentTeam>[1]).catch((e: unknown) => e);
    } finally {
      if (before) Object.defineProperty(Object.prototype, "maxAgents", before);
      else Reflect.deleteProperty(Object.prototype, "maxAgents");
    }
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "max_agents" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["empty architectures", { architectures: [] }, "architecture"],
    ["invalid architectures", { architectures: ["bogus"] }, "architecture"],
    ["wrong architectures type", { architectures: "swarm" }, "architecture"],
    ["unknown allowed tool", { allowedTools: ["missing"] }, "tools"],
    ["wrong allowed tools type", { allowedTools: "lookup" }, "tools"],
    ["wrong execute type", { execute: "yes" }, "options"],
    ["unknown planner", { plannerAgentId: "missing" }, "planner"],
    ["missing planner", { plannerAgentId: undefined }, "options"],
    ["missing app", { app: undefined }, "options"]
  ])("rejects %s before any model call", async (_name, overrides, rule) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture();
    const error = await buildAgentTeam("task", { ...options, ...(overrides as object) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule });
    expect(calls).toHaveLength(0);
  });

  it("wraps planner provider failures without leaking raw error text", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture(new Error("private provider diagnostic"));
    const error = await buildAgentTeam("task", options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "planner" });
    expect(String(error)).not.toContain("private provider diagnostic");
    expect(calls.every((r) => r.agent.id === "planner")).toBe(true);
  });

  it("accepts the maxAgents boundary and valid punctuation in generated ids", async () => {
    const { buildAgentTeam } = await load();
    const reply = { architecture: "parallel", agents: Array.from({ length: 16 }, (_, i) => member(`A_.:-${i}`)) };
    const { options } = fixture(reply);
    const built = await buildAgentTeam("task", { ...options, maxAgents: 16 });
    const result = await built.team.run("run");
    expect(result).toMatchObject({ status: "succeeded" });
  });

  it("ignores inherited execute and allowedTools options", async () => {
    const { buildAgentTeam } = await load();
    const { options, calls } = fixture();
    const saved = ["execute", "allowedTools"].map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let built: Awaited<ReturnType<typeof buildAgentTeam>>;
    try {
      Object.defineProperty(Object.prototype, "execute", { configurable: true, writable: true, value: true });
      Object.defineProperty(Object.prototype, "allowedTools", { configurable: true, writable: true, value: ["lookup"] });
      built = await buildAgentTeam("task", options);
      expect(built.result).toBeUndefined();
      expect(calls.map((r) => r.agent.id)).toEqual(["planner"]);
    } finally {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
    await built.team.run("run");
    expect(calls.slice(1).map((request) => request.agent.tools)).toEqual([[], []]);
  });

  it("revalidates structured results and ignores Object.prototype.instructions", async () => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture();
    vi.spyOn(options.app, "runJson").mockResolvedValue({ value: {
      architecture: "sequential", agents: [{ id: "A", description: "Role" }]
    } } as never);
    const before = Object.getOwnPropertyDescriptor(Object.prototype, "instructions");
    let error: unknown;
    try {
      Object.defineProperty(Object.prototype, "instructions", { configurable: true, writable: true, value: "Injected instructions" });
      error = await buildAgentTeam("task", { ...options, execute: true }).catch((e: unknown) => e);
    } finally {
      if (before) Object.defineProperty(Object.prototype, "instructions", before);
      else Reflect.deleteProperty(Object.prototype, "instructions");
    }
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "instructions" });
    expect(calls).toHaveLength(0);
  });

  it("preserves explicit run identity context on workflow members", async () => {
    const { buildAgentTeam } = await load();
    const { options, calls } = fixture();
    const { team } = await buildAgentTeam("task", options);
    const result = await team.run({ input: "run", sessionId: "s", orgId: "o", workspaceId: "w", userId: "u", metadata: { marker: "kept" } });
    expect(result).toMatchObject({ status: "succeeded" });
    expect(calls.slice(1).every((request) => JSON.stringify(request).includes("kept"))).toBe(true);
  });

  it("accepts a one-agent sequential roster and maximum instruction/id lengths", async () => {
    const { buildAgentTeam } = await load();
    const id = "a".repeat(64);
    const { options } = fixture({ architecture: "sequential", agents: [{ ...member(id), instructions: "x".repeat(16_000) }] });
    const { result } = await buildAgentTeam("task", { ...options, maxAgents: 1, execute: true });
    expect(result).toMatchObject({ status: "succeeded", output: `${id} answered` });
  });

  it.each(["", " ", "x".repeat(64_001)])("rejects blank or overlong task before planning", async (task) => {
    const { buildAgentTeam, AgentTeamBuilderError } = await load();
    const { options, calls } = fixture();
    const error = await buildAgentTeam(task, options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentTeamBuilderError);
    expect(error).toMatchObject({ rule: "input" });
    expect(calls).toHaveLength(0);
  });

  it("freezes the validated plan so callers cannot change the execution roster", async () => {
    const { buildAgentTeam } = await load();
    const { options, calls } = fixture();
    const built = await buildAgentTeam("task", options);
    expect(Object.isFrozen(built.plan)).toBe(true);
    expect(Object.isFrozen(built.plan.agents)).toBe(true);
    expect(Object.isFrozen(built.plan.agents[0])).toBe(true);
    await built.team.run("run");
    expect(calls.map((r) => r.agent.name)).toEqual(["Planner", "A", "B"]);
  });
});
