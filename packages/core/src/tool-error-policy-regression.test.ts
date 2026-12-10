import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { toolErrorForTrace } from "./runtime-tool-result-screen.js";
import { NoopSandbox } from "./sandbox.js";
import { dispatchToolCalls } from "./tool-dispatch.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ToolCall, ToolDefinition, TraceEvent } from "./types.js";

// Existing imports and structural options let BASE reach assertions, not fail collection.
const raise: OmegaRuntimeRunOptions & { toolErrors: "raise" } = { toolErrors: "raise" };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const drainedMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

function fixture(tool: ToolDefinition, calls: readonly ToolCall[]) {
  const requests: ModelRequest[] = [];
  const events: TraceEvent[] = [];
  const order: string[] = [];
  const dispose = vi.fn(async () => { order.push("dispose"); });
  const model: ModelProvider = {
    id: "error-regression-model", supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      return requests.length === 1 ? { content: "", toolCalls: [...calls] } : { content: "done" };
    }
  };
  const agent: AgentSpec = {
    id: "error-regression-agent", name: "Error regression", model: model.id,
    instructions: "Read the items, then answer.", tools: [tool.name],
    sandbox: { mode: "none" }, toolConcurrency: 2
  };
  const trace = {
    record(event: TraceEvent) { events.push(event); order.push(`${event.kind}:${String(event.data.callId ?? "")}`); }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(tool),
    sandboxFactory: () => Object.assign(new NoopSandbox(), { dispose }), disposeSandboxAfterRun: true, trace
  });
  return { runtime, agent, requests, events, order, dispose, trace };
}
const call = (id: string): ToolCall => ({ id, name: "lookup", arguments: { id } });
const definition = (execute: ToolDefinition["execute"]): ToolDefinition => ({
  name: "lookup", description: "Read an item.",
  inputSchema: { type: "object", properties: { id: { type: "string" } } },
  annotations: { readOnly: true }, execute
});

