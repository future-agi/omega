import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, tool } from "./framework.js";
import { LiveToolRegistry, type LiveToolSource } from "./live-tool-registry.js";
import { importMcpTools, type McpClient, type McpTool } from "./mcp.js";
import { AnthropicMessagesProvider, ProviderRegistry, StructuredResponsesProvider } from "./models.js";
import { OMEGA_HANDOFF_TOOL_NAME, OmegaRuntime } from "./runtime.js";
import { scriptedModel, type ScriptedTurn } from "./testing/scripted-model.js";
import { ToolRegistry } from "./tools.js";
import { createReversibleToolRegistry } from "./tool-self-extension.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ToolAvailabilityContext, ToolCall, ToolDefinition } from "./types.js";

const call = (id: string, name = "x"): ToolCall => ({ id, name, arguments: {} });
const spec = (model: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({
  id: "a", name: "a", instructions: "Use tools when needed.", model, ...extra
});
const fixtureTool = (name: string, extra: Partial<ToolDefinition> = {}) => tool({
  name, description: `Fixture tool ${name}`, inputSchema: {}, execute: () => `${name} ran`, ...extra
});
const registry = (defs: readonly ToolDefinition[]) => defs.reduce((reg, def) => reg.register(def), new ToolRegistry());
const offered = (request: ModelRequest) => request.tools.map(({ name }) => name);
const withdrawn = (name: string, reason = "unavailable") =>
  `Tool ${name} is no longer available (${reason}); it has been removed from your tools. Do not call it.`;
const restored = (name: string) => `Tool ${name} is available again.`;
const notices = (messages: readonly Message[]) => messages
  .filter(({ role, content }) => role === "system" && typeof content === "string" && / is (?:no longer available \(|available again\.)/.test(content))
  .map(({ content }) => content);

function liveRegistry() {
  const entries = new Map<string, ToolDefinition>();
  const source: LiveToolSource = {
    register(def) { entries.set(def.name, def); },
    get(name) { return entries.get(name); },
    list(names) { return [...entries.values()].filter((def) => names === undefined || names.includes(def.name)); }
  };
  return { entries, tools: new LiveToolRegistry(source) };
}

function runtimeWith(provider: ModelProvider, tools: ToolRegistry) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, streaming: "off", toolConcurrency: 2 });
  return { runtime, trace };
}

function setup(turns: readonly ScriptedTurn[], tools: ToolRegistry) {
  const model = scriptedModel({ turns });
  return { model, ...runtimeWith(model, tools) };
}

