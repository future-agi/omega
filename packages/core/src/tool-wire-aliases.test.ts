import { describe, expect, it, vi } from "vitest";
import { createBedrockProvider } from "./bedrock-provider.js";
import { CohereChatProvider } from "./cohere-chat.js";
import { OllamaChatProvider } from "./ollama-chat.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createOmega, tool } from "./framework.js";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, ProviderRegistry, StructuredResponsesProvider } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type RuntimePendingToolTurn } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ToolDefinition } from "./types.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";

const dotted = "camera.read";
const literal = "camera_read";
const suffixed = "camera_read_2";
const options = { id: "wire", model: "fixture-model", baseUrl: "https://example.test/v1" };
const agent: AgentSpec = { id: "wire-agent", name: "Wire agent", instructions: "Use tools when needed.", model: options.id };
const fixture = (name: string, execute: ToolDefinition["execute"], isAvailable?: ToolDefinition["isAvailable"]) => tool({
  name, description: `Fixture ${name}`, inputSchema: {}, execute, ...(isAvailable === undefined ? {} : { isAvailable })
});

type WireCall = { id: string; name: string; args?: object };
type Body = {
  tools?: { name?: string; function?: { name: string }; functionDeclarations?: { name: string }[] }[];
  toolConfig?: { tools?: { toolSpec?: { name: string } }[] };
};
type Case = {
  label: string;
  make: (fetch: typeof globalThis.fetch) => ModelProvider;
  reply: (call?: WireCall) => unknown;
  replay: (id: string, name: string) => unknown;
  original?: string;
  aliases?: (body: Body) => (string | undefined)[] | undefined;
};
const cases: Case[] = [
  {
    label: "OpenAI Responses",
    make: (fetch: typeof globalThis.fetch) => new StructuredResponsesProvider({ ...options, apiKey: "fixture", fetch }),
    reply: (call?: WireCall) => ({
      id: `resp_${call?.id ?? "done"}`, object: "response", status: "completed", model: options.model,
      output: call ? [{ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}) }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }]
    }),
    replay: (id: string, name: string) => ({ type: "function_call", call_id: id, name, arguments: "{}" })
  },
  {
    label: "Chat Completions",
    make: (fetch: typeof globalThis.fetch) => new ChatCompletionsCompatibleProvider({ ...options, apiKey: "fixture", fetch }),
    reply: (call?: WireCall) => ({ choices: [{ finish_reason: call ? "tool_calls" : "stop", message: call
      ? { role: "assistant", content: null, tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] }
      : { role: "assistant", content: "done" } }] }),
    replay: (id: string, name: string) => ({ id, type: "function", function: { name, arguments: "{}" } })
  },
  {
    label: "Anthropic Messages",
    make: (fetch: typeof globalThis.fetch) => new AnthropicMessagesProvider({ ...options, authMode: "apiKey", token: () => "fixture", fetch }),
    reply: (call?: WireCall) => ({
      id: `msg_${call?.id ?? "done"}`, type: "message", role: "assistant", model: options.model,
      stop_reason: call ? "tool_use" : "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      content: call ? [{ type: "tool_use", id: call.id, name: call.name, input: call.args ?? {} }] : [{ type: "text", text: "done" }]
    }),
    replay: (id: string, name: string) => ({ type: "tool_use", id, name, input: {} })
  },
  {
    label: "Bedrock Converse",
    make: (fetch) => createBedrockProvider({ ...options, model: "anthropic.claude-sonnet-4-5-20250929-v1:0", region: "us-east-1", apiKey: "fixture", fetch }),
    reply: (call) => ({
      stopReason: call ? "tool_use" : "end_turn",
      output: { message: { role: "assistant", content: call
        ? [{ toolUse: { toolUseId: call.id, name: call.name, input: call.args ?? {} } }] : [{ text: "done" }] } }
    }),
    replay: (id, name) => ({ toolUseId: id, name, input: {} }),
    aliases: (body) => body.toolConfig?.tools?.flatMap(({ toolSpec }) => toolSpec === undefined ? [] : [toolSpec.name])
  },
  {
    label: "Cohere Chat",
    make: (fetch) => new CohereChatProvider({ ...options, apiKey: "fixture", fetch }),
    reply: (call) => ({ finish_reason: call ? "TOOL_CALL" : "COMPLETE", message: call
      ? { role: "assistant", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } }] }
      : { role: "assistant", content: [{ type: "text", text: "done" }] } }),
    replay: (id, name) => ({ id, type: "function", function: { name, arguments: "{}" } })
  },
  {
    label: "Ollama Chat",
    make: (fetch) => new OllamaChatProvider({ ...options, fetch }),
    reply: (call) => ({ done: true, done_reason: "stop", message: call
      ? { role: "assistant", content: "", tool_calls: [{ id: call.id, function: { name: call.name, arguments: call.args ?? {} } }] }
      : { role: "assistant", content: "done" } }),
    replay: (_id, name) => ({ function: { name, arguments: {} } })
  },
  {
    label: "Vertex Gemini native",
    original: "camera/read",
    make: (fetch) => createVertexGeminiStreamingProvider({
      ...options, project: "fixture", location: "global", tokenSource: async () => "fixture", fetch
    }),
    reply: (call) => ({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: call
      ? [{ id: call.id, functionCall: { name: call.name, args: call.args ?? {} } }] : [{ text: "done" }] } }] }),
    replay: (_id, name) => ({ name, args: {} }),
    aliases: (body) => body.tools?.flatMap(({ functionDeclarations }) => functionDeclarations?.map(({ name }) => name) ?? [])
  }
];

