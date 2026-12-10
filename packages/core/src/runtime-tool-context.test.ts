import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createOmega,
  defineTool,
  streamRun,
  type AgentSpec,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput,
  type RuntimeMiddleware,
  type RuntimePendingToolTurn,
  type ToolCall,
  type ToolExecutionContext
} from "./index.js";

// The `runContext` run option, `toolCallId` and `messages` on a tool's context. The sentinel marks the
// client object so a test can search every recorded byte for it; no tool derives anything from it.

class FakeDb {
  readonly marker = "rc-sentinel-7f3a";
  lookup() { return "row"; }
}

interface Seen {
  readonly context: ToolExecutionContext;
  readonly runContext: unknown;
  readonly toolCallId: unknown;
  readonly messages: readonly Message[] | undefined;
}

const USER = "u-test-1";
const call = (id: string, name: string, args: JsonObject = {}): ToolCall => ({ id, name, arguments: args });

function scripted(responses: readonly ModelResponse[], id = "ctx-model"): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

function probeTool(seen: Seen[], name = "probe_tool") {
  return defineTool({
    name,
    description: "Record the context it receives.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute(_input: JsonObject, context: ToolExecutionContext) {
      seen.push({
        context,
        runContext: context.runContext,
        toolCallId: context.toolCallId,
        messages: context.messages
      });
      return { ok: true };
    }
  });
}

const specFor = (model: string, tools: readonly string[] = ["probe_tool"]): AgentSpec => ({
  id: "ctx-agent",
  name: "Ctx",
  instructions: "Use the tool.",
  model,
  tools: [...tools],
  sandbox: { mode: "none" }
});

const oneCall = (id = "c1"): ModelResponse[] => [
  { content: "", toolCalls: [call(id, "probe_tool")] },
  { content: "Done." }
];

function runtimeWith(provider: ModelProvider, seen: Seen[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(probeTool(seen)),
    trace,
    ...extra
  });
  return { runtime, trace };
}

function appWith(provider: ModelProvider, seen: Seen[], extra: Record<string, unknown> = {}) {
  return createOmega({
    providers: [provider],
    tools: [probeTool(seen)],
    agents: [{ id: "ctx-agent", name: "Ctx", instructions: "Use the tool.", model: provider.id, tools: ["probe_tool"] }],
    defaultAgent: "ctx-agent",
    autoTracing: false,
    ...extra
  });
}

const input = { input: "go", userId: USER };