describe("tool availability at the offer boundary", () => {
  it("reevaluates each turn with a frozen, IDs-only context", async () => {
    const predicate = vi.fn((ctx: ToolAvailabilityContext) => ctx.turn === 0);
    const { model, runtime } = setup([{ toolCalls: [call("first")] }, "done"], registry([
      fixtureTool("x", { isAvailable: predicate })
    ]));
    const out = await runtime.run(spec(model.id), { input: "go" });
    expect(model.requests.map(offered)).toEqual([["x"], []]);
    expect(predicate.mock.calls).toEqual([[{ runId: out.id, agentId: "a", turn: 0 }], [{ runId: out.id, agentId: "a", turn: 1 }]]);
    expect(predicate.mock.calls.every(([ctx]) => Object.isFrozen(ctx))).toBe(true);
  });

  it.each([
    { label: "the string true", evaluate: () => "true", errorName: undefined, errorMessage: undefined },
    { label: "the number 1", evaluate: () => 1, errorName: undefined, errorMessage: undefined },
    { label: "a rejected promise", evaluate: async () => { throw new RangeError("Probe rejected."); }, errorName: "RangeError", errorMessage: "Probe rejected." },
    { label: "a throw", evaluate: () => { throw new TypeError("Probe failed."); }, errorName: "TypeError", errorMessage: "Probe failed." }
  ])("withholds on $label, tracing only exceptions", async ({ evaluate, errorName, errorMessage }) => {
    // Deliberately exercise ill-typed values from JS tool authors.
    const x = fixtureTool("x", { isAvailable: evaluate as unknown as NonNullable<ToolDefinition["isAvailable"]> });
    const { model, runtime, trace } = setup(["done"], registry([x]));
    await runtime.run(spec(model.id), { input: "go" });
    expect(offered(model.requests[0]!)).toEqual([]);
    expect(notices(model.requests[0]!.messages)).toEqual([]);
    const failures = trace.events.filter(({ kind }) => kind === "hook.failed").map(({ data }) => data);
    expect(failures).toEqual(errorName === undefined ? [] : [expect.objectContaining({
      hook: "isAvailable", tool: "x", agentId: "a", turn: 0, errorName, errorMessage
    })]);
  });

  it("withholds and continues when a predicate throws an error with a throwing name accessor", async () => {
    const error = Object.defineProperty(new Error("Probe failed."), "name", {
      get() { throw new Error("private accessor failure"); }
    });
    const { model, runtime, trace } = setup(["done"], registry([
      fixtureTool("x", { isAvailable: async () => { throw error; } })
    ]));
    await expect(runtime.run(spec(model.id), { input: "go" })).resolves.toMatchObject({ content: "done" });
    expect(model.requests.map(offered)).toEqual([[]]);
    expect(trace.events.filter(({ kind }) => kind === "hook.failed").map(({ data }) => data)).toEqual([
      { hook: "isAvailable", agentId: "a", tool: "x", turn: 0, errorName: "Error", errorMessage: "Probe failed." }
    ]);
  });

  it("ignores an inherited isAvailable", async () => {
    const check = vi.fn(() => false);
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "isAvailable");
    Object.defineProperty(Object.prototype, "isAvailable", { value: check, configurable: true, writable: true });
    try {
      const { model, runtime } = setup(["done"], registry([fixtureTool("x")]));
      await runtime.run(spec(model.id), { input: "go" });
      expect(offered(model.requests[0]!)).toEqual(["x"]);
      expect(check).not.toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(Object.prototype, "isAvailable", original);
      else Reflect.deleteProperty(Object.prototype, "isAvailable");
    }
  });

  it.each(["explicit allowlist", "implicit tool list"])("tolerates a removed name in an %s", async (mode) => {
    const { entries, tools } = liveRegistry();
    tools.register(fixtureTool("x", { execute: () => { entries.delete("x"); return "removed x"; } }))
      .register(fixtureTool("y"));
    const { model, runtime, trace } = setup([{ toolCalls: [call("drop")] }, "done"], tools);
    const agent = spec(model.id, mode === "explicit allowlist" ? { tools: ["x", "y"] } : {});
    await expect(runtime.run(agent, { input: "go" })).resolves.toMatchObject({ content: "done" });
    expect(model.requests.map(offered)).toEqual([["x", "y"], ["y"]]);
    expect(notices(model.requests[1]!.messages)).toEqual([withdrawn("x", "removed")]);
    expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data)).toEqual([
      expect.objectContaining({ turn: 1, tool: "x", reason: "removed" })
    ]);
  });

  it("still rejects an allowlisted name missing before its first offer", async () => {
    const { entries, tools } = liveRegistry();
    tools.register(fixtureTool("unknown"));
    const { model, runtime, trace } = setup(["done"], tools);
    // A permanently unknown name is rejected earlier by contract preflight. Make it disappear
    // just after that check so this guard exercises the first-turn registry error itself.
    const record = trace.record.bind(trace);
    vi.spyOn(trace, "record").mockImplementation((event) => {
      record(event);
      if (event.kind === "agent.contract.evaluated") entries.delete("unknown");
    });
    await expect(runtime.run(spec(model.id, { tools: ["unknown"] }), { input: "go" }))
      .rejects.toThrow(new Error("Unknown tool requested by agent spec: unknown"));
    expect(model.requests).toHaveLength(0);
  });
});