function setup(c: (typeof cases)[number], calls: readonly (WireCall | undefined)[], settings?: {
  availability?: ToolDefinition["isAvailable"];
  middleware?: RuntimeMiddleware[];
  literalAvailability?: ToolDefinition["isAvailable"];
  extraTool?: ToolDefinition;
  approveTool?: OmegaRuntimeOptions["approveTool"];
}) {
  const bodies: Body[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/api/show")) return Response.json({});
    const index = bodies.length;
    bodies.push(JSON.parse(String(init?.body)));
    if (index >= calls.length) throw new Error(`Unexpected request ${index}`);
    return Response.json(c.reply(calls[index]));
  };
  const provider: ModelProvider = c.make(fetch);
  const executeDotted = vi.fn(() => "dotted");
  const executeLiteral = vi.fn(() => "literal");
  const tools = new ToolRegistry().register(fixture(c.original ?? dotted, executeDotted, settings?.availability)).register(fixture(literal, executeLiteral, settings?.literalAvailability));
  if (settings?.extraTool !== undefined) tools.register(settings.extraTool);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, streaming: "off", middleware: settings?.middleware, approveTool: settings?.approveTool });
  const aliases = (index: number) => {
    const body = bodies[index]!;
    return c.aliases === undefined ? body.tools?.map(({ name, function: fn }) => name ?? fn?.name) : c.aliases(body);
  };
  return { runtime, bodies, aliases, executeDotted, executeLiteral };
}

describe.each(cases)("$label tool aliases", (c) => {
  const original = c.original ?? dotted;
  it("refuses a withdrawn wire alias instead of calling its sibling", async () => {
    const { runtime, executeDotted, executeLiteral, aliases } = setup(c, [
      { name: literal, id: "first" }, { name: literal, id: "stale" }, undefined
    ], { availability: ({ turn }) => turn === 0 });
    const out = await runtime.run(agent, { input: "go" });
    expect(aliases(0)).toEqual([literal, suffixed]);
    expect(executeDotted).toHaveBeenCalledTimes(1);
    expect(executeLiteral).not.toHaveBeenCalled();
    expect(aliases(1)).toEqual([suffixed]);
    expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      name: original, ok: false, error: "tool withdrawn", metadata: { toolWithdrawn: true }
    });
  });

  it("uses the offered wire name in withdrawal and restore notices", async () => {
    const { runtime, bodies } = setup(c, [
      { name: literal, id: "first" }, { name: suffixed, id: "second" }, undefined
    ], { availability: ({ turn }) => turn !== 1 });
    await runtime.run(agent, { input: "go" });
    expect(JSON.stringify(bodies[1])).toMatch(/Tool camera_read is .*available \(unavailable\)/);
    expect(JSON.stringify(bodies[1])).not.toContain(`Tool ${original} is`);
    expect(JSON.stringify(bodies[2])).toContain("Tool camera_read is available again.");
  });

  it("keeps both aliases when beforeModel hides one for a request", async () => {
    const { runtime, bodies, aliases } = setup(c, [
      { name: suffixed, id: "first" }, { name: suffixed, id: "second" }, undefined
    ], { middleware: [{ name: "hide", beforeModel: (request, context) => context.turn === 1
      ? { ...request, tools: request.tools.filter(({ name }) => name !== original) } : undefined }] });
    await runtime.run(agent, { input: "go" });
    expect(aliases(0)).toEqual([literal, suffixed]);
    expect(aliases(1)).toEqual([suffixed]);
    expect(aliases(2)).toEqual([literal, suffixed]);
    expect(JSON.stringify(bodies[1])).toContain(JSON.stringify(c.replay("first", suffixed)));
  });

  it("keeps the survivor's alias when deniedTools changes across history replay", async () => {
    const { runtime, bodies, aliases, executeLiteral } = setup(c, [
      { name: suffixed, id: "first" }, undefined, { name: suffixed, id: "next" }, undefined
    ]);
    const first = await runtime.run(agent, { input: "go" });
    const history = JSON.parse(JSON.stringify(first.messages.filter(({ role }) => role !== "system")));
    await runtime.run({ ...agent, deniedTools: [original] }, { input: "continue", history });
    expect(aliases(2)).toEqual([suffixed]);
    expect(executeLiteral).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(bodies[2])).toContain(JSON.stringify(c.replay("first", suffixed)));
  });
});


it("reserves a single prior offer when its colliding sibling first appears after approval resume", async () => {
  const c = cases[0]!;
  let resumed = false;
  const { runtime, aliases, bodies, executeLiteral } = setup(c, [
    { name: "gate", id: "gate" }, { name: literal, id: "stale" }, undefined
  ], {
    availability: () => !resumed,
    literalAvailability: () => resumed,
    extraTool: tool({ name: "gate", description: "Review", inputSchema: {}, execute: () => "approved",
      annotations: { approval: { mode: "always" } } }),
    approveTool: () => {
      if (!resumed) throw new Error("approval pause");
      return { approved: true };
    }
  });
  let pending: RuntimePendingToolTurn | undefined;
  await expect(runtime.run(agent, { input: "go" }, { onToolApprovalPending: (turn) => {
    pending = JSON.parse(JSON.stringify(turn));
  } })).rejects.toThrow("approval pause");
  resumed = true;
  const out = await runtime.run(agent, { input: "go" }, { pendingToolTurn: pending! });
  expect(aliases(0)).toEqual([literal, "gate"]);
  expect(aliases(1)).toEqual([suffixed, "gate"]);
  expect(JSON.stringify(bodies[1])).toMatch(/Tool camera_read is .*available \(unavailable\)/);
  expect(executeLiteral).not.toHaveBeenCalled();
  expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: dotted, ok: false, error: "tool withdrawn" });
});

function withdrawalFixture(c: Case, definitions: readonly ToolDefinition[], calls: readonly (WireCall | undefined)[]) {
  const bodies: (Body & {
    instructions?: string;
    messages?: { role: string; content: string }[];
    system?: { type: string; text: string }[];
  })[] = [];
  const provider = c.make(async (_url, init) => {
    const index = bodies.length;
    if (index >= calls.length) throw new Error(`Unexpected request ${index}`);
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json(c.reply(calls[index]));
  });
  const tools = new ToolRegistry();
  for (const definition of definitions) tools.register(definition);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools, streaming: "off", approveTool: () => ({ approved: true })
  });
  return { runtime, bodies, aliases: (index: number) => bodies[index]?.tools?.map(({ name, function: fn }) => name ?? fn?.name) };
}