describe("runContext on a tool's context", () => {
  it("a tool reads runContext passed to runtime.run by reference (a class instance with a method)", async () => {
    const seen: Seen[] = [];
    const db = new FakeDb();
    const { runtime } = runtimeWith(scripted(oneCall()), seen);
    await runtime.run(specFor("ctx-model"), input, { runContext: db });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.runContext).toBe(db);
    expect((seen[0]!.runContext as FakeDb).lookup()).toBe("row");
  });

  it("app.run, runJson and session.run forward runContext", async () => {
    const db = new FakeDb();
    const seen: Seen[] = [];
    const app = appWith(scripted([
      { content: "", toolCalls: [call("a1", "probe_tool")] }, { content: "{\"v\":1}" },
      { content: "", toolCalls: [call("b1", "probe_tool")] }, { content: "{\"v\":1}" },
      { content: "", toolCalls: [call("c1", "probe_tool")] }, { content: "{\"v\":1}" }
    ]), seen);
    await app.run("ctx-agent", "go", { runContext: db });
    expect(seen.map((entry) => entry.runContext === db)).toEqual([true]);
    await app.runJson("ctx-agent", "go", { schema: { type: "object", properties: { v: { type: "number" } } }, runContext: db } as never);
    await app.session({ userId: USER }).run("go", { runContext: db });
    expect(seen).toHaveLength(3);
    expect(seen.map((entry) => entry.runContext === db)).toEqual([true, true, true]);
  });

  it("each routed handoff hop sees the same runContext object", async () => {
    const db = new FakeDb();
    const seen: Seen[] = [];
    const script: Record<string, ModelResponse[]> = {
      first: [
        { content: "", toolCalls: [call("f1", "probe_tool")] },
        { content: "passing", toolCalls: [call("f2", "omega_handoff", { agent: "second", reason: "next" })] }
      ],
      second: [{ content: "", toolCalls: [call("s1", "probe_tool")] }, { content: "second final" }]
    };
    const provider: ModelProvider = {
      id: "hop-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const next = script[request.agent.id]?.shift();
        if (next === undefined) throw new Error("unexpected dispatch");
        return next;
      }
    };
    const app = createOmega({
      providers: [provider],
      tools: [probeTool(seen)],
      agents: [
        { id: "first", name: "First", instructions: "x", model: provider.id, handoffs: ["second"], tools: ["probe_tool"] },
        { id: "second", name: "Second", instructions: "x", model: provider.id, tools: ["probe_tool"] }
      ],
      defaultAgent: "first",
      autoTracing: false
    });
    const out = await app.run("first", "go", { runContext: db, maxHandoffs: 2 });
    expect(out.metadata?.handoffChain).toEqual(["first", "second"]);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.runContext).toBe(db);
    expect(seen[1]!.runContext).toBe(db);
  });

  it("streamRun forwards runContext to tools", async () => {
    const db = new FakeDb();
    const seen: Seen[] = [];
    const app = appWith(scripted(oneCall()), seen);
    for await (const _event of streamRun(app, "ctx-agent", "go", { runContext: db })) { /* drain */ }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.runContext).toBe(db);
  });

  it("beforeModel, beforeTool and afterTool middleware see runContext", async () => {
    const db = new FakeDb();
    const seen: Seen[] = [];
    const hooks: Record<string, unknown[]> = { beforeModel: [], beforeTool: [], afterTool: [] };
    const watch: RuntimeMiddleware = {
      name: "watch-context",
      beforeModel: (_request, context) => { hooks["beforeModel"]!.push(context.runContext); },
      beforeTool: (_call, context) => { hooks["beforeTool"]!.push(context.runContext); },
      afterTool: (_event, context) => { hooks["afterTool"]!.push(context.runContext); }
    };
    const { runtime } = runtimeWith(scripted(oneCall()), seen, { middleware: [watch] });
    await runtime.run(specFor("ctx-model"), input, { runContext: db });
    expect(hooks["beforeModel"]!.length).toBeGreaterThan(0);
    expect(hooks["beforeTool"]).toHaveLength(1);
    expect(hooks["afterTool"]).toHaveLength(1);
    for (const values of Object.values(hooks)) for (const value of values) expect(value).toBe(db);
  });
});

describe("toolCallId and messages on a tool's context", () => {
  it("toolCallId equals the model call id for each of two parallel calls", async () => {
    const seen: Seen[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("call-one", "probe_tool"), call("call-two", "probe_tool")] },
      { content: "Done." }
    ]);
    const { runtime } = runtimeWith(provider, seen);
    await runtime.run(specFor("ctx-model"), input);
    expect(seen.map((entry) => entry.toolCallId).sort()).toEqual(["call-one", "call-two"]);
  });

  it("ToolRegistry.execute sets toolCallId from the input call id and leaves it absent without one", async () => {
    const seen: Seen[] = [];
    const registry = new ToolRegistry().register(probeTool(seen));
    await registry.execute("probe_tool", { callId: "direct-1" }, { userId: USER });
    await registry.execute("probe_tool", {}, { userId: USER });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.toolCallId).toBe("direct-1");
    expect(seen[1]!.toolCallId).toBeUndefined();
    const retrying = new ToolRegistry({ toolRetry: { maxAttempts: 2 } } as never).register(probeTool(seen));
    await retrying.execute("probe_tool", {}, { userId: USER });
    expect(seen).toHaveLength(3);
    expect(seen[2]!.toolCallId).toBeUndefined();
  });

  it("messages is a frozen snapshot with the user turn and the assistant tool-call turn; writing to it throws and the run is unchanged", async () => {
    const seen: Seen[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("m1", "probe_tool"), call("m2", "probe_tool")] },
      { content: "Done." }
    ]);
    const { runtime } = runtimeWith(provider, seen);
    const output = await runtime.run(specFor("ctx-model"), { input: "user turn text", userId: USER });
    expect(seen).toHaveLength(2);
    const messages = seen[0]!.messages;
    expect(messages).toBeDefined();
    expect(messages).toBe(seen[1]!.messages);
    const roles = messages!.map((message) => message.role);
    expect(roles).toContain("system");
    expect(roles).toContain("user");
    const assistant = messages!.find((message) => message.role === "assistant");
    expect(assistant?.toolCalls?.map((entry) => entry.id)).toEqual(["m1", "m2"]);
    const user = messages!.find((message) => message.role === "user");
    expect(() => (messages as Message[]).push({ role: "user", content: "x" })).toThrow(TypeError);
    expect(() => { (user as { content: unknown }).content = "changed"; }).toThrow(TypeError);
    expect(() => { (assistant!.toolCalls![0]!.arguments as JsonObject)["x"] = 1; }).toThrow(TypeError);
    const outUser = output.messages.find((message) => message.role === "user");
    expect(outUser?.content).toBe("user turn text");
  });
});

