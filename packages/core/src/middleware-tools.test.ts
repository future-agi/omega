import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { isSuspendableTool, suspendableTool } from "./tool-suspension.js";
import type { DefineAgentOptions } from "./framework.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./types.js";

// A variable import defers resolution until each test runs, so a missing module fails each
// named case on its own assertion instead of failing collection of the whole file.
interface Loaded {
  withMiddlewareTools: (options: Record<string, unknown>) => {
    tools: ToolRegistry;
    middleware: readonly RuntimeMiddleware[];
    agent: AgentSpec;
    contributed: readonly { middlewareIndex: number; toolName: string }[];
  };
  agentWithMiddlewareTools: (agent: DefineAgentOptions, middleware: readonly RuntimeMiddleware[], options?: Record<string, unknown>) => DefineAgentOptions;
  middlewareTools: (middleware: RuntimeMiddleware) => readonly ToolDefinition[];
  MiddlewareToolsError: new (...args: never[]) => Error & { code: string; middlewareIndex?: number; toolIndex?: number };
  MIDDLEWARE_TOOLS_MAX_PER_MIDDLEWARE: number;
  MIDDLEWARE_TOOLS_MAX_TOTAL: number;
}

async function load(): Promise<Loaded> {
  const path = "./middleware-tools.js";
  const loaded = await import(path).catch(() => ({})) as Partial<Loaded>;
  expect(loaded.withMiddlewareTools, "withMiddlewareTools export").toBeTypeOf("function");
  return loaded as Loaded;
}

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "mw-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const schema: JsonObject = { type: "object", properties: {}, additionalProperties: false };

function readTool(name: string, result = "ok"): ToolDefinition {
  return {
    name,
    description: `Read ${name}.`,
    inputSchema: schema,
    annotations: { readOnly: true },
    async execute() { return { result }; }
  };
}

function writeTool(name: string): ToolDefinition {
  return { name, description: `Write ${name}.`, inputSchema: schema, async execute() { return { wrote: true }; } };
}

function withTools(name: string, tools: readonly ToolDefinition[]): RuntimeMiddleware & { readonly tools: readonly ToolDefinition[] } {
  return { name, tools };
}

const agent: AgentSpec = { id: "mw-agent", name: "Agent", instructions: "Help.", model: "mw-model", tools: [], sandbox: { mode: "none" } };