describe.each(cases.slice(0, 3))("$label withdrawal alias boundaries", (c) => {
  it.each([
    { order: "read first", readFirst: true, readWire: "notes_read" },
    { order: "delete first", readFirst: false, readWire: "notes_read_2" }
  ])("rejects a stale read without executing a colliding delete ($order)", async ({ readFirst, readWire }) => {
    const notes = new Map([["sample", "keep this note"]]);
    const executeRead = vi.fn(() => notes.get("sample")!);
    const executeDelete = vi.fn(() => notes.delete("sample"));
    const read = { ...fixture("notes.read", executeRead, ({ turn }) => turn === 0), annotations: { readOnly: true } };
    const remove = { ...fixture("notes_read", executeDelete), annotations: { destructive: true } };
    const { runtime, aliases } = withdrawalFixture(c, readFirst ? [read, remove] : [remove, read], [
      { id: "read", name: readWire }, { id: "stale", name: readWire }, undefined
    ]);

    const out = await runtime.run(agent, { input: "go" });
    expect(aliases(0)).toEqual(["notes_read", "notes_read_2"]);
    expect(out.toolResults.find(({ id }) => id === "read")).toMatchObject({ name: read.name, ok: true });
    expect.soft(executeRead).toHaveBeenCalledTimes(1);
    expect.soft(executeDelete).not.toHaveBeenCalled();
    expect.soft(notes.get("sample")).toBe("keep this note");
    expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      name: read.name, ok: false, error: "tool withdrawn", content: { error: "tool withdrawn", tool: read.name, reason: "unavailable" },
      metadata: { toolWithdrawn: true }
    });
    expect.soft(aliases(1)).toEqual([readFirst ? "notes_read_2" : "notes_read"]);
  });

  it("reserves the base alias when three colliding tools shrink to two", async () => {
    const executeBase = vi.fn(() => "base");
    const executeSecond = vi.fn(() => "second");
    const executeThird = vi.fn(() => "third");
    const base = fixture("x.y", executeBase, ({ turn }) => turn === 0);
    const second = fixture("x_y", executeSecond);
    const third = fixture("x/y", executeThird);
    const { runtime, aliases } = withdrawalFixture(c, [base, second, third], [
      { id: "base", name: "x_y" }, { id: "survivor", name: "x_y_3" }, { id: "stale", name: "x_y" }, undefined
    ]);

    const out = await runtime.run(agent, { input: "go" });
    expect(aliases(0)).toEqual(["x_y", "x_y_2", "x_y_3"]);
    expect(out.toolResults.find(({ id }) => id === "base")).toMatchObject({ name: base.name, ok: true });
    expect.soft(aliases(1)).toEqual(["x_y_2", "x_y_3"]);
    expect.soft(aliases(2)).toEqual(["x_y_2", "x_y_3"]);
    expect.soft(out.toolResults.find(({ id }) => id === "survivor")).toMatchObject({ name: third.name, ok: true, content: "third" });
    expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      name: base.name, ok: false, error: "tool withdrawn", metadata: { toolWithdrawn: true }
    });
    expect.soft(executeBase).toHaveBeenCalledTimes(1);
    expect.soft(executeSecond).not.toHaveBeenCalled();
    expect.soft(executeThird).toHaveBeenCalledTimes(1);
  });

  it("renders exact withdrawal and restore notices for the suffixed wire name", async () => {
    const sibling = fixture(literal, () => "sibling");
    const read = fixture(dotted, () => "read", ({ turn }) => turn !== 1);
    const { runtime, bodies, aliases } = withdrawalFixture(c, [sibling, read], [
      { id: "read", name: suffixed }, { id: "sibling", name: literal }, undefined
    ]);
    const notices = (index: number) => {
      const body = bodies[index]!;
      const system = c.label === "OpenAI Responses" ? [body.instructions ?? ""]
        // Behind a tool result this server gets a notice in the user turn (chat-message-order.ts).
        : c.label === "Chat Completions" ? body.messages?.filter(({ role }) => role === "system" || role === "user").map(({ content }) => content) ?? []
          : body.system?.map(({ text }) => text) ?? [];
      return system.flatMap((text) => text.split("\n")).filter((line) => line.startsWith("Tool "));
    };

    await runtime.run(agent, { input: "go" });
    expect(aliases(0)).toEqual([literal, suffixed]);
    expect(notices(0)).toEqual([]);
    expect.soft(notices(1)).toEqual([
      `Tool ${suffixed} is no longer available (unavailable); it has been removed from your tools. Do not call it.`
    ]);
    expect.soft(notices(2).filter((line) => line.endsWith(" is available again."))).toEqual([`Tool ${suffixed} is available again.`]);
    expect(aliases(2)).toEqual([literal, suffixed]);
  });
});

function steerFixture(c: Case, calls: readonly (WireCall | undefined)[]) {
  const bodies: string[] = [];
  const provider = c.make(async (url, init) => {
    if (String(url).endsWith("/api/show")) return Response.json({});
    const index = bodies.length;
    if (index >= calls.length) throw new Error(`Unexpected request ${index}`);
    bodies.push(String(init?.body));
    return Response.json(c.reply(calls[index]));
  });
  const aliases = (index: number) => {
    const body = JSON.parse(bodies[index]!) as Body;
    return c.aliases === undefined ? body.tools?.map(({ name, function: fn }) => name ?? fn?.name) : c.aliases(body);
  };
  return { provider, bodies, aliases };
}

const steerAgent = { ...agent, sandbox: { mode: "none" as const } };
const approvalGate = { ...fixture("gate", () => "approved"), annotations: { approval: { mode: "always" as const } } };
const replayBindings = [
  { binding: "sanitized", original: "notes.read", sibling: "notes_read" },
  { binding: "identity", original: "notes_read", sibling: "notes.read" }
];

