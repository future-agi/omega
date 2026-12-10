import { afterEach, describe, expect, it, vi } from "vitest";
import { compositeRecord } from "./agent-toolkit-compose.js";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { InMemoryForgedToolStore } from "./forged-tool-persistence.js";
import { tool } from "./framework.js";
import { LiveToolRegistry } from "./live-tool-registry.js";
import { importMcpTools, type McpClient } from "./mcp.js";
import { withMiddlewareTools, type ToolContributingMiddleware } from "./middleware-tools.js";
import { ProviderRegistry } from "./models.js";
import * as nestedCalls from "./nested-tool-call.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime, type OmegaRuntimeOptions, type RuntimePendingToolTurn, type ToolApprovalHandler } from "./runtime.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import { createComposedToolFromProposal, OMEGA_TOOL_COMPOSITION_PROTOCOL } from "./tool-composition.js";
import { createReversibleToolRegistry } from "./tool-self-extension.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelRequest, ToolDefinition } from "./types.js";

const chain = "run_chain";
const call = (id: string, name: string) => ({ toolCalls: [{ id, name, arguments: {} }] });
const input = { input: "Run the fixture." };
const offered = ({ tools }: ModelRequest) => tools.map(({ name }) => name);
const fixture = (name: string, fields: Partial<ToolDefinition> = {}) => tool({
  name, description: `Fixture ${name}`, inputSchema: { type: "object" }, execute: () => `${name} ran`, ...fields
});

function withComposite(...components: ToolDefinition[]) {
  const tools = new ToolRegistry();
  for (const component of components) tools.register(component);
  tools.register(createComposedToolFromProposal({
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "Run the fixture chain", requiredCapabilityTags: ["lookup"] },
    composedName: chain,
    composedDescription: "Run the fixture chain.",
    componentToolIds: components.map(({ name }) => name),
    dataflow: components.map(({ name }, stepIndex) => ({
      stepIndex, sourceToolId: name, sourceOutputKey: "value", satisfiedCapability: "lookup",
      ...(components[stepIndex + 1] ? { targetToolId: components[stepIndex + 1]!.name, targetInputKey: "value" } : {})
    })),
    implementationRef: "fixture",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  }, tools));
  return tools;
}

function setup(
  turns: readonly ScriptedTurn[], tools: ToolRegistry, approveTool?: ToolApprovalHandler,
  middleware: NonNullable<OmegaRuntimeOptions["middleware"]> = []
) {
  const model = scriptedModel({ turns });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools, trace, streaming: "off", middleware,
    ...(approveTool ? { approveTool } : {})
  });
  const agent = { id: "fixture", name: "Fixture", instructions: "Use the fixture tools.", model: model.id };
  return { agent, model, runtime, trace };
}

function expectNestedRefusal(name: string, outcome: unknown, trace: InMemoryTraceSink, reason = "unavailable") {
  expect.soft(outcome, "the result returned to the composite step").toMatchObject({
    ok: false,
    error: "tool withdrawn",
    content: { error: "tool withdrawn", tool: name, reason },
    metadata: { toolWithdrawn: true }
  });
  expect.soft(trace.events.filter(({ kind, data }) => kind === "tool.finished" && data?.callId === "compose.1")
    .map(({ data }) => data), "the nested refusal trace").toEqual([
    expect.objectContaining({ name, callId: "compose.1", ok: false, toolWithdrawn: true })
  ]);
}

