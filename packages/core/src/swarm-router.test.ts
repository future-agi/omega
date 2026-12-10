import { describe, expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { MixtureOfAgentsError } from "./mixture-of-agents.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { SwarmRouterFallbackEvent, SwarmRouterType } from "./swarm-router.js";

// Keep RED failures attached to individual cases while the additive module is absent.
const modulePath = "./swarm-router.js";
const load = () => import(modulePath) as Promise<typeof import("./swarm-router.js")>;

const spec = (id: string): AgentSpec => ({ id, name: id, model: "router-script", instructions: `Answer as ${id}.`, tools: [] });
function fixture(respond: (request: ModelRequest) => ModelResponse | Promise<ModelResponse> = (request) => ({ content: `${request.agent.id} answered` })) {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "router-script", supports: ["text"],
    async generate(request) { calls.push(request); return respond(request); }
  };
  const app = createOmega({ providers: [provider], agents: ["a", "b", "c", "agg", "director"].map(spec) });
  return { app, calls };
}

describe("createSwarmRouter", () => {
  it("is exported from core with its typed error", async () => {
    const router = await load();
    const core = await import("./index.js");
    expect(core.createSwarmRouter).toBe(router.createSwarmRouter);
    expect(core.SwarmRouterError).toBe(router.SwarmRouterError);
  }, 30_000);

  it("falls back from mixture to sequential when the aggregator throws, recording the strategy that ran", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "agg") throw new Error("aggregator down");
      return { content: `${request.agent.id} answered` };
    });
    const router = createSwarmRouter({ app, type: "mixture", agents: ["a", "b"], aggregator: "agg", fallback: ["sequential"] });
    const run = await router.run("task");
    expect(run.strategy).toBe("sequential");
    expect(run.failures).toHaveLength(1);
    expect(run.failures[0]!.strategy).toBe("mixture");
    expect(run.failures[0]!.error).toBeInstanceOf(MixtureOfAgentsError);
    expect(run.result).toMatchObject({ status: "succeeded", output: "b answered" });
    expect(calls.map((r) => r.agent.id)).toEqual(["a", "b", "agg", "a", "b"]);
  });

  it("runs the chosen strategy without fallback when it succeeds", async () => {
    const { createSwarmRouter } = await load();
    const { app } = fixture();
    const run = await createSwarmRouter({ app, type: "flow", agents: ["a", "b", "c"], flow: "a -> b, c", fallback: ["sequential"] }).run("task");
    expect(run.strategy).toBe("flow");
    expect(run.failures).toEqual([]);
    expect(run.result).toMatchObject({ status: "succeeded" });
  });

  it("treats a failed workflow run as a typed failure and falls back", async () => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const { app } = fixture((request) => {
      if (request.agent.id === "b") throw new Error("b down");
      return { content: `${request.agent.id} answered` };
    });
    const run = await createSwarmRouter({ app, type: "parallel", agents: ["a", "b"], aggregator: "agg", fallback: ["mixture"] }).run("task");
    expect(run.strategy).toBe("mixture");
    expect(run.failures.map((f) => f.strategy)).toEqual(["parallel"]);
    expect(run.failures[0]!.error).toBeInstanceOf(SwarmRouterError);
    expect(run.failures[0]!.error).toMatchObject({
      code: "workflow_failed", message: "The workflow strategy run failed. Inspect error.result.steps for the failed step.",
      result: { status: "failed" }
    });
    expect(run.result).toMatchObject({ output: "agg answered" });
  });

  it("throws SwarmRouterError with every failure when all strategies fail", async () => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const { app } = fixture(() => { throw new Error("all down"); });
    const error = await createSwarmRouter({ app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["majority-voting"] }).run("task").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SwarmRouterError);
    expect(error).toMatchObject({
      code: "all_failed",
      message: "Every swarm router strategy failed: mixture, majority-voting. Inspect error.failures for each strategy's error (error.cause is the last one), fix it, then retry."
    });
    expect((error as InstanceType<typeof SwarmRouterError>).failures.map((f) => f.strategy)).toEqual(["mixture", "majority-voting"]);
  });

  it("dispatches group-chat, hierarchical and majority-voting to their primitives", async () => {
    const { createSwarmRouter } = await load();
    const { app } = fixture((request) => {
      const prompt = JSON.stringify(request.messages);
      if (request.agent.id === "director") {
        return { content: /phase\W+review/.test(prompt) ? JSON.stringify({ done: true, answer: "directed" }) : JSON.stringify({ orders: [{ workerId: "a", instruction: "go" }] }) };
      }
      if (prompt.includes("Bid to speak")) return { content: JSON.stringify({ score: 0.9, message: `${request.agent.id} says hi` }) };
      return { content: "same" };
    });
    const chat = await createSwarmRouter({ app, type: "group-chat", agents: ["a", "b"], maxMessages: 1 }).run("talk");
    expect(chat).toMatchObject({ strategy: "group-chat", result: { stopReason: "maxMessages", transcript: [{ agentId: "a" }] } });
    const vote = await createSwarmRouter({ app, type: "majority-voting", agents: ["a", "b"] }).run("vote");
    expect(vote).toMatchObject({ strategy: "majority-voting", result: { winner: "same", decidedBy: "majority" } });
    const directed = await createSwarmRouter({ app, type: "hierarchical", agents: ["a"], director: "director" }).run("lead");
    expect(directed).toMatchObject({ strategy: "hierarchical", result: { answer: "directed" } });
  });

  it("runs majority-voting with a sessionId as a fresh vote", async () => {
    const { createSwarmRouter } = await load();
    const { app } = fixture(() => ({ content: "same" }));
    const vote = await createSwarmRouter({ app, type: "majority-voting", agents: ["a", "b"] }).run("vote", { sessionId: "s1" });
    expect(vote).toMatchObject({ strategy: "majority-voting", result: { winner: "same" } });
  });

  it("rejects invalid configuration before any run", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    expect(() => createSwarmRouter({ app, type: "auto" as never, agents: ["a"] })).toThrow(TypeError);
    expect(() => createSwarmRouter({ app, type: "sequential", agents: ["a"], fallback: ["sequential"] })).toThrow(TypeError);
    expect(() => createSwarmRouter({ app, type: "sequential", agents: [] })).toThrow();
    expect(() => createSwarmRouter({ app, type: "sequential", agents: ["missing"] })).toThrow();
    expect(() => createSwarmRouter({ app, type: "mixture", agents: ["a"] })).toThrow(TypeError);
    expect(() => createSwarmRouter({ app, type: "sequential", agents: ["a"], fallback: ["hierarchical"] })).toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it("does not fall back on a caller error such as an invalid task", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    await expect(createSwarmRouter({ app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential"] }).run("  ")).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it("returns a waiting workflow run as the result instead of falling back", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    app.registerAgent({ ...spec("a"), handoffPolicies: [{ toAgentId: "b", requireApproval: true }] });
    const run = await createSwarmRouter({ app, type: "sequential", agents: ["a", "b"], aggregator: "agg", fallback: ["mixture"] }).run("task");
    expect(run.strategy).toBe("sequential");
    expect(run.failures).toEqual([]);
    expect(run.result).toMatchObject({ status: "waiting" });
    expect(calls.map((r) => r.agent.id)).toEqual(["a"]);
  });

  it.each(["sequential", "group-chat", "mixture", "hierarchical", "majority-voting"] as const)("propagates an abort during %s instead of falling back", async (type) => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "director") return { content: JSON.stringify({ orders: [{ workerId: "a", instruction: "go" }] }) };
      if (request.agent.id === "a") controller.abort(reason);
      return { content: JSON.stringify({ score: 0.5, message: `${request.agent.id} says` }) };
    });
    const fallbackWorkflow = type === "mixture" ? vi.spyOn(app, "runWorkflow") : undefined;
    const error = await createSwarmRouter({ app, type, agents: ["a", "b"], aggregator: "agg", director: "director",
      fallback: [type === "mixture" ? "sequential" : "mixture"] })
      .run("task", { signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBe(reason);
    expect(error).not.toBeInstanceOf(SwarmRouterError);
    expect(calls.map((r) => r.agent.id)).not.toContain("agg");
    if (fallbackWorkflow !== undefined) expect(fallbackWorkflow).not.toHaveBeenCalled();
  });

  it("refuses an already aborted signal before any strategy runs", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    const controller = new AbortController();
    const reason = new Error("already cancelled");
    controller.abort(reason);
    await expect(createSwarmRouter({ app, type: "sequential", agents: ["a"], aggregator: "agg", fallback: ["mixture"] })
      .run("task", { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toEqual([]);
  });

  it("documents that a fallback runs after members of the failed strategy already ran", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "b" && !JSON.stringify(request.messages).includes("Proposals")) throw new Error("b down");
      return { content: `${request.agent.id} answered` };
    });
    const run = await createSwarmRouter({ app, type: "sequential", agents: ["a", "b"], aggregator: "agg", fallback: ["mixture"] }).run("task")
      .catch((e: unknown) => e);
    // a ran (and could have run tools) in the failed sequential attempt, and runs again in the fallback.
    expect(calls.filter((r) => r.agent.id === "a")).toHaveLength(2);
    expect(run).toMatchObject({ failures: [{ strategy: "sequential", error: { code: "workflow_failed", result: { status: "failed" } } }] });
  });

  it("forwards signal and identity to workflow strategies as it does to group-chat", async () => {
    const { createSwarmRouter } = await load();
    const { app } = fixture();
    const run = vi.spyOn(app.runtime, "run");
    const controller = new AbortController();
    const identity = { sessionId: "s1", userId: "u1", orgId: "o1", workspaceId: "w1" };
    await createSwarmRouter({ app, type: "sequential", agents: ["a"] }).run("task", { ...identity, signal: controller.signal });
    const [, input, options] = run.mock.calls[0]!;
    expect(input).toMatchObject(identity);
    expect((options as { signal?: AbortSignal } | undefined)?.signal ?? (input as { signal?: AbortSignal }).signal).toBeDefined();
  });

  it("does not forward continueFrom to the group-chat strategy: turn 1 runs with no earlier tasks or messages", async () => {
    const { createSwarmRouter } = await load();
    const bids: { turn: number; earlierTasks?: unknown; transcript: unknown[] }[] = [];
    const { app } = fixture((request) => {
      const text = String(request.messages.filter((m) => m.role === "user").at(-1)?.content);
      bids.push(JSON.parse(text));
      return { content: JSON.stringify({ score: 0.9, message: `${request.agent.id} says hi` }) };
    });
    const state = {
      kind: "omega.group-chat", version: 1, members: ["a", "b"],
      tasks: [{ text: "earlier request", beforeTurn: 1 }],
      transcript: [{ agentId: "a", message: "earlier answer", score: 0.5, turn: 1 }]
    };
    const router = createSwarmRouter({ app, type: "group-chat", agents: ["a", "b"], maxMessages: 1 });
    const run = await router.run("task", { continueFrom: state } as never);
    expect(bids.length).toBeGreaterThan(0);
    for (const bid of bids) {
      expect(bid.turn).toBe(1);
      expect(bid.earlierTasks).toBeUndefined();
      expect(bid.transcript).toEqual([]);
    }
    expect(run.result).toMatchObject({ transcript: [{ turn: 1 }], state: { tasks: [{ text: "task", beforeTurn: 1 }] } });
    expect(JSON.stringify(bids)).not.toContain("earlier");
  });

  it.each([
    ["missing", {}], ["null", { app: null }], ["a primitive", { app: true }],
    ["missing getAgent", { app: { run: vi.fn() } }], ["missing run", { app: { getAgent: vi.fn() } }]
  ] as const)("rejects an app that is %s at creation", async (_label, appOption) => {
    const { createSwarmRouter } = await load();
    expect(() => createSwarmRouter({ ...appOption, type: "mixture", agents: ["a"], aggregator: "agg" } as never))
      .toThrow(expect.objectContaining({
        name: "TypeError",
        message: "Swarm router requires app to be an object with getAgent and run functions. Pass the app from createOmega() and create the router again."
      }));
  });

  it.each(["agents", "fallback"] as const)("reads proxy %s through slots instead of its iterator or get trap", async (field) => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "agg") throw new Error("aggregator down");
      return { content: `${request.agent.id} answered` };
    });
    const get = vi.fn(() => { throw new Error("array get trap"); });
    const agents = ["a", "b"];
    const fallback: SwarmRouterType[] = ["sequential"];
    const router = createSwarmRouter({ app, type: "mixture", aggregator: "agg",
      agents: field === "agents" ? new Proxy(agents, { get }) : agents,
      fallback: field === "fallback" ? new Proxy(fallback, { get }) : fallback });
    expect((await router.run("task")).strategy).toBe("sequential");
    expect(get).not.toHaveBeenCalled();
    expect(calls.map((r) => r.agent.id)).toEqual(["a", "b", "agg", "a", "b"]);
  });

  it("uses the configured members after the caller splices agents (coverage)", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture(() => ({ content: "same" }));
    const agents = ["a", "b"];
    const router = createSwarmRouter({ app, type: "majority-voting", agents });
    agents.splice(0, 2, "c");
    expect((await router.run("task")).strategy).toBe("majority-voting");
    expect(calls.map((r) => r.agent.id)).toEqual(["a", "b"]);
  });

  it("falls back when a routed mixture has fewer answers than minAnswers", async () => {
    const { createSwarmRouter } = await load();
    const failure = new Error("first b run failed");
    let bCalls = 0;
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "b" && bCalls++ === 0) throw failure;
      return { content: `${request.agent.id} answered` };
    });
    const config = { app, type: "mixture", agents: ["a", "b"], aggregator: "agg", fallback: ["sequential"], minAnswers: 2 } as const;
    const run = await createSwarmRouter(config).run("task");
    expect(run.strategy).toBe("sequential");
    expect(run.failures).toHaveLength(1);
    expect(run.failures[0]?.strategy).toBe("mixture");
    expect(run.failures[0]?.error).toBeInstanceOf(MixtureOfAgentsError);
    expect(run.failures[0]?.error).toMatchObject({ stage: "layer", layer: 1, failures: [{ agentId: "b", error: failure }] });
    expect(calls.map((r) => r.agent.id)).toEqual(["a", "b", "a", "b"]);
  });

  it.each(["maxConcurrency", "minAnswers", "timeoutMs"] as const)("forwards %s validation to a mixture fallback only", async (key) => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    const config = { app, type: "sequential", agents: ["a"], aggregator: "agg", [key]: 0 } as const;
    expect(() => createSwarmRouter(config)).not.toThrow();
    expect(() => createSwarmRouter({ ...config, fallback: ["mixture"] })).toThrow(RangeError);
    expect(calls).toEqual([]);
  });

  it("falls back when a routed mixture aggregator exceeds timeoutMs", async () => {
    const { createSwarmRouter } = await load();
    vi.useFakeTimers();
    try {
      const { app, calls } = fixture();
      const run = vi.spyOn(app, "run").mockImplementation(async (id) => {
        if (id === "agg") return new Promise(() => {});
        return { id: "stub-run", agentId: id, sessionId: "s", traceId: "t", content: "answer",
          messages: [], toolResults: [], learningItems: [], memoriesWritten: [] };
      });
      const config = { app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential"], timeoutMs: 25 } as const;
      const running = createSwarmRouter(config).run("task");
      void running.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(run.mock.calls.map(([id]) => id)).toEqual(["a", "agg"]);
      await vi.advanceTimersByTimeAsync(25);
      expect(run.mock.calls[1]![2]?.signal?.reason).toMatchObject({ name: "TimeoutError" });
      const result = await running;
      expect(result.strategy).toBe("sequential");
      expect(result.failures[0]?.error).toBeInstanceOf(MixtureOfAgentsError);
      expect(result.failures[0]?.error).toMatchObject({ stage: "aggregator", cause: { name: "TimeoutError" } });
      expect(calls.map((r) => r.agent.id)).toEqual(["a"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls onFallback with a frozen event before the fallback's first run", async () => {
    const { createSwarmRouter } = await load();
    const order: string[] = [];
    const { app } = fixture((request) => {
      order.push(`run:${request.agent.id}`);
      if (request.agent.id === "agg") throw new Error("aggregator down");
      return { content: "answer" };
    });
    const onFallback = vi.fn(function (this: unknown, event: SwarmRouterFallbackEvent) {
      order.push(`fallback:${event.from}->${event.to}`);
    });
    const config = { app, type: "mixture", agents: ["a", "b"], aggregator: "agg", fallback: ["sequential"], onFallback } as const;
    const result = await createSwarmRouter(config).run("task");
    expect(result.strategy).toBe("sequential");
    expect(order).toEqual(["run:a", "run:b", "run:agg", "fallback:mixture->sequential", "run:a", "run:b"]);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.contexts[0]).toBeUndefined();
    const [event] = onFallback.mock.calls[0]!;
    expect(Object.isFrozen(event)).toBe(true);
    expect(event).toStrictEqual({ from: "mixture", to: "sequential", error: result.failures[0]?.error });
    expect(event.error).toBe(result.failures[0]?.error);
  });

  it("propagates an onFallback exception without starting any fallback", async () => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture((request) => {
      if (request.agent.id === "agg") throw new Error("aggregator down");
      return { content: "answer" };
    });
    const reason = new Error("observer rejected the transition");
    const onFallback = vi.fn(() => { throw reason; });
    const config = { app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential", "majority-voting"], onFallback } as const;
    await expect(createSwarmRouter(config).run("task")).rejects.toBe(reason);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(calls.map((r) => r.agent.id)).toEqual(["a", "agg"]);
  });

  it.each([null, "log", {}])("rejects non-function onFallback %j at creation", async (onFallback) => {
    const { createSwarmRouter } = await load();
    const { app, calls } = fixture();
    const config = { app, type: "sequential", agents: ["a"], onFallback: onFallback as never } as const;
    expect(() => createSwarmRouter(config)).toThrow(expect.objectContaining({
      name: "TypeError",
      message: "Swarm router onFallback must be a function. Pass a function or omit onFallback, then create the router again."
    }));
    expect(calls).toEqual([]);
  });

  it("does not wait for an async onFallback callback or leak its rejection", async () => {
    const { createSwarmRouter } = await load();
    const { app } = fixture((request) => {
      if (request.agent.id === "agg") throw new Error("aggregator down");
      return { content: "answer" };
    });
    let rejectCallback!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => { rejectCallback = reject; });
    let callbackCalls = 0;
    const onFallback = async () => {
      callbackCalls += 1;
      await pending;
    };
    const config = { app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential"], onFallback } as const;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      expect((await createSwarmRouter(config).run("task")).strategy).toBe("sequential");
      expect(callbackCalls).toBe(1);
      rejectCallback(new Error("async fallback callback rejected"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports onFallback only for transitions when every strategy fails", async () => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const { app } = fixture(() => { throw new Error("all down"); });
    const onFallback = vi.fn((_event: SwarmRouterFallbackEvent) => {});
    const config = { app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["majority-voting", "sequential"], onFallback } as const;
    const error = await createSwarmRouter(config).run("task").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SwarmRouterError);
    if (!(error instanceof SwarmRouterError)) throw error;
    expect(error.code).toBe("all_failed");
    expect(onFallback.mock.calls.map(([event]) => [event.from, event.to])).toEqual([
      ["mixture", "majority-voting"], ["majority-voting", "sequential"]
    ]);
    expect(onFallback.mock.calls[0]?.[0].error).toBe(error.failures[0]?.error);
    expect(onFallback.mock.calls[1]?.[0].error).toBe(error.failures[1]?.error);
  });

  it("does not call onFallback when the caller aborts during a strategy (coverage)", async () => {
    const { createSwarmRouter } = await load();
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const { app } = fixture(() => {
      controller.abort(reason);
      return { content: "unused" };
    });
    const runWorkflow = vi.spyOn(app, "runWorkflow");
    const onFallback = vi.fn();
    const config = { app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential"], onFallback } as const;
    await expect(createSwarmRouter(config).run("task", { signal: controller.signal })).rejects.toBe(reason);
    expect(onFallback).not.toHaveBeenCalled();
    expect(runWorkflow).not.toHaveBeenCalled();
  });

  it.each([false, true])("propagates caller abort during error classification (fallback configured: %s)", async (hasFallback) => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const controller = new AbortController();
    const reason = new Error("caller cancelled during failure classification");
    const { app } = fixture();
    const error = new Proxy(new SwarmRouterError("workflow_failed", []), {
      getPrototypeOf(target) {
        controller.abort(reason);
        return Reflect.getPrototypeOf(target);
      }
    });
    const runWorkflow = vi.spyOn(app, "runWorkflow").mockRejectedValue(error);
    const onFallback = vi.fn();
    const config = { app, type: "sequential", agents: ["a"], fallback: hasFallback ? ["parallel" as const] : [], onFallback } as const;
    await expect(createSwarmRouter(config).run("task", { signal: controller.signal })).rejects.toBe(reason);
    expect(onFallback).not.toHaveBeenCalled();
    expect(runWorkflow).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("checks for caller abort when error classification throws (aborted: %s)", async (aborted) => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const controller = new AbortController();
    const reason = new Error("caller cancelled during failure classification");
    const fault = new Error("failure classification threw");
    const { app } = fixture();
    const error = new Proxy(new SwarmRouterError("workflow_failed", []), {
      getPrototypeOf() {
        if (aborted) controller.abort(reason);
        throw fault;
      }
    });
    const runWorkflow = vi.spyOn(app, "runWorkflow").mockRejectedValue(error);
    const onFallback = vi.fn();
    const config = { app, type: "sequential", agents: ["a"], fallback: ["parallel"], onFallback } as const;
    await expect(createSwarmRouter(config).run("task", { signal: controller.signal })).rejects.toBe(aborted ? reason : fault);
    expect(onFallback).not.toHaveBeenCalled();
    expect(runWorkflow).toHaveBeenCalledTimes(1);
  });

  it("uses the last strategy's error as the all_failed cause", async () => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const { app } = fixture(() => { throw new Error("all down"); });
    const error = await createSwarmRouter({ app, type: "mixture", agents: ["a"], aggregator: "agg", fallback: ["sequential"] })
      .run("task").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SwarmRouterError);
    if (!(error instanceof SwarmRouterError)) throw error;
    expect(error.code).toBe("all_failed");
    expect(error.failures).toHaveLength(2);
    expect(error.failures[1]?.error).toMatchObject({ code: "workflow_failed" });
    expect(error.cause).toBe(error.failures[1]?.error);
  });

  it("does not give a workflow_failed error its own cause (coverage)", async () => {
    const { createSwarmRouter, SwarmRouterError } = await load();
    const { app } = fixture(() => { throw new Error("all down"); });
    const error = await createSwarmRouter({ app, type: "sequential", agents: ["a"] }).run("task").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SwarmRouterError);
    if (!(error instanceof SwarmRouterError)) throw error;
    const workflowError = error.failures[0]?.error;
    expect(workflowError).toBeInstanceOf(SwarmRouterError);
    expect(workflowError).toMatchObject({ code: "workflow_failed" });
    expect(Object.hasOwn(workflowError as object, "cause")).toBe(false);
  });
});
