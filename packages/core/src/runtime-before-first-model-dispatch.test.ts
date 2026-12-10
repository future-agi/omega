import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, TraceEvent, TraceSink } from "./types.js";

// Structural option typing keeps the base collectable: each test fails on a behavior assertion, not on a type.
type GuardOptions = { readonly beforeFirstModelDispatch?: () => unknown };
const guarded = (guard: () => unknown, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ...extra, beforeFirstModelDispatch: guard } satisfies GuardOptions);

const agent: AgentSpec = {
  id: "dispatch-fixture", name: "Dispatch fixture", instructions: "Answer.", model: "dispatch-provider",
  tools: ["lookup"], sandbox: { mode: "none" }, learning: { mode: "off" }
};

const lookup = defineTool({
  name: "lookup", description: "Look a value up.",
  inputSchema: { type: "object", properties: {} },
  execute: () => "found"
});

/** Turn 1 asks for the tool; turn 2 answers. */
function reply(call: number): ModelResponse {
  return call === 1 ? { content: "", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: {} }] } : { content: "done" };
}

/** A generate-only provider that logs each call. */
function generateProvider(log: string[], onEntry?: () => void): ModelProvider & { calls: number } {
  const provider = {
    id: agent.model, supports: ["text"] as const, calls: 0,
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      onEntry?.();
      provider.calls += 1;
      log.push("provider");
      return reply(provider.calls);
    }
  };
  return provider as unknown as ModelProvider & { calls: number };
}

/** A streaming provider that logs each `stream()` start. */
function streamProvider(log: string[], onEntry?: () => void): ModelProvider & { calls: number; generated: number } {
  const provider = {
    id: agent.model, supports: ["text"] as const, calls: 0, generated: 0,
    async generate(): Promise<ModelResponse> { provider.generated += 1; return { content: "generated" }; },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      onEntry?.();
      provider.calls += 1;
      log.push("provider.stream");
      const response = reply(provider.calls);
      yield { kind: "model.stream.completed", response };
    }
  };
  return provider as unknown as ModelProvider & { calls: number; generated: number };
}

function app(provider: ModelProvider, extra: Record<string, unknown> = {}) {
  return createOmega({ providers: [provider], tools: [lookup], agents: [agent], ...extra } as never);
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  unhandled.length = 0;
});