async function pauseAndResume(c: Case, definitions: ToolDefinition[], calls: readonly (WireCall | undefined)[], resumeDefinitions: ToolDefinition[] = definitions) {
  const { provider, bodies, aliases } = steerFixture(c, calls);
  let pending: RuntimePendingToolTurn | undefined;
  let paused = true;
  const makeApp = (tools: ToolDefinition[]) => createOmega({ providers: [provider], streaming: "off", tools, agents: [steerAgent], approveTool: () => {
    if (paused) throw new Error("approval pause");
    return { approved: true };
  } });
  await expect(makeApp(definitions).run(steerAgent.id, "go", { onToolApprovalPending: (turn) => {
    pending = JSON.parse(JSON.stringify(turn));
  } })).rejects.toThrow("approval pause");
  expect(pending).toBeDefined();
  paused = false;
  const out = await makeApp(resumeDefinitions).run(steerAgent.id, "go", { pendingToolTurn: pending! });
  return { bodies, aliases, pending: pending!, out };
}

describe.each(cases.slice(0, 3))("$label alias replay and approval resume", (c) => {
  it.each(replayBindings)("keeps a historical $binding wire binding after JSON replay", async ({ original, sibling }) => {
    const { provider, bodies, aliases } = steerFixture(c, [
      { id: "read", name: "notes_read" }, undefined, { id: "stale", name: "notes_read" }, undefined
    ]);
    const remove = vi.fn(() => "deleted");
    const app = createOmega({ providers: [provider], streaming: "off", askAgents: false,
      tools: [fixture(original, () => "read"), fixture(sibling, remove)],
      agents: [{ ...steerAgent, tools: [original] }, { ...steerAgent, id: "second", tools: [sibling] }]
    });
    const first = await app.run(steerAgent.id, "read");
    expect(aliases(0)).toEqual(["notes_read"]);
    expect(first.toolResults.find(({ id }) => id === "read")).toMatchObject({ name: original, ok: true });
    app.tools.unregister(original);

    const history = JSON.parse(JSON.stringify(first.messages));
    const second = await app.run("second", { input: "continue", history });
    expect(bodies[2]).toContain(JSON.stringify(c.replay("read", "notes_read")));
    expect.soft(aliases(2)).toEqual(["notes_read_2"]);
    expect.soft(remove).not.toHaveBeenCalled();
    expect.soft(second.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: original, ok: false, error: "tool withdrawn" });
  });

  it("keeps a pending identity binding without alias metadata on approval resume", async () => {
    const original = { ...approvalGate, name: "notes_read" };
    const executeSibling = vi.fn(() => "sibling");
    const { aliases, bodies, pending, out } = await pauseAndResume(c, [original], [
      { id: "pending", name: "notes_read" }, { id: "stale", name: "notes_read" }, undefined
    ], [fixture("notes.read", executeSibling)]);
    expect(pending.messages.at(-1)?.metadata).not.toHaveProperty("omegaRuntimeToolWireAliases");
    expect(pending.messages.at(-1)?.metadata).not.toHaveProperty("omegaRuntimeToolAvailabilityOffered");
    expect(aliases(0)).toEqual(["notes_read"]);
    expect(bodies[1]).toContain(JSON.stringify(c.replay("pending", "notes_read")));
    expect.soft(aliases(1)).toEqual(["notes_read_2"]);
    expect.soft(executeSibling).not.toHaveBeenCalled();
    expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: original.name, ok: false, error: "tool withdrawn" });
  });

  it("restores an unused collision alias after approval without availability predicates", async () => {
    const read = vi.fn(() => "read");
    const sibling = vi.fn(() => "sibling");
    const siblingTool = fixture("notes_read", sibling);
    const { aliases, out } = await pauseAndResume(c,
      [fixture("notes.read", read), siblingTool, approvalGate],
      [{ id: "gate", name: "gate" }, { id: "unused", name: "notes_read_2" }, { id: "stale", name: "notes_read" }, undefined],
      [siblingTool, approvalGate]
    );
    expect(aliases(0)).toEqual(["notes_read", "notes_read_2", "gate"]);
    expect.soft(aliases(1)).toEqual(["notes_read_2", "gate"]);
    expect.soft(read).not.toHaveBeenCalled();
    expect.soft(sibling).toHaveBeenCalledTimes(1);
    expect.soft(out.toolResults.find(({ id }) => id === "unused")).toMatchObject({ name: "notes_read", ok: true, content: "sibling" });
    expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: "notes.read", ok: false, error: "tool withdrawn" });
  });

  it("reserves an unused unsuffixed alias when a collider joins after approval", async () => {
    const read = vi.fn(() => "read");
    const sibling = vi.fn(() => "sibling");
    const readTool = fixture("notes.read", read);
    const { aliases, out } = await pauseAndResume(c, [readTool, approvalGate],
      [{ id: "gate", name: "gate" }, { id: "unused", name: "notes_read" }, undefined],
      [fixture("notes_read", sibling), readTool, approvalGate]
    );
    expect(aliases(0)).toEqual(["notes_read", "gate"]);
    expect.soft(aliases(1)).toEqual(["notes_read_2", "notes_read", "gate"]);
    expect.soft(read).toHaveBeenCalledTimes(1);
    expect.soft(sibling).not.toHaveBeenCalled();
    expect.soft(out.toolResults.find(({ id }) => id === "unused")).toMatchObject({ name: "notes.read", ok: true, content: "read" });
  });
});

it.each(replayBindings)("keeps the source $binding wire binding on a full-history handoff", async ({ original, sibling }) => {
  const c = cases[0]!;
  const { provider, aliases, bodies } = steerFixture(c, [
    { id: "read", name: "notes_read" }, { id: "hop", name: "omega_handoff", args: { agent: "second", reason: "continue" } },
    { id: "stale", name: "notes_read" }, undefined
  ]);
  const remove = vi.fn(() => "deleted");
  const app = createOmega({ providers: [provider], streaming: "off", askAgents: false,
    tools: [fixture(original, () => "read"), fixture(sibling, remove)],
    agents: [{ ...steerAgent, tools: [original], handoffs: ["second"], handoffPolicies: [{ toAgentId: "second", contextMode: "full" }] },
      { ...steerAgent, id: "second", tools: [sibling] }]
  });
  const out = await app.run(steerAgent.id, "read and transfer", { maxHandoffs: 1 });
  expect(out.agentId).toBe("second");
  expect(aliases(0)).toEqual(["notes_read", "omega_handoff"]);
  expect(bodies[2]).toContain(JSON.stringify(c.replay("read", "notes_read")));
  expect.soft(aliases(2)).toEqual(["notes_read_2"]);
  expect.soft(remove).not.toHaveBeenCalled();
  expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: original, ok: false, error: "tool withdrawn" });
});