describe("withdrawal transitions and stale calls", () => {
  it.each(["array", "live source"])("unregisters an offered tool through createOmega using %s", async (source) => {
    const trace = new InMemoryTraceSink();
    const execute = vi.fn(() => "x ran");
    const x = fixtureTool("x", { execute });
    const keep = fixtureTool("keep");
    const removed: boolean[] = [];
    const model = scriptedModel({ turns: [
      { toolCalls: [call("first", "keep")] },
      { toolCalls: [call("stale")] },
      "done"
    ] });
    const app = createOmega({
      tools: source === "array" ? [x, keep] : createReversibleToolRegistry([x, keep]),
      providers: [model], trace,
      agents: [agent({ ...spec(model.id), tools: ["x", "keep"] })]
    });
    const out = await app.run("go", {
      onToolResult(result) {
        if (result.id === "first") removed.push(app.tools.unregister("x"), app.tools.unregister("x"));
      }
    });

    expect(removed).toEqual([true, false]);
    expect(app.tools.get("x")).toBeUndefined();
    expect(model.requests.map(offered)).toEqual([["x", "keep"], ["keep"], ["keep"]]);
    expect(notices(model.requests[1]!.messages)).toEqual([withdrawn("x", "removed")]);
    expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data)).toEqual([
      expect.objectContaining({ turn: 1, tool: "x", reason: "removed" })
    ]);
    expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      ok: false, content: { error: "tool withdrawn", tool: "x", reason: "removed" },
      metadata: { toolWithdrawn: true }
    });
    expect(execute).not.toHaveBeenCalled();
    expect(out.content).toBe("done");
  });

  it("does not force passive finalization while a previously offered tool is withheld", async () => {
    const execute = vi.fn(() => "x ran");
    const { model, runtime } = setup([
      { toolCalls: [call("prime", "snapshot")] },
      { toolCalls: [call("stale-1")] },
      { toolCalls: [call("stale-2")] },
      { toolCalls: [call("restored")] },
      "done"
    ], registry([
      fixtureTool("snapshot", {
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnly: true, repeatPolicy: "reuse-until-mutation" }
      }),
      fixtureTool("x", { isAvailable: ({ turn }) => turn === 0 || turn >= 3, execute })
    ]));
    const out = await runtime.run(spec(model.id), { input: "go" });
    expect(out.content).toBe("done");
    expect(model.requests.map(({ toolChoice }) => toolChoice)).toEqual(Array(5).fill(undefined));
    expect(out.toolResults.map(({ id, ok }) => [id, ok])).toEqual([
      ["prime", true], ["stale-1", false], ["stale-2", false], ["restored", true]
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("persists one safe notice for both withdrawals, then adds a restoration notice once", async () => {
    const marker = "STDERR-MARKER sk-secret-123";
    const { model, runtime, trace } = setup([
      { toolCalls: [call("fails")] },
      { toolCalls: [call("keep-1", "keep")] },
      { toolCalls: [call("keep-2", "keep")] },
      "done"
    ], registry([
      fixtureTool("x", {
        isAvailable: ({ turn }) => turn === 0 || turn >= 3,
        execute: () => { throw new Error(marker); }
      }),
      fixtureTool("y", { isAvailable: ({ turn }) => turn === 0 }),
      fixtureTool("keep")
    ]));
    const out = await runtime.run(spec(model.id), { input: "go" });
    const notice = `${withdrawn("x")}\n${withdrawn("y")}`;
    expect(model.requests.map(({ messages }) => notices(messages))).toEqual([[], [notice], [notice], [notice, restored("x")]]);
    expect(notices(out.messages)).toEqual([notice, restored("x")]);
    expect(JSON.stringify(notices(out.messages))).not.toContain(marker);
    expect(out.toolResults[0]).toMatchObject({ id: "fails", ok: false });
    expect(model.requests.map(offered)).toEqual([["x", "y", "keep"], ["keep"], ["keep"], ["x", "keep"]]);
    const transitions = trace.events.filter(({ kind }) => kind === "tool.withdrawn" || kind === "tool.restored");
    expect(transitions.map(({ kind, data }) => ({ kind, data }))).toEqual([
      { kind: "tool.withdrawn", data: expect.objectContaining({ turn: 1, name: "x", tool: "x", reason: "unavailable" }) },
      { kind: "tool.withdrawn", data: expect.objectContaining({ turn: 1, name: "y", tool: "y", reason: "unavailable" }) },
      { kind: "tool.restored", data: expect.objectContaining({ turn: 3, name: "x", tool: "x" }) }
    ]);
  });

  it.each([
    { mode: "implicit list", strict: false, batch: false },
    { mode: "strict allowlist", strict: true, batch: false },
    { mode: "parallel batch", strict: false, batch: true }
  ])("refuses a stale call in $mode without rechecking availability", async ({ strict, batch }) => {
    const executeX = vi.fn(() => "x ran");
    const executeY = vi.fn(() => "y ran");
    let available = true;
    const { model, runtime, trace } = setup([
      { toolCalls: [call("first")] },
      () => {
        // The predicate flips back after the offer was sent, before the stale call is handled.
        available = true;
        return { toolCalls: [call("stale"), ...(batch ? [call("sibling", "y")] : [])] };
      },
      "done"
    ], registry([
      fixtureTool("x", { isAvailable: () => available, execute: () => { available = false; return executeX(); } }),
      ...(batch ? [fixtureTool("y", { execute: executeY })] : [])
    ]));
    const out = await runtime.run(spec(model.id, strict ? { tools: ["x"] } : {}), { input: "go" }, { strictToolAllowlist: strict });
    expect(executeX).toHaveBeenCalledTimes(1);
    expect(executeY).toHaveBeenCalledTimes(batch ? 1 : 0);
    expect(offered(model.requests[1]!)).toEqual(batch ? ["y"] : []);
    const content = { error: "tool withdrawn", tool: "x", reason: "unavailable" };
    const stale = model.requests[2]!.messages.find(({ role, toolCallId }) => role === "tool" && toolCallId === "stale");
    expect(JSON.parse(String(stale?.content))).toEqual(content);
    expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      name: "x", ok: false, error: "tool withdrawn", content, metadata: { toolWithdrawn: true }
    });
    expect(trace.events.filter(({ kind, data }) => kind === "tool.finished" && data?.callId === "stale").map(({ data }) => data)).toEqual([
      expect.objectContaining({ name: "x", callId: "stale", ok: false, toolWithdrawn: true })
    ]);
    if (batch) expect(out.toolResults.find(({ id }) => id === "sibling")).toMatchObject({ name: "y", ok: true });
    expect(out.content).toBe("done");
  });

  it("does not add traces or transcript notices with a stable registry and no predicates", async () => {
    const { model, runtime, trace } = setup([{ toolCalls: [call("first")] }, "done"], registry([fixtureTool("x")]));
    const out = await runtime.run(spec(model.id), { input: "go" });
    expect(model.requests.map(offered)).toEqual([["x"], ["x"]]);
    expect(JSON.stringify(model.requests[1]!.tools)).toBe(JSON.stringify(model.requests[0]!.tools));
    const system = (messages: readonly Message[]) => messages.filter(({ role }) => role === "system");
    expect(JSON.stringify(system(model.requests[1]!.messages))).toBe(JSON.stringify(system(model.requests[0]!.messages)));
    expect(notices(out.messages)).toEqual([]);
    expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn" || kind === "tool.restored")).toEqual([]);
  });

  it("keeps the reserved handoff tool offered on later turns", async () => {
    const { model, runtime, trace } = setup([{ toolCalls: [call("first")] }, "done"], registry([fixtureTool("x")]));
    const out = await runtime.run(spec(model.id, { handoffs: ["billing"] }), { input: "go" });
    expect(model.requests.map((request) => offered(request).includes(OMEGA_HANDOFF_TOOL_NAME))).toEqual([true, true]);
    expect(notices(out.messages)).toEqual([]);
    expect(trace.events.some(({ kind, data }) => kind === "tool.withdrawn" && data?.tool === OMEGA_HANDOFF_TOOL_NAME)).toBe(false);
  });
});

