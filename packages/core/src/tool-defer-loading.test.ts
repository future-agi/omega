import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ToolRegistry,
  agent,
  createAgentTool,
  createOmega,
  emulateTools,
  defineTool,
  runAgent,
  tool,
  toolSelectionMiddleware,
  type AnthropicMessagesOptions,
  type ModelRequest,
  type ToolDefinition
} from "./index.js";
import { forgedToolHandle, type ForgedToolSource } from "./forged-tool-handle.js";

// A tool an agent registers with `deferLoading: true` reaches the provider request as a deferred tool.
// Anthropic Messages built with `toolSearch` sends it with `defer_loading: true` plus one search tool;
// without `toolSearch` it goes as a plain tool. LangChain marks the same thing with
// `extras={"defer_loading": True}` on a tool.

let savedEnvironment: NodeJS.ProcessEnv;
beforeEach(() => {
  savedEnvironment = process.env;
  process.env = Object.create(null) as NodeJS.ProcessEnv;
});
afterEach(() => {
  process.env = savedEnvironment;
});

const lookup = tool({
  name: "records_lookup",
  description: "Look up one record.",
  inputSchema: { id: "string" },
  execute: ({ id }) => ({ id })
});
const archive = tool({
  name: "records_archive",
  description: "Archive one record.",
  inputSchema: { id: "string" },
  deferLoading: true,
  execute: ({ id }) => ({ archived: id })
});
const purge = defineTool({
  name: "records_purge",
  description: "Purge one record.",
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  deferLoading: true,
  execute: () => ({ purged: true })
});

const REPLY = {
  id: "msg_defer", type: "message", role: "assistant", model: "claude-sonnet-5",
  content: [{ type: "text", text: "ok" }], stop_reason: "end_turn",
  usage: { input_tokens: 10, output_tokens: 2 }
};
const STREAM_FRAMES = [
  { type: "message_start", message: { ...REPLY, content: [], stop_reason: null } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" }
];

function anthropic(options: Partial<AnthropicMessagesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  const bytes: string[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-defer", model: "claude-sonnet-5",
    baseUrl: "https://provider.example.invalid", authMode: "apiKey", token: () => "synthetic-auth-placeholder",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const raw = String(init?.body);
      bytes.push(raw);
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      if (body.stream) {
        return new Response(STREAM_FRAMES.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
          status: 200, headers: { "content-type": "text/event-stream" }
        });
      }
      return Response.json(REPLY);
    }) as typeof fetch,
    ...options
  });
  return { provider, bodies, bytes };
}

const wireTools = (body: Record<string, unknown> | undefined) => (body?.tools ?? []) as Record<string, unknown>[];
const wireTool = (body: Record<string, unknown> | undefined, name: string) => wireTools(body).find((entry) => entry.name === name);
const searchTools = (body: Record<string, unknown> | undefined) =>
  wireTools(body).filter((entry) => typeof entry.type === "string" && entry.type.startsWith("tool_search_tool_"));

const spec = (model: string, tools: readonly string[]) => ({
  id: "records", name: "Records", instructions: "Use the records tools.", model, tools: [...tools]
});

describe("ToolRegistry.schemas() passes deferLoading through", () => {
  it("gives a tool defined with deferLoading: true a schema with deferLoading: true", () => {
    const registry = new ToolRegistry().register(lookup).register(archive).register(purge);
    const schemas = registry.schemas();
    expect(schemas.find((schema) => schema.name === "records_archive")?.deferLoading).toBe(true);
    expect(schemas.find((schema) => schema.name === "records_purge")?.deferLoading).toBe(true);
  });

  it("leaves a tool without the flag unchanged (control)", () => {
    const registry = new ToolRegistry().register(lookup);
    expect(registry.schemas()).toEqual([
      { name: "records_lookup", description: "Look up one record.", inputSchema: lookup.inputSchema }
    ]);
    expect(Object.hasOwn(registry.schemas()[0]!, "deferLoading")).toBe(false);
  });

  it("leaves a tool with deferLoading: false without the field (control)", () => {
    const registry = new ToolRegistry().register({ ...lookup, deferLoading: false });
    expect(Object.hasOwn(registry.schemas()[0]!, "deferLoading")).toBe(false);
  });

  it("reads deferLoading as the tool's own field, never from Object.prototype (control)", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.deferLoading = true;
    try {
      const plain = { name: "plain", description: "Plain.", inputSchema: { type: "object" }, execute: () => null };
      expect(() => defineTool(plain)).not.toThrow();
      const schema = new ToolRegistry().register(plain).schemas()[0]!;
      expect(Object.hasOwn(schema, "deferLoading")).toBe(false);
    } finally {
      delete proto.deferLoading;
    }
  });
});

