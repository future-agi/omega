/**
 * An agent tool's child refuses its parent's subagent model against its own providers. That refusal fails the parent
 * run with the typed model error and its code; every other child failure stays the masked "Agent tool failed.".
 * In-process fake providers, no network.
 */
import { describe, expect, it } from "vitest";
import {
  agent,
  createAgentTool,
  createOmega,
  OmegaModelSelectionError,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaApp,
  type RunOutput,
  type ToolDefinition
} from "./index.js";
import { coreRefusalKind } from "./refusal-provenance.js";
import { validateModelSelection } from "./model-selection.js";
import { OmegaSubagentModelError } from "./subagent-model.js";

const PARENT = "subagent-lens-parent", FAST = "subagent-lens-fast", DEEP = "subagent-lens-deep";

/** The parent agent asks its child tool once, then finishes; any other agent gets `from:<id>` (or the given error). */
class LensProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  calls = 0;

  constructor(readonly id: string, private readonly childError?: Error) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (request.agent.id === "parent") {
      if (request.messages.some((message) => message.role === "tool")) return { content: "Parent finished." };
      return { content: "", toolCalls: [{ id: "child-call", name: "ask_child", arguments: { question: "mapped" } }] };
    }
    if (this.childError !== undefined) throw this.childError;
    return { content: `from:${this.id}` };
  }
}

const inputSchema: JsonObject = {
  type: "object", properties: { question: { type: "string" } }, required: ["question"], additionalProperties: false
};

/** The parent's registry has every model; the child's own providers are only `childProviders`. */
function fixture(via: "agent" | "app", childProviders: (all: { parent: LensProvider; fast: LensProvider; deep: LensProvider }) => ModelProvider[]) {
  const parent = new LensProvider(PARENT), fast = new LensProvider(FAST), deep = new LensProvider(DEEP);
  const own = childProviders({ parent, fast, deep });
  const childSpec = agent({ id: "child", name: "Child", model: FAST, instructions: "Answer.", tools: [], memory: false });
  const common = {
    name: "ask_child", description: "Ask the child.", inputSchema,
    mapInput: (input: JsonObject) => String(input.question),
    selectOutput: (output: RunOutput) => String(output.content)
  };
  const tool = (via === "agent"
    ? createAgentTool({ ...common, agent: childSpec, options: { providers: own, autoTracing: false } })
    : createAgentTool({ ...common, app: createOmega({ providers: own, agents: [childSpec], autoTracing: false }), agentId: "child" })
  ) as ToolDefinition;
  const spec: AgentSpec = {
    id: "parent", name: "Parent", instructions: "Delegate.", model: PARENT, tools: [tool.name], sandbox: { mode: "none" }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(parent).register(fast).register(deep),
    tools: new ToolRegistry().register(tool)
  });
  return { parent, fast, deep, spec, runtime };
}