describe("tool withdrawal for composite steps", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses a composite step after its MCP client reports a dead child", async () => {
    const listTools = vi.fn<McpClient["listTools"]>(async () => [{ name: "remote_lookup", annotations: { readOnlyHint: true } }]);
    const callTool = vi.fn<McpClient["callTool"]>(async () => ({ content: [{ type: "text", text: "fixture ran" }] }));
    callTool.mockRejectedValueOnce(new Error("MCP stdio server exited with code null signal SIGTERM."));
    const [component] = await importMcpTools({ listTools, callTool }, { trustedServer: true });
    const execute = vi.spyOn(component!, "execute");
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, model, runtime, trace } = setup([
      call("disconnect", component!.name), call("compose", chain), "done"
    ], withComposite(component!));

    const out = await runtime.run(agent, input);

    expect(model.requests.slice(0, 2).map(offered)).toEqual([[component!.name, chain], [chain]]);
    expect(out.toolResults[0]).toMatchObject({ id: "disconnect", ok: false });
    expect(step).toHaveBeenCalledTimes(1);
    expect.soft(execute, "the MCP component body must not run as a step").toHaveBeenCalledTimes(1);
    expect.soft(callTool, "the dead client must receive only the initial call").toHaveBeenCalledTimes(1);
    expectNestedRefusal(component!.name, await step.mock.results[0]!.value, trace);
    expect.soft(out.toolResults[1]).toMatchObject({ id: "compose", name: chain, ok: false });
  });

  it("refuses a removed component held by a composite before building the verification registry", async () => {
    const execute = vi.fn(() => "component ran");
    const component = fixture("captured_component", { execute });
    const schema = vi.fn(() => ({ type: "object" }));
    Object.defineProperty(component, "inputSchema", { get: schema });
    const held = withComposite(component);
    const source = createReversibleToolRegistry(held.list());
    source.register(fixture("drop", { execute: () => {
      source.unregister(component.name);
      schema.mockClear();
      schema.mockImplementation(() => { throw new Error("Removed fixture schema was read."); });
      return "removed";
    } }));
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, model, runtime, trace } = setup([
      call("drop-call", "drop"), call("compose", chain), "done"
    ], new LiveToolRegistry(source));

    const out = await runtime.run(agent, input, { verifyBeforeFinish: { maxContinuations: 1 } });

    expect(model.requests.map(offered)).toEqual([[component.name, chain, "drop"], [chain, "drop"], [chain, "drop"]]);
    expect.soft(schema).not.toHaveBeenCalled();
    expect.soft(execute).not.toHaveBeenCalled();
    expect.soft(out.toolResults[1]).toMatchObject({
      id: "compose", ok: false, error: `composed tool '${chain}' stopped at step 0 (${component.name}): tool withdrawn. No step ran.`
    });
    expectNestedRefusal(component.name, await step.mock.results[0]!.value, trace, "removed");
  });

  it.each([
    { mode: "non-strict", strict: false, initial: true, history: "an earlier offer" },
    { mode: "strict", strict: true, initial: true, history: "an earlier offer" },
    { mode: "non-strict", strict: false, initial: false, history: "no prior offer" },
    { mode: "strict", strict: true, initial: false, history: "no prior offer" }
  ])("refuses a false predicate in $mode mode with $history", async ({ strict, initial }) => {
    const execute = vi.fn(() => "component ran");
    const component = fixture("component", { isAvailable: ({ turn }) => initial && turn === 0, execute });
    const tools = withComposite(component).register(fixture("prime"));
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, model, runtime, trace } = setup([
      ...(initial ? [call("prime-turn", "prime")] : []), call("compose", chain), "done"
    ], tools);

    const out = await runtime.run(strict ? { ...agent, tools: [component.name, chain, "prime"] } : agent,
      input, { strictToolAllowlist: strict });

    expect(model.requests.slice(0, -1).map(offered)).toEqual(initial
      ? [[component.name, chain, "prime"], [chain, "prime"]] : [[chain, "prime"]]);
    expect(step).toHaveBeenCalledTimes(1);
    expect.soft(execute.mock.calls.length, "the unavailable component body must not run").toBe(0);
    expectNestedRefusal(component.name, await step.mock.results[0]!.value, trace);
    expect.soft(out.toolResults.find(({ id }) => id === "compose")).toMatchObject({ id: "compose", name: chain, ok: false });
  });

  it.each(["false", "rejection"] as const)("checks a restored toolkit step outside the strict allowlist once per turn (%s)", async (decision) => {
    const execute = vi.fn<ToolDefinition["execute"]>(() => "component ran");
    const isAvailable = vi.fn<NonNullable<ToolDefinition["isAvailable"]>>(async ({ turn }) => {
      if (turn > 0) return true;
      if (decision === "rejection") throw new Error("Fixture availability check failed.");
      return false;
    });
    const component = fixture("toolkit_component", { execute, isAvailable });
    const record = compositeRecord(chain, "Run the restored chain.", [{ tool: component.name, argsFrom: "input" }]);
    const kit = createFullAccessAgentToolkit({ extraTools: [component], forgedToolStore: new InMemoryForgedToolStore([record]) });
    const tools = new ToolRegistry().register(component).register(kit.registry.get(chain)!);
    const { agent, model, runtime, trace } = setup([
      { toolCalls: [...call("compose", chain).toolCalls, ...call("repeat", chain).toolCalls] },
      call("recover", chain), "done"
    ], tools);

    const out = await runtime.run({ ...agent, tools: [chain] }, input, { strictToolAllowlist: true });

    expect(model.requests.map(offered)).toEqual([[chain], [chain], [chain]]);
    const runId = trace.events.find(({ kind }) => kind === "run.started")!.runId;
    expect.soft(isAvailable.mock.calls.map(([context]) => context)).toEqual([0, 1].map((turn) => ({ runId, agentId: agent.id, turn })));
    expect.soft(isAvailable.mock.calls.every(([context]) => Object.isFrozen(context))).toBe(true);
    expect.soft(execute.mock.calls.map(([args]) => args.callId)).toEqual(["recover.1"]);
    expect.soft(out.toolResults).toMatchObject([
      { id: "compose", ok: false, error: `${chain} stopped at step 1, '${component.name}': tool withdrawn. No step ran.` },
      { id: "repeat", ok: false, error: `${chain} stopped at step 1, '${component.name}': tool withdrawn. No step ran.` },
      { id: "recover", ok: true }
    ]);
    expect.soft(trace.events.filter(({ kind }) => kind === "hook.failed").map(({ data }) => data)).toEqual(decision === "false" ? [] : [
      { hook: "isAvailable", agentId: agent.id, tool: component.name, turn: 0, errorName: "Error", errorMessage: "Fixture availability check failed." }
    ]);
    expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn")).toEqual([]);
  });

  it("preserves the middleware contribution predicate for direct calls and composite steps", async () => {
    const execute = vi.fn(() => "component ran");
    const isAvailable = vi.fn(function (this: ToolDefinition) { return this !== component; });
    const component = fixture("middleware_component", { execute, isAvailable });
    const beforeTool = vi.fn(() => undefined);
    const middleware: ToolContributingMiddleware = { name: "fixture", tools: [component], beforeTool };
    const built = withMiddlewareTools({ middleware: [middleware], agent: { id: "fixture", name: "Fixture", instructions: "Use tools.", model: "scripted" } });
    const copy = built.tools.get(component.name)!;
    expect(copy).not.toBe(component);
    const approveTool = vi.fn<ToolApprovalHandler>(() => ({ approved: true }));
    const { agent, model, runtime, trace } = setup([
      call("direct", component.name), call("compose", chain), "done"
    ], withComposite(copy), approveTool, built.middleware);
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");

    const out = await runtime.run(agent, input);

    expect.soft(model.requests.map(offered)).toEqual([[chain], [chain], [chain]]);
    expect.soft(isAvailable.mock.contexts).toEqual([component, component, component]);
    expect.soft(execute).not.toHaveBeenCalled();
    expect.soft(beforeTool).toHaveBeenCalledTimes(1);
    expect.soft(approveTool).toHaveBeenCalledTimes(1);
    expect.soft(out.toolResults).toMatchObject([
      { id: "direct", name: component.name, ok: false, error: "tool withdrawn", metadata: { toolWithdrawn: true } },
      { id: "compose", ok: false, error: `composed tool '${chain}' stopped at step 0 (${component.name}): tool withdrawn. No step ran.` }
    ]);
    expectNestedRefusal(component.name, await step.mock.results[0]!.value, trace);
  });

  it.each(["forge_tool", "improve_tool"])("checks the predicate of a caller-supplied %s", async (name) => {
    const execute = vi.fn(() => "component ran");
    const component = fixture(name, { execute, isAvailable: () => false });
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, model, runtime, trace } = setup([
      call("direct", name), call("compose", chain), "done"
    ], withComposite(component));

    const out = await runtime.run(agent, input);

    expect.soft(model.requests.map(offered)).toEqual([[chain], [chain], [chain]]);
    expect.soft(execute).not.toHaveBeenCalled();
    expect.soft(out.toolResults).toMatchObject([
      { id: "direct", name, ok: false, error: "tool withdrawn", metadata: { toolWithdrawn: true } },
      { id: "compose", ok: false, error: `composed tool '${chain}' stopped at step 0 (${name}): tool withdrawn. No step ran.` }
    ]);
    expectNestedRefusal(name, await step.mock.results[0]!.value, trace);
  });

  it("checks a registered step that shares a name with a synthetic control", async () => {
    const execute = vi.fn(() => "component ran");
    const name = OMEGA_HANDOFF_TOOL_NAME;
    const component = fixture(name, { execute, isAvailable: () => false });
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, runtime, trace } = setup([call("compose", chain), "done"], withComposite(component));

    const out = await runtime.run(agent, input);

    expect.soft(execute).not.toHaveBeenCalled();
    expect.soft(out.toolResults).toMatchObject([
      { id: "compose", ok: false, error: `composed tool '${chain}' stopped at step 0 (${name}): tool withdrawn. No step ran.` }
    ]);
    expectNestedRefusal(name, await step.mock.results[0]!.value, trace);
  });

  it("pins step results and trace kinds with a stable registry and no predicates", async () => {
    const tools = withComposite(
      fixture("produce", { execute: () => ({ value: 7 }) }),
      fixture("consume", { execute: ({ value }) => ({ total: Number(value) * 2 }) })
    );
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, runtime, trace } = setup([call("compose", chain), "done"], tools);

    const out = await runtime.run(agent, input);

    expect(await Promise.all(step.mock.results.map(({ value }) => value))).toMatchInlineSnapshot(`
      [
        {
          "content": {
            "value": 7,
          },
          "ok": true,
        },
        {
          "content": {
            "total": 14,
          },
          "ok": true,
        },
      ]
    `);
    expect(out.toolResults).toMatchObject([{ id: "compose", name: chain, content: { total: 14 }, ok: true }]);
    expect(trace.events.map(({ kind }) => kind)).toMatchInlineSnapshot(`
      [
        "run.started",
        "agent.contract.evaluated",
        "run.checkpointed",
        "model.requested",
        "model.responded",
        "tool.started",
        "tool.finished",
        "model.requested",
        "model.responded",
        "run.finished",
      ]
    `);
  });
});