describe("deferLoading validation", () => {
  for (const bad of ["yes", 1, null, {}]) {
    it(`throws a TypeError for deferLoading: ${JSON.stringify(bad)} at definition time`, () => {
      const definition = { name: "bad", description: "Bad.", inputSchema: { type: "object" }, deferLoading: bad, execute: () => null };
      expect(() => defineTool(definition as unknown as ToolDefinition)).toThrow(TypeError);
      expect(() => tool(definition as never)).toThrow(TypeError);
      expect(() => new ToolRegistry().register(definition as unknown as ToolDefinition)).toThrow(TypeError);
      expect(() => defineTool(definition as unknown as ToolDefinition)).toThrow(/bad.*deferLoading must be a boolean/);
    });
  }

  it("accepts deferLoading: true, false and an absent field (control)", () => {
    for (const value of [true, false, undefined]) {
      const definition = { name: "ok", description: "Ok.", inputSchema: { type: "object" }, ...(value === undefined ? {} : { deferLoading: value }), execute: () => null };
      expect(() => defineTool(definition)).not.toThrow();
      expect(() => new ToolRegistry().register(definition)).not.toThrow();
    }
  });
});

for (const entry of ["runAgent", "createOmega"] as const) {
  const run = async (provider: AnthropicMessagesProvider, tools: readonly ToolDefinition[]) => {
    const agentSpec = spec(provider.id, tools.map((definition) => definition.name));
    if (entry === "runAgent") {
      return runAgent(agentSpec, "Archive record 7.", { providers: [provider], tools: [...tools], maxTurns: 2, autoTracing: false });
    }
    return createOmega({ providers: [provider], tools: [...tools], agents: [agentSpec], defaultAgent: "records", maxTurns: 2, autoTracing: false })
      .run("Archive record 7.");
  };

  describe(`${entry} with a deferred tool`, () => {
    it("sends defer_loading on the deferred tool and one bm25 search tool when the provider sets toolSearch", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "bm25" });
      const result = await run(provider, [lookup, archive]);
      expect(result.content).toBe("ok");
      expect(wireTool(bodies[0], "records_archive")).toMatchObject({ name: "records_archive", defer_loading: true });
      expect(wireTool(bodies[0], "records_lookup")).not.toHaveProperty("defer_loading");
      expect(searchTools(bodies[0])).toEqual([{ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }]);
    });

    it("sends the deferred tool as a plain tool when the provider has no toolSearch (control)", async () => {
      const deferred = anthropic();
      const plain = anthropic();
      await run(deferred.provider, [lookup, archive]);
      const { deferLoading: _flag, ...withoutFlag } = archive;
      await run(plain.provider, [lookup, withoutFlag as ToolDefinition]);
      expect(deferred.bytes[0]).toBe(plain.bytes[0]);
      expect(deferred.bytes[0]).not.toContain("defer_loading");
      expect(deferred.bytes[0]).not.toContain("tool_search_tool");
    });

    it("sends tools without the flag unchanged and adds no search tool (control)", async () => {
      const { provider, bodies } = anthropic({ toolSearch: "bm25" });
      await run(provider, [lookup]);
      expect(wireTools(bodies[0])).toHaveLength(1);
      expect(wireTool(bodies[0], "records_lookup")).not.toHaveProperty("defer_loading");
      expect(searchTools(bodies[0])).toEqual([]);
    });
  });
}

describe("a polluted Object.prototype defers no tool", () => {
  it("sends no defer_loading and no search tool when only Object.prototype holds deferLoading", async () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    const { provider, bodies } = anthropic({ toolSearch: "bm25" });
    proto.deferLoading = true;
    try {
      await runAgent(spec(provider.id, ["records_lookup"]), "Archive record 7.", { providers: [provider], tools: [lookup], maxTurns: 2, autoTracing: false });
    } finally {
      delete proto.deferLoading;
    }
    expect(wireTool(bodies[0], "records_lookup")).not.toHaveProperty("defer_loading");
    expect(searchTools(bodies[0])).toEqual([]);
  });
});