interface WireBody {
  tools?: { name: string }[];
  tool_choice?: unknown;
  input?: unknown[];
  messages?: { content: unknown[] }[];
}

const wireOptions = { id: "wire", model: "fixture-model", baseUrl: "https://example.test/v1" };
const replayCases = [
  {
    label: "OpenAI Responses",
    inactiveHistoryDefinition: false,
    make: (fetch: typeof globalThis.fetch) => new StructuredResponsesProvider({ ...wireOptions, apiKey: "fixture", fetch }),
    reply: (first: boolean) => ({
      id: first ? "resp_1" : "resp_2", object: "response", status: "completed", model: wireOptions.model,
      output: first ? [{ type: "function_call", call_id: "call_x", name: "x", arguments: "{}" }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }]
    }),
    history: (body: WireBody) => body.input,
    pair: [
      { type: "function_call", call_id: "call_x", name: "x", arguments: "{}" },
      { type: "function_call_output", call_id: "call_x", output: JSON.stringify("x ran") }
    ]
  },
  {
    label: "Anthropic Messages",
    inactiveHistoryDefinition: true,
    make: (fetch: typeof globalThis.fetch) => new AnthropicMessagesProvider({ ...wireOptions, authMode: "apiKey", token: () => "fixture", fetch }),
    reply: (first: boolean) => ({
      id: first ? "msg_1" : "msg_2", type: "message", role: "assistant", model: wireOptions.model,
      stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 1, output_tokens: 1 },
      content: first ? [{ type: "tool_use", id: "call_x", name: "x", input: {} }] : [{ type: "text", text: "done" }]
    }),
    history: (body: WireBody) => body.messages?.flatMap(({ content }) => content),
    pair: [
      { type: "tool_use", id: "call_x", name: "x", input: {} },
      { type: "tool_result", tool_use_id: "call_x", content: JSON.stringify("x ran") }
    ]
  }
];

