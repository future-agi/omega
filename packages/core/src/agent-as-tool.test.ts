import { describe, expect, it, vi } from "vitest";
import { createAgentTool } from "./index.js";
import { withAgentToolModelObservers } from "./agent-as-tool.js";
import { createContextRotDetector } from "./context-rot.js";
import { agent, createOmega, runAgent, type OmegaAppRunOptions, type OmegaRunValue, type RunAgentOptions } from "./framework.js";
import { DELEGATE_SOCIETY_MAX_DEPTH } from "./delegate-society-tool.js";
import { NoopSandbox } from "./sandbox.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ModelRequest, ModelResponse, RunOutput, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "./types.js";

const inputSchema: JsonObject = {
  type: "object",
  properties: { question: { type: "string", minLength: 1 } },
  required: ["question"],
  additionalProperties: false
};
const failure = "Agent tool failed.";
const childSpec = (model: string) => agent({
  id: "child", name: "Child", model, instructions: "Answer the mapped question.", tools: [], memory: false
});
const selectOutput = (output: RunOutput): JsonObject => JSON.parse(String(output.content)) as JsonObject;

function context(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    runId: "parent-run", traceId: "parent-trace", sessionId: "parent-session",
    agent: { id: "parent", name: "Parent", model: "echo", instructions: "Call the child." },
    sandbox: new NoopSandbox(),
    remember: async () => { throw new Error("The adapter must not write parent memory."); },
    learn: async () => undefined,
    ...overrides
  };
}

async function askParent(
  tool: ToolDefinition,
  args: JsonObject = { question: "mapped question" },
  input: OmegaRunValue = "parent-only transcript text",
  run: OmegaAppRunOptions = {}
) {
  const parent = scriptedModel({ id: "parent-model", turns: [
    { toolCalls: [{ id: "child-call", name: tool.name, arguments: args }] },
    "Parent finished."
  ] });
  const output = await runAgent({ name: "Parent", model: parent.id, instructions: "Call the child tool.", tools: [tool] }, input,
    { providers: [parent], autoTracing: false, run });
  return { output, parent };
}

function wrapChild(model: ReturnType<typeof scriptedModel>) {
  return createAgentTool({
    name: "ask_child", description: "Ask a specialist a self-contained question.",
    agent: childSpec(model.id), options: { providers: [model], autoTracing: false },
    inputSchema, mapInput: (input) => String(input.question), selectOutput
  });
}