describe("messages and argument redaction", () => {
  it("messages empties tool-call arguments, so a tool cannot read back a value a tool_call guardrail redacted", async () => {
    const original = "original-arg-5c1e";
    const inputs: JsonObject[] = [];
    const transcripts: (readonly Message[] | undefined)[] = [];
    const echo = defineTool({
      name: "echo_tool",
      description: "Record its input and transcript.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      execute(toolInput: JsonObject, context: ToolExecutionContext) {
        inputs.push(toolInput);
        transcripts.push(context.messages);
        return { ok: true };
      }
    });
    const provider = scripted([
      { content: "", toolCalls: [call("r1", "echo_tool", { q: original }), call("r2", "echo_tool", { q: original })] },
      { content: "Done." }
    ]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(echo),
      guardrailChecks: [{ id: "scrub", stages: ["tool_call"], check: () => ({ action: "redact", text: JSON.stringify({ q: "[gone]" }) }) }]
    });
    await runtime.run({ ...specFor("ctx-model", ["echo_tool"]), guardrails: [{ id: "scrub", description: "Scrub.", severity: "block" }] }, input);
    expect(inputs).toEqual([{ q: "[gone]", callId: "r1" }, { q: "[gone]", callId: "r2" }]);
    expect(transcripts).toHaveLength(2);
    const assistant = transcripts[0]?.find((message) => message.role === "assistant");
    expect(assistant?.toolCalls?.map((entry) => entry.id)).toEqual(["r1", "r2"]);
    expect(assistant?.toolCalls?.map((entry) => entry.arguments)).toEqual([{}, {}]);
    expect(JSON.stringify(transcripts)).not.toContain(original);
  });
});

describe("runContext stays out of recorded data", () => {
  it("runContext is not in any recorded trace event", async () => {
    const seen: Seen[] = [];
    const db = new FakeDb();
    const { runtime, trace } = runtimeWith(scripted(oneCall()), seen);
    await runtime.run(specFor("ctx-model"), input, { runContext: db });
    expect(seen[0]!.runContext).toBe(db);
    const events = await trace.list();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(db.marker);
  });

  it("runContext is not in RunOutput, the tool journal or pendingToolTurn", async () => {
    const seen: Seen[] = [];
    const db = new FakeDb();
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const { runtime } = runtimeWith(scripted(oneCall()), seen, { journal: { store, runId: "rc-run" } });
    const output: RunOutput = await runtime.run(specFor("ctx-model"), input, { runContext: db });
    expect(seen[0]!.runContext).toBe(db);
    expect(JSON.stringify(output)).not.toContain(db.marker);
    expect(JSON.stringify(await store.list())).not.toContain(db.marker);

    let pending: RuntimePendingToolTurn | undefined;
    const gatedSeen: Seen[] = [];
    const gated = defineTool({
      name: "gated_tool",
      description: "Needs approval.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { approval: { mode: "always" } },
      execute: (_input: JsonObject, context: ToolExecutionContext) => { gatedSeen.push({ context, runContext: context.runContext, toolCallId: context.toolCallId, messages: context.messages }); return { ok: true }; }
    });
    const provider = scripted([{ content: "", toolCalls: [call("g1", "gated_tool")] }, { content: "Done." }]);
    const paused = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(gated),
      approveTool: () => { throw new Error("Waiting for reviewer."); }
    });
    await expect(paused.run(specFor("ctx-model", ["gated_tool"]), input, {
      runContext: db,
      onToolApprovalPending: ({ index, messages }) => { pending = { index, messages } as RuntimePendingToolTurn; }
    })).rejects.toThrow("Waiting for reviewer.");
    expect(pending).toBeDefined();
    expect(JSON.stringify(pending)).not.toContain(db.marker);
  });

  it("runContext is not in provider request metadata", async () => {
    const seen: Seen[] = [];
    const db = new FakeDb();
    const provider = scripted(oneCall());
    const { runtime } = runtimeWith(provider, seen);
    await runtime.run(specFor("ctx-model"), input, { runContext: db });
    expect(seen[0]!.runContext).toBe(db);
    expect(provider.seen.length).toBeGreaterThan(1);
    for (const request of provider.seen) expect(JSON.stringify(request)).not.toContain(db.marker);
  });
});

