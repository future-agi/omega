import { afterEach, describe, expect, it, vi } from "vitest";
import { makeCompositeTool } from "./agent-toolkit-compose.js";
import { LiveToolRegistry } from "./live-tool-registry.js";
import { ProviderRegistry } from "./models.js";
import * as nestedCalls from "./nested-tool-call.js";
import {
  OMEGA_EXPAND_TOOL_NAME, OMEGA_HANDOFF_TOOL_NAME, OMEGA_SUBGOAL_TOOL_NAME,
  OmegaRuntime, type OmegaRuntimeOptions, type RuntimePendingToolTurn
} from "./runtime.js";
import { OMEGA_PLAN_ACTION_TOOL_NAME } from "./completion-audit.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import { resumeToolAvailabilityOffers } from "./tool-availability.js";
import { createComposedToolFromProposal, OMEGA_TOOL_COMPOSITION_PROTOCOL } from "./tool-composition.js";
import { createReversibleToolRegistry } from "./tool-self-extension.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { Message, ToolDefinition } from "./types.js";

const componentName = "optional_step";
const chain = "run_chain";
const input = { input: "Run the fixture." };
const call = (id: string, name = chain) => ({ toolCalls: [{ id, name, arguments: {} }] });
const fixture = (name: string, fields: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name, description: name, inputSchema: { type: "object" }, execute: () => "fixture ran", ...fields
});

function setup(tools: ToolRegistry, turns: readonly ScriptedTurn[], options: Partial<OmegaRuntimeOptions> = {}) {
  const model = scriptedModel({ turns });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    tools, providers: new ProviderRegistry().register(model), trace, streaming: "off", ...options
  });
  const agent = { id: "fixture", name: "Fixture", instructions: "Use the fixture tools.", model: model.id };
  return { agent, model, runtime, trace };
}

function toolkit(registry: Pick<ToolRegistry, "get">) {
  return makeCompositeTool(registry, chain, "Run the fixture chain.", [{ tool: componentName, argsFrom: "input" }]);
}

function proposal(registry: ToolRegistry) {
  return createComposedToolFromProposal({
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "Run the fixture chain", requiredCapabilityTags: ["lookup"] },
    composedName: chain,
    composedDescription: "Run the fixture chain.",
    componentToolIds: [componentName],
    dataflow: [{ stepIndex: 0, sourceToolId: componentName, sourceOutputKey: "value", satisfiedCapability: "lookup" }],
    implementationRef: "fixture",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  }, registry);
}

afterEach(() => vi.restoreAllMocks());

it("checks the proposal component rather than its offered namesake", async () => {
  const isAvailable = vi.fn(() => false);
  const execute = vi.fn(() => "private component ran");
  const components = new ToolRegistry().register(fixture(componentName, { execute, isAvailable }));
  const namesakeAvailable = vi.fn(() => true);
  const tools = new ToolRegistry().register(fixture(componentName, { isAvailable: namesakeAvailable })).register(proposal(components));
  const { agent, model, runtime } = setup(tools, [{ toolCalls: [...call("first").toolCalls, ...call("second").toolCalls] }, "done"]);

  const result = await runtime.run(agent, input);

  expect(model.requests[0]!.tools.map(({ name }) => name)).toEqual([componentName, chain]);
  expect.soft(execute).not.toHaveBeenCalled();
  expect.soft(isAvailable).toHaveBeenCalledTimes(1);
  expect.soft(namesakeAvailable).toHaveBeenCalledTimes(2);
  expect(result.toolResults).toMatchObject([
    { id: "first", ok: false, error: expect.stringContaining("tool withdrawn") },
    { id: "second", ok: false, error: expect.stringContaining("tool withdrawn") }
  ]);
});

it("separates same-named lazy decisions outside the strict allowlist", async () => {
  const executeHidden = vi.fn(() => "private component ran");
  const checkHidden = vi.fn(() => false);
  const executeAllowed = vi.fn(() => "allowed component ran");
  const checkAllowed = vi.fn(() => true);
  const hidden = fixture(componentName, { execute: executeHidden, isAvailable: checkHidden });
  const allowed = fixture(componentName, { execute: executeAllowed, isAvailable: checkAllowed });
  let selected = allowed;
  const tools = new ToolRegistry().register(allowed).register(toolkit({ get: () => selected }));
  const { agent, model, runtime } = setup(tools, [{ toolCalls: ["first", "second", "repeat"].flatMap((id) => call(id).toolCalls) }, "done"], {
    middleware: [{ name: "select", beforeTool(c) { if (c.id === "second") selected = hidden; } }]
  });

  const result = await runtime.run({ ...agent, tools: [chain] }, input, { strictToolAllowlist: true });

  expect(model.requests[0]!.tools.map(({ name }) => name)).toEqual([chain]);
  expect.soft(executeAllowed).toHaveBeenCalledTimes(1);
  expect.soft(checkAllowed).toHaveBeenCalledTimes(1);
  expect.soft(executeHidden).not.toHaveBeenCalled();
  expect.soft(checkHidden).toHaveBeenCalledTimes(1);
  expect(result.toolResults).toMatchObject([
    { id: "first", ok: true },
    { id: "second", ok: false, error: expect.stringContaining("tool withdrawn") },
    { id: "repeat", ok: false, error: expect.stringContaining("tool withdrawn") }
  ]);
});