describe("an agent tool's child refuses the parent's subagent model", () => {
  it.each(["agent", "app"] as const)("fails the parent run with model_unknown when the %s child's providers lack the model", async (via) => {
    const f = fixture(via, ({ parent, fast }) => [parent, fast]);
    const error = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP })
      .then(() => undefined, (caught: unknown) => caught);

    const target = via === "app" ? "the app passed to createAgentTool({ app, agentId }) does not register"
      : "createAgentTool options.providers do not register";
    const hint = `The agent tool's child run has no provider for this subagent model: ${target} "${DEEP}"; registering it only on the parent app is not enough.`;
    expect(error).toBeInstanceOf(OmegaModelSelectionError);
    expect(error).toMatchObject({
      name: "OmegaModelSelectionError", code: "model_unknown", model: DEEP, hint,
      message: `Unknown model "${DEEP}". ${hint}`
    });
    expect((error as OmegaModelSelectionError).reason).toBeUndefined();
    // The parent stops at the refusal: no second parent turn reads a generic tool failure, and the child sends nothing.
    expect([f.parent.calls, f.fast.calls, f.deep.calls]).toEqual([1, 0, 0]);
    // The child's own configured model ids are private to it.
    expect((error as Error).message).not.toContain(FAST);
    expect((error as Error).message).not.toContain(PARENT);
  });

  /** A registered-app child whose `run` refuses the model with a core selection error built from its own model list. */
  function appChildFixture(configured: Parameters<typeof validateModelSelection>[1]) {
    const parent = new LensProvider(PARENT);
    const runs: string[] = [];
    const app = {
      run: async (_agentId: string, _input: unknown, options: { readonly model?: string }) => {
        runs.push(String(options.model));
        validateModelSelection(String(options.model), configured);
        throw new Error("unexpected child run");
      }
    } as unknown as OmegaApp;
    const tool = createAgentTool({
      name: "ask_child", description: "Ask the child.", inputSchema, app, agentId: "child",
      mapInput: (input: JsonObject) => String(input.question), selectOutput: (output: RunOutput) => String(output.content)
    }) as ToolDefinition;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(parent).register(new LensProvider(DEEP)), tools: new ToolRegistry().register(tool)
    });
    const spec: AgentSpec = { id: "parent", name: "Parent", instructions: "Delegate.", model: PARENT, tools: [tool.name], sandbox: { mode: "none" } };
    return { parent, runs, runtime, spec };
  }

  it("builds the parent's model_unknown itself: the child's hint and reason do not reach it", async () => {
    const f = appChildFixture([{ id: "child-private-model", provider: "child", displayName: "child-private-model", available: true }]);
    const error = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelId: DEEP }).then(() => undefined, (caught: unknown) => caught);
    expect(f.runs).toEqual([DEEP]);
    expect(error).toBeInstanceOf(OmegaModelSelectionError);
    expect(error).toMatchObject({
      code: "model_unknown", model: DEEP,
      message: `Unknown model "${DEEP}". The agent tool's child run has no provider for this subagent model: the app passed to createAgentTool({ app, agentId }) does not register "${DEEP}"; registering it only on the parent app is not enough.`
    });
    expect((error as OmegaModelSelectionError).reason).toBeUndefined();
    expect((error as Error).message).not.toContain("child-private-model");
    expect(coreRefusalKind(error)).toBe("setup");
  });

  it("keeps a child's model_unavailable masked as Agent tool failed.: the child picks neither the parent's code nor its reason", async () => {
    const f = appChildFixture([{ id: DEEP, provider: "child", displayName: DEEP, available: false, reason: "no_credentials" }]);
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelId: DEEP });
    expect(f.runs).toEqual([DEEP]);
    expect(output.content).toBe("Parent finished.");
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Agent tool failed." });
    expect(JSON.stringify(output.toolResults)).not.toContain("no_credentials");
    expect(f.parent.calls).toBe(2);
  });

  it("keeps any other child failure masked as Agent tool failed. while a subagent model is set", async () => {
    const parent = new LensProvider(PARENT), deep = new LensProvider(DEEP, new Error("private child detail"));
    const childSpec = agent({ id: "child", name: "Child", model: DEEP, instructions: "Answer.", tools: [], memory: false });
    const tool = createAgentTool({
      name: "ask_child", description: "Ask the child.", inputSchema, agent: childSpec,
      options: { providers: [deep], autoTracing: false },
      mapInput: (input: JsonObject) => String(input.question), selectOutput: (output: RunOutput) => String(output.content)
    }) as ToolDefinition;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(parent).register(deep), tools: new ToolRegistry().register(tool) });
    const spec: AgentSpec = { id: "parent", name: "Parent", instructions: "Delegate.", model: PARENT, tools: [tool.name], sandbox: { mode: "none" } };

    const output = await runtime.run(spec, { input: "hi" }, { subagentModelId: DEEP });
    expect(output.content).toBe("Parent finished.");
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Agent tool failed." });
    expect(JSON.stringify(output.toolResults)).not.toContain("private child detail");
  });

  it("keeps a child's own model_unknown masked when the parent chose no subagent model", async () => {
    const f = fixture("agent", ({ parent }) => [parent]);
    const output = await f.runtime.run(f.spec, { input: "hi" });
    expect(output.content).toBe("Parent finished.");
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Agent tool failed." });
    expect(f.parent.calls).toBe(2);
  });

  it("marks the parent run's failure as a setup refusal, as its own unknown model is", async () => {
    const f = fixture("agent", ({ parent, fast }) => [parent, fast]);
    const error = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelId: DEEP }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown" });
    expect(coreRefusalKind(error)).toBe("setup");
  });

  it("keeps a subagent model error the child did not get from core masked as Agent tool failed.", async () => {
    const forged = new OmegaSubagentModelError("subagent_model_not_allowed", "private child detail", { model: DEEP });
    const parent = new LensProvider(PARENT), deep = new LensProvider(DEEP, forged);
    const childSpec = agent({ id: "child", name: "Child", model: DEEP, instructions: "Answer.", tools: [], memory: false });
    const tool = createAgentTool({
      name: "ask_child", description: "Ask the child.", inputSchema, agent: childSpec,
      options: { providers: [deep], autoTracing: false },
      mapInput: (input: JsonObject) => String(input.question), selectOutput: (output: RunOutput) => String(output.content)
    }) as ToolDefinition;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(parent).register(deep), tools: new ToolRegistry().register(tool) });
    const spec: AgentSpec = { id: "parent", name: "Parent", instructions: "Delegate.", model: PARENT, tools: [tool.name], sandbox: { mode: "none" } };

    const output = await runtime.run(spec, { input: "hi" }, { subagentModelId: DEEP });
    expect(output.content).toBe("Parent finished.");
    expect(output.toolResults[0]).toMatchObject({ ok: false, error: "Agent tool failed." });
    expect(deep.calls).toBe(1);
  });

  it("returns an inner run's refusal as a failed tool call to an outer run that chose no subagent model", async () => {
    const inner = fixture("agent", ({ parent, fast }) => [parent, fast]);
    const wrap: ToolDefinition = {
      name: "wrap", description: "Runs an inner run with its own subagent model.", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => (await inner.runtime.run(inner.spec, { input: "hi" }, { subagentModelId: DEEP })).content
    };
    const outerProvider: ModelProvider = {
      id: "subagent-lens-outer", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.messages.some((message) => message.role === "tool")) return { content: "Outer finished." };
        return { content: "", toolCalls: [{ id: "wrap-call", name: "wrap", arguments: {} }] };
      }
    };
    const outer = new OmegaRuntime({ providers: new ProviderRegistry().register(outerProvider), tools: new ToolRegistry().register(wrap) });
    const spec: AgentSpec = { id: "outer", name: "Outer", instructions: "Wrap.", model: outerProvider.id, tools: ["wrap"], sandbox: { mode: "none" } };

    const output = await outer.run(spec, { input: "go" });
    expect(output.content).toBe("Outer finished.");
    expect(output.toolResults[0]).toMatchObject({ ok: false });
  });
});
