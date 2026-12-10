import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ToolRegistry,
  createToolMediaAdmissionBudget,
  type ToolRegistryExecutionOptions,
  type ToolRegistryOptions
} from "./tools.js";
import { ToolTimeoutError } from "./tool-guards.js";
import type { ToolCall, ToolDefinition, ToolExecutionContext } from "./types.js";

// Structural option bags keep the BASE import/collection valid: missing behavior fails assertions.
type Policy = "return" | "raise" | ((error: unknown, call: ToolCall) => "return" | "raise");
const executionOptions = (toolErrors: Policy): ToolRegistryExecutionOptions & { toolErrors: Policy } => ({ toolErrors });
const registryOptions = (toolErrors: Policy): ToolRegistryOptions & { toolErrors: Policy } => ({ toolErrors });
const context = {} as ToolExecutionContext;
const schema = { type: "object", properties: { key: { type: "string" } }, additionalProperties: false } as const;
const failureTool = (execute: ToolDefinition["execute"]): ToolDefinition => ({
  name: "lookup", description: "Look up a key.", inputSchema: schema, execute
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("tool error policy", () => {
  it("registry raise preserves a synchronous thrown object", async () => {
    const original = { reason: "lookup failed" };
    const registry = new ToolRegistry(registryOptions("raise")).register(failureTool(() => { throw original; }));
    await expect(registry.execute("lookup", { key: "a", callId: "c1" }, context)).rejects.toBe(original);
  });

  it("execution policy overrides the registry default in both directions", async () => {
    const original = new Error("lookup failed");
    const execute = async () => { throw original; };
    const returning = new ToolRegistry(registryOptions("return")).register(failureTool(execute));
    await expect(returning.execute("lookup", {}, context, executionOptions("raise"))).rejects.toBe(original);
    const raising = new ToolRegistry(registryOptions("raise")).register(failureTool(execute));
    await expect(raising.execute("lookup", {}, context, executionOptions("return"))).resolves.toMatchObject({
      ok: false, content: null, error: "lookup failed"
    });
  });

  it("callable receives original errors and protocol call arguments", async () => {
    const recoverable = new Error("try another key");
    const fatal = new RangeError("lookup unavailable");
    const registry = new ToolRegistry().register(failureTool((input) => {
      throw input.key === "a" ? recoverable : fatal;
    }));
    const select = vi.fn((error: unknown, _call: ToolCall): "return" | "raise" => error instanceof RangeError ? "raise" : "return");
    const first = { key: "a", callId: "c1" };
    await expect(registry.execute("lookup", first, context, executionOptions(select))).resolves.toMatchObject({
      id: "c1", ok: false, error: "try another key"
    });
    expect(first).toEqual({ key: "a", callId: "c1" });
    expect(select).toHaveBeenNthCalledWith(1, recoverable, { id: "c1", name: "lookup", arguments: { key: "a" } });
    await expect(registry.execute("lookup", { key: "b", callId: "c2" }, context, executionOptions(select))).rejects.toBe(fatal);
    expect(select).toHaveBeenNthCalledWith(2, fatal, { id: "c2", name: "lookup", arguments: { key: "b" } });
  });

  it("raise cleans media, timers and parent listeners before selection for sync and async failures", async () => {
    vi.useFakeTimers();
    for (const asynchronous of [false, true]) {
      const original = new Error("failed after emission");
      const parent = new AbortController();
      const add = vi.spyOn(parent.signal, "addEventListener");
      const remove = vi.spyOn(parent.signal, "removeEventListener");
      const budget = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 4096 });
      const media = [{ type: "file" as const, mimeType: "text/plain", data: "eA==" }];
      let savedContext: ToolExecutionContext | undefined;
      const registry = new ToolRegistry().register(failureTool((_input, ctx) => {
        savedContext = ctx;
        expect(ctx.emitMedia?.(media)).toEqual({ accepted: true });
        if (asynchronous) return Promise.reject(original);
        throw original;
      }));
      const select = vi.fn((error: unknown): "raise" => {
        expect(error).toBe(original);
        expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
        expect(vi.getTimerCount()).toBe(0);
        expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
        expect(savedContext?.emitMedia?.(media)).toMatchObject({ accepted: false, reason: "execution_settled" });
        return "raise";
      });
      await expect(registry.execute("lookup", {}, { ...context, signal: parent.signal }, {
        ...executionOptions(select), mediaAdmission: budget, timeoutMs: 1000
      })).rejects.toBe(original);
      expect(select).toHaveBeenCalledTimes(1);
      parent.abort();
      expect(savedContext?.signal?.aborted).toBe(false);
      expect(budget.snapshot()).toMatchObject({ admittedParts: 0, admittedEncodedBytes: 0 });
    }
  });

  it("raise preserves the timeout error after aborting the tool and clearing its timer", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let selected: unknown;
    const registry = new ToolRegistry().register(failureTool((_input, ctx) => {
      signal = ctx.signal;
      return new Promise<never>(() => undefined);
    }));
    const pending = registry.execute("lookup", {}, context, {
      ...executionOptions((error) => { selected = error; return "raise"; }), timeoutMs: 25
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(25);
    const thrown = await pending;
    expect(thrown).toBeInstanceOf(ToolTimeoutError);
    expect(thrown).toBe(selected);
    expect(thrown).toBe(signal?.reason);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("raise leaves validation refusals model-visible without selecting a policy", async () => {
    const execute = vi.fn(() => "unused");
    const select = vi.fn((): "raise" => "raise");
    const registry = new ToolRegistry({ validateInput: true }).register(failureTool(execute));
    await expect(registry.execute("lookup", { key: 123, callId: "bad" }, context, executionOptions(select))).resolves.toMatchObject({
      id: "bad", ok: false, error: expect.stringContaining("Invalid input")
    });
    await expect(registry.execute("missing", {}, context, executionOptions(select))).resolves.toMatchObject({
      ok: false, error: "Unknown tool: missing"
    });
    expect(execute).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });
});