describe("beforeFirstModelDispatch run option", () => {
  it("(a) generate path: runs after beforeModel and right before the first provider call, once per run", async () => {
    const log: string[] = [];
    const provider = generateProvider(log);
    const middleware: RuntimeMiddleware[] = [{ name: "order-log", beforeModel: (request) => { log.push("beforeModel"); return request; } }];
    let guardCalls = 0;
    const output = await app(provider, { middleware, streaming: "off" }).runtime.run(agent, { input: "go" }, guarded(() => {
      guardCalls += 1;
      log.push("guard");
    }) as never);
    expect(output.content).toBe("done");
    expect(guardCalls).toBe(1);
    expect(log).toEqual(["beforeModel", "guard", "provider", "beforeModel", "provider"]);
  });

  it("(b) generate path: a throwing guard refuses the request with its own error, sends nothing and reports no model failure", async () => {
    const log: string[] = [];
    const provider = generateProvider(log);
    const refusal = new Error("dispatch refused by host");
    const onModelFailure = vi.fn();
    const events: string[] = [];
    const error = await app(provider, { streaming: "auto" }).runtime.run(agent, { input: "go" }, guarded(() => { throw refusal; }, {
      onModelFailure,
      onModelStreamEvent: (event: ModelStreamEvent) => { events.push(event.kind); }
    }) as never).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBe(refusal);
    expect(provider.calls).toBe(0);
    expect(onModelFailure).not.toHaveBeenCalled();
    // A request sent with generate() shows the callback a synthetic start and then a synthetic failure.
    expect(events).toEqual(["model.stream.started", "model.stream.failed"]);
  });

  it("(c) stream path: runs after the awaited started trace and before provider.stream; a throwing guard sends nothing", async () => {
    const log: string[] = [];
    const provider = streamProvider(log);
    const trace: TraceSink = {
      async record(event: TraceEvent) {
        if (event.kind !== "model.stream.started") return;
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push("started-trace resolved");
      }
    };
    let guardCalls = 0;
    const output = await app(provider, { trace }).runtime.run(agent, { input: "go" }, guarded(() => {
      guardCalls += 1;
      log.push("guard");
    }) as never);
    expect(output.content).toBe("done");
    expect(guardCalls).toBe(1);
    expect(log.slice(0, 3)).toEqual(["started-trace resolved", "guard", "provider.stream"]);
    expect(log.filter((entry) => entry === "guard")).toHaveLength(1);

    const refusedLog: string[] = [];
    const refused = streamProvider(refusedLog);
    const refusal = new Error("stream dispatch refused by host");
    const onModelFailure = vi.fn();
    const events: string[] = [];
    const error = await app(refused, { trace }).runtime.run(agent, { input: "go" }, guarded(() => { throw refusal; }, {
      onModelFailure,
      onModelStreamEvent: (event: ModelStreamEvent) => { events.push(event.kind); }
    }) as never).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBe(refusal);
    expect({ streamCalls: refused.calls, generateCalls: refused.generated }).toEqual({ streamCalls: 0, generateCalls: 0 });
    expect(onModelFailure).not.toHaveBeenCalled();
    // A streamed request shows the callback its start and no later event.
    expect(events).toEqual(["model.stream.started"]);
  });

  it("(d) a guard that returns a promise is refused with a TypeError, sends nothing and leaves no unhandled rejection", async () => {
    process.on("unhandledRejection", onUnhandled);
    for (const streaming of ["off", "auto"] as const) {
      const log: string[] = [];
      const provider = streaming === "off" ? generateProvider(log) : streamProvider(log);
      const error = await app(provider, { streaming }).runtime.run(agent, { input: "go" }, guarded(
        () => Promise.reject(new Error("late host refusal"))
      ) as never).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toContain("beforeFirstModelDispatch");
      expect(provider.calls).toBe(0);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  });

  it("(e) a wrapModelCall repeat after a refusal calls a throwing guard again and sends nothing", async () => {
    const log: string[] = [];
    const provider = generateProvider(log);
    const refusal = new Error("dispatch refused by host");
    let guardCalls = 0;
    let sends = 0;
    const retryOnce: RuntimeMiddleware = {
      name: "repeat-once",
      wrapModelCall: async (_request, next) => {
        sends += 1;
        try { return await next(); } catch { sends += 1; return next(); }
      }
    };
    const error = await app(provider, { middleware: [retryOnce], streaming: "off" }).runtime.run(agent, { input: "go" }, guarded(() => {
      guardCalls += 1;
      throw refusal;
    }) as never).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBe(refusal);
    expect(provider.calls).toBe(0);
    expect({ sends, guardCalls }).toEqual({ sends: 2, guardCalls: 2 });
  });

  it("(f) two run calls on one runtime each call the guard once", async () => {
    const log: string[] = [];
    let calls = 0;
    const provider: ModelProvider = {
      id: agent.model, supports: ["text"],
      async generate() { calls += 1; log.push("provider"); return { content: `answer ${calls}` }; }
    };
    const runtime = app(provider, { streaming: "off" }).runtime;
    let guardCalls = 0;
    const options = guarded(() => { guardCalls += 1; });
    await runtime.run(agent, { input: "first" }, options as never);
    await runtime.run(agent, { input: "second" }, options as never);
    expect({ guardCalls, calls }).toEqual({ guardCalls: 2, calls: 2 });
  });

  it("(g) with the option unset the run matches a run without it", async () => {
    for (const streaming of ["off", "auto"] as const) {
      const plainLog: string[] = [];
      const plain = streaming === "off" ? generateProvider(plainLog) : streamProvider(plainLog);
      const plainOutput = await app(plain, { streaming }).runtime.run(agent, { input: "go" });
      const unsetLog: string[] = [];
      const unset = streaming === "off" ? generateProvider(unsetLog) : streamProvider(unsetLog);
      const unsetOutput = await app(unset, { streaming }).runtime.run(agent, { input: "go" }, { beforeFirstModelDispatch: undefined } as never);
      expect({ content: unsetOutput.content, calls: unset.calls, log: unsetLog })
        .toEqual({ content: plainOutput.content, calls: plain.calls, log: plainLog });
      expect(plain.calls).toBe(2);
    }
  });

  it("(h) dual-process path: a throwing guard sends to neither executor; a passing guard runs once across an escalation", async () => {
    const dualProcessRuntime = (counts: { fast: number; slow: number }) => {
      const provider: ModelProvider = {
        id: agent.model, supports: ["text"],
        async generate() { throw new Error("the dual-process executors answer this fixture"); }
      };
      return new OmegaRuntime({
        providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off",
        dualProcess: {
          fast: () => { counts.fast += 1; return { content: "fast draft" }; },
          slow: () => { counts.slow += 1; return { content: "slow answer" }; },
          verify: () => false,
          deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low", metacognitiveCheckAvailable: true })
        }
      });
    };
    const plainAgent: AgentSpec = { ...agent, tools: [] };

    const refusedCounts = { fast: 0, slow: 0 };
    const refusal = new Error("dual-process dispatch refused by host");
    const error = await dualProcessRuntime(refusedCounts).run(plainAgent, { input: "go" }, guarded(() => { throw refusal; }) as never)
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBe(refusal);
    expect(refusedCounts).toEqual({ fast: 0, slow: 0 });

    const passingCounts = { fast: 0, slow: 0 };
    let guardCalls = 0;
    const output = await dualProcessRuntime(passingCounts).run(plainAgent, { input: "go" }, guarded(() => { guardCalls += 1; }) as never);
    expect(output.content).toBe("slow answer");
    expect({ guardCalls, ...passingCounts }).toEqual({ guardCalls: 1, fast: 1, slow: 1 });
  });

  it.each(["generate", "stream"] as const)("(i) %s path: no await between a passing guard and the provider call", async (path) => {
    let flag: boolean | undefined;
    const seenAtProvider: (boolean | undefined)[] = [];
    const log: string[] = [];
    const onEntry = (): void => { seenAtProvider.push(flag); };
    const provider = path === "generate" ? generateProvider(log, onEntry) : streamProvider(log, onEntry);
    await app(provider, { streaming: path === "generate" ? "off" : "auto" }).runtime.run(agent, { input: "go" }, guarded(() => {
      flag = false;
      queueMicrotask(() => { flag = true; });
    }) as never);
    expect(seenAtProvider[0]).toBe(false);
  });
});