it.each(replayCases)("$label replays the historical call and result without offering x again", async ({ make, reply, history, pair, inactiveHistoryDefinition }) => {
  const bodies: WireBody[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json(reply(bodies.length === 1));
  };
  const provider = make(fetch);
  const { runtime } = runtimeWith(provider, registry([fixtureTool("x", { isAvailable: ({ turn }) => turn === 0 })]));
  const out = await runtime.run(spec(provider.id), { input: "go" });
  expect(out.content).toBe("done");
  expect(bodies).toHaveLength(2);
  const [first, second] = bodies as [WireBody, WireBody];
  expect(first.tools?.map(({ name }) => name)).toEqual(["x"]);
  expect(history(second)).toEqual(expect.arrayContaining(pair.map((item) => expect.objectContaining(item))));
  if (inactiveHistoryDefinition) {
    // Anthropic Messages requires a tools field for tool_use and tool_result history.
    expect(second.tools).toEqual([{ name: "x", input_schema: { type: "object" } }]);
    expect(second.tool_choice).toEqual({ type: "none" });
  } else {
    expect(second.tools).toBeUndefined();
  }
});

describe("MCP transport withdrawal", () => {
  async function imported(error: string, names: readonly string[]) {
    const listTools = vi.fn(async (): Promise<McpTool[]> => names.map((name) => ({
      name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true }
    })));
    const callTool = vi.fn<McpClient["callTool"]>(async () => ({ content: [{ type: "text", text: "ok" }] }));
    callTool.mockRejectedValueOnce(new Error(error));
    const tools = await importMcpTools({ listTools, callTool }, { trustedServer: true });
    return { tools: registry(tools), listTools, callTool };
  }

  it("withdraws every tool of a dead client for one round, then probes once and restores them", async () => {
    const { tools, listTools, callTool } = await imported("MCP stdio server exited with code null signal SIGTERM.", ["x", "y"]);
    const probeCounts: number[] = [];
    const { model, runtime } = setup([
      { toolCalls: [call("dies", "mcp_x")] },
      () => { probeCounts.push(listTools.mock.calls.length); return { toolCalls: [call("other", "keep")] }; },
      () => { probeCounts.push(listTools.mock.calls.length); return "done"; }
    ], tools.register(fixtureTool("keep")));
    const out = await runtime.run(spec(model.id), { input: "go" });
    expect(out.content).toBe("done");
    expect(out.toolResults.find(({ id }) => id === "dies")).toMatchObject({ ok: false });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(model.requests.map(offered)).toEqual([["mcp_x", "mcp_y", "keep"], ["keep"], ["mcp_x", "mcp_y", "keep"]]);
    expect(probeCounts).toEqual([1, 2]); // Import only on the withdrawal turn; one shared probe next turn.
    const notice = `${withdrawn("mcp_x")}\n${withdrawn("mcp_y")}`;
    expect(notices(model.requests[1]!.messages)).toEqual([notice]);
    expect(notices(model.requests[2]!.messages)).toEqual([notice, `${restored("mcp_x")}\n${restored("mcp_y")}`]);
  });

  it.each(["MCP stdio client closed.", "ordinary tool error"])("does not withdraw on %s", async (error) => {
    const { tools, callTool, listTools } = await imported(error, ["x"]);
    const { model, runtime } = setup([{ toolCalls: [call("fails", "mcp_x")] }, { toolCalls: [call("retry", "mcp_x")] }, "done"], tools);
    const out = await runtime.run(spec(model.id), { input: "go" });
    expect(out.toolResults.map(({ ok }) => ok)).toEqual([false, true]);
    expect(model.requests.map(offered)).toEqual([["mcp_x"], ["mcp_x"], ["mcp_x"]]);
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(notices(out.messages)).toEqual([]);
  });
});

