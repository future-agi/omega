import { describe, expect, it } from "vitest";
import {
  createAgentTool,
  createOmega,
  InMemoryTraceSink,
  OmegaRuntime,
  OmegaModelSelectionError,
  OmegaSubagentModelError,
  ProviderRegistry,
  runAgent,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaAppRunOptions,
  type RunOutput,
  type SubagentModelPolicy,
  type ToolDefinition,
  type ToolExecutionContext,
  ToolRegistry
} from "./index.js";
import { agent } from "./framework.js";

const PARENT = "subagent-parent", FAST = "subagent-fast", DEEP = "subagent-deep";

/** In-process fake: the parent agent asks its child tool once, then finishes; any other agent gets `from:<id>`. */
class CountingProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  calls = 0;
  childCalls = 0;

  constructor(readonly id: string, private readonly toolName?: string) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.toolName !== undefined && request.agent.id === "parent") {
      if (request.messages.some((message) => message.role === "tool")) return { content: "Parent finished." };
      return { content: "", toolCalls: [{ id: "child-call", name: this.toolName, arguments: { question: "mapped" } }] };
    }
    this.childCalls += 1;
    return { content: `from:${this.id}` };
  }
}

const inputSchema: JsonObject = {
  type: "object", properties: { question: { type: "string" } }, required: ["question"], additionalProperties: false
};

function fixture(via: "agent" | "app" = "agent") {
  const parentProvider = new CountingProvider(PARENT, "ask_child");
  const fast = new CountingProvider(FAST);
  const deep = new CountingProvider(DEEP);
  const all = [parentProvider, fast, deep];
  const childTrace = new InMemoryTraceSink();
  const childOutputs: RunOutput[] = [];
  const childSpec = agent({ id: "child", name: "Child", model: FAST, instructions: "Answer.", tools: [], memory: false });
  const common = {
    name: "ask_child", description: "Ask the child.", inputSchema,
    mapInput: (input: JsonObject) => String(input.question),
    selectOutput: (output: RunOutput) => { childOutputs.push(output); return String(output.content); }
  };
  const tool = (via === "agent"
    ? createAgentTool({ ...common, agent: childSpec, options: { providers: all, autoTracing: false, trace: childTrace } })
    : createAgentTool({ ...common, app: createOmega({ providers: all, agents: [childSpec], autoTracing: false, trace: childTrace }), agentId: "child" })
  ) as ToolDefinition;
  const parentTrace = new InMemoryTraceSink();
  const providers = new ProviderRegistry().register(parentProvider).register(fast).register(deep);
  const spec: AgentSpec = {
    id: "parent", name: "Parent", instructions: "Delegate.", model: PARENT, tools: [tool.name], sandbox: { mode: "none" }
  };
  const runtime = new OmegaRuntime({ providers, trace: parentTrace, tools: new ToolRegistry().register(tool) });
  const counts = () => [parentProvider.childCalls, fast.calls, deep.calls];
  return { parentProvider, fast, deep, all, tool, spec, runtime, parentTrace, childTrace, childOutputs, counts };
}

const started = (trace: InMemoryTraceSink) => trace.events.find((event) => event.kind === "run.started")?.data ?? {};