describe("the flag survives paths that copy tool schemas", () => {
  it("survives toolSelectionMiddleware's filtering", async () => {
    const { provider, bodies } = anthropic({ toolSearch: "bm25" });
    const selected: string[][] = [];
    const result = await runAgent(spec(provider.id, ["records_lookup", "records_archive", "records_purge"]), "Archive record 7.", {
      providers: [provider],
      tools: [lookup, archive, purge],
      maxTurns: 2,
      autoTracing: false,
      middleware: [toolSelectionMiddleware({
        maxTools: 2,
        select: ({ tools }) => {
          selected.push(tools.map((offered) => offered.name));
          return ["records_lookup", "records_archive"];
        }
      })]
    });
    expect(result.content).toBe("ok");
    expect(selected[0]).toEqual(["records_lookup", "records_archive", "records_purge"]);
    expect(wireTools(bodies[0]).map((entry) => entry.name)).toEqual(["records_lookup", "records_archive", "tool_search_tool_bm25"]);
    expect(wireTool(bodies[0], "records_archive")).toMatchObject({ defer_loading: true });
  });

  it("is in the request a beforeModel middleware sees", async () => {
    const { provider } = anthropic();
    const seen: ModelRequest["tools"][] = [];
    await runAgent(spec(provider.id, ["records_lookup", "records_archive"]), "Archive record 7.", {
      providers: [provider], tools: [lookup, archive], maxTurns: 2, autoTracing: false,
      middleware: [{ name: "record-tools", beforeModel: (request) => { seen.push(request.tools); return request; } }]
    });
    expect(seen[0]!.find((schema) => schema.name === "records_archive")?.deferLoading).toBe(true);
    expect(Object.hasOwn(seen[0]!.find((schema) => schema.name === "records_lookup")!, "deferLoading")).toBe(false);
  });
});

describe("tool wrappers keep deferLoading", () => {
  const child = agent({ id: "child", name: "Child", model: "child-model", instructions: "Answer.", tools: [], memory: false });
  const agentTool = (extra: Record<string, unknown>) => createAgentTool({
    name: "ask_child", description: "Ask a specialist.", agent: child,
    inputSchema: { type: "object", properties: { question: { type: "string" } } },
    mapInput: (input: { question?: string }) => String(input.question), selectOutput: (output) => String(output.content),
    ...extra
  } as Parameters<typeof createAgentTool>[0]);

  it("createAgentTool passes deferLoading: true to the tool and its schema", () => {
    const wrapped = agentTool({ deferLoading: true });
    expect(wrapped.deferLoading).toBe(true);
    expect(new ToolRegistry().register(wrapped).schemas()[0]!.deferLoading).toBe(true);
  });

  it("createAgentTool throws a TypeError for a non-boolean deferLoading", () => {
    expect(() => agentTool({ deferLoading: "yes" })).toThrow(TypeError);
  });

  it("createAgentTool reads a deferLoading getter once and keeps the value it checked", () => {
    let reads = 0;
    const options = Object.defineProperty({
      name: "ask_child", description: "Ask a specialist.", agent: child, inputSchema: { type: "object" },
      mapInput: () => "question", selectOutput: (output: { content: unknown }) => String(output.content)
    }, "deferLoading", { enumerable: true, get: () => (++reads === 1 ? true : "yes") });
    const wrapped = createAgentTool(options as unknown as Parameters<typeof createAgentTool>[0]);
    expect(reads).toBe(1);
    expect(wrapped.deferLoading).toBe(true);
  });

  it("createAgentTool without deferLoading builds a tool without the field (control)", () => {
    const wrapped = agentTool({});
    expect(Object.hasOwn(wrapped, "deferLoading")).toBe(false);
    expect(Object.hasOwn(new ToolRegistry().register(wrapped).schemas()[0]!, "deferLoading")).toBe(false);
  });

  it("emulateTools keeps deferLoading a class tool declares on its prototype", () => {
    class ArchiveTool {
      readonly name = "records_archive";
      readonly description = "Archive one record.";
      readonly inputSchema = { type: "object" };
      get deferLoading(): boolean { return true; }
      execute() { return null; }
    }
    const [emulated] = emulateTools([new ArchiveTool() as unknown as ToolDefinition], { emulate: () => null });
    expect(emulated!.deferLoading).toBe(true);
    expect(new ToolRegistry().register(emulated!).schemas()[0]!.deferLoading).toBe(true);
  });

  it("emulateTools keeps a plain object's own deferLoading (control)", () => {
    const [emulated] = emulateTools([archive], { emulate: () => null });
    expect(emulated!.deferLoading).toBe(true);
  });

  it("a forged tool's stand-in reads deferLoading from the forge's current version", () => {
    let held: ToolDefinition = { name: "forged_lookup", description: "Forged.", inputSchema: { type: "object" }, deferLoading: true, execute: () => null };
    const engine: ForgedToolSource = { getRegisteredTool: (name: string) => (name === held.name ? held : undefined) } as ForgedToolSource;
    const registry = new ToolRegistry();
    registry.register(forgedToolHandle(engine, held, registry));
    expect(registry.schemas()[0]!.deferLoading).toBe(true);
    held = { ...held, deferLoading: false };
    expect(Object.hasOwn(registry.schemas()[0]!, "deferLoading")).toBe(false);
  });
});