describe("MCP transport provenance and recovery", () => {
  it("keeps a healthy stdio client available after an RPC error with transport wording", async () => {
    const { McpStdioClient } = await import("./mcp.js");
    const message = "MCP stdio server stdout closed.";
    const client = new McpStdioClient({ command: process.execPath, args: ["-e", `
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        const response = method === "tools/call"
          ? { error: { code: -32603, message: ${JSON.stringify(message)} } }
          : { result: method === "tools/list" ? { tools: [{ name: "x" }, { name: "y" }] } : {} };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\\n");
      });
    `] });
    try {
      const [x, y] = await importMcpTools(client);
      await expect(x!.execute({})).rejects.toThrow(message);
      const context = { runId: "rpc-error", agentId: "a", turn: 1 };
      expect(await x!.isAvailable!(context)).toBe(true);
      expect(await y!.isAvailable!(context)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("shares recent probes across overlapping rounds and evicts old probes during a partial outage", async () => {
    const listTools = vi.fn<McpClient["listTools"]>()
      .mockResolvedValueOnce([{ name: "x" }, { name: "y" }])
      .mockResolvedValue([{ name: "x" }]);
    const [x, y] = await importMcpTools({ listTools, callTool: async () => {
      throw new Error("MCP stdio server stdout closed.");
    } });
    const round = (runId: string) => ({ runId, agentId: "a", turn: 1 });
    await expect(x!.execute({})).rejects.toThrow("stdout closed");
    expect(await x!.isAvailable!(round("withdrawal"))).toBe(false);

    const early = round("early");
    const overlap = round("overlap");
    expect(await Promise.all([
      x!.isAvailable!(early), y!.isAvailable!(overlap), y!.isAvailable!(early), x!.isAvailable!(overlap)
    ])).toEqual([true, false, false, true]);
    expect(listTools).toHaveBeenCalledTimes(3); // Import plus one probe per overlapping round.
    for (let i = 0; i < 8; i++) {
      expect(await y!.isAvailable!(round(`later-${i}`))).toBe(false);
    }
    expect(listTools).toHaveBeenCalledTimes(11);
    expect(await y!.isAvailable!(round("later-7"))).toBe(false);
    expect(listTools).toHaveBeenCalledTimes(11);
    expect(await y!.isAvailable!(early)).toBe(false);
    expect(listTools).toHaveBeenCalledTimes(12);
  });
});

describe("unregistering a tool a registered agent brought inline", () => {
  it.each(["array", "live source"])("unregisters a tool an agent brought inline through createOmega using %s", async (source) => {
    const trace = new InMemoryTraceSink();
    const execute = vi.fn(() => "x ran");
    const x = fixtureTool("x", { execute });
    const keep = fixtureTool("keep");
    const removed: boolean[] = [];
    const model = scriptedModel({ turns: [
      { toolCalls: [call("first", "keep")] },
      { toolCalls: [call("stale")] },
      "done"
    ] });
    const app = createOmega({
      tools: source === "array" ? [] : createReversibleToolRegistry([]),
      providers: [model], trace,
      agents: [agent({ ...spec(model.id), tools: [x, keep] })]
    });
    const out = await app.run("go", {
      onToolResult(result) {
        if (result.id === "first") removed.push(app.tools.unregister("x"), app.tools.unregister("x"));
      }
    });

    expect(removed).toEqual([true, false]);
    expect(model.requests.map(offered)).toEqual([["x", "keep"], ["keep"], ["keep"]]);
    expect(notices(model.requests[1]!.messages)).toEqual([withdrawn("x", "removed")]);
    expect(trace.events.filter(({ kind }) => kind === "tool.withdrawn").map(({ data }) => data)).toEqual([
      expect.objectContaining({ turn: 1, tool: "x", reason: "removed" })
    ]);
    expect(out.toolResults.find(({ id }) => id === "stale")).toMatchObject({
      ok: false, content: { error: "tool withdrawn", tool: "x", reason: "removed" },
      metadata: { toolWithdrawn: true }
    });
    expect(execute).not.toHaveBeenCalled();
    expect(out.content).toBe("done");
  });

  it("a new run after unregistering an inline agent tool is refused as for a names-only agent", async () => {
    const settle = (promise: Promise<unknown>) => promise.then(
      () => ({ status: "resolved", message: undefined as string | undefined }),
      (error: unknown) => ({ status: "rejected", message: String((error as { message?: unknown } | undefined)?.message) })
    );
    const executeA = vi.fn(() => "x ran");
    const executeB = vi.fn(() => "x ran");
    const namesOnlyModel = scriptedModel({ turns: [{ toolCalls: [call("first")] }, "done"] });
    const inlineModel = scriptedModel({ turns: [{ toolCalls: [call("first")] }, "done"] });
    const namesOnly = createOmega({
      tools: [fixtureTool("x", { execute: executeA })], providers: [namesOnlyModel],
      agents: [agent({ ...spec(namesOnlyModel.id), tools: ["x"] })]
    });
    const inline = createOmega({
      tools: [], providers: [inlineModel],
      agents: [agent({ ...spec(inlineModel.id), tools: [fixtureTool("x", { execute: executeB })] })]
    });

    expect(namesOnly.tools.unregister("x")).toBe(true);
    expect(inline.tools.unregister("x")).toBe(true);
    const namesOnlyRun = await settle(namesOnly.run("go"));
    const inlineRun = await settle(inline.run("go"));

    expect(namesOnlyRun.status).toBe("rejected");
    expect(inlineRun.status).toBe("rejected");
    for (const message of [namesOnlyRun.message, inlineRun.message]) {
      expect(message).toMatch(/^Agent contract blocked:/);
      expect(message).toMatch(/\bx\b/);
    }
    expect(inlineRun.message).toBe(namesOnlyRun.message);
    expect(executeA).not.toHaveBeenCalled();
    expect(executeB).not.toHaveBeenCalled();
  });

  it("re-registering restores an inline agent tool", async () => {
    const execute = vi.fn(() => "x ran");
    const x = fixtureTool("x", { execute });
    const model = scriptedModel({ turns: [{ toolCalls: [call("first")] }, "done"] });
    const app = createOmega({ tools: [], providers: [model], agents: [agent({ ...spec(model.id), tools: [x] })] });

    expect(app.tools.unregister("x")).toBe(true);
    app.tools.register(x);
    const out = await app.run("go");

    expect(model.requests.map(offered)[0]).toEqual(["x"]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(out.content).toBe("done");
  });
});