describe("per-subagent model choice at runtime", () => {
  it("runs the subagent on the fixed model and the parent on its own", async () => {
    const f = fixture();
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP });

    expect(output.content).toBe("Parent finished.");
    expect(f.parentProvider.calls).toBe(2);
    expect(f.counts()).toEqual([0, 0, 1]);
    expect(f.childOutputs[0]?.content).toBe(`from:${DEEP}`);
    expect(f.tool.annotations?.metadata?.omegaUnpinnedMemberModel).toBe(true);
  });

  it("records the receipt on the parent output, the child selection and both run.started traces", async () => {
    const f = fixture();
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP });
    const selection = { policy: "fixed", requested: DEEP, effective: DEEP };
    const childSelection = { requested: DEEP, effective: DEEP, source: "subagent" };

    expect(output.subagentModel).toEqual(selection);
    expect(Object.hasOwn(output, "modelSelection")).toBe(false);
    expect(started(f.parentTrace).subagentModel).toEqual(selection);
    expect(Object.hasOwn(started(f.parentTrace), "modelSelection")).toBe(false);
    expect(f.childOutputs[0]?.modelSelection).toEqual(childSelection);
    expect(started(f.childTrace).modelSelection).toEqual(childSelection);
    // Descendants follow the same model.
    expect(f.childOutputs[0]?.subagentModel).toEqual(selection);
  });

  it("runs the subagent on the parent's model under inherit", async () => {
    const f = fixture();
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelPolicy: { mode: "inherit" } });

    expect(f.counts()).toEqual([1, 0, 0]);
    expect(f.childOutputs[0]?.content).toBe(`from:${PARENT}`);
    expect(output.subagentModel).toEqual({ policy: "inherit", effective: PARENT });
    expect(f.childOutputs[0]?.modelSelection).toEqual({ requested: PARENT, effective: PARENT, source: "subagent" });
  });

  it("follows a parent per-run model under inherit", async () => {
    const f = fixture();
    const spec = { ...f.spec, model: FAST };
    // FAST is a plain provider, so the parent answers without a tool call; the receipt still names the inherited model.
    const output = await f.runtime.run(spec, { input: "hi" }, { model: DEEP, subagentModelPolicy: { mode: "inherit" } });
    expect(output.subagentModel).toEqual({ policy: "inherit", effective: DEEP });
    expect(output.modelSelection).toEqual({ requested: DEEP, effective: DEEP, source: "run" });
  });

  it("picks a listed model under allowed-list", async () => {
    const f = fixture();
    const policy: SubagentModelPolicy = { mode: "allowed-list", modelIds: [FAST, DEEP] };
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelPolicy: policy, subagentModelId: DEEP });

    expect(f.counts()).toEqual([0, 0, 1]);
    expect(output.subagentModel).toEqual({ policy: "allowed-list", requested: DEEP, effective: DEEP });
  });

  it("refuses an unlisted subagent model before any provider call or trace", async () => {
    const f = fixture();
    await expect(f.runtime.run(f.spec, { input: "hi" }, {
      subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] }, subagentModelId: DEEP
    })).rejects.toMatchObject({ name: "OmegaSubagentModelError", code: "subagent_model_not_allowed", model: DEEP, allowedModelIds: [FAST] });
    expect([f.parentProvider.calls, f.fast.calls, f.deep.calls]).toEqual([0, 0, 0]);
    expect(f.parentTrace.events).toEqual([]);
  });

  it("explains an allowed-list refusal when the SDK caller omitted subagentModelId", async () => {
    const f = fixture();
    const modelIds = [FAST, DEEP];
    const app = createOmega({ providers: f.all, agents: [agent({
      id: "parent", name: "Parent", model: PARENT, instructions: "Answer.", memory: false
    })], autoTracing: false });
    const run = app.run("parent", "hi", { subagentModelPolicy: { mode: "allowed-list", modelIds } });

    await expect(run).rejects.toBeInstanceOf(OmegaSubagentModelError);
    expect([f.parentProvider.calls, f.fast.calls, f.deep.calls]).toEqual([0, 0, 0]);
    await expect(run).rejects.toMatchObject({
      code: "subagent_model_not_allowed", field: "subagentModelId", model: PARENT, allowedModelIds: modelIds
    });
    await expect(run).rejects.toHaveProperty("message",
      `No subagentModelId was sent, so the parent's model "${PARENT}" was checked and is not in subagentModelPolicy.modelIds (${FAST}, ${DEEP}). Send a listed subagentModelId or add the parent's model to the list.`);
  });

  it.each(["app.run", "session.run"] as const)("%s names the unknown subagentModelId before any provider call", async (via) => {
    const ids = [PARENT, FAST, DEEP, "extra-one", "extra-two", "extra-three"];
    const providers = ids.map((id) => new CountingProvider(id));
    const trace = new InMemoryTraceSink();
    const registry = new ProviderRegistry();
    for (const provider of providers) registry.register(provider);
    const app = createOmega({ providers: registry, trace, autoTracing: false, agents: [agent({
      id: "parent", name: "Parent", model: PARENT, instructions: "Answer.", memory: false
    })] });
    const run = (options: OmegaAppRunOptions) => via === "app.run"
      ? app.run("parent", "hi", options)
      : app.session({ agentId: "parent" }).run("hi", options);
    const id = "missing:model";
    const hint = `Choose a configured model: ${PARENT}, ${FAST}, ${DEEP}, extra-one, extra-two.`;
    await expect(run({ model: id })).rejects.toMatchObject({
      code: "model_unknown", model: id, message: `Unknown model "${id}". ${hint}`
    });
    const refused = run({ subagentModelPolicy: { mode: "fixed" }, subagentModelId: id });
    await expect(refused).rejects.toBeInstanceOf(OmegaModelSelectionError);
    expect(providers.map((provider) => provider.calls)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(trace.events).toEqual([]);
    await expect(refused).rejects.toHaveProperty("message", `Unknown subagentModelId "${id}". ${hint}`);
    await expect(refused).rejects.toMatchObject({ code: "model_unknown", field: "subagentModelId", model: id });
  });

  it("refuses an invalid policy shape before any provider call", async () => {
    const f = fixture();
    await expect(f.runtime.run(f.spec, { input: "hi" }, {
      subagentModelPolicy: { mode: "allowed-list", modelIds: [] }, subagentModelId: DEEP
    })).rejects.toMatchObject({ code: "subagent_model_invalid" });
    await expect(f.runtime.run(f.spec, { input: "hi" }, {
      subagentModelPolicy: { mode: "inherit" }, subagentModelId: DEEP
    })).rejects.toMatchObject({ code: "subagent_model_invalid" });
    expect([f.parentProvider.calls, f.fast.calls, f.deep.calls]).toEqual([0, 0, 0]);
  });

  it("leaves runs without the options unchanged: no subagentModel key, child source unchanged", async () => {
    const f = fixture();
    const output = await f.runtime.run(f.spec, { input: "hi" });

    expect(f.counts()).toEqual([0, 1, 0]);
    expect(Object.hasOwn(output, "subagentModel")).toBe(false);
    expect(Object.hasOwn(output, "modelSelection")).toBe(false);
    expect(Object.hasOwn(started(f.parentTrace), "subagentModel")).toBe(false);
    expect(Object.hasOwn(f.childOutputs[0]!, "modelSelection")).toBe(false);
    expect(Object.hasOwn(f.childOutputs[0]!, "subagentModel")).toBe(false);
  });

  it("keeps the per-run model override as today: source run, no subagentModel", async () => {
    const f = fixture();
    const spec = { ...f.spec, model: FAST };
    const output = await f.runtime.run(spec, { input: "hi" }, { model: DEEP });

    expect(output.content).toBe(`from:${DEEP}`);
    expect(output.modelSelection).toEqual({ requested: DEEP, effective: DEEP, source: "run" });
    expect(Object.hasOwn(output, "subagentModel")).toBe(false);
    expect(started(f.parentTrace).modelSelection).toEqual({ requested: DEEP, effective: DEEP, source: "run" });
    expect(Object.hasOwn(started(f.parentTrace), "subagentModel")).toBe(false);
  });

  it("gives tools the selection only when present", async () => {
    const seen: ToolExecutionContext[] = [];
    const probe: ToolDefinition = {
      name: "probe", description: "Probe the context.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, risk: "low" },
      execute: async (_input, context) => { seen.push(context); return "ok"; }
    };
    let turn = 0;
    const provider: ModelProvider = {
      id: PARENT, supports: ["text"],
      generate: async (request: ModelRequest) => {
        turn += 1;
        return request.messages.some((message) => message.role === "tool")
          ? { content: "done" }
          : { content: "", toolCalls: [{ id: `probe-${turn}`, name: "probe", arguments: {} }] };
      }
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider).register(new CountingProvider(DEEP)), tools: new ToolRegistry().register(probe) });
    const spec: AgentSpec = { id: "probe-agent", name: "Probe", instructions: "Probe.", model: PARENT, tools: ["probe"], sandbox: { mode: "none" } };
    await runtime.run(spec, { input: "hi" });
    await runtime.run(spec, { input: "hi" }, { subagentModelId: DEEP });

    expect(Object.hasOwn(seen[0]!, "subagentModel")).toBe(false);
    expect(seen[1]?.subagentModel).toEqual({ policy: "fixed", requested: DEEP, effective: DEEP });
  });

  it("forwards the options through app.run and runAgent({ run })", async () => {
    const f = fixture();
    const app = createOmega({ providers: f.all, agents: [f.spec], tools: [f.tool], autoTracing: false });
    const options: OmegaAppRunOptions = { subagentModelPolicy: { mode: "fixed" }, subagentModelId: DEEP };
    const viaApp = await app.run("parent", "hi", options);
    expect(viaApp.subagentModel).toEqual({ policy: "fixed", requested: DEEP, effective: DEEP });
    expect(f.counts()).toEqual([0, 0, 1]);

    const viaRunAgent = await runAgent(f.spec, "hi", { providers: f.all, tools: [f.tool], autoTracing: false, run: options });
    expect(viaRunAgent.subagentModel).toEqual({ policy: "fixed", requested: DEEP, effective: DEEP });
    expect(f.counts()).toEqual([0, 0, 2]);
  });

  it("runs a registered-app subagent on the chosen model", async () => {
    const f = fixture("app");
    const output = await f.runtime.run(f.spec, { input: "hi" }, { subagentModelId: DEEP });

    expect(f.counts()).toEqual([0, 0, 1]);
    expect(output.subagentModel).toEqual({ policy: "fixed", requested: DEEP, effective: DEEP });
    expect(f.childOutputs[0]?.modelSelection).toEqual({ requested: DEEP, effective: DEEP, source: "subagent" });
  });
});