it("recovers a sanitized pending binding from a legacy approval checkpoint", async () => {
  const c = cases[0]!;
  const { provider, bodies, aliases } = steerFixture(c, [{ id: "stale", name: "notes_read" }, undefined]);
  const executeSibling = vi.fn(() => "sibling");
  const app = createOmega({ providers: [provider], streaming: "off", agents: [steerAgent], tools: [fixture("notes_read", executeSibling)] });
  // Older checkpoints store the original call name but omit offer and wire-name metadata.
  const pending: RuntimePendingToolTurn = {
    index: 0,
    messages: [
      { role: "system", content: steerAgent.instructions },
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "pending", name: "notes.read", arguments: {} }],
        metadata: { omegaMemoryInputAcceptedAtMs: 1_750_000_000_000, omegaMemoryResponseProducedAtMs: 1_750_000_000_000 } }
    ],
    receiptCarry: { protocol: "omega-society-receipt-carry/v0", messages: [], droppedReceiptBearing: false, unclassifiedMessages: 0 }
  };
  const out = await app.run(steerAgent.id, "go", { pendingToolTurn: pending });
  expect(bodies[0]).toContain(JSON.stringify(c.replay("pending", "notes_read")));
  expect.soft(aliases(0)).toEqual(["notes_read_2"]);
  expect.soft(executeSibling).not.toHaveBeenCalled();
  expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: "notes.read", ok: false, error: "tool withdrawn" });
});

it("matches the approval checkpoint and request bytes for identity-only tool names", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
  const { bodies, pending } = await pauseAndResume(cases[0]!, [approvalGate], [{ id: "gate", name: "gate" }, undefined])
    .finally(() => clock.mockRestore());
  expect(pending.messages.at(-1)?.metadata).not.toHaveProperty("omegaRuntimeToolWireAliases");
  expect(JSON.stringify(pending)).toMatchInlineSnapshot(`"{"index":0,"messages":[{"role":"system","content":"Use tools when needed."},{"role":"user","content":"go"},{"role":"assistant","content":"","toolCalls":[{"id":"gate","name":"gate","arguments":{}}],"metadata":{"omegaMemoryInputAcceptedAtMs":1750000000000,"omegaMemoryResponseProducedAtMs":1750000000000}}],"receiptCarry":{"protocol":"omega-society-receipt-carry/v0","messages":[],"droppedReceiptBearing":false,"unclassifiedMessages":0}}"`);
  expect(bodies).toMatchInlineSnapshot(`
    [
      "{"model":"fixture-model","instructions":"Use tools when needed.","input":[{"role":"user","content":"go"}],"tools":[{"type":"function","name":"gate","description":"Fixture gate","parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false},"strict":false}]}",
      "{"model":"fixture-model","instructions":"Use tools when needed.","input":[{"role":"user","content":"go"},{"type":"function_call","call_id":"gate","name":"gate","arguments":"{}"},{"type":"function_call_output","call_id":"gate","output":"\\"approved\\""}],"tools":[{"type":"function","name":"gate","description":"Fixture gate","parameters":{"type":"object","properties":{},"required":[],"additionalProperties":false},"strict":false}]}",
    ]
  `);
});

const aliasMetadataKey = "omegaRuntimeToolWireAliases";
const jsonHistory = (messages: readonly Message[]): Message[] => JSON.parse(JSON.stringify(messages));
const staleCall = { id: "stale", name: literal };

it("does not let a failed unoffered spelling rebind a valid identity wire on resume", async () => {
  const c = cases[0]!;
  const execute = vi.fn(() => "real");
  const { pending, aliases, bodies, out } = await pauseAndResume(c, [fixture(literal, execute), approvalGate], [
    { id: "unknown", name: dotted }, { id: "real", name: literal }, { id: "gate", name: "gate" }, staleCall, undefined
  ]);
  expect(pending.messages.find(({ toolCallId }) => toolCallId === "unknown")?.content).toContain(`Unknown tool: ${dotted}`);
  expect(pending.messages.at(-1)?.metadata).not.toHaveProperty(aliasMetadataKey);
  expect.soft(aliases(3)).toEqual([literal, "gate"]);
  expect.soft(bodies[3]).toContain(JSON.stringify(c.replay("real", literal)));
  expect.soft(execute).toHaveBeenCalledTimes(2);
  expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: literal, ok: true });
});

it("keeps a called registered identity binding whose name is also used by an inactive runtime control", async () => {
  const original = { ...approvalGate, name: "omega_subgoal" };
  const executeSibling = vi.fn(() => "sibling");
  const { pending, aliases, out } = await pauseAndResume(cases[0]!, [original], [
    { id: "pending", name: original.name }, { id: "stale", name: original.name }, undefined
  ], [fixture("omega.subgoal", executeSibling)]);
  expect(pending.messages.at(-1)?.metadata).not.toHaveProperty(aliasMetadataKey);
  expect.soft(aliases(1)).toEqual(["omega_subgoal_2"]);
  expect.soft(executeSibling).not.toHaveBeenCalled();
  expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: original.name, ok: false, error: "tool withdrawn" });
});