it("reports withdrawal of a tool offered before an approval pause on resume", async () => {
  let available = true;
  const approved = vi.fn(() => "approved call ran");
  const tools = new ToolRegistry()
    .register(fixture("optional_lookup", { isAvailable: () => available }))
    .register(fixture("gated", { annotations: { approval: { mode: "always" } }, execute: approved }));
  const pause = new Error("Fixture approval pending.");
  const before = setup([call("gated-call", "gated")], tools, () => { throw pause; });
  let checkpoint: RuntimePendingToolTurn | undefined;
  await expect(before.runtime.run(before.agent, input, {
    onToolApprovalPending(turn) { checkpoint = JSON.parse(JSON.stringify(turn)); }
  })).rejects.toThrow(pause);
  expect(checkpoint).toBeDefined();
  expect(before.model.requests.map(offered)).toEqual([["optional_lookup", "gated"]]);
  expect(approved).not.toHaveBeenCalled();

  available = false;
  const after = setup(["done"], tools, () => ({ approved: true }));
  const out = await after.runtime.run(after.agent, input, { pendingToolTurn: checkpoint! });

  expect(out.content).toBe("done");
  expect(approved).toHaveBeenCalledTimes(1);
  expect(after.model.requests.map(offered)).toEqual([["gated"]]);
  expect.soft(after.model.requests[0]!.messages, "the first request after resume").toContainEqual({
    role: "system",
    content: "Tool optional_lookup is no longer available (unavailable); it has been removed from your tools. Do not call it."
  });
  expect.soft(after.trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data)).toEqual([
    { turn: checkpoint!.index, name: "optional_lookup", tool: "optional_lookup", reason: "unavailable" }
  ]);
});