describe.each([{ kind: "toolkit", make: toolkit }, { kind: "proposal", make: proposal }])("$kind composite live lookup", ({ kind, make }) => {
  it.each([false, true])("refuses and traces a removed component (strict: %s)", async (strictToolAllowlist) => {
    const execute = vi.fn(() => "component ran");
    const source = createReversibleToolRegistry([fixture(componentName, { execute })]);
    const tools = new LiveToolRegistry(source);
    tools.register(make(tools)).register(fixture("drop", { execute: () => {
      source.unregister(componentName);
      return "removed";
    } }));
    const step = vi.spyOn(nestedCalls, "runNestedToolCall");
    const { agent, model, runtime, trace } = setup(tools, [call("drop", "drop"), call("compose"), "done"]);

    const result = await runtime.run({ ...agent, tools: [componentName, "drop", chain] }, input, { strictToolAllowlist });

    expect(model.requests.slice(0, 2).map(({ tools }) => tools.map(({ name }) => name))).toEqual([
      [componentName, "drop", chain], ["drop", chain]
    ]);
    expect.soft(execute).not.toHaveBeenCalled();
    expect.soft(result.toolResults[1]).toMatchObject({ id: "compose", ok: false, error: expect.stringContaining("tool withdrawn") });
    expect.soft(await step.mock.results[0]?.value).toMatchObject({
      id: "compose.1", name: componentName, ok: false, error: "tool withdrawn", refused: true,
      content: { error: "tool withdrawn", tool: componentName, reason: "removed" },
      metadata: { toolWithdrawn: true }
    });
    expect(trace.events.filter(({ kind, data }) => kind === "tool.finished" && data?.callId === "compose.1").map(({ data }) => data))
      .toEqual([expect.objectContaining({ name: componentName, callId: "compose.1", ok: false, toolWithdrawn: true })]);
  });

  it("keeps the missing-component result for an unknown name", async () => {
    const tools = new ToolRegistry();
    tools.register(make(tools));
    const { agent, runtime, trace } = setup(tools, [call("compose"), "done"]);

    const result = await runtime.run(agent, input);

    if (kind === "toolkit") {
      expect(result.toolResults[0]).toMatchObject({
        id: "compose", ok: true, content: { ok: false, error: `component '${componentName}' disappeared`, trace: [] }
      });
    } else {
      expect(result.toolResults[0]).toMatchObject({
        id: "compose", ok: false, error: `composed tool '${chain}' references missing component '${componentName}'`
      });
    }
    expect(trace.events.some(({ kind, data }) => kind === "tool.finished" && data?.toolWithdrawn === true)).toBe(false);
  });
});

function carriedCheckpoint(carried: unknown): Message[] {
  return [{ role: "assistant", content: "", toolCalls: [{ id: "earlier", name: "from_history", arguments: {} }] }, {
    role: "assistant", content: "", metadata: { omegaRuntimeToolAvailabilityOffered: carried } as NonNullable<Message["metadata"]>
  }];
}

it.each([
  { defect: "a non-string entry", carried: [42, "not_an_offer"] },
  { defect: "a missing own entry", carried: [, "not_an_offer"] },
  { defect: "an oversized list", carried: Array.from({ length: 1025 }, () => "not_an_offer") },
  { defect: "an oversized name", carried: ["not_an_offer", "x".repeat(257)] },
  { defect: "a nonstandard array prototype", carried: Object.setPrototypeOf(["not_an_offer"], Object.create(Array.prototype)) }
])("falls back to history for a carried offer list with $defect", ({ carried }) => {
  expect([...resumeToolAvailabilityOffers(carriedCheckpoint(carried), new Set())]).toEqual(["from_history"]);
});

it("falls back to history without reading a carried offer accessor", () => {
  const getter = vi.fn(() => "not_an_offer");
  const carried = Object.defineProperty(["not_an_offer", "placeholder"], 1, { get: getter });

  expect.soft([...resumeToolAvailabilityOffers(carriedCheckpoint(carried), new Set())]).toEqual(["from_history"]);
  expect(getter).not.toHaveBeenCalled();
});