describe("createAgentTool", () => {
  it.each([
    { parent: "pins a subagent model", pinned: true },
    { parent: "sends no subagent model", pinned: false }
  ])("takes only model observers from the host when the parent $parent", async ({ pinned }) => {
    const configured = scriptedModel({ id: "child-configured", stream: true, turns: ["Configured answer."] });
    const selected = scriptedModel({ id: "parent-selected", stream: true, turns: ["Pinned answer."] });
    const other = scriptedModel({ id: "not-selected", stream: true, turns: ["Other answer."] });
    const providers = [configured, selected, other];
    const policy = { policy: "fixed", requested: selected.id, effective: selected.id } as const;
    const expected = pinned ? selected : configured;
    const answer = pinned ? "Pinned answer." : "Configured answer.";
    const onModelResponse = vi.fn<NonNullable<OmegaAppRunOptions["onModelResponse"]>>();
    const onModelStreamEvent = vi.fn();
    const onToolApprovalPending = vi.fn();
    const observerOptions = {
      onModelResponse, onModelStreamEvent, onToolApprovalPending,
      model: other.id, subagentModelId: other.id, subagentModelPolicy: { mode: "allowed-list", modelIds: [other.id] },
      pendingToolTurn: { index: 0, messages: [{
        role: "assistant", content: "", toolCalls: [{ id: "unexpected-call", name: "unexpected_tool", arguments: {} }]
      }] }
    } satisfies Pick<OmegaAppRunOptions, "onModelResponse" | "onModelStreamEvent" | "onToolApprovalPending" | "model" |
      "subagentModelId" | "subagentModelPolicy" | "pendingToolTurn">;
    const select = vi.fn((output: RunOutput) => String(output.content));
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.",
      agent: childSpec(configured.id), options: { providers, autoTracing: false },
      inputSchema, mapInput: (input) => String(input.question), selectOutput: select });

    const result = await withAgentToolModelObservers(() => observerOptions, () => tool.execute({ question: "mapped" },
      context({ toolCallId: "child-call", ...(pinned ? { subagentModel: policy } : {}) })));

    const observed = onModelResponse.mock.calls.map(([response, ctx]) => ({ content: response.content, model: ctx.model, turn: ctx.turn }));
    expect(observed).toEqual([{ content: answer, model: expected.id, turn: 0 }]);
    expect(onModelStreamEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "model.stream.started" }), expect.objectContaining({ model: expected.id }));
    expect(result).toBe(answer);
    expect(expected.calls).toBe(1);
    expect(other.calls).toBe(0);
    expect(expected.requests[0]?.messages).toContainEqual(expect.objectContaining({ role: "user", content: "mapped" }));
    expect(expected.requests[0]?.messages.some((message) => message.role === "tool")).toBe(false);
    expect(onToolApprovalPending).not.toHaveBeenCalled();
    if (pinned) {
      expect(select.mock.calls[0]?.[0]).toMatchObject({ subagentModel: policy });
    } else {
      expect(select.mock.calls[0]?.[0]).not.toHaveProperty("subagentModel");
    }
  });

  it.each(["own", "inherited"] as const)("reads only own model observer getters (%s getters)", async (placement) => {
    const child = scriptedModel({ id: "child-with-observers", stream: true, turns: ['{"answer":42}'] });
    const tool = wrapChild(child);
    const onModelResponse = vi.fn();
    const onModelStreamEvent = vi.fn();
    const getModelResponse = vi.fn(() => onModelResponse);
    const getModelStreamEvent = vi.fn(() => onModelStreamEvent);
    const getApprovalPending = vi.fn();
    const getters = {
      get onModelResponse() { return getModelResponse.call(this); },
      get onModelStreamEvent() { return getModelStreamEvent.call(this); }
    };
    const observers: typeof getters = Object.defineProperty(placement === "own" ? getters : Object.create(getters),
      "onToolApprovalPending", { enumerable: true, get: getApprovalPending });

    await expect(withAgentToolModelObservers(() => observers, () => tool.execute({ question: "mapped" },
      context({ toolCallId: "child-call" })))).resolves.toEqual({ answer: 42 });

    expect(getApprovalPending).not.toHaveBeenCalled();
    if (placement === "own") {
      expect(getModelResponse).toHaveBeenCalledOnce();
      expect(getModelResponse.mock.contexts[0]).toBe(observers);
      expect(getModelStreamEvent).toHaveBeenCalledOnce();
      expect(getModelStreamEvent.mock.contexts[0]).toBe(observers);
      expect(onModelResponse).toHaveBeenCalledOnce();
      expect(onModelStreamEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: "model.stream.started" }),
        expect.objectContaining({ model: child.id }));
    } else {
      expect(getModelResponse).not.toHaveBeenCalled();
      expect(getModelStreamEvent).not.toHaveBeenCalled();
      expect(onModelResponse).not.toHaveBeenCalled();
      expect(onModelStreamEvent).not.toHaveBeenCalled();
    }
  });

  it.each(["onModelStreamEvent", "onModelResponse", undefined] as const)(
    "copies only function observers from a Proxy (non-function observer: %s)", async (invalid) => {
      const child = scriptedModel({ id: "proxy-child", stream: true, turns: ['{"answer":42}'] });
      const app = createOmega({ agents: [childSpec(child.id)], providers: [child], autoTracing: false });
      const run = vi.spyOn(app, "run");
      const tool = createAgentTool({ name: "ask_child", description: "Ask child.", app, agentId: "child",
        inputSchema, mapInput: (input) => String(input.question), selectOutput });
      const onModelResponse = vi.fn();
      const onModelStreamEvent = vi.fn();
      const target = {
        onModelResponse, onModelStreamEvent,
        model: "different-model", subagentModelId: "different-model", subagentModelPolicy: { mode: "fixed" },
        onToolApprovalPending: vi.fn(), pendingToolTurn: { index: 0, messages: [] }
      };
      const values = { ...target, ...(invalid === undefined ? {} : { [invalid]: { notCallable: true } }) };
      const get = vi.fn((obj: typeof target, key: string | symbol, receiver: unknown) => Reflect.get(obj, key, receiver));
      const ownKeys = vi.fn((obj: typeof target) => Reflect.ownKeys(obj));
      const getOwnPropertyDescriptor = vi.fn((obj: typeof target, key: string | symbol) => Reflect.getOwnPropertyDescriptor(obj, key));
      const source = new Proxy(values, { get, ownKeys, getOwnPropertyDescriptor });

      const result = await withAgentToolModelObservers(() => source, () => tool.execute({ question: "mapped" },
        context({ toolCallId: "child-call" }))).then((value) => value, (error: unknown) => error);
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]?.[2]).toEqual({
        maxHandoffs: 0,
        ...(invalid === "onModelResponse" ? {} : { onModelResponse }),
        ...(invalid === "onModelStreamEvent" ? {} : { onModelStreamEvent })
      });
      expect(ownKeys).not.toHaveBeenCalled();
      for (const [, key] of [...get.mock.calls, ...getOwnPropertyDescriptor.mock.calls]) {
        expect(["onModelResponse", "onModelStreamEvent"]).toContain(key);
      }
      expect(result).toEqual({ answer: 42 });
      if (invalid !== "onModelResponse") expect(onModelResponse).toHaveBeenCalledOnce();
      if (invalid !== "onModelStreamEvent") expect(onModelStreamEvent).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "model.stream.started" }), expect.objectContaining({ model: child.id }));
    }
  );

  it("returns the child's selected structured JSON to a scripted parent", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42,"evidence":["checked"]}'] });
    const tool = createAgentTool<{ question: string }, { answer: number }>({
      name: "ask_child", description: "Get an answer, without the child's private evidence.",
      agent: childSpec(child.id), options: { providers: [child], autoTracing: false },
      inputSchema, mapInput: (input) => input.question,
      selectOutput: (output) => ({ answer: Number(selectOutput(output).answer) }),
      annotations: { risk: "medium", approval: { mode: "never" } }
    });
    const { output, parent } = await askParent(tool);
    expect(tool.inputSchema).toEqual(inputSchema);
    expect(tool.annotations).toEqual({ risk: "medium", approval: { mode: "never" }, metadata: {
      omegaNestedModelProvider: true, omegaUnpinnedMemberModel: true, omegaSpendLedgerId: null
    } });
    expect(output.toolResults).toEqual([expect.objectContaining({ name: "ask_child", ok: true, content: { answer: 42 } })]);
    const message = parent.requests[1]?.messages.find((item) => item.role === "tool");
    expect(JSON.parse(String(message?.content))).toEqual({ answer: 42 });
    expect(String(message?.content)).not.toContain("evidence");
    expect(child.calls).toBe(1);
  });

  it("excludes the runtime's root callId before closed-schema validation and mapping", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const mapInput = vi.fn((input: JsonObject) => String(input.question));
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput, selectOutput });
    const { output } = await askParent(tool);
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { answer: 42 } });
    expect(child.calls).toBe(1);
    expect(mapInput).toHaveBeenCalledOnce();
    const mappedArguments = mapInput.mock.calls[0]![0];
    expect(mappedArguments).toEqual({ question: "mapped question" });
    expect(Object.hasOwn(mappedArguments, "callId")).toBe(false);
    expect(mappedArguments.callId).toBeUndefined();
  });

  it("omits only root transport callId without mutating frozen arguments or nested callId", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const mapInput = vi.fn((input: JsonObject) => String(input.question));
    const schema: JsonObject = { ...inputSchema, properties: {
      question: { type: "string" },
      nested: { type: "object", properties: { callId: { type: "string" } }, required: ["callId"], additionalProperties: false }
    } };
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema: schema, mapInput, selectOutput });
    const args = Object.freeze({ question: "mapped", callId: "transport", nested: { callId: "business value" } });
    await expect(tool.execute(args, context())).resolves.toEqual({ answer: 42 });
    expect(mapInput.mock.calls[0]![0]).toEqual({ question: "mapped", nested: { callId: "business value" } });
    expect(args.callId).toBe("transport");
  });

  it("still refuses undeclared business arguments when registry validation is disabled", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const mapInput = vi.fn((input: JsonObject) => String(input.question));
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput, selectOutput });
    const registry = new ToolRegistry({ validateInput: false }).register(tool);
    const result = await registry.execute(tool.name, { question: "mapped", callId: "transport", undeclared: true }, context());
    expect(result).toMatchObject({ ok: false, content: null });
    expect(result.error).toContain("input");
    expect(mapInput).not.toHaveBeenCalled();
    expect(child.calls).toBe(0);
  });

  it.each(["standalone", "registered-app"] as const)("refuses an unbound %s child before a hard-budget parent dispatches", async (target) => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const tool = target === "standalone" ? wrapChild(child) : createAgentTool({
      name: "ask_child", description: "Ask a registered child.",
      app: createOmega({ providers: [child], agents: [childSpec(child.id)], autoTracing: false }), agentId: "child",
      inputSchema, mapInput: (input) => String(input.question), selectOutput
    });
    const parent = scriptedModel({ id: "parent-model", honorsMaxOutputTokens: true, billing: "free",
      hardBudget: { estimateInputTokens: () => 1 }, turns: [
        { toolCalls: [{ id: "child-call", name: tool.name, arguments: { question: "mapped" } }] },
        "Parent finished."
      ] });
    await expect(runAgent({ name: "Parent", model: parent.id, tools: [tool] }, "Ask the child.", {
      providers: [parent], autoTracing: false,
      spendBudget: { mode: "block", maxRunTokens: 10_000, reserveOutputTokens: 64 }
    })).rejects.toThrow("not bound to this task's hard-budget ledger");
    expect(parent.calls).toBe(0);
    expect(child.calls).toBe(0);
  });

  it("reserves nested-provider metadata instead of accepting unverified ledger claims", () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: (input) => String(input.question), selectOutput,
      annotations: { risk: "medium", approval: { mode: "never" }, metadata: {
        source: "specialist", omegaNestedModelProvider: false, omegaUnpinnedMemberModel: false, omegaSpendLedgerId: "unverified-ledger"
      } } });
    expect(tool.annotations).toEqual({ risk: "medium", approval: { mode: "never" }, metadata: {
      source: "specialist", omegaNestedModelProvider: true, omegaUnpinnedMemberModel: true, omegaSpendLedgerId: null
    } });
  });

  it.each([undefined, {}] as const)("keeps omitted annotations distinct from explicit %s under unannotatedTools ask", async (annotations) => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: (input) => String(input.question), selectOutput,
      ...(annotations !== undefined ? { annotations } : {}) });
    const parent = scriptedModel({ id: "parent-model", turns: [
      { toolCalls: [{ id: "child-call", name: tool.name, arguments: { question: "mapped" } }] }, "Done."
    ] });
    const approveTool = vi.fn(() => ({ approved: false }));
    const output = await runAgent({ name: "Parent", model: parent.id, tools: [tool] }, "Ask child.", {
      providers: [parent], autoTracing: false, unannotatedTools: "ask", approveTool
    });
    expect(output.toolResults[0]?.ok).toBe(annotations !== undefined);
    expect(approveTool).toHaveBeenCalledTimes(annotations === undefined ? 1 : 0);
    expect(child.calls).toBe(annotations === undefined ? 0 : 1);
  });

  it.each(["base", "class getter", "non-enumerable"] as const)("preserves %s approval annotations and getter receivers", async (kind) => {
    class ReviewAnnotations {
      #policy = { mode: "always" as const };
      get approval() { return this.#policy; }
    }
    const annotations: ToolAnnotations = kind === "base" ? Object.create({ approval: { mode: "always" } }) as ToolAnnotations
      : kind === "class getter" ? new ReviewAnnotations()
      : Object.defineProperty({}, "approval", { value: { mode: "always" } });
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: (input) => String(input.question), selectOutput, annotations });
    const parent = scriptedModel({ id: "parent-model", turns: [
      { toolCalls: [{ id: "child-call", name: tool.name, arguments: { question: "mapped" } }] }, "Done."
    ] });
    const approveTool = vi.fn(() => ({ approved: false }));
    const output = await runAgent({ name: "Parent", model: parent.id, tools: [tool] }, "Ask child.", {
      providers: [parent], autoTracing: false, approveTool
    });
    expect(approveTool).toHaveBeenCalledOnce();
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(child.calls).toBe(0);
  });

  it.each(["destructive", "risk", "permissions"] as const)("preserves inherited %s authority annotations", (field) => {
    const declaration: ToolAnnotations = { destructive: true, risk: "critical", permissions: [] };
    const annotations = Object.create({ [field]: declaration[field] }) as ToolAnnotations;
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec("unused"),
      inputSchema, mapInput: (input) => String(input.question), selectOutput, annotations });
    expect(tool.annotations?.[field]).toEqual(declaration[field]);
  });

  it.each(["approval", "risk", "destructive", "permissions"] as const)("refuses trap-only %s annotations instead of dropping them", (field) => {
    const declarations: ToolAnnotations = { approval: { mode: "always" }, risk: "critical", destructive: true, permissions: [] };
    const annotations = new Proxy({}, { get: (target, key, receiver) =>
      key === field ? declarations[field] : Reflect.get(target, key, receiver)
    });
    expect(() => createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec("unused"),
      inputSchema, mapInput: (input) => String(input.question), selectOutput, annotations })).toThrow(field);
  });

  it("does not read Object.prototype annotation defaults while adding internal metadata", () => {
    const fields = ["approval", "risk", "destructive", "metadata"] as const;
    const previous = fields.map((field) => Object.getOwnPropertyDescriptor(Object.prototype, field));
    const inherited = vi.fn(() => { throw new Error("Inherited annotation getter must not run."); });
    const spec = childSpec("unused");
    let tool: ToolDefinition | undefined;
    try {
      for (const field of fields) Object.defineProperty(Object.prototype, field, { configurable: true, get: inherited });
      tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: spec,
        inputSchema, mapInput: (input) => String(input.question), selectOutput, annotations: {} });
    } finally {
      fields.forEach((field, index) => {
        const descriptor = previous[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, field);
        else Object.defineProperty(Object.prototype, field, descriptor);
      });
    }
    expect(inherited).not.toHaveBeenCalled();
    expect(tool?.annotations).toEqual({ metadata: { omegaNestedModelProvider: true, omegaUnpinnedMemberModel: true, omegaSpendLedgerId: null } });
  });

  it.each(["approvalRequired", "unannotatedTools"] as const)("preserves inherited child %s gates before a write", async (field) => {
    const write = vi.fn(() => "written");
    const child = scriptedModel({ id: "child-model", turns: [
      { toolCalls: [{ id: "write-call", name: "write_record", arguments: {} }] }, '{"answer":42}'
    ] });
    const gate = field === "approvalRequired" ? { approvalRequired: () => "Review every child tool." }
      : { unannotatedTools: "ask" as const };
    const childOptions = Object.assign(Object.create(gate) as Omit<RunAgentOptions, "run">, {
      providers: [child], autoTracing: false
    });
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.",
      agent: agent({ name: "Child", model: child.id, memory: false, tools: [{
        name: "write_record", description: "Write a record.", inputSchema: { type: "object" }, execute: write
      }] }), options: childOptions, inputSchema, mapInput: (input) => String(input.question), selectOutput });
    await expect(tool.execute({ question: "mapped" }, context())).resolves.toEqual({ answer: 42 });
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["standalone", "registered-app"] as const)("stops %s self-recursion before a second child dispatch", async (target) => {
    // The scripted escape makes the pre-fix regression finite rather than hanging or spending live tokens.
    let recursive!: ToolDefinition;
    let nestedCalls = 0;
    const recurse = (request: { messages: readonly { role: string }[] }): ModelResponse | string =>
      !request.messages.some((message) => message.role === "tool") && ++nestedCalls <= 5
        ? { toolCalls: [{ id: `recurse-${nestedCalls}`, name: "ask_child", arguments: { question: "mapped" } }] }
        : '{"answer":42}';
    const child = scriptedModel({ id: "child-model", turns: Array.from({ length: 12 }, () => recurse) });
    const relay: ToolDefinition = { name: "ask_child", description: "Ask child.", inputSchema,
      execute: (input, ctx) => recursive.execute(input, ctx) };
    const spec = agent({ id: "child", name: "Child", model: child.id, memory: false, tools: [relay] });
    const mapInput = vi.fn((input: JsonObject) => String(input.question));
    recursive = target === "standalone" ? createAgentTool({ name: "ask_child", description: "Ask child.", agent: spec,
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput, selectOutput })
      : createAgentTool({ name: "ask_child", description: "Ask child.",
        app: createOmega({ providers: [child], agents: [spec], autoTracing: false }), agentId: "child", inputSchema, mapInput, selectOutput });
    await expect(recursive.execute({ question: "mapped" }, context())).resolves.toEqual({ answer: 42 });
    expect(mapInput).toHaveBeenCalledOnce();
    expect(child.calls).toBe(2);
    expect(child.requests[1]?.messages.find((message) => message.role === "tool")?.content).toContain(failure);
  });

  it("stops an A-to-B-to-A cycle across standalone and registered-app dispatches", async () => {
    let first!: ToolDefinition;
    let second!: ToolDefinition;
    let nestedCalls = 0;
    const next = (name: string, hasResult: boolean): ModelResponse | string => !hasResult && ++nestedCalls <= 6
      ? { toolCalls: [{ id: `cycle-${nestedCalls}`, name, arguments: { question: "mapped" } }] } : '{"answer":42}';
    const modelA = scriptedModel({ id: "model-a", turns: Array.from({ length: 14 }, () => (request: ModelRequest) =>
      next("ask_b", request.messages.some((message) => message.role === "tool"))) });
    const modelB = scriptedModel({ id: "model-b", turns: Array.from({ length: 14 }, () => (request: ModelRequest) =>
      next("ask_a", request.messages.some((message) => message.role === "tool"))) });
    const relayA: ToolDefinition = { name: "ask_a", description: "Ask A.", inputSchema, execute: (input, ctx) => first.execute(input, ctx) };
    const relayB: ToolDefinition = { name: "ask_b", description: "Ask B.", inputSchema, execute: (input, ctx) => second.execute(input, ctx) };
    const mapA = vi.fn((input: JsonObject) => String(input.question));
    const mapB = vi.fn((input: JsonObject) => String(input.question));
    first = createAgentTool({ name: "ask_a", description: "Ask A.",
      agent: agent({ id: "a", name: "A", model: modelA.id, memory: false, tools: [relayB] }),
      options: { providers: [modelA], autoTracing: false }, inputSchema, mapInput: mapA, selectOutput });
    second = createAgentTool({ name: "ask_b", description: "Ask B.",
      app: createOmega({ providers: [modelB], agents: [agent({ id: "b", name: "B", model: modelB.id, memory: false, tools: [relayA] })], autoTracing: false }),
      agentId: "b", inputSchema, mapInput: mapB, selectOutput });
    await expect(first.execute({ question: "mapped" }, context())).resolves.toEqual({ answer: 42 });
    expect(mapA).toHaveBeenCalledOnce();
    expect(mapB).toHaveBeenCalledOnce();
    expect(modelA.calls).toBe(2);
    expect(modelB.calls).toBe(2);
  });

  it("bounds acyclic nesting with the existing delegation depth limit", async () => {
    const child = scriptedModel({ id: "child-model", turns: Array.from({ length: 8 }, () => '{"answer":42}') });
    let next: ToolDefinition | undefined;
    const mappings: ReturnType<typeof vi.fn>[] = [];
    for (let index = 0; index <= DELEGATE_SOCIETY_MAX_DEPTH; index++) {
      const nested = next;
      const mapInput = vi.fn(async () => {
        if (nested !== undefined) await nested.execute({ question: "mapped" }, context());
        return "mapped";
      });
      mappings.unshift(mapInput);
      next = createAgentTool({ name: `ask_${index}`, description: "Ask child.", agent: childSpec(child.id),
        options: { providers: [child], autoTracing: false }, inputSchema, mapInput, selectOutput });
    }
    await expect(next!.execute({ question: "mapped" }, context())).rejects.toThrow(failure);
    expect(mappings.slice(0, DELEGATE_SOCIETY_MAX_DEPTH).every((mapping) => mapping.mock.calls.length === 1)).toBe(true);
    expect(mappings[DELEGATE_SOCIETY_MAX_DEPTH]).not.toHaveBeenCalled();
    expect(child.calls).toBe(0);
  });

  it("passes no child identity when the parent has none and Object.prototype supplies defaults", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const app = createOmega({ providers: [child], agents: [childSpec(child.id)], autoTracing: false });
    const childRun = vi.spyOn(app, "run");
    const tool = createAgentTool({ name: "ask_child", description: "Ask a registered child.", app, agentId: "child",
      // Keep this regression independent of the closed-schema transport-field regression above.
      inputSchema: { ...inputSchema, additionalProperties: true }, mapInput: (input) => String(input.question), selectOutput });
    const fields = ["orgId", "userId", "workspaceId"] as const;
    const previous = fields.map((field) => Object.getOwnPropertyDescriptor(Object.prototype, field));
    let received: unknown;
    let result: unknown;
    try {
      for (const field of fields) Object.defineProperty(Object.prototype, field, {
        configurable: true, writable: true, value: `polluted-${field}`
      });
      const { output } = await askParent(tool);
      received = childRun.mock.calls[0]?.[1];
      result = output.toolResults[0];
    } finally {
      fields.forEach((field, index) => {
        const descriptor = previous[index];
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, field);
        else Object.defineProperty(Object.prototype, field, descriptor);
      });
      childRun.mockRestore();
    }
    expect(result).toMatchObject({ ok: true, content: { answer: 42 } });
    expect(received).toBeDefined();
    for (const field of fields) expect(Object.getOwnPropertyDescriptor(received, field)).toBeUndefined();
    expect(child.calls).toBe(1);
  });

  it.each(["orgId", "userId", "workspaceId"] as const)("refuses a trap-only %s instead of trusting it as child identity", async (field) => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const app = createOmega({ providers: [child], agents: [childSpec(child.id)], autoTracing: false });
    const childRun = vi.spyOn(app, "run");
    const tool = createAgentTool({ name: "ask_child", description: "Ask a registered child.", app, agentId: "child",
      inputSchema, mapInput: (input) => String(input.question), selectOutput });
    const caller = new Proxy(context(), { get: (target, key, receiver) =>
      key === field ? "trap-only-identity" : Reflect.get(target, key, receiver)
    });
    try {
      await expect(tool.execute({ question: "mapped" }, caller)).rejects.toThrow(failure);
      expect(childRun).not.toHaveBeenCalled();
      expect(child.calls).toBe(0);
    } finally {
      childRun.mockRestore();
    }
  });

  it("preserves descriptor-backed caller identity and reads each field once", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const app = createOmega({ providers: [child], agents: [childSpec(child.id)], autoTracing: false });
    const childRun = vi.spyOn(app, "run");
    const getters = { orgId: vi.fn(() => "org-1"), userId: vi.fn(() => "user-1"), workspaceId: vi.fn(() => "workspace-1") };
    const caller = context();
    for (const field of ["orgId", "userId", "workspaceId"] as const) Object.defineProperty(caller, field, { get: getters[field] });
    const tool = createAgentTool({ name: "ask_child", description: "Ask a registered child.", app, agentId: "child",
      inputSchema, mapInput: (input) => String(input.question), selectOutput });
    try {
      await expect(tool.execute({ question: "mapped" }, caller)).resolves.toEqual({ answer: 42 });
      expect(childRun).toHaveBeenCalledWith("child", expect.objectContaining({ orgId: "org-1", userId: "user-1", workspaceId: "workspace-1" }), { maxHandoffs: 0 });
      for (const getter of Object.values(getters)) expect(getter).toHaveBeenCalledOnce();
    } finally {
      childRun.mockRestore();
    }
  });

  it("refuses schema-invalid input before mapping or running the child, even with registry validation disabled", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const mapInput = vi.fn((input: JsonObject) => String(input.question));
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput, selectOutput });
    const registry = new ToolRegistry({ validateInput: false }).register(tool);
    const result = await registry.execute(tool.name, { question: 42 }, context());
    expect(result).toMatchObject({ ok: false, content: null });
    expect(result.error).toContain("input");
    expect(mapInput).not.toHaveBeenCalled();
    expect(child.calls).toBe(0);
    const { output } = await askParent(tool, { question: 42 });
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(child.calls).toBe(0);
  });

  it("passes only mapped content, not the parent's history, session or metadata", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const { output } = await askParent(wrapChild(child), { question: "mapped question" }, {
      input: "parent-only current turn", sessionId: "parent-session",
      history: [{ role: "user", content: "parent-only previous turn" }, { role: "assistant", content: "parent-only previous answer" }],
      metadata: { privateParentData: "parent-only metadata" }, orgId: "org-1", userId: "user-1", workspaceId: "workspace-1"
    });
    const request = child.requests[0]!;
    expect(request.messages.filter((item) => item.role !== "system")).toEqual([{ role: "user", content: "mapped question", metadata: { runtimeContinuation: "delegation" } }]);
    expect(JSON.stringify(request)).not.toContain("parent-only");
    expect(request.metadata).toEqual({ omegaInputContinuation: "delegation" });
    expect(JSON.stringify(output)).not.toContain("omegaInputContinuation");
    expect(request.metadata?.privateParentData).toBeUndefined();
    expect(output.toolResults[0]?.content).toEqual({ answer: 42 });
  });

  it("resolves a registered child by app and agent id through the existing run path", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const app = createOmega({ providers: [child], agents: [childSpec(child.id)], autoTracing: false });
    const tool = createAgentTool({ name: "ask_child", description: "Ask a registered child.", app, agentId: "child",
      inputSchema, mapInput: (input) => String(input.question), selectOutput });
    const { output } = await askParent(tool);
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { answer: 42 } });
    expect(child.calls).toBe(1);
    expect(child.requests[0]?.messages.filter((item) => item.role === "user")).toEqual([{ role: "user", content: "mapped question", metadata: { runtimeContinuation: "delegation" } }]);
  });

  it("preserves output above 8,000 characters in the result and parent tool message", async () => {
    const value = { answer: "x".repeat(12_000), nested: { values: [1, true, null] } };
    const child = scriptedModel({ id: "child-model", turns: [JSON.stringify(value)] });
    const { output, parent } = await askParent(wrapChild(child));
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: value });
    const message = parent.requests[1]?.messages.find((item) => item.role === "tool");
    expect(JSON.parse(String(message?.content))).toEqual(value);
  });

  it.each([
    ["provider exception", new Error("private child provider failure")],
    ["classifier refusal", { content: "private refusal", decline: { kind: "classifier_refusal", providerReason: "private reason" } }],
    ["blocked content", { content: "", decline: { kind: "content_blocked", providerReason: "private reason" } }],
    ["truncated answer", { content: '{"answer":42}', raw: { stopReason: "max_tokens" } }],
    ["unresolved handoff", { content: '{"answer":42}', handoff: { toAgentId: "other", reason: "private reason" } }]
  ] satisfies Array<[string, Error | ModelResponse]>)("maps child %s to a failed result with a fixed message", async (_name, reply) => {
    const child = scriptedModel({ id: "child-model", turns: [reply] });
    const selector = vi.fn(selectOutput);
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: childSpec(child.id),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: (input) => String(input.question), selectOutput: selector });
    const { output, parent } = await askParent(tool);
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: failure });
    expect(selector).not.toHaveBeenCalled();
    const message = parent.requests[1]?.messages.find((item) => item.role === "tool");
    expect(JSON.parse(String(message?.content))).toEqual({ ok: false, error: failure });
    expect(String(message?.content)).not.toContain("private");
  });

  it("maps a child guardrail refusal to the same failed result without selecting it", async () => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const selector = vi.fn(selectOutput);
    const guarded = agent({ name: "Guarded child", model: child.id, tools: [], guardrails: [{
      id: "block", description: "Test refusal.", severity: "block", stages: ["input"],
      check: () => ({ action: "block", reason: "private guardrail reason" })
    }] });
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.", agent: guarded,
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: () => "mapped question", selectOutput: selector });
    const { output } = await askParent(tool);
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: failure });
    expect(selector).not.toHaveBeenCalled();
    expect(child.calls).toBe(0);
  });

  it.each(["forgiving", "fail_fast"] as const)("respects the child's %s failure disposition", async (disposition) => {
    const child = scriptedModel({ id: "child-model", turns: [
      { toolCalls: [{ id: "child-failure", name: "failing_child_tool", arguments: {} }] },
      '{"answer":42}'
    ] });
    const selector = vi.fn(selectOutput);
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.",
      agent: agent({ name: "Child", model: child.id, reliabilityPolicy: { default: disposition }, tools: [{
        name: "failing_child_tool", description: "Test failure.", inputSchema: { type: "object", properties: {} },
        execute: () => { throw new Error("private child tool failure"); }
      }] }),
      options: { providers: [child], autoTracing: false }, inputSchema, mapInput: () => "mapped question", selectOutput: selector });
    const { output } = await askParent(tool);
    if (disposition === "fail_fast") {
      expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: failure });
      expect(selector).not.toHaveBeenCalled();
      expect(child.calls).toBe(1);
    } else {
      expect(output.toolResults[0]).toMatchObject({ ok: true, content: { answer: 42 } });
      expect(selector).toHaveBeenCalledOnce();
      expect(child.calls).toBe(2);
    }
  });

  it("does not select an answer from a child halted for context review", async () => {
    const child = scriptedModel({ id: "child-model", turns: [{ content: '{"answer":42}',
      toolCalls: [{ id: "child-empty", name: "empty_child_tool", arguments: {} }]
    }] });
    const selector = vi.fn(selectOutput);
    const tool = createAgentTool({ name: "ask_child", description: "Ask child.",
      agent: agent({ name: "Child", model: child.id, tools: [{
        name: "empty_child_tool", description: "Test empty result.", inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true }, execute: () => []
      }] }),
      options: { providers: [child], autoTracing: false, rotDetector: createContextRotDetector({ interactive: false }) },
      inputSchema, mapInput: () => "mapped question", selectOutput: selector });
    const { output } = await askParent(tool);
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: failure });
    expect(selector).not.toHaveBeenCalled();
    expect(child.calls).toBe(1);
  });

  it("masks selector errors rather than leaking child output", async () => {
    const child = scriptedModel({ id: "child-model", turns: ["private invalid JSON"] });
    const { output } = await askParent(wrapChild(child));
    expect(output.toolResults[0]).toMatchObject({ ok: false, content: null, error: failure });
  });

  it.each([false, true])("propagates a parent's abort to the in-flight child (deadline=%s)", async (withDeadline) => {
    const controller = new AbortController();
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    let release!: (value: string) => void;
    let childSignal: AbortSignal | undefined;
    const child = scriptedModel({ id: "child-model", turns: [(request) => {
      childSignal = request.signal;
      began();
      return new Promise<string>((resolve) => { release = resolve; });
    }] });
    const base = wrapChild(child);
    const tool: ToolDefinition = withDeadline ? { ...base, execute: (input, ctx) => base.execute(input, {
      ...ctx, deadlineAtMs: Date.now() + 60_000
    }) } : base;
    const pending = askParent(tool, undefined, undefined, { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("parent cancelled");
    try {
      await started;
      expect(childSignal).toBeDefined();
      if (!withDeadline) expect(childSignal).toBe(controller.signal);
      controller.abort(new Error("parent cancelled"));
      await rejected;
      expect(childSignal?.aborted).toBe(true);
    } finally {
      controller.abort();
      release?.("late child answer");
      await pending.catch(() => undefined);
    }
  });

  it("does not start a child when the caller is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("private cancellation reason"));
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    const tool = wrapChild(child);
    await expect(tool.execute({ question: "mapped" }, context({ signal: controller.signal }))).rejects.toThrow(failure);
    expect(child.calls).toBe(0);
  });

  it("bounds the child by the caller's absolute deadline and preserves caller cancellation", async () => {
    vi.useFakeTimers();
    let release!: (value: string) => void;
    const controller = new AbortController();
    let childSignal: AbortSignal | undefined;
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    const child = scriptedModel({ id: "child-model", turns: [(request) => {
      childSignal = request.signal;
      began();
      return new Promise<string>((resolve) => { release = resolve; });
    }] });
    const tool = wrapChild(child);
    const pending = tool.execute({ question: "mapped" }, context({ signal: controller.signal, deadlineAtMs: Date.now() + 100 }));
    const rejected = expect(pending).rejects.toThrow(failure);
    try {
      await started;
      expect(childSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      expect(childSignal?.aborted).toBe(true);
      expect(controller.signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      controller.abort();
      release?.("late child answer");
      await Promise.resolve(pending).catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it.each(["expired", "non-finite"])("refuses an %s deadline before starting a child", async (kind) => {
    const child = scriptedModel({ id: "child-model", turns: ['{"answer":42}'] });
    await expect(wrapChild(child).execute({ question: "mapped" }, context({
      deadlineAtMs: kind === "expired" ? Date.now() - 1 : Number.NaN
    }))).rejects.toThrow(failure);
    expect(child.calls).toBe(0);
  });
});
