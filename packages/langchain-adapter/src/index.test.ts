import { describe, expect, it, vi } from "vitest";
import { ToolRegistry, type JsonObject, type ToolExecutionContext } from "@omega/core";
import * as adapter from "./index.js";
import type { LangChainToolLike } from "./index.js";

const context = { signal: new AbortController().signal } as ToolExecutionContext;
function fakeTool(overrides: Partial<LangChainToolLike> = {}): LangChainToolLike {
  return {
    name: "lookup",
    description: "Look up a value",
    invoke: async () => "found",
    ...overrides
  };
}

describe("LangChain tool adapter", () => {
  it("maps name, description and a JSON Schema object unchanged", async () => {
    const schema: JsonObject = {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false
    };
    const source = fakeTool({ schema });
    const tool = await adapter.fromLangChainTool(source);
    expect(tool.name).toBe(source.name);
    expect(tool.description).toBe(source.description);
    expect(tool.inputSchema).toBe(schema);
    expect(tool.annotations).toBeUndefined();
    const annotations = { readOnly: false, idempotent: false };
    const annotated = await adapter.fromLangChainTool(source, { annotations });
    expect(annotated.annotations).toBe(annotations);
    const propertiesOnly = { properties: { query: { type: "string" } } };
    expect((await adapter.fromLangChainTool(fakeTool({ schema: propertiesOnly }))).inputSchema)
      .toBe(propertiesOnly);
  });

  it("converts a Zod-like schema through the injected toJsonSchema", async () => {
    const converted: JsonObject = { type: "object", properties: { query: { type: "string" } } };
    const toJsonSchema = vi.fn(async (_schema: unknown) => converted);
    const schemas = [
      { _def: { typeName: "ZodObject" } },
      { type: "object", properties: {}, _def: {} },
      { type: "object", properties: {}, "~standard": {} }
    ];
    for (const schema of schemas) {
      const tool = await adapter.fromLangChainTool(fakeTool({ schema }), { toJsonSchema });
      expect(tool.inputSchema).toBe(converted);
      expect(toJsonSchema).toHaveBeenLastCalledWith(schema);
    }
    const error = new Error("schema conversion failed");
    await expect(adapter.fromLangChainTool(fakeTool({ schema: schemas[0] }), {
      toJsonSchema: () => { throw error; }
    })).rejects.toBe(error);
  });

  it("gives a schemaless tool an empty object schema", async () => {
    const toJsonSchema = vi.fn();
    const tool = await adapter.fromLangChainTool(fakeTool(), { toJsonSchema });
    expect(tool.inputSchema).toEqual({ type: "object", properties: {} });
    expect(toJsonSchema).not.toHaveBeenCalled();
  });

  it("invokes the LangChain tool with the call's arguments and the run's AbortSignal", async () => {
    const controller = new AbortController();
    const input = { query: "hello", nested: { limit: 3 } };
    const invoke = vi.fn(async (_input: unknown, _config?: { signal?: AbortSignal }) => "found");
    const tool = await adapter.fromLangChainTool(fakeTool({ invoke }));
    await tool.execute(input, { ...context, signal: controller.signal });
    expect(invoke).toHaveBeenCalledWith(input, { signal: controller.signal });
    expect(invoke.mock.calls[0]?.[0]).toBe(input);
    expect(invoke.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    expect(invoke.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await tool.execute({}, {} as ToolExecutionContext);
    expect(invoke).toHaveBeenLastCalledWith({}, { signal: undefined });
  });

  it("returns string results unchanged and ToolMessage-like content as its content", async () => {
    for (const value of ["found", ""]) {
      const tool = await adapter.fromLangChainTool(fakeTool({ invoke: async () => value }));
      expect(await tool.execute({}, context)).toBe(value);
      const message = { content: value, tool_call_id: "call-1", name: "lookup" };
      const wrapped = await adapter.fromLangChainTool(fakeTool({ invoke: async () => message }));
      expect(await wrapped.execute({}, context)).toBe(value);
    }
  });

  it("JSON-round-trips object results and rejects non-serialisable ones", async () => {
    const result = { values: [1, null, true], date: new Date("2026-01-01T00:00:00Z"), omitted: undefined };
    const tool = await adapter.fromLangChainTool(fakeTool({ invoke: async () => result }));
    const mapped = await tool.execute({}, context);
    expect(mapped).toEqual({ values: [1, null, true], date: "2026-01-01T00:00:00.000Z" });
    expect(mapped).not.toBe(result);
    for (const value of [null, 42, false, ["item"], { content: [{ type: "text", text: "block" }] }]) {
      const wrapped = await adapter.fromLangChainTool(fakeTool({ invoke: async () => value }));
      expect(await wrapped.execute({}, context)).toEqual(value);
    }
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const value of [undefined, () => "not JSON", Symbol("not JSON"), 1n, cycle]) {
      const wrapped = await adapter.fromLangChainTool(fakeTool({ invoke: async () => value }));
      await expect(wrapped.execute({}, context)).rejects.toThrow();
    }
  });

  it("lets a LangChain tool error fail the call", async () => {
    const error = new Error("upstream invocation failed");
    const tool = await adapter.fromLangChainTool(fakeTool({ invoke: async () => { throw error; } }));
    await expect(tool.execute({}, context)).rejects.toBe(error);
    const registry = new ToolRegistry().register(tool);
    const result = await registry.execute(tool.name, {}, context);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(error.message);
  });

  it("renames a tool and refuses a name the registry would refuse", async () => {
    const source = fakeTool();
    const renamed = await adapter.fromLangChainTool(source, { name: "renamed" });
    expect(renamed.name).toBe("renamed");
    expect(source.name).toBe("lookup");
    const registry = new ToolRegistry().register(renamed);
    expect(() => registry.register(renamed)).toThrow("Tool already registered: renamed");
    await expect(adapter.fromLangChainTools([source, fakeTool({ name: "other" })], {
      name: "renamed"
    })).rejects.toThrow(/duplicate.*renamed/i);
    // This bound registry has no name-format rule: do not silently add one in the adapter.
    for (const name of ["", "has spaces", "slash/name", "λ", "a".repeat(100)]) {
      const tool = await adapter.fromLangChainTool(source, { name });
      expect(() => new ToolRegistry().register(tool)).not.toThrow();
      expect(tool.name).toBe(name);
    }
  });

  it("refuses duplicate names in fromLangChainTools", async () => {
    await expect(adapter.fromLangChainTools([fakeTool(), fakeTool()]))
      .rejects.toThrow(/duplicate.*lookup/i);
    const tools = await adapter.fromLangChainTools([fakeTool(), fakeTool({ name: "second" })]);
    expect(tools.map((tool) => tool.name)).toEqual(["lookup", "second"]);
    expect(await adapter.fromLangChainTools([])).toEqual([]);
  });

  it("runs inside a real ToolRegistry: register then execute returns the mapped result", async () => {
    const invoke = vi.fn(async (input: unknown) => ({
      content: `received:${(input as JsonObject).query}`,
      tool_call_id: "call-1"
    }));
    const tool = await adapter.fromLangChainTool(fakeTool({
      schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      invoke
    }));
    const registry = new ToolRegistry({ validateInput: true }).register(tool);
    const result = await registry.execute(tool.name, { query: "hello" }, context);
    expect(result).toMatchObject({ name: "lookup", ok: true, content: "received:hello" });
    expect(invoke).toHaveBeenCalledWith({ query: "hello" }, { signal: context.signal });
    expect((await registry.execute(tool.name, {}, context)).ok).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("ignores annotations inherited through the options prototype", async () => {
    const options = Object.create({ annotations: { readOnly: false } }) as adapter.LangChainToolOptions;
    expect((await adapter.fromLangChainTool(fakeTool(), options)).annotations).toBeUndefined();
  });
});