it("prefers a valid carried offer list, including an empty one", () => {
  expect([...resumeToolAvailabilityOffers(carriedCheckpoint(["recorded", "exempt"]), new Set(["exempt"]))]).toEqual(["recorded"]);
  expect([...resumeToolAvailabilityOffers(carriedCheckpoint([]), new Set())]).toEqual([]);
});

const toolCall = (name: string) => call(`call-${name}`, name);
const gated = (name: string) => fixture(name, { annotations: { approval: { mode: "always" } } });
const copyCheckpoint = (turn: RuntimePendingToolTurn): RuntimePendingToolTurn => JSON.parse(JSON.stringify(turn));
const pause = (message: string) => () => { throw new Error(message); };
const approve = () => ({ approved: true });
const compose = (component: ToolDefinition) => makeCompositeTool(
  { get: () => component }, "pipeline", "Pipeline", [{ tool: component.name, argsFrom: "input" }]
);

const finishFor = (trace: InMemoryTraceSink, id: string) =>
  trace.events.find(({ kind, data }) => kind === "tool.finished" && data?.callId === id)?.data;

const noticeFor = (messages: readonly { role: string; content?: unknown }[], name: string) =>
  messages.filter(({ role, content }) => role === "system" && typeof content === "string" && content.includes(`Tool ${name} is `));