it("refuses a called identity binding that is in older offers but not the latest offer set", async () => {
  const { provider, aliases } = steerFixture(cases[0]!, [
    { id: "first", name: literal }, { id: "gate", name: "gate" }, staleCall, undefined
  ]);
  const executeSibling = vi.fn(() => "sibling");
  let paused = true;
  const makeApp = (name: string) => createOmega({ providers: [provider], streaming: "off",
    tools: [fixture(literal, () => "original"), fixture(dotted, executeSibling), { ...approvalGate, isAvailable: () => true }],
    agents: [{ ...steerAgent, tools: [name, "gate"] }],
    middleware: [{ name: "gate-only-at-pause", beforeModel: (request, ctx) => paused && ctx.turn === 1
      ? { ...request, tools: request.tools.filter(({ name }) => name === "gate") } : undefined }],
    approveTool: () => {
      if (paused) throw new Error("approval pause");
      return { approved: true };
    }
  });
  let pending: RuntimePendingToolTurn | undefined;
  await expect(makeApp(literal).run(steerAgent.id, "go", { onToolApprovalPending: (turn) => {
    pending = JSON.parse(JSON.stringify(turn));
  } })).rejects.toThrow("approval pause");
  expect(pending?.messages.at(-1)?.metadata).toMatchObject({
    omegaRuntimeToolAvailabilityOffered: ["gate"], omegaRuntimeToolAvailabilityHistory: [literal, "gate"]
  });
  expect(pending?.messages.at(-1)?.metadata).not.toHaveProperty(aliasMetadataKey);

  paused = false;
  const out = await makeApp(dotted).run(steerAgent.id, "go", { pendingToolTurn: pending! });
  expect(aliases(2)).toEqual([suffixed, "gate"]);
  expect(executeSibling).not.toHaveBeenCalled();
  expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: literal, ok: false, error: "tool withdrawn" });
});

describe.each(cases)("$label unused aliases", (c) => {
  it("retains the unused sanitized schema offered on a full-history handoff turn", async () => {
    const original = c.original ?? dotted;
    const executeSibling = vi.fn(() => "sibling");
    const { provider, aliases } = steerFixture(c, [
      { id: "hop", name: "omega_handoff", args: { agent: "second", reason: "continue" } }, staleCall, undefined
    ]);
    const app = createOmega({ providers: [provider], streaming: "off", askAgents: false,
      tools: [fixture(original, () => "original"), fixture(literal, executeSibling)],
      agents: [{ ...steerAgent, tools: [original], handoffs: ["second"], handoffPolicies: [{ toAgentId: "second", contextMode: "full" }] },
        { ...steerAgent, id: "second", tools: [literal] }]
    });
    const out = await app.run(steerAgent.id, "go");
    expect(aliases(0)).toEqual([literal, "omega_handoff"]);
    expect(out.agentId).toBe("second");
    expect.soft(aliases(1)).toEqual([suffixed]);
    expect.soft(executeSibling).not.toHaveBeenCalled();
    expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: original, ok: false, error: "tool withdrawn" });
  });
});

it("JSON continuation retains unused sanitized schema from a plain final response", async () => {
  const executeSibling = vi.fn(() => "sibling");
  const { provider, aliases } = steerFixture(cases[0]!, [undefined, staleCall, undefined]);
  const app = createOmega({ providers: [provider], streaming: "off", askAgents: false,
    tools: [fixture(dotted, () => "original"), fixture(literal, executeSibling)],
    agents: [{ ...steerAgent, tools: [dotted] }, { ...steerAgent, id: "second", tools: [literal] }]
  });
  const first = await app.run(steerAgent.id, "go");
  expect(aliases(0)).toEqual([literal]);
  const out = await app.run("second", { input: "continue", history: jsonHistory(first.messages) });
  expect.soft(aliases(1)).toEqual([suffixed]);
  expect.soft(executeSibling).not.toHaveBeenCalled();
  expect.soft(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({ name: dotted, ok: false, error: "tool withdrawn" });
});

it("rejects namespace-invalid metadata before classifying unoffered names as withdrawn", async () => {
  const unknownCall = { id: "unknown", name: "unoffered" };
  const { provider, aliases } = steerFixture(cases[0]!, [
    { id: "first", name: literal }, undefined, unknownCall, undefined, unknownCall, undefined
  ]);
  const app = createOmega({ providers: [provider], streaming: "off",
    tools: [fixture(dotted, () => "original"), fixture(literal, () => "sibling")],
    agents: [{ ...steerAgent, tools: [dotted] }, { ...steerAgent, id: "second", tools: [literal] }]
  });
  const first = await app.run(steerAgent.id, "go");
  const control = await app.run("second", { input: "continue", history: jsonHistory(first.messages) });
  const history = jsonHistory(first.messages);
  const entries = history.findLast(({ metadata }) => metadata?.[aliasMetadataKey] !== undefined)?.metadata?.[aliasMetadataKey] as string[][];
  expect(entries).toContainEqual([expect.any(String), dotted, literal]);
  entries.push([entries[0]![0]!, unknownCall.name, "not_its_namespace"]);
  const edited = await app.run("second", { input: "continue", history });
  expect(aliases(4)).toEqual(aliases(2));
  const controlResult = control.toolResults.find(({ id }) => id === unknownCall.id);
  expect(controlResult?.error).toContain("runtime tool allowlist");
  expect(edited.toolResults.find(({ id }) => id === unknownCall.id)).toEqual(controlResult);
});

function responsesWithExtraCall(extra: WireCall): Case {
  const responses = cases[0]!;
  return {
    ...responses,
    reply(call) {
      const response = responses.reply(call) as { output: unknown[] };
      if (call?.id === "primary") response.output.push(responses.replay(extra.id, extra.name));
      return response;
    }
  };
}

it("does not reserve a wire name for an unoffered call in a pending plan", async () => {
  const unoffered = { id: "pending-unoffered", name: "notes.read" };
  const real = { id: "fresh-real", name: "notes_read" };
  const execute = vi.fn(() => "real tool ran");
  const { aliases, pending, out } = await pauseAndResume(
    responsesWithExtraCall(unoffered), [approvalGate], [{ id: "primary", name: "gate" }, real, undefined],
    [approvalGate, fixture(real.name, execute)]
  );

  expect(aliases(0)).toEqual(["gate"]);
  expect(pending.messages.at(-1)?.toolCalls).toContainEqual({ ...unoffered, arguments: {} });
  expect.soft(aliases(1)).toEqual(["gate", real.name]);
  expect.soft(out.toolResults.find(({ id }) => id === unoffered.id)).toMatchObject({ ...unoffered, ok: false });
  expect.soft(out.toolResults.find(({ id }) => id === real.id)).toMatchObject({ ...real, ok: true });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("does not treat an unoffered call refused by the tool-call budget as a prior offer", async () => {
  const unoffered = { id: "over-budget", name: "notes.read" };
  const real = { id: "fresh-real", name: "notes_read" };
  const { provider, aliases, bodies } = steerFixture(responsesWithExtraCall(unoffered), [
    { id: "primary", name: "prime" }, undefined, real, undefined
  ]);
  const execute = vi.fn(() => "real tool ran");
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), streaming: "off", autoTracing: false,
    tools: new ToolRegistry().register(fixture("prime", () => "primed")).register(fixture(real.name, execute))
  });
  const first = await runtime.run({ ...steerAgent, tools: ["prime"] }, { input: "go" }, { maxToolCalls: 1 });
  const history = jsonHistory(first.messages);

  expect(aliases(0)).toEqual(["prime"]);
  expect(history.find(({ toolCallId }) => toolCallId === unoffered.id)?.content).toBe(
    JSON.stringify({ ok: false, error: "runtime tool call budget exhausted", maxToolCalls: 1 })
  );
  expect(execute).not.toHaveBeenCalled();

  const continuation = bodies.length;
  const out = await runtime.run({ ...steerAgent, tools: [real.name] }, { input: "continue", history });
  expect.soft(aliases(continuation)).toEqual([real.name]);
  expect.soft(out.toolResults.find(({ id }) => id === real.id)).toMatchObject({ ...real, ok: true });
  expect(execute).toHaveBeenCalledTimes(1);
});