describe("raised tool failure regressions", () => {
  it("raise drains an in-flight sibling before cleanup and never starts the queued third call", async () => {
    const fail = deferred();
    const siblingStarted = deferred();
    const finishSibling = deferred();
    const original = new Error("first call failed");
    const started: string[] = [];
    let siblingSettled = false;
    const f = fixture(definition(async (input) => {
      started.push(String(input.id));
      if (input.id === "first") { await fail.promise; throw original; }
      if (input.id === "second") {
        siblingStarted.resolve();
        await finishSibling.promise;
        siblingSettled = true;
        f.order.push("sibling.settled");
      }
      return "ok";
    }), [call("first"), call("second"), call("third")]);
    const onToolResult = vi.fn(() => undefined);
    let runSettled = false;
    const pending = f.runtime.run(f.agent, { input: "go" }, { ...raise, onToolResult }).then(
      () => { runSettled = true; return { rejected: false, error: undefined }; },
      (error: unknown) => { runSettled = true; return { rejected: true, error }; }
    );
    try {
      await siblingStarted.promise;
      fail.resolve();
      await drainedMicrotasks();
      expect(started).toEqual(["first", "second"]);
      expect(runSettled).toBe(false);
      expect(siblingSettled).toBe(false);
      expect(f.dispose).not.toHaveBeenCalled();
      expect(f.events.some((event) => event.kind === "run.failed")).toBe(false);
      finishSibling.resolve();
      const outcome = await pending;
      expect(outcome.rejected).toBe(true);
      expect(outcome.error).toBe(original);
      expect(started).toEqual(["first", "second"]);
      expect(f.dispose).toHaveBeenCalledTimes(1);
      expect(f.order.indexOf("dispose")).toBeGreaterThan(f.order.indexOf("sibling.settled"));
      expect(f.order.indexOf("run.failed:")).toBeGreaterThan(f.order.indexOf("tool.finished:second"));
      expect(f.events.filter((event) => event.kind === "tool.started").map((event) => event.data.callId)).toEqual(["first", "second"]);
      expect(f.requests).toHaveLength(1);
      expect(onToolResult).not.toHaveBeenCalled();
    } finally {
      fail.resolve();
      finishSibling.resolve();
      await pending;
      await drainedMicrotasks();
    }
  });

  it("raise stops queued work while a failed settlement observer is pending", async () => {
    const siblingStarted = deferred();
    const finishObserver = deferred();
    const finishSibling = deferred();
    const original = new Error("first failure");
    const started: string[] = [];
    const f = fixture(definition(async (input) => {
      started.push(String(input.id));
      if (input.id === "first") { await siblingStarted.promise; throw original; }
      if (input.id === "second") { siblingStarted.resolve(); await finishSibling.promise; }
      return "ok";
    }), [call("first"), call("second"), call("third")]);
    let observerStarted = false;
    const pending = f.runtime.run(f.agent, { input: "go" }, {
      ...raise,
      onToolExecutionSettled: async (result) => {
        if (result.id === "first") { observerStarted = true; await finishObserver.promise; }
      }
    }).then(() => ({ rejected: false, error: undefined }), (error: unknown) => ({ rejected: true, error }));
    try {
      await siblingStarted.promise;
      await drainedMicrotasks();
      expect(observerStarted).toBe(true);
      finishSibling.resolve();
      await drainedMicrotasks();
      expect(started).toEqual(["first", "second"]);
      expect(f.dispose).not.toHaveBeenCalled();
      finishObserver.resolve();
      const outcome = await pending;
      expect(outcome.rejected).toBe(true);
      expect(outcome.error).toBe(original);
      expect(f.requests).toHaveLength(1);
    } finally {
      finishSibling.resolve();
      finishObserver.resolve();
      await pending;
    }
  });

  it.each(["object", "undefined"] as const)("dispatcher drains siblings and preserves the first %s rejection", async (kind) => {
    const first = deferred();
    const second = deferred();
    const original = kind === "object" ? { reason: "first failed" } : undefined;
    const later = new Error("later sibling failed");
    const started: number[] = [];
    let settled = false;
    const pending = dispatchToolCalls([0, 1, 2, 3], {
      concurrency: 2, isSerial: (index) => index === 3,
      execute: async (index) => {
        started.push(index);
        if (index === 0) { await first.promise; throw original; }
        if (index === 1) { await second.promise; throw later; }
        return index;
      }
    }).then(
      () => { settled = true; return { rejected: false, error: undefined }; },
      (error: unknown) => { settled = true; return { rejected: true, error }; }
    );
    try {
      first.resolve();
      await drainedMicrotasks();
      expect(settled).toBe(false);
      expect(started).toEqual([0, 1]);
      second.resolve();
      const outcome = await pending;
      expect(outcome.rejected).toBe(true);
      expect(outcome.error).toBe(original);
      expect(started).toEqual([0, 1]);
    } finally {
      first.resolve();
      second.resolve();
      await pending;
    }
  });

  it.each(["sync", "async"] as const)("raise emits one host-only settlement and terminal trace for a %s failure", async (kind) => {
    const original = new Error("lookup unavailable ".repeat(250));
    const f = fixture(definition(() => {
      if (kind === "async") return Promise.reject(original);
      throw original;
    }), [call("first")]);
    const onToolExecutionStarted = vi.fn(() => undefined);
    const onToolExecutionSettled = vi.fn(() => undefined);
    const onToolResult = vi.fn(() => undefined);
    await expect(f.runtime.run(f.agent, { input: "go" }, {
      ...raise, onToolExecutionStarted, onToolExecutionSettled, onToolResult
    })).rejects.toBe(original);
    expect(onToolExecutionStarted).toHaveBeenCalledTimes(1);
    expect(onToolExecutionStarted).toHaveBeenCalledWith(call("first"), expect.objectContaining({ turn: 0 }));
    expect(onToolExecutionSettled).toHaveBeenCalledTimes(1);
    const safeError = toolErrorForTrace(original.message);
    expect(safeError?.length).toBeLessThan(original.message.length);
    expect(onToolExecutionSettled).toHaveBeenCalledWith(expect.objectContaining({
      id: "first", name: "lookup", ok: false, content: null, error: safeError
    }), expect.objectContaining({ call: call("first"), turn: 0 }));
    const terminal = f.events.filter((event) => event.kind === "tool.finished");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.data).toMatchObject({ callId: "first", name: "lookup", ok: false, error: safeError });
    expect(JSON.stringify(terminal)).not.toContain(original.message);
    expect(f.order.indexOf("tool.finished:first")).toBeLessThan(f.order.indexOf("dispose"));
    expect(f.events.filter((event) => event.kind === "tool.started")).toHaveLength(1);
    expect(f.events.filter((event) => event.kind === "run.failed")).toHaveLength(1);
    expect(f.requests).toHaveLength(1);
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("failed host observers and terminal trace cannot replace the raised original value", async () => {
    const original = { toString() { throw new Error("cannot stringify"); } };
    const f = fixture(definition(() => { throw original; }), [call("first")]);
    const record = f.trace.record.bind(f.trace);
    vi.spyOn(f.trace, "record").mockImplementation((event) => {
      record(event);
      if (event.kind === "tool.finished") throw new Error("terminal sink unavailable");
    });
    const onToolExecutionSettled = vi.fn(() => { throw new Error("observer unavailable"); });
    const onToolResult = vi.fn(() => undefined);
    await expect(f.runtime.run(f.agent, { input: "go" }, {
      ...raise, onToolExecutionSettled, onToolResult
    })).rejects.toBe(original);
    expect(onToolExecutionSettled).toHaveBeenCalledTimes(1);
    expect(onToolExecutionSettled).toHaveBeenCalledWith(expect.objectContaining({
      ok: false, error: "Tool failed with an error that could not be rendered."
    }), expect.anything());
    expect(f.events.filter((event) => event.kind === "tool.finished")).toHaveLength(1);
    expect(f.events.filter((event) => event.kind === "tool.lifecycle_hook.failed")).toHaveLength(1);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(1);
    expect(onToolResult).not.toHaveBeenCalled();
  });
});
