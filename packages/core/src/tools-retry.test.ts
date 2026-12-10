import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega, runAgent, type OmegaAppRunOptions } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ToolRegistry, createToolMediaAdmissionBudget, type ToolRegistryExecutionOptions } from "./tools.js";
import { ToolTimeoutError } from "./tool-guards.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ToolCall, ToolDefinition, ToolExecutionContext } from "./types.js";

// Structural bags collect on BASE; missing retry behavior fails assertions, not module imports.
type Retry = {
  maxRetries: number;
  initialDelayMs?: number;
  backoffFactor?: number;
  maxDelayMs?: number;
  jitter?: boolean;
  retryOn?: (error: unknown, call: ToolCall) => boolean;
  tools?: readonly string[];
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
};
const retry = (overrides: Partial<Retry> = {}): Retry => ({
  maxRetries: 2, initialDelayMs: 10, backoffFactor: 2, maxDelayMs: 30, jitter: false,
  sleep: async () => undefined, ...overrides
});
const executionOptions = (toolRetry: Retry): ToolRegistryExecutionOptions & { toolRetry: Retry } => ({ toolRetry });
const runOptions = (toolRetry: Retry): OmegaRuntimeRunOptions & { toolRetry: Retry } => ({ toolRetry });
const appOptions = (toolRetry: Retry): OmegaAppRunOptions & { toolRetry: Retry } => ({ toolRetry });
const context = {} as ToolExecutionContext;
const definition = (execute: ToolDefinition["execute"], readOnly = true): ToolDefinition => ({
  name: "lookup", description: "Look up an item.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, additionalProperties: false },
  annotations: { readOnly }, execute
});
function fixture(execute: ToolDefinition["execute"], annotations: ToolDefinition["annotations"] = { readOnly: true }) {
  let modelCalls = 0;
  const model: ModelProvider = {
    id: "retry-model", supports: ["text"],
    async generate() {
      return ++modelCalls === 1
        ? { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { key: "a" } }] }
        : { content: "finished" };
    }
  };
  const tool: ToolDefinition = { ...definition(execute), ...(annotations === undefined ? {} : { annotations }) };
  const agent: AgentSpec = {
    id: "retry-agent", name: "Retry agent", model: model.id,
    instructions: "Look up an item, then answer.", tools: [tool.name], sandbox: { mode: "none" }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(tool), trace
  });
  return { model, tool, agent, trace, runtime };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("tool retry policy", () => {
  it("succeeds on attempt three and records bounded exponential delays", async () => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => undefined);
    let attempts = 0;
    const registry = new ToolRegistry().register(definition(() => {
      if (++attempts < 3) throw new Error("temporary");
      return "found";
    }));
    const result = await registry.execute("lookup", { key: "a", callId: "c1" }, context,
      executionOptions(retry({ sleep, maxDelayMs: 15 })));
    expect(result).toMatchObject({ id: "c1", ok: true, content: "found" });
    expect(attempts).toBe(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([10, 15]);
    expect(result.metadata?.retryAttempts).toEqual([
      { attempt: 1, ok: false, durationMs: expect.any(Number) },
      { attempt: 2, ok: false, durationMs: expect.any(Number) },
      { attempt: 3, ok: true, durationMs: expect.any(Number) }
    ]);
  });

  it("exhaustion returns the last error rather than the first", async () => {
    let attempts = 0;
    const registry = new ToolRegistry().register(definition(async () => { throw new Error(`failure ${++attempts}`); }));
    const result = await registry.execute("lookup", {}, context, executionOptions(retry()));
    expect(result).toMatchObject({ ok: false, error: "failure 3" });
    expect(result.metadata?.retryAttempts).toHaveLength(3);
  });

  it("exhaustion raises the original last error and selects toolErrors only once", async () => {
    const errors = [new Error("first"), new Error("second"), { reason: "last" }];
    let attempts = 0;
    const select = vi.fn((): "raise" => "raise");
    const registry = new ToolRegistry({ toolErrors: select }).register(definition(() => { throw errors[attempts++]; }));
    await expect(registry.execute("lookup", { key: "a", callId: "c1" }, context,
      executionOptions(retry()))).rejects.toBe(errors[2]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(errors[2], { id: "c1", name: "lookup", arguments: { key: "a" } });
  });

  it.each(["raise", "callback"] as const)("a retry's %s failure preserves error identity without attributing a core refusal", async mode => {
    const { coreRefusalKind, markCoreRefusal } = await import("./refusal-provenance.js");
    const previous = markCoreRefusal(new Error("previous failure"), "setup");
    const registry = new ToolRegistry({ toolErrors: mode === "raise" ? "raise" : () => { throw previous; } })
      .register(definition(() => { throw mode === "raise" ? previous : new Error("tool failed"); }));
    await expect(registry.execute("lookup", {}, context, executionOptions(retry({ maxRetries: 0 })))).rejects.toBe(previous);
    expect(coreRefusalKind(previous)).toBeUndefined();
  });

  it("retryOn sees original errors and call arguments and can stop early", async () => {
    const temporary = new Error("temporary");
    const fatal = new RangeError("fatal");
    let attempts = 0;
    const retryOn = vi.fn((error: unknown, _call: ToolCall) => error === temporary);
    const registry = new ToolRegistry().register(definition(() => { throw ++attempts === 1 ? temporary : fatal; }));
    const input = { key: "a", callId: "c1" };
    const result = await registry.execute("lookup", input, context, executionOptions(retry({ retryOn })));
    expect(result).toMatchObject({ ok: false, error: "fatal" });
    expect(attempts).toBe(2);
    expect(retryOn).toHaveBeenNthCalledWith(1, temporary, { id: "c1", name: "lookup", arguments: { key: "a" } });
    expect(retryOn).toHaveBeenNthCalledWith(2, fatal, { id: "c1", name: "lookup", arguments: { key: "a" } });
    expect(input).toEqual({ key: "a", callId: "c1" });
  });

  it("validation and unknown-tool refusals never execute or select retryOn", async () => {
    const execute = vi.fn(() => "unused");
    const retryOn = vi.fn(() => true);
    const registry = new ToolRegistry({ validateInput: true }).register(definition(execute));
    const options = { ...executionOptions(retry({ retryOn })), toolErrors: "raise" as const };
    await expect(registry.execute("lookup", { key: 7 }, context, options)).resolves.toMatchObject({ ok: false, error: expect.stringContaining("Invalid input") });
    await expect(registry.execute("missing", {}, context, options)).resolves.toMatchObject({ ok: false, error: "Unknown tool: missing" });
    expect(execute).not.toHaveBeenCalled();
    expect(retryOn).not.toHaveBeenCalled();
  });

  it("write and unannotated tools retry only when explicitly listed", async () => {
    for (const annotations of [undefined, { readOnly: false }, { readOnly: true, destructive: true }]) {
      let attempts = 0;
      const { annotations: _annotations, ...withoutAnnotations } = definition(() => {
        if (++attempts % 3 !== 0) throw new Error("temporary");
        return "written";
      }, false);
      const registry = new ToolRegistry().register(annotations === undefined ? withoutAnnotations : { ...withoutAnnotations, annotations });
      const refused = await registry.execute("lookup", {}, context, executionOptions(retry()));
      expect(refused.ok).toBe(false);
      expect(attempts).toBe(1);
      attempts = 0;
      const allowed = await registry.execute("lookup", {}, context, executionOptions(retry({ tools: ["lookup"] })));
      expect(allowed).toMatchObject({ ok: true, content: "written" });
      expect(attempts).toBe(3);
    }
  });

  it("a read-only tool marked idempotent: false retries only when explicitly listed", async () => {
    let attempts = 0;
    const tool = { ...definition(() => { if (++attempts % 3 !== 0) throw new Error("temporary"); return "ok"; }), annotations: { readOnly: true, idempotent: false } };
    const registry = new ToolRegistry().register(tool);
    expect((await registry.execute("lookup", {}, context, executionOptions(retry()))).ok).toBe(false);
    expect(attempts).toBe(1);
    attempts = 0;
    expect(await registry.execute("lookup", {}, context, executionOptions(retry({ tools: ["lookup"] })))).toMatchObject({ ok: true, content: "ok" });
    expect(attempts).toBe(3);
  });

  it("an inherited tools allowlist never opts a write tool into retries", async () => {
    const proto = Object.prototype as Record<string, unknown>;
    let attempts = 0;
    const registry = new ToolRegistry().register(definition(() => { attempts += 1; throw new Error("temporary"); }, false));
    proto.tools = ["lookup"];
    try {
      expect((await registry.execute("lookup", {}, context, executionOptions(retry()))).ok).toBe(false);
    } finally {
      delete proto.tools;
    }
    expect(attempts).toBe(1);
  });

  it("an error whose name cannot be read is final and raises the original failure", async () => {
    const original = new Error("temporary");
    Object.defineProperty(original, "name", { get() { throw new Error("name getter"); } });
    const execute = vi.fn(() => { throw original; });
    const registry = new ToolRegistry().register(definition(execute));
    await expect(registry.execute("lookup", {}, context, { ...executionOptions(retry()), toolErrors: "raise" })).rejects.toBe(original);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("tools is an allowlist even for read-only tools", async () => {
    const execute = vi.fn(() => { throw new Error("temporary"); });
    const registry = new ToolRegistry().register(definition(execute));
    await registry.execute("lookup", {}, context, executionOptions(retry({ tools: ["other"] })));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("abort during injected backoff stops promptly without another execution", async () => {
    const controller = new AbortController();
    const reason = new Error("cancel retry");
    const execute = vi.fn(() => { throw new Error("temporary"); });
    const sleep = vi.fn(async () => { controller.abort(reason); await new Promise<void>(() => undefined); });
    const registry = new ToolRegistry().register(definition(execute));
    const pending = registry.execute("lookup", {}, { ...context, signal: controller.signal }, executionOptions(retry({ sleep })));
    await expect(pending).rejects.toBe(reason);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("pre-aborted retry calls do not enter the tool body", async () => {
    const controller = new AbortController();
    const reason = new Error("already cancelled");
    controller.abort(reason);
    const execute = vi.fn(() => "must not run");
    const registry = new ToolRegistry().register(definition(execute));
    await expect(registry.execute("lookup", {}, { ...context, signal: controller.signal }, executionOptions(retry()))).rejects.toBe(reason);
    expect(execute).not.toHaveBeenCalled();
  });

  it("timeouts and abort errors are not retried even by an always-true selector", async () => {
    for (const original of [new ToolTimeoutError("lookup", 10), new DOMException("cancelled", "AbortError")]) {
      const execute = vi.fn(() => { throw original; });
      const retryOn = vi.fn(() => true);
      const registry = new ToolRegistry().register(definition(execute));
      const result = await registry.execute("lookup", {}, context, executionOptions(retry({ retryOn })));
      expect(result.ok).toBe(false);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(retryOn).not.toHaveBeenCalled();
    }
  });

  it("default backoff abort clears its timer and listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error("stop waiting");
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const execute = vi.fn(() => { throw new Error("temporary"); });
    const { sleep: _sleep, ...policy } = retry({ initialDelayMs: 1000 });
    const registry = new ToolRegistry().register(definition(execute));
    const pending = registry.execute("lookup", {}, { ...context, signal: controller.signal }, executionOptions(policy)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("an actual timeout closes the attempt and never starts a retry", async () => {
    vi.useFakeTimers();
    const execute = vi.fn(() => new Promise<never>(() => undefined));
    const registry = new ToolRegistry().register(definition(execute));
    const pending = registry.execute("lookup", {}, context, { ...executionOptions(retry()), timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, metadata: { timedOut: true, retryAttempts: [{ attempt: 1, ok: false, durationMs: 10 }] } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("approval refusals never reach retries even for explicitly listed write tools", async () => {
    const execute = vi.fn(() => "unused");
    const retryOn = vi.fn(() => true);
    const { model, tool, agent, trace } = fixture(execute, { readOnly: false, approval: { mode: "always" } });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(tool), trace,
      approveTool: () => ({ approved: false, reason: "not approved" })
    });
    const output = await runtime.run(agent, { input: "go" }, runOptions(retry({ tools: ["lookup"], retryOn })));
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    expect(retryOn).not.toHaveBeenCalled();
  });

  it("jitter uses injected randomness after capping each delay", async () => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => undefined);
    const random = vi.fn(() => 0.5);
    let attempts = 0;
    const registry = new ToolRegistry().register(definition(() => { if (++attempts < 4) throw new Error("temporary"); return "ok"; }));
    await registry.execute("lookup", {}, context, executionOptions(retry({ maxRetries: 3, sleep, random, jitter: true, maxDelayMs: 15 })));
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([5, 7.5, 7.5]);
    expect(random).toHaveBeenCalledTimes(3);
  });

  it("failed-attempt media is released and its late emitter stays closed", async () => {
    const budget = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 4096 });
    const media = [{ type: "file" as const, mimeType: "text/plain", data: "eA==" }];
    let attempts = 0;
    let previous: ToolExecutionContext | undefined;
    const registry = new ToolRegistry().register(definition((_input, ctx) => {
      if (previous !== undefined) expect(previous.emitMedia?.(media)).toMatchObject({ accepted: false, reason: "execution_settled" });
      previous = ctx;
      expect(ctx.emitMedia?.(media)).toEqual({ accepted: true });
      if (++attempts < 3) throw new Error("after emission");
      return "ok";
    }));
    const result = await registry.execute("lookup", {}, context, { ...executionOptions(retry()), mediaAdmission: budget });
    expect(result).toMatchObject({ ok: true, media });
    expect(budget.snapshot().admittedParts).toBe(1);
  });

  it("absent retry and zero retries preserve one execution", async () => {
    for (const options of [{}, executionOptions(retry({ maxRetries: 0 }))]) {
      const execute = vi.fn(() => { throw new Error("once"); });
      const registry = new ToolRegistry().register(definition(execute));
      expect(await registry.execute("lookup", {}, context, options)).toMatchObject({ ok: false, error: "once" });
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects invalid retry limits before executing", async () => {
    for (const invalid of [{ maxRetries: -1 }, { maxRetries: Infinity }, { maxRetries: 0.5 }, { initialDelayMs: NaN }, { backoffFactor: 0 }, { maxDelayMs: -1 }]) {
      const execute = vi.fn(() => "unexpected");
      const registry = new ToolRegistry().register(definition(execute));
      await expect(registry.execute("lookup", {}, context, executionOptions(retry(invalid)))).rejects.toBeInstanceOf(RangeError);
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("runtime traces all attempts on success and on raised exhaustion", async () => {
    for (const succeeds of [true, false]) {
      let attempts = 0;
      const original = new Error("temporary");
      const { runtime, agent, trace } = fixture(() => {
        if (++attempts < 3 || !succeeds) throw original;
        return "found";
      });
      const pending = runtime.run(agent, { input: "go" }, { ...runOptions(retry()), toolErrors: "raise" });
      if (succeeds) {
        await expect(pending).resolves.toMatchObject({ content: "finished" });
        const output = await pending;
        expect(output.toolResults).toHaveLength(1);
        expect(output.toolResults[0]?.ok).toBe(true);
      } else await expect(pending).rejects.toBe(original);
      expect(attempts).toBe(3);
      const finished = trace.events.filter((event) => event.kind === "tool.finished");
      expect(finished).toHaveLength(1);
      expect(finished[0]?.data.retryAttempts).toEqual([
        { attempt: 1, ok: false, durationMs: expect.any(Number) },
        { attempt: 2, ok: false, durationMs: expect.any(Number) },
        { attempt: 3, ok: succeeds, durationMs: expect.any(Number) }
      ]);
    }
  });

  it("framework app, session and runAgent forward toolRetry", async () => {
    for (const route of ["app", "session", "runAgent"]) {
      let attempts = 0;
      const { model, tool, agent } = fixture(() => { if (++attempts < 3) throw new Error("temporary"); return "found"; });
      const app = createOmega({ providers: [model], agents: [agent], tools: [tool], defaultAgent: agent.id });
      const options = appOptions(retry());
      const output = route === "runAgent"
        ? await runAgent({ ...agent, tools: [tool] }, "go", { providers: [model], run: options })
        : route === "session" ? await app.session({}).run("go", options) : await app.run("go", options);
      expect(output.toolResults[0]).toMatchObject({ ok: true, content: "found" });
      expect(attempts).toBe(3);
    }
  });
});