const subclassId = "wire-subclass";
const subclassAgent = { ...steerAgent, model: subclassId };
const subclassCases: Case[] = [
  {
    ...cases[0]!,
    make(fetch) {
      class Subclass extends StructuredResponsesProvider {
        readonly #routeId = subclassId;
        override get id() { return this.#routeId; }
      }
      return new Subclass({ ...options, apiKey: "fixture", fetch });
    }
  },
  {
    ...cases[1]!,
    make(fetch) {
      class Subclass extends ChatCompletionsCompatibleProvider {
        readonly #routeId = subclassId;
        override get id() { return this.#routeId; }
      }
      return new Subclass({ ...options, apiKey: "fixture", fetch });
    }
  },
  {
    ...cases[2]!,
    make(fetch) {
      let bootstrapReads = 0;
      class Subclass extends AnthropicMessagesProvider {
        readonly #routeId = subclassId;
        override get id() {
          if (#routeId in this) return this.#routeId;
          bootstrapReads += 1;
          return super.id;
        }
      }
      const provider = new Subclass({ ...options, authMode: "apiKey", token: () => "fixture", fetch });
      // Batch route registration predates the wire alias declaration and accounts for one read.
      expect(bootstrapReads).toBeLessThanOrEqual(1);
      return provider;
    }
  },
  {
    ...cases[4]!,
    make(fetch) {
      class Subclass extends CohereChatProvider {
        readonly #routeId = subclassId;
        override get id() { return this.#routeId; }
      }
      return new Subclass({ ...options, apiKey: "fixture", fetch });
    }
  },
  {
    ...cases[5]!,
    make(fetch) {
      class Subclass extends OllamaChatProvider {
        readonly #routeId = subclassId;
        override get id() { return this.#routeId; }
      }
      return new Subclass({ ...options, fetch });
    }
  }
];

it.each(subclassCases)("$label constructs with a subclass id getter and dispatches aliased calls", async (c) => {
  const { provider, aliases } = steerFixture(c, [{ id: "call", name: literal }, undefined]);
  const providers = new ProviderRegistry().register(provider);
  const execute = vi.fn(() => "read ran");
  const runtime = new OmegaRuntime({
    providers, autoTracing: false, streaming: "off", tools: new ToolRegistry().register(fixture(dotted, execute))
  });

  expect(providers.list()).toEqual([subclassId]);
  const out = await runtime.run(subclassAgent, { input: "go" });
  expect(aliases(0)).toEqual([literal]);
  expect(out.toolResults).toMatchObject([{ id: "call", name: dotted, ok: true }]);
  expect(execute).toHaveBeenCalledTimes(1);
});

function subclassWithOwnId<T>(create: (options: T) => ModelProvider, providerOptions: T): ModelProvider {
  const Base = create(providerOptions).constructor as new (options: T) => Omit<ModelProvider, "id">;
  class Subclass extends Base {
    readonly #routeId = subclassId;
    get id() { return this.#routeId; }
    constructor() {
      super(providerOptions);
      // The base instance field shadows the prototype getter while the base constructor runs.
      Reflect.deleteProperty(this, "id");
    }
  }
  return new Subclass();
}

const ownIdSubclassCases: Case[] = [
  {
    ...cases[3]!,
    make: (fetch) => subclassWithOwnId(createBedrockProvider, {
      ...options, model: "anthropic.claude-sonnet-4-5-20250929-v1:0", region: "us-east-1", apiKey: "fixture", fetch
    })
  },
  {
    ...cases[6]!,
    make: (fetch) => subclassWithOwnId(createVertexGeminiStreamingProvider, {
      ...options, project: "fixture", location: "global", tokenSource: async () => "fixture", fetch
    })
  }
];

it.each(ownIdSubclassCases)("$label isolates base-route aliases with a subclass id getter", async (c) => {
  const original = c.original ?? dotted;
  const base = steerFixture(cases.find(({ label }) => label === c.label)!, [undefined]);
  const baseRuntime = new OmegaRuntime({
    providers: new ProviderRegistry().register(base.provider), autoTracing: false, streaming: "off",
    tools: new ToolRegistry().register(fixture(original, () => "original ran"))
  });
  const first = await baseRuntime.run(steerAgent, { input: "go" });
  expect(base.aliases(0)).toEqual([literal]);

  const foreign = { id: "foreign", name: original };
  const { provider, aliases } = steerFixture(c, [foreign, staleCall, undefined]);
  const providers = new ProviderRegistry().register(provider);
  const executeSibling = vi.fn(() => "sibling ran");
  const runtime = new OmegaRuntime({
    providers, autoTracing: false, streaming: "off", tools: new ToolRegistry().register(fixture(literal, executeSibling))
  });
  expect(providers.list()).toEqual([subclassId]);
  const out = await runtime.run({ ...subclassAgent, tools: [literal] }, {
    input: "continue", history: jsonHistory(first.messages)
  }, { strictToolAllowlist: true });
  expect(aliases(0)).toEqual([literal]);
  expect(out.toolResults).toMatchObject([
    { ...foreign, ok: false, content: { error: "runtime tool allowlist denied" } },
    { ...staleCall, ok: true }
  ]);
  expect(executeSibling).toHaveBeenCalledTimes(1);
});

it("keeps an offered identity binding after a budget refusal on resume", async () => {
  const stale = { id: "stale-offered-budget", name: "notes_read" };
  const executeReplacement = vi.fn(() => "replacement ran");
  const { provider, aliases, bodies } = steerFixture(responsesWithExtraCall({ id: "refused-offered", name: "notes_read" }), [
    { id: "primary", name: "prime" }, { id: "gate", name: "gate" }, stale, undefined
  ]);
  const tools = new ToolRegistry()
    .register(fixture("prime", () => "primed"))
    .register(fixture("notes_read", () => "original"))
    .register(approvalGate);
  let paused = true;
  let pending: RuntimePendingToolTurn | undefined;
  let budgetClaims = 0;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools, streaming: "off",
    approveTool: () => {
      if (paused) throw new Error("approval pause");
      return { approved: true };
    }
  });
  await expect(runtime.run(steerAgent, { input: "go" }, {
    toolCallBudget: {
      claim: () => {
        budgetClaims += 1;
        return { admitted: 1, remaining: 1 };
      }
    },
    onToolApprovalPending: (turn) => { pending = JSON.parse(JSON.stringify(turn)); }
  })).rejects.toThrow("approval pause");
  expect(pending).toBeDefined();
  expect(JSON.parse(bodies[0]!).tools.map(({ name }: { name: string }) => name)).toContain("notes_read");
  expect(budgetClaims).toBeGreaterThanOrEqual(2);
  expect(pending!.messages.find(({ toolCallId }) => toolCallId === "refused-offered")?.content).toBe(
    JSON.stringify({ ok: false, error: "runtime tool call budget exhausted", shared: true })
  );

  paused = false;
  tools.unregister("notes_read");
  tools.register(fixture("notes.read", executeReplacement));
  const out = await runtime.run(steerAgent, { input: "go" }, { pendingToolTurn: pending! });
  expect(aliases(2)).toEqual(["prime", "gate", "notes_read_2"]);
  expect(executeReplacement).not.toHaveBeenCalled();
  expect(out.toolResults.find(({ id }) => id === stale.id)).toMatchObject({
    name: stale.name, ok: false, error: "tool withdrawn"
  });
});

it("writes no availability metadata when middleware hides an offered tool from a pending plan", async () => {
  const extra = { id: "pending-offered", name: "notes_read" };
  const execute = vi.fn(() => "original ran");
  const { provider, aliases } = steerFixture(responsesWithExtraCall(extra), [
    { id: "prime", name: "prime" }, { id: "primary", name: "gate" }, undefined
  ]);
  const tools = new ToolRegistry()
    .register(fixture("prime", () => "primed"))
    .register(fixture(extra.name, execute))
    .register(approvalGate);
  let paused = true;
  let pending: RuntimePendingToolTurn | undefined;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools, streaming: "off",
    middleware: [{ name: "hide-offered-tool", beforeModel: (request, context) => context.turn === 1
      ? { ...request, tools: request.tools.filter(({ name }) => name !== extra.name) } : undefined }],
    approveTool: () => {
      if (paused) throw new Error("approval pause");
      return { approved: true };
    }
  });

  await expect(runtime.run(steerAgent, { input: "go" }, {
    onToolApprovalPending: (turn) => { pending = JSON.parse(JSON.stringify(turn)); }
  })).rejects.toThrow("approval pause");
  expect(aliases(0)).toContain(extra.name);
  expect(aliases(1)).not.toContain(extra.name);
  expect(pending?.messages.at(-1)?.toolCalls).toContainEqual({ ...extra, arguments: {} });
  const metadata = pending!.messages.at(-1)?.metadata ?? {};
  expect(Object.keys(metadata).filter((key) => key.startsWith("omegaRuntimeToolAvailability"))).toEqual([]);
  expect(execute).not.toHaveBeenCalled();

  paused = false;
  const out = await runtime.run(steerAgent, { input: "go" }, { pendingToolTurn: pending! });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(out.toolResults.find(({ id }) => id === extra.id)).toMatchObject({ name: extra.name, ok: true });
});

describe.each(cases)("$label denied tool late calls", (c) => {
  const original = c.original ?? dotted;
  it("refuses a late call to a denied tool's pinned wire name without calling its sibling", async () => {
    const { runtime, aliases, executeDotted, executeLiteral } = setup(c, [
      { name: suffixed, id: "first" }, undefined,
      { name: literal, id: "late-denied", args: { secret: "denied-arg" } }, undefined
    ]);
    const first = await runtime.run(agent, { input: "go" });
    const history = JSON.parse(JSON.stringify(first.messages.filter(({ role }) => role !== "system")));
    const out = await runtime.run({ ...agent, deniedTools: [original] }, { input: "continue", history });
    expect(aliases(2)).toEqual([suffixed]);
    expect(executeDotted).not.toHaveBeenCalled();
    expect(executeLiteral).toHaveBeenCalledTimes(1);
    expect(executeLiteral).not.toHaveBeenCalledWith(expect.objectContaining({ secret: "denied-arg" }), expect.anything());
    expect(out.toolResults.find(({ id }) => id === "late-denied")).toMatchObject({
      name: original,
      ok: false,
      error: `tool '${original}' is denied for agent '${agent.id}' (deniedTools).`
    });
  });
});