it("recovers prior offers from a legacy approval checkpoint and stays quiet when offers persist", async () => {
  let available = true;
  const tools = new ToolRegistry()
    .register(fixture("optional_lookup", { isAvailable: () => available }))
    .register(fixture("gated", { annotations: { approval: { mode: "always" } } }));
  const pause = new Error("Fixture approval pending.");
  const before = setup([call("lookup-call", "optional_lookup"), call("gated-call", "gated")], tools, () => { throw pause; });
  let checkpoint: RuntimePendingToolTurn | undefined;
  await expect(before.runtime.run(before.agent, input, {
    onToolApprovalPending(turn) { checkpoint = JSON.parse(JSON.stringify(turn)); }
  })).rejects.toThrow(pause);
  expect(checkpoint?.index).toBe(1);
  delete checkpoint!.messages.at(-1)!.metadata?.omegaRuntimeToolAvailabilityOffered;

  const live = setup(["done"], tools, () => ({ approved: true }));
  expect((await live.runtime.run(live.agent, input, { pendingToolTurn: checkpoint! })).content).toBe("done");
  expect(live.model.requests.map(offered)).toEqual([["optional_lookup", "gated"]]);
  expect(live.model.requests[0]!.messages.filter(({ role }) => role === "system")).toEqual(
    before.model.requests[1]!.messages.filter(({ role }) => role === "system")
  );
  expect(live.trace.events.some(({ kind }) => kind === "tool.withdrawn")).toBe(false);

  available = false;
  const after = setup(["done"], tools, () => ({ approved: true }));
  expect((await after.runtime.run(after.agent, input, { pendingToolTurn: checkpoint! })).content).toBe("done");
  expect(after.model.requests.map(offered)).toEqual([["gated"]]);
  expect.soft(after.model.requests[0]!.messages).toContainEqual({
    role: "system",
    content: expect.stringMatching(/^Tool optional_lookup .*\(unavailable\);/)
  });
  expect.soft(after.trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data)).toEqual([
    { turn: 1, name: "optional_lookup", tool: "optional_lookup", reason: "unavailable" }
  ]);
});