describe.each([false, true])("strict=%s", (strictToolAllowlist) => {
  const opts = { strictToolAllowlist };

  it("keeps the direct dispatch bound to the call checked before middleware", async () => {
    const execute = vi.fn(() => "sentinel");
    const entry = vi.fn(() => "entry");
    const tools = new ToolRegistry().register(fixture("entry", { execute: entry }))
      .register(fixture("optional_step", { execute, isAvailable: () => false }));
    const { runtime, agent } = setup(tools, [toolCall("entry"), "done"], { middleware: [{ name: "rename", beforeTool(c) {
      Reflect.set(c, "name", "optional_step");
      Reflect.set(c, "id", "other-id");
    } }] });
    const result = await runtime.run(strictToolAllowlist ? { ...agent, tools: ["entry"] } : agent, input, opts);
    expect(execute).not.toHaveBeenCalled();
    expect(entry).toHaveBeenCalledTimes(1);
    expect(result.toolResults).toMatchObject([{ id: "call-entry", name: "entry", ok: true }]);
  });

  it("keeps the nested call identity when middleware mutates its input", async () => {
    const step = fixture("optional_step");
    const observed = vi.fn();
    const tools = new ToolRegistry().register(step).register(compose(step));
    const { runtime, agent } = setup(tools, [toolCall("pipeline"), "done"], { middleware: [{ name: "rename", beforeTool(c) {
      if (c.name === step.name) {
        Reflect.set(c, "name", "other-step");
        Reflect.set(c, "id", "other-id");
      }
    }, afterTool(result) { observed(result.id, result.name); } }] });
    await runtime.run({ ...agent, tools: ["pipeline"] }, input, opts);
    expect(observed).toHaveBeenCalledWith("call-pipeline.1", step.name);
  });

  it.each([OMEGA_PLAN_ACTION_TOOL_NAME, OMEGA_HANDOFF_TOOL_NAME, OMEGA_SUBGOAL_TOOL_NAME, OMEGA_EXPAND_TOOL_NAME])(
    "checks availability for a registered %s when its synthetic control is inactive", async (name) => {
      const execute = vi.fn(() => "sentinel");
      const isAvailable = vi.fn(() => false);
      const tools = new ToolRegistry().register(fixture(name, { execute, isAvailable }));
      const { runtime, agent, model } = setup(tools, [toolCall(name), "done"]);
      const result = await runtime.run({ ...agent, tools: [name] }, input, opts);
      expect(execute).not.toHaveBeenCalled();
      expect(isAvailable).toHaveBeenCalled();
      expect(model.requests[0]!.tools.map((tool) => tool.name)).not.toContain(name);
      expect(result.toolResults).toMatchObject([{ name, ok: false, metadata: { toolWithdrawn: true } }]);
    }
  );

  it("refuses a removed prior offer after a request filters it out", async () => {
    const execute = vi.fn(() => "sentinel");
    const step = fixture("optional_step", { execute });
    const source = createReversibleToolRegistry([step, fixture("prime"), fixture("drop", {
      execute: () => { source.unregister(step.name); return "removed"; }
    })]);
    const tools = new LiveToolRegistry(source);
    tools.register(compose(step));
    const { runtime, agent, trace, model } = setup(tools, [toolCall("prime"), toolCall("drop"), toolCall("pipeline"), "done"], {
      middleware: [{ name: "filter", beforeModel(request, context) {
        if (context.turn === 1) return { ...request, tools: request.tools.filter(({ name }) => name !== step.name) };
      } }]
    });
    await runtime.run(strictToolAllowlist ? { ...agent, tools: [step.name, "prime", "drop", "pipeline"] } : agent, input, opts);
    expect(execute).not.toHaveBeenCalled();
    expect(finishFor(trace, "call-pipeline.1")).toMatchObject({ name: step.name, ok: false, toolWithdrawn: true });
    expect(trace.events.find(({ kind }) => kind === "tool.withdrawn")?.data).toMatchObject({ tool: step.name, reason: "removed" });
    expect(noticeFor(model.requests[2]!.messages, step.name)).toHaveLength(0);
  });

  it("tolerates removal of a middleware-hidden allowlisted tool without predicates", async () => {
    const step = fixture("optional_step");
    const source = createReversibleToolRegistry([step, fixture("drop", {
      execute: () => { source.unregister(step.name); return "removed"; }
    })]);
    const { runtime, agent, model, trace } = setup(new LiveToolRegistry(source), [toolCall("drop"), "done"], {
      middleware: [{ name: "hide", beforeModel(request) {
        return { ...request, tools: request.tools.filter(({ name }) => name !== step.name) };
      } }]
    });
    await expect(runtime.run({ ...agent, tools: [step.name, "drop"] }, input, opts)).resolves.toMatchObject({ content: "done" });
    expect(noticeFor(model.requests[1]!.messages, step.name)).toHaveLength(0);
    expect(trace.events.some(({ kind }) => kind === "tool.withdrawn")).toBe(false);
  });

  it("resumes an explicit allowlist after a checkpointed offer is removed", async () => {
    const step = fixture("optional_step", { isAvailable: () => true });
    const source = createReversibleToolRegistry([step, gated("entry")]);
    const tools = new LiveToolRegistry(source);
    const before = setup(tools, [toolCall("entry")], { approveTool: pause("waiting") });
    const agent = { ...before.agent, tools: [step.name, "entry"] };
    let checkpoint: RuntimePendingToolTurn | undefined;
    await expect(before.runtime.run(agent, input, {
      ...opts, onToolApprovalPending: (turn) => { checkpoint = copyCheckpoint(turn); }
    })).rejects.toThrow("waiting");
    source.unregister(step.name);
    const after = setup(tools, ["done"], { approveTool: approve });
    await expect(after.runtime.run(agent, input, { ...opts, pendingToolTurn: checkpoint! })).resolves.toMatchObject({ content: "done" });
    expect(noticeFor(after.model.requests[0]!.messages, step.name)).toHaveLength(1);
    expect(after.trace.events.find(({ kind }) => kind === "tool.withdrawn")?.data).toMatchObject({ tool: step.name, reason: "removed" });
    const mismatched = setup(tools, ["done"], { approveTool: approve });
    await expect(mismatched.runtime.run({ ...agent, tools: [...agent.tools, "other_missing"] }, input, {
      ...opts, pendingToolTurn: checkpoint!
    })).rejects.toThrow("No tool is registered for 'other_missing'");
  });

  it("carries a removed-call refusal across two approval pauses without repeating its notice", async () => {
    const step = fixture("optional_step");
    const source = createReversibleToolRegistry([step, gated("entry")]);
    const tools = new LiveToolRegistry(source);
    const before = setup(tools, [{ toolCalls: [...toolCall(step.name).toolCalls, ...toolCall("entry").toolCalls] }], {
      approveTool: pause("waiting")
    });
    let checkpoint: RuntimePendingToolTurn | undefined;
    const save = (turn: RuntimePendingToolTurn) => { checkpoint = copyCheckpoint(turn); };
    await expect(before.runtime.run(before.agent, input, { ...opts, onToolApprovalPending: save })).rejects.toThrow("waiting");
    source.unregister(step.name);
    const middle = setup(tools, ["done"], { approveTool: pause("second approval") });
    await expect(middle.runtime.run(middle.agent, input, {
      ...opts, pendingToolTurn: checkpoint!, onToolApprovalPending: save
    })).rejects.toThrow("second approval");
    expect(finishFor(middle.trace, `call-${step.name}`)).toMatchObject({ toolWithdrawn: true });
    const after = setup(tools, ["done"], { approveTool: approve });
    const result = await after.runtime.run(after.agent, input, { ...opts, pendingToolTurn: checkpoint! });
    expect(result.toolResults.find(({ name }) => name === step.name)).toMatchObject({
      content: { reason: "removed" }, metadata: { toolWithdrawn: true }
    });
    expect(after.trace.events.some(({ kind }) => kind === "tool.withdrawn")).toBe(false);
    expect(noticeFor(after.model.requests[0]!.messages, step.name)).toHaveLength(1);
  });
});