describe("runContext validation and absence", () => {
  it("a non-object runContext (string, array, null) rejects with invalid_run_context before any model call", async () => {
    const seen: Seen[] = [];
    const provider = scripted(oneCall());
    const { runtime } = runtimeWith(provider, seen);
    // A valid object is delivered first, so this fails at a base without the option.
    await runtime.run(specFor("ctx-model"), input, { runContext: new FakeDb() });
    expect(seen).toHaveLength(1);
    const calls = provider.seen.length;
    for (const bad of ["text", ["a"], null]) {
      await expect(runtime.run(specFor("ctx-model"), input, { runContext: bad as never })).rejects.toMatchObject({
        name: "TypeError",
        code: "invalid_run_context",
        message: "runContext must be an object that is not null or an array."
      });
    }
    expect(provider.seen.length).toBe(calls);
  });

  it("absent runContext leaves no runContext key on tool and middleware contexts", async () => {
    const seen: Seen[] = [];
    const contexts: object[] = [];
    const watch: RuntimeMiddleware = { name: "watch", beforeTool: (_call, context) => { contexts.push(context); } };
    const { runtime } = runtimeWith(scripted(oneCall("absent-1")), seen, { middleware: [watch] });
    await runtime.run(specFor("ctx-model"), input);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.toolCallId).toBe("absent-1");
    expect(Object.hasOwn(seen[0]!.context, "runContext")).toBe(false);
    expect(contexts).toHaveLength(1);
    expect(Object.hasOwn(contexts[0]!, "runContext")).toBe(false);
  });

  it("a resumed pendingToolTurn without runContext runs the tool with runContext absent; with one, the tool sees the new object", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const seen: Seen[] = [];
    let suspend = true;
    const gated = defineTool({
      name: "gated_tool",
      description: "Needs approval.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { approval: { mode: "always" } },
      execute: (_input: JsonObject, context: ToolExecutionContext) => {
        seen.push({ context, runContext: context.runContext, toolCallId: context.toolCallId, messages: context.messages });
        return { ok: true };
      }
    });
    const build = (resumed = false) => new OmegaRuntime({
      providers: new ProviderRegistry().register(scripted(resumed
        ? [{ content: "Done." }]
        : [{ content: "", toolCalls: [call("g1", "gated_tool")] }, { content: "Done." }])),
      tools: new ToolRegistry().register(gated),
      journal: { store, runId: "resume-run" },
      approveTool: () => {
        if (suspend) throw new Error("Waiting for reviewer.");
        return { approved: true };
      }
    });
    let saved: RuntimePendingToolTurn | undefined;
    await expect(build().run(specFor("ctx-model", ["gated_tool"]), input, {
      runContext: new FakeDb(),
      onToolApprovalPending: ({ index, messages }) => { saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow("Waiting for reviewer.");
    expect(saved).toBeDefined();
    suspend = false;
    await build(true).run(specFor("ctx-model", ["gated_tool"]), input, { pendingToolTurn: saved! });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.toolCallId).toBe("g1");
    expect(Object.hasOwn(seen[0]!.context, "runContext")).toBe(false);

    const again = new FakeDb();
    const store2 = new InMemoryOmegaDurableTaskJournalStore();
    suspend = true;
    const build2 = (resumed = false) => new OmegaRuntime({
      providers: new ProviderRegistry().register(scripted(resumed
        ? [{ content: "Done." }]
        : [{ content: "", toolCalls: [call("g2", "gated_tool")] }, { content: "Done." }])),
      tools: new ToolRegistry().register(gated),
      journal: { store: store2, runId: "resume-run-2" },
      approveTool: () => {
        if (suspend) throw new Error("Waiting for reviewer.");
        return { approved: true };
      }
    });
    let saved2: RuntimePendingToolTurn | undefined;
    await expect(build2().run(specFor("ctx-model", ["gated_tool"]), input, {
      onToolApprovalPending: ({ index, messages }) => { saved2 = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn; }
    })).rejects.toThrow("Waiting for reviewer.");
    suspend = false;
    await build2(true).run(specFor("ctx-model", ["gated_tool"]), input, { pendingToolTurn: saved2!, runContext: again });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.runContext).toBe(again);
  });
});
