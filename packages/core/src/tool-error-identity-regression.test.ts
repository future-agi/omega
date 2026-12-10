import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { NoopSandbox } from "./sandbox.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ToolCall, ToolDefinition, TraceEvent } from "./types.js";

// BASE understands every import; its missing policy behavior fails assertions, not collection.
const raise: OmegaRuntimeRunOptions & { toolErrors: "raise" } = { toolErrors: "raise" };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const drainedMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));
const call = (id: string): ToolCall => ({ id, name: "lookup", arguments: { id } });

function fixture(execute: ToolDefinition["execute"], calls: readonly ToolCall[]) {
  const requests: ModelRequest[] = [];
  const events: TraceEvent[] = [];
  const order: string[] = [];
  const dispose = vi.fn(async () => { order.push("dispose"); });
  const model: ModelProvider = {
    id: "error-identity-model", supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      return requests.length === 1 ? { content: "", toolCalls: [...calls] } : { content: "done" };
    }
  };
  const tool: ToolDefinition = {
    name: "lookup", description: "Read an item.",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    annotations: { readOnly: true }, execute
  };
  const agent: AgentSpec = {
    id: "error-identity-agent", name: "Error identity", model: model.id,
    instructions: "Read the items, then answer.", tools: [tool.name],
    sandbox: { mode: "none" }, toolConcurrency: 2
  };
  const trace = {
    record(event: TraceEvent): void | Promise<void> {
      events.push(event);
      order.push(`${event.kind}:${String(event.data.callId ?? "")}`);
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(tool),
    sandboxFactory: () => Object.assign(new NoopSandbox(), { dispose }), disposeSandboxAfterRun: true, trace
  });
  return { runtime, agent, requests, events, order, dispose, trace };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("raised tool error identity across host failures", () => {
  it.each(["object", "undefined"] as const)(
    "preserves the latched %s error after draining a sibling trace failure and deferred observer",
    async (kind) => {
      const original = kind === "object" ? new Error("original tool failure") : undefined;
      const sinkError = new Error("later sibling terminal trace failed");
      const siblingStarted = deferred();
      const finishSibling = deferred();
      const observerStarted = deferred();
      const finishObserver = deferred();
      const started: string[] = [];
      const f = fixture(async (input) => {
        started.push(String(input.id));
        if (input.id === "first") { await siblingStarted.promise; throw original; }
        if (input.id === "second") {
          siblingStarted.resolve();
          await finishSibling.promise;
          f.order.push("sibling.settled");
        }
        return "ok";
      }, [call("first"), call("second"), call("third")]);
      const record = f.trace.record.bind(f.trace);
      vi.spyOn(f.trace, "record").mockImplementation((event) => {
        record(event);
        if (event.kind === "tool.finished" && event.data.callId === "second") return Promise.reject(sinkError);
      });
      const onToolResult = vi.fn(() => undefined);
      const onToolExecutionSettled = vi.fn(async (result: { id: string }) => {
        if (result.id === "first") {
          observerStarted.resolve();
          await finishObserver.promise;
          f.order.push("observer.settled");
        }
      });
      let runSettled = false;
      const pending = f.runtime.run(f.agent, { input: "go" }, {
        ...raise, onToolExecutionSettled, onToolResult
      }).then(
        () => { runSettled = true; return { rejected: false, error: undefined }; },
        (error: unknown) => { runSettled = true; return { rejected: true, error }; }
      );
      try {
        await observerStarted.promise;
        finishSibling.resolve();
        await drainedMicrotasks();
        expect(f.order).toContain("tool.finished:second");
        expect(runSettled).toBe(false);
        expect(f.dispose).not.toHaveBeenCalled();
        expect(started).toEqual(["first", "second"]);
        expect(f.events.some((event) => event.kind === "run.failed")).toBe(false);
        finishObserver.resolve();
        const outcome = await pending;
        expect(outcome.rejected).toBe(true);
        expect(outcome.error).toBe(original);
        expect(started).toEqual(["first", "second"]);
        expect(onToolExecutionSettled).toHaveBeenCalledTimes(2);
        expect(f.dispose).toHaveBeenCalledTimes(1);
        expect(f.order.indexOf("dispose")).toBeGreaterThan(f.order.indexOf("sibling.settled"));
        expect(f.order.indexOf("dispose")).toBeGreaterThan(f.order.indexOf("observer.settled"));
        expect(f.order.indexOf("run.failed:")).toBeGreaterThan(f.order.indexOf("dispose"));
        expect(f.events.filter((event) => event.kind === "tool.started").map((event) => event.data.callId)).toEqual(["first", "second"]);
        expect(f.requests).toHaveLength(1);
        expect(onToolResult).not.toHaveBeenCalled();
      } finally {
        finishSibling.resolve();
        finishObserver.resolve();
        await pending;
        await drainedMicrotasks();
      }
    }
  );

  it.each(["object", "undefined"] as const)(
    "preserves the primary %s error when run.failed recording rejects after cleanup",
    async (kind) => {
      const original = kind === "object" ? new Error("original tool failure") : undefined;
      const sinkError = new Error("run.failed sink unavailable");
      const f = fixture(() => { throw original; }, [call("first")]);
      const record = f.trace.record.bind(f.trace);
      const cleanupAtTerminal: boolean[] = [];
      vi.spyOn(f.trace, "record").mockImplementation((event) => {
        record(event);
        if (event.kind === "run.failed") {
          cleanupAtTerminal.push(f.dispose.mock.calls.length === 1);
          return Promise.reject(sinkError);
        }
      });
      const onToolResult = vi.fn(() => undefined);
      const outcome = await f.runtime.run(f.agent, { input: "go" }, { ...raise, onToolResult }).then(
        () => ({ rejected: false, error: undefined }),
        (error: unknown) => ({ rejected: true, error })
      );
      expect(outcome.rejected).toBe(true);
      expect(outcome.error).toBe(original);
      expect(cleanupAtTerminal).toEqual([true]);
      expect(f.dispose).toHaveBeenCalledTimes(1);
      expect(f.order.indexOf("tool.finished:first")).toBeLessThan(f.order.indexOf("dispose"));
      expect(f.events.filter((event) => event.kind === "run.failed")).toHaveLength(1);
      expect(f.events.some((event) => event.kind === "run.finished")).toBe(false);
      expect(f.requests).toHaveLength(1);
      expect(onToolResult).not.toHaveBeenCalled();
    }
  );

  it("propagates a tool trace failure when no raised tool error was latched", async () => {
    const sinkError = new Error("tool.finished sink unavailable");
    const f = fixture(() => "ok", [call("first")]);
    const record = f.trace.record.bind(f.trace);
    vi.spyOn(f.trace, "record").mockImplementation((event) => {
      record(event);
      if (event.kind === "tool.finished") return Promise.reject(sinkError);
    });
    await expect(f.runtime.run(f.agent, { input: "go" }, raise)).rejects.toBe(sinkError);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(1);
  });
});