describe("middlewareTools and withMiddlewareTools", () => {
  it("a middleware's tools are registered and offered in the first model request", async () => {
    const { withMiddlewareTools } = await load();
    const provider = scripted([{ content: "Done." }]);
    const built = withMiddlewareTools({ middleware: [withTools("notes", [readTool("notes_read")])], agent });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: built.tools, middleware: built.middleware });
    await runtime.run(built.agent, { input: "Hi" });
    expect(provider.seen[0]!.tools.map((tool) => tool.name)).toEqual(["notes_read"]);
    expect(built.contributed).toEqual([{ middlewareIndex: 0, toolName: "notes_read" }]);
  });

  it("the model calls a middleware tool and the run gets its result", async () => {
    const { withMiddlewareTools } = await load();
    const provider = scripted([
      { content: "", toolCalls: [{ id: "c1", name: "notes_read", arguments: {} }] },
      { content: "Done." }
    ]);
    const built = withMiddlewareTools({ middleware: [withTools("notes", [readTool("notes_read", "from-notes")])], agent });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: built.tools, middleware: built.middleware });
    const output = await runtime.run(built.agent, { input: "Hi" });
    expect(output.content).toBe("Done.");
    expect(output.toolResults[0]).toMatchObject({ name: "notes_read", ok: true, content: { result: "from-notes" } });
  });

  it("appends contributed names to an agent tools list, including an empty one, and returns a new spec", async () => {
    const { withMiddlewareTools } = await load();
    const middleware = [withTools("a", [readTool("a_one"), readTool("a_two")]), withTools("b", [readTool("b_one")])];
    const listed: AgentSpec = { ...agent, tools: ["own_tool", "a_two"] };
    const built = withMiddlewareTools({ middleware, agent: listed });
    expect(built.agent.tools).toEqual(["own_tool", "a_two", "a_one", "b_one"]);
    expect(built.agent).not.toBe(listed);
    expect(listed.tools).toEqual(["own_tool", "a_two"]);
    const empty = withMiddlewareTools({ middleware, agent });
    expect(empty.agent.tools).toEqual(["a_one", "a_two", "b_one"]);
    expect(agent.tools).toEqual([]);
    const off = withMiddlewareTools({ middleware, agent: listed, addToAgent: false });
    expect(off.agent.tools).toEqual(["own_tool", "a_two"]);
  });

  it("leaves an absent tools list and toolAccess all unchanged", async () => {
    const { withMiddlewareTools } = await load();
    const middleware = [withTools("a", [readTool("a_one")])];
    const { tools: _unused, ...bare } = agent;
    const absent = withMiddlewareTools({ middleware, agent: bare as AgentSpec });
    expect(absent.agent.tools).toBeUndefined();
    const all = withMiddlewareTools({ middleware, agent: { ...bare, toolAccess: "all" } as AgentSpec });
    expect(all.agent.tools).toBeUndefined();
    expect(all.agent.toolAccess).toBe("all");
    expect(all.tools.get("a_one")).toBeDefined();
  });

  it("a non-read-only tool without an approval policy gets approval always by default", async () => {
    const { withMiddlewareTools } = await load();
    const original = writeTool("w_one");
    const built = withMiddlewareTools({ middleware: [withTools("w", [original])], agent });
    const registered = built.tools.get("w_one")!;
    expect(registered).not.toBe(original);
    expect(registered.annotations?.approval).toEqual({ mode: "always", reason: "Added by middleware." });
    expect(original.annotations).toBeUndefined();
    const provider = scripted([{ content: "", toolCalls: [{ id: "c1", name: "w_one", arguments: {} }] }, { content: "Done." }]);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: built.tools, middleware: built.middleware });
    const output = await runtime.run(built.agent, { input: "Hi" });
    expect(output.toolResults[0]).toMatchObject({ name: "w_one", ok: false });
  });

  it("a tool with its own approval policy or readOnly true passes through as the same object", async () => {
    const { withMiddlewareTools } = await load();
    const own: ToolDefinition = { ...writeTool("own_policy"), annotations: { approval: { mode: "never" } } };
    const read = readTool("read_only");
    const built = withMiddlewareTools({ middleware: [withTools("m", [own, read])], agent });
    expect(built.tools.get("own_policy")).toBe(own);
    expect(built.tools.get("read_only")).toBe(read);
  });

  it("approveWrites false registers the contributed tool as given", async () => {
    const { withMiddlewareTools } = await load();
    const original = writeTool("w_given");
    const built = withMiddlewareTools({ middleware: [withTools("w", [original])], agent, approveWrites: false });
    expect(built.tools.get("w_given")).toBe(original);
  });

  it("a copied tool delegates execute to the original, class-instance tools included", async () => {
    const { withMiddlewareTools } = await load();
    class Counter {
      readonly name = "counter";
      readonly description = "Count.";
      readonly inputSchema = schema;
      calls = 0;
      async execute(): Promise<JsonObject> { this.calls += 1; return { calls: this.calls }; }
    }
    const instance = new Counter();
    const built = withMiddlewareTools({ middleware: [withTools("c", [instance as unknown as ToolDefinition])], agent });
    const registered = built.tools.get("counter")!;
    expect(registered).not.toBe(instance);
    expect(await registered.execute({}, {} as never)).toEqual({ calls: 1 });
    expect(instance.calls).toBe(1);
    expect(registered.annotations?.approval?.mode).toBe("always");
  });

  it("the same tool from two middleware or already registered is registered once", async () => {
    const { withMiddlewareTools } = await load();
    const shared = readTool("shared");
    const built = withMiddlewareTools({ middleware: [withTools("a", [shared]), withTools("b", [shared])], agent });
    expect(built.tools.list().map((tool) => tool.name)).toEqual(["shared"]);
    const registry = new ToolRegistry({ validateInput: true }).register(shared);
    const again = withMiddlewareTools({ middleware: [withTools("a", [shared])], agent, tools: registry });
    expect(again.tools).toBe(registry);
    expect(registry.get("shared")).toBe(shared);
    const writes = writeTool("w_shared");
    const twice = withMiddlewareTools({ middleware: [withTools("a", [writes]), withTools("b", [writes])], agent });
    expect(twice.tools.list().map((tool) => tool.name)).toEqual(["w_shared"]);
    const registeredOnce = twice.tools.get("w_shared")!;
    const third = withMiddlewareTools({ middleware: [withTools("a", [writes])], agent, tools: twice.tools });
    expect(third.tools.get("w_shared")).toBe(registeredOnce);
  });

  it("a different tool under a taken name fails with name_clash and registers nothing", async () => {
    const { withMiddlewareTools, MiddlewareToolsError } = await load();
    const registry = new ToolRegistry({ validateInput: true }).register(readTool("taken"));
    const before = registry.list().length;
    const spec: AgentSpec = { ...agent, tools: ["x"] };
    let error: unknown;
    try {
      withMiddlewareTools({ middleware: [withTools("a", [readTool("fresh"), readTool("taken")])], agent: spec, tools: registry });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MiddlewareToolsError);
    expect((error as { code: string }).code).toBe("name_clash");
    expect((error as Error).message).not.toContain("taken");
    expect(registry.list()).toHaveLength(before);
    expect(registry.get("fresh")).toBeUndefined();
    expect(spec.tools).toEqual(["x"]);
    expect(() => withMiddlewareTools({ middleware: [withTools("a", [readTool("dup")]), withTools("b", [readTool("dup")])], agent }))
      .toThrowError(expect.objectContaining({ code: "name_clash" }));
  });

  it("a malformed tools field fails with invalid_tools and carries no tool text", async () => {
    const { withMiddlewareTools } = await load();
    const secret = "secret-tool-text";
    const bad: unknown[] = [
      "not a list",
      [{ name: secret }],
      [{ name: "", execute: () => ({}) }],
      [{ name: "x".repeat(129), execute: () => ({}), inputSchema: schema }],
      [null],
      [{ name: secret, description: "d", inputSchema: "nope", execute: () => ({}) }]
    ];
    for (const tools of bad) {
      let error: (Error & { code?: string; middlewareIndex?: number }) | undefined;
      try {
        withMiddlewareTools({ middleware: [{ name: "m", tools } as unknown as RuntimeMiddleware], agent });
      } catch (caught) {
        error = caught as Error;
      }
      expect(error?.code).toBe("invalid_tools");
      expect(error?.middlewareIndex).toBe(0);
      expect(error?.message).not.toContain(secret);
    }
  });

  it("more than 64 tools on one middleware or 256 in all fails with too_many_tools", async () => {
    const { withMiddlewareTools, MIDDLEWARE_TOOLS_MAX_PER_MIDDLEWARE, MIDDLEWARE_TOOLS_MAX_TOTAL } = await load();
    expect(MIDDLEWARE_TOOLS_MAX_PER_MIDDLEWARE).toBe(64);
    expect(MIDDLEWARE_TOOLS_MAX_TOTAL).toBe(256);
    const make = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => readTool(`${prefix}_${i}`));
    expect(() => withMiddlewareTools({ middleware: [withTools("a", make("a", 65))], agent })).toThrowError(expect.objectContaining({ code: "too_many_tools" }));
    expect(() => withMiddlewareTools({ middleware: [withTools("a", make("a", 64))], agent })).not.toThrow();
    const five = ["a", "b", "c", "d", "e"].map((p) => withTools(p, make(p, 52)));
    expect(() => withMiddlewareTools({ middleware: five, agent })).toThrowError(expect.objectContaining({ code: "too_many_tools" }));
  });

  it("a non-boolean addToAgent or approveWrites throws invalid_option", async () => {
    const { withMiddlewareTools } = await load();
    for (const bad of ["false", 0, null, 1]) {
      expect(() => withMiddlewareTools({ middleware: [], agent, addToAgent: bad })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
      expect(() => withMiddlewareTools({ middleware: [], agent, approveWrites: bad })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    }
    expect(() => withMiddlewareTools({ middleware: "nope", agent })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    expect(() => withMiddlewareTools({ middleware: Array.from({ length: 65 }, (_, i) => ({ name: `m${i}` })), agent })).toThrowError(expect.objectContaining({ code: "invalid_option" }));
    expect(() => withMiddlewareTools(undefined as never)).toThrowError(expect.objectContaining({ code: "invalid_option" }));
  });

  it("ignores a tools field inherited from an Object.create base", async () => {
    const { withMiddlewareTools, middlewareTools } = await load();
    const inheriting = Object.assign(Object.create({ tools: [readTool("inherited")] }) as object, { name: "inh" }) as RuntimeMiddleware;
    expect(middlewareTools(inheriting)).toEqual([]);
    expect(middlewareTools({ name: "none" })).toEqual([]);
    const built = withMiddlewareTools({ middleware: [inheriting], agent });
    expect(built.tools.get("inherited")).toBeUndefined();
    expect(built.contributed).toEqual([]);
    const options = Object.assign(Object.create({ addToAgent: false }) as object, { middleware: [withTools("a", [readTool("a_one")])], agent });
    expect(withMiddlewareTools(options as Record<string, unknown>).agent.tools).toEqual(["a_one"]);
  });

  it("agentWithMiddlewareTools appends tool objects for runAgent and refuses tools all", async () => {
    const { agentWithMiddlewareTools } = await load();
    const mine = readTool("mine");
    const theirs = readTool("theirs");
    const writer = writeTool("writer");
    const base: DefineAgentOptions = { name: "A", model: "mw-model", tools: [mine, "named"] };
    const out = agentWithMiddlewareTools(base, [withTools("m", [mine, theirs, writer])]);
    expect(out).not.toBe(base);
    const list = out.tools as readonly (string | ToolDefinition)[];
    expect(list[0]).toBe(mine);
    expect(list[1]).toBe("named");
    expect(list.filter((t) => t === mine)).toHaveLength(1);
    expect(list[2]).toBe(theirs);
    expect((list[3] as ToolDefinition).name).toBe("writer");
    expect((list[3] as ToolDefinition).annotations?.approval?.mode).toBe("always");
    expect(base.tools).toHaveLength(2);
    const absent = agentWithMiddlewareTools({ name: "A", model: "mw-model" }, [withTools("m", [theirs])]);
    expect(absent.tools).toEqual([theirs]);
    expect(() => agentWithMiddlewareTools({ name: "A", model: "mw-model", tools: "all" }, [withTools("m", [theirs])]))
      .toThrowError(expect.objectContaining({ code: "tool_access_all" }));
    expect(() => agentWithMiddlewareTools({ name: "A", model: "mw-model", tools: [readTool("theirs")] }, [withTools("m", [theirs])]))
      .toThrowError(expect.objectContaining({ code: "name_clash" }));
  });

  it("a tool whose approval policy is null, empty or has an unknown mode gets approval always by default", async () => {
    const { withMiddlewareTools } = await load();
    const policies: unknown[] = [null, {}, { mode: "sometimes" }];
    const tools = policies.map((approval, i) => ({ ...writeTool(`bad_policy_${i}`), annotations: { approval } }) as unknown as ToolDefinition);
    const built = withMiddlewareTools({ middleware: [withTools("p", tools)], agent });
    for (let i = 0; i < tools.length; i += 1) {
      const registered = built.tools.get(`bad_policy_${i}`)!;
      expect(registered).not.toBe(tools[i]);
      expect(registered.annotations?.approval).toEqual({ mode: "always", reason: "Added by middleware." });
    }
  });

  it("the approval copy of a suspendable tool stays suspendable", async () => {
    const { withMiddlewareTools } = await load();
    const original = suspendableTool(writeTool("w_suspend"));
    const built = withMiddlewareTools({ middleware: [withTools("s", [original])], agent });
    const registered = built.tools.get("w_suspend")!;
    expect(registered).not.toBe(original);
    expect(registered.annotations?.approval?.mode).toBe("always");
    expect(isSuspendableTool(registered)).toBe(true);
  });

  it("a copied tool delegates projectResultForModel to the original, class-instance tools included", async () => {
    const { withMiddlewareTools } = await load();
    class Masked {
      readonly name = "masked";
      readonly description = "Mask.";
      readonly inputSchema = schema;
      readonly #kept = "kept";
      async execute(): Promise<JsonObject> { return { secret: "s" }; }
      projectResultForModel(): JsonValue { return { field: this.#kept }; }
    }
    const instance = new Masked();
    const built = withMiddlewareTools({ middleware: [withTools("p", [instance as unknown as ToolDefinition])], agent });
    const registered = built.tools.get("masked")!;
    expect(registered).not.toBe(instance);
    expect(registered.projectResultForModel!({ secret: "s" })).toEqual({ field: "kept" });
  });

  it("an annotations field that is not an object fails with invalid_tools and indexes", async () => {
    const { withMiddlewareTools } = await load();
    for (const annotations of [null, "read-only"]) {
      const bad = { ...writeTool("bad_annotations"), annotations } as unknown as ToolDefinition;
      let error: (Error & { code?: string; middlewareIndex?: number; toolIndex?: number }) | undefined;
      try {
        withMiddlewareTools({ middleware: [withTools("m", [readTool("fine"), bad])], agent });
      } catch (caught) {
        error = caught as Error;
      }
      expect(error?.code).toBe("invalid_tools");
      expect(error?.middlewareIndex).toBe(0);
      expect(error?.toolIndex).toBe(1);
    }
  });
});
