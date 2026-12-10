import { describe, expect, it, vi } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "./types.js";

// Keep collection working on the parent commit: every case asserts the missing export.
type Request = { name: string; input: JsonObject; signal: AbortSignal | undefined };
type Options = {
  emulate: (request: Request) => JsonValue | Promise<JsonValue>;
  only?: readonly string[];
  except?: readonly string[];
};
type EmulateTools = (tools: readonly ToolDefinition[], options: Options) => ToolDefinition[];
async function loadEmulateTools(): Promise<EmulateTools> {
  const path = "./tool-emulator.js";
  const module = await import(path).catch(() => ({})) as { emulateTools?: EmulateTools };
  expect(module.emulateTools, "tool-emulator must export emulateTools").toBeTypeOf("function");
  return module.emulateTools!;
}

const context = {} as ToolExecutionContext;
function fixture(name = "lookup") {
  const execute = vi.fn(() => ({ real: name }));
  const tool: ToolDefinition = {
    name, description: `Look up ${name}.`,
    inputSchema: {
      type: "object", properties: { key: { type: "string" } },
      required: ["key"], additionalProperties: false
    },
    execute
  };
  return { tool, execute };
}

describe("emulateTools", () => {
  it("emulates every tool by default, without executing real tools", async () => {
    const emulateTools = await loadEmulateTools();
    const a = fixture("a"), b = fixture("b");
    const tools = Object.freeze([a.tool, b.tool]);
    const emulate = vi.fn(({ name, input }: Request) => ({ simulated: name, key: input.key! }));
    const wrapped = emulateTools(tools, { emulate });
    expect(wrapped).not.toBe(tools);
    expect(wrapped).toHaveLength(2);
    for (const [index, tool] of wrapped.entries()) {
      expect(tool).not.toBe(tools[index]);
      expect(await tool.execute({ key: "x" }, context)).toEqual({ simulated: tool.name, key: "x" });
      expect(tool.annotations?.metadata?.emulated).toBe(true);
    }
    expect(emulate).toHaveBeenCalledTimes(2);
    expect(a.execute).not.toHaveBeenCalled();
    expect(b.execute).not.toHaveBeenCalled();
  });

  it("preserves tool shape, schema, projection and annotations while merging metadata immutably", async () => {
    const emulateTools = await loadEmulateTools();
    const base = fixture();
    const metadata = Object.freeze({ source: "fixture", emulated: false, nested: { version: 1 } });
    const annotations = Object.freeze({ readOnly: true, risk: "low" as const, timeoutMs: 1000, metadata });
    const receivers: unknown[] = [];
    const projectResultForModel = function (this: unknown, value: JsonValue) { receivers.push(this); return value; };
    const original = Object.freeze({ ...base.tool, annotations, projectResultForModel, extension: "kept" });
    const [wrapped] = emulateTools([original], { emulate: () => "fake" });
    // The projector is forwarded, not copied: it must still run with the original tool as receiver.
    expect(wrapped).toEqual({
      ...original, execute: expect.any(Function), projectResultForModel: expect.any(Function),
      annotations: { ...annotations, metadata: { ...metadata, emulated: true } }
    });
    expect(wrapped?.inputSchema).toBe(original.inputSchema);
    expect(wrapped?.projectResultForModel?.("projected")).toBe("projected");
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(original);
    expect(wrapped?.annotations).not.toBe(annotations);
    expect(wrapped?.annotations?.metadata).not.toBe(metadata);
    expect(wrapped?.annotations?.metadata?.nested).toBe(metadata.nested);
    expect(original.annotations.metadata.emulated).toBe(false);
    expect(original.execute).toBe(base.execute);
  });

  it.each([
    { label: "only", selection: { only: ["a"] }, selected: ["a"] },
    { label: "except", selection: { except: ["a"] }, selected: ["b", "c"] },
    { label: "combined (except wins)", selection: { only: ["a", "b"], except: ["b", "c"] }, selected: ["a"] },
    { label: "empty only", selection: { only: [] }, selected: [] },
    { label: "empty except", selection: { except: [] }, selected: ["a", "b", "c"] },
    { label: "duplicate names", selection: { only: ["a", "a"], except: ["b", "b"] }, selected: ["a"] }
  ])("selects $label and returns unselected tool objects unchanged", async ({ selection, selected }) => {
    const emulateTools = await loadEmulateTools();
    const fixtures = [fixture("a"), fixture("b"), fixture("c")];
    const tools = fixtures.map(({ tool }) => tool);
    const emulate = vi.fn(() => "emulated");
    const wrapped = emulateTools(tools, { emulate, ...selection });
    expect(wrapped.map(({ name }) => name)).toEqual(["a", "b", "c"]);
    for (const [index, tool] of wrapped.entries()) {
      if (selected.includes(tool.name)) {
        expect(tool).not.toBe(tools[index]);
        expect(await tool.execute({ key: "x" }, context)).toBe("emulated");
        expect(fixtures[index]!.execute).not.toHaveBeenCalled();
      } else {
        expect(tool).toBe(tools[index]);
        expect(await tool.execute({ key: "x" }, context)).toEqual({ real: tool.name });
        expect(fixtures[index]!.execute).toHaveBeenCalledTimes(1);
      }
    }
    expect(emulate).toHaveBeenCalledTimes(selected.length);
  });

  it.each(["only", "except"] as const)("rejects unknown %s names at construction", async (key) => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const emulate = vi.fn(() => null);
    expect(() => emulateTools([tool], { emulate, [key]: ["missing"] })).toThrow(/missing/);
    expect(emulate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("validates except names even when only selects no tools", async () => {
    const emulateTools = await loadEmulateTools();
    expect(() => emulateTools([], { emulate: () => null, only: [], except: ["missing"] })).toThrow(/missing/);
    expect(emulateTools([], { emulate: () => null })).toEqual([]);
  });

  it("passes emulated results and call ids through the ordinary registry", async () => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const content = { found: ["a", "b"] };
    const emulate = vi.fn(async () => content);
    const [wrapped] = emulateTools([tool], { emulate });
    const registry = new ToolRegistry({ validateInput: true }).register(wrapped!);
    const result = await registry.execute(tool.name, { key: "x", callId: "c1" }, context);
    expect(result).toMatchObject({ id: "c1", name: tool.name, ok: true, content });
    expect(result.content).toBe(content);
    expect(result.metadata?.durationMs).toEqual(expect.any(Number));
    expect(emulate).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("strips only the top-level callId without mutating frozen input", async () => {
    const emulateTools = await loadEmulateTools();
    const { tool } = fixture();
    const nested = { callId: "application-data" };
    const input = Object.freeze({ key: "x", callId: "transport-id", nested });
    const emulate = vi.fn((_request: Request) => null);
    const [wrapped] = emulateTools([tool], { emulate });
    await wrapped!.execute(input, context);
    const request = emulate.mock.calls[0]![0];
    expect(request).toEqual({ name: tool.name, input: { key: "x", nested }, signal: undefined });
    expect(Object.hasOwn(request.input, "callId")).toBe(false);
    expect(request.input).not.toBe(input);
    expect(request.input.nested).toBe(nested);
    expect(input.callId).toBe("transport-id");
  });

  it("forwards the context signal through the registry", async () => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const controller = new AbortController();
    const emulate = vi.fn((_request: Request) => "fake");
    const [wrapped] = emulateTools([tool], { emulate });
    await new ToolRegistry().register(wrapped!).execute(tool.name, {}, { ...context, signal: controller.signal });
    const request = emulate.mock.calls[0]![0];
    expect(request.signal).toBe(controller.signal);
    controller.abort();
    expect(request.signal?.aborted).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["throw", "reject"])("turns emulator %s into an ordinary tool error without real fallback", async (mode) => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const error = new Error("emulator unavailable");
    const emulate = vi.fn(() => { if (mode === "throw") throw error; return Promise.reject(error); });
    const [wrapped] = emulateTools([tool], { emulate });
    const result = await new ToolRegistry().register(wrapped!).execute(tool.name, { callId: "c-error" }, context);
    expect(result).toMatchObject({ id: "c-error", name: tool.name, ok: false, content: null, error: error.message });
    expect(emulate).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves registry raise policy in control of emulator errors", async () => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const error = new Error("emulator unavailable");
    const [wrapped] = emulateTools([tool], { emulate: () => { throw error; } });
    const registry = new ToolRegistry({ toolErrors: "raise" }).register(wrapped!);
    await expect(registry.execute(tool.name, {}, context)).rejects.toBe(error);
    expect(execute).not.toHaveBeenCalled();
  });

  it("retains registry input validation before calling the emulator", async () => {
    const emulateTools = await loadEmulateTools();
    const { tool, execute } = fixture();
    const emulate = vi.fn(() => null);
    const [wrapped] = emulateTools([tool], { emulate });
    const result = await new ToolRegistry({ validateInput: true }).register(wrapped!).execute(tool.name, { key: 42 }, context);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Invalid input") });
    expect(emulate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("ignores inherited selection fields without reading their getters", async () => {
    const emulateTools = await loadEmulateTools();
    const inherited = vi.fn(() => ["missing"]);
    const prototype = Object.defineProperties({}, { only: { get: inherited }, except: { get: inherited } });
    const options = Object.assign(Object.create(prototype) as Options, { emulate: () => "fake" });
    const { tool } = fixture();
    const [wrapped] = emulateTools([tool], options);
    expect(wrapped).not.toBe(tool);
    expect(await wrapped!.execute({}, context)).toBe("fake");
    expect(inherited).not.toHaveBeenCalled();
  });

  it("requires an own callable emulate option", async () => {
    const emulateTools = await loadEmulateTools();
    const inherited = vi.fn(() => () => "fake");
    const options = Object.create(Object.defineProperty({}, "emulate", { get: inherited })) as Options;
    expect(() => emulateTools([fixture().tool], options)).toThrow(/emulate/);
    expect(() => emulateTools([], { emulate: null } as unknown as Options)).toThrow(/emulate/);
    expect(inherited).not.toHaveBeenCalled();
  });

  it("uses only own input and context fields, not inherited request data", async () => {
    const emulateTools = await loadEmulateTools();
    const inherited = vi.fn(() => { throw new Error("inherited field read"); });
    const input = Object.assign(Object.create(Object.defineProperties({}, {
      secret: { get: inherited, enumerable: true }, callId: { get: inherited }
    })) as JsonObject, { key: "own" });
    const inheritedContext = Object.create(Object.defineProperty({}, "signal", { get: inherited })) as ToolExecutionContext;
    const emulate = vi.fn((_request: Request) => null);
    const [wrapped] = emulateTools([fixture().tool], { emulate });
    await wrapped!.execute(input, inheritedContext);
    const request = emulate.mock.calls[0]![0];
    expect(request).toEqual({ name: "lookup", input: { key: "own" }, signal: undefined });
    expect(request.input.secret).toBeUndefined();
    expect(inherited).not.toHaveBeenCalled();
  });
});
