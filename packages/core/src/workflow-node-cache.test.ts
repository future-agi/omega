import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  canonicalJson,
  defineTool,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  waitStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunnerOptions,
  type JsonObject,
  type JsonValue,
  type OmegaWorkflowStepOptions
} from "./index.js";

// Structural types keep RED runnable on the base, which has no cache exports yet.
type Cache = {
  get(key: string): Promise<JsonValue | undefined>;
  set(key: string, value: JsonValue, ttlMs?: number): Promise<void>;
};
type CachePolicy = { key?: (input: JsonValue) => string; ttlMs?: number };
function withCache(cache: CachePolicy = {}): OmegaWorkflowStepOptions & { cache: CachePolicy } {
  return { cache };
}
function memoryCache() {
  const entries = new Map<string, JsonValue>();
  return {
    get: vi.fn(async (key: string) => entries.get(key)),
    set: vi.fn(async (key: string, value: JsonValue, _ttlMs?: number) => {
      entries.set(key, JSON.parse(JSON.stringify(value)) as JsonValue);
    })
  };
}
function runner(tools = new ToolRegistry(), nodeCache?: Cache) {
  const options: AgentWorkflowRunnerOptions & { nodeCache?: Cache } = {
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }),
    ...(nodeCache === undefined ? {} : { nodeCache })
  };
  return new AgentWorkflowRunner(options);
}
function counted(options: OmegaWorkflowStepOptions = withCache(), id = "cached-workflow") {
  let executions = 0;
  const execute = vi.fn((input: JsonObject): JsonValue => ({ input, sequence: ++executions }));
  const tool = defineTool({
    name: "count", description: "Count node executions.",
    inputSchema: { type: "object", additionalProperties: true }, execute
  });
  return {
    execute,
    tools: new ToolRegistry().register(tool),
    workflow: defineWorkflow({
      id, name: "Cached workflow", steps: [inputStep(), toolStep("work", tool, options), outputStep("output")]
    }).workflow
  };
}

describe("workflow node result cache", () => {
  it("a cached node is executed once across two runs with the same input", async () => {
    const cache = memoryCache();
    const { workflow, tools, execute } = counted();
    const first = await runner(tools, cache).run(workflow, { input: { a: 1, nested: { z: 2, b: 3 } } });
    const second = await runner(tools, cache).run(workflow, { input: { nested: { b: 3, z: 2 }, a: 1 } });
    expect(first.status).toBe("succeeded");
    expect(second.status).toBe("succeeded");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(second.output).toEqual(first.output);
    expect(first.steps.find((step) => step.nodeId === "work")).not.toHaveProperty("cached");
    expect(second.steps.find((step) => step.nodeId === "work")).toMatchObject({ cached: true, status: "succeeded" });
    expect(cache.set).toHaveBeenCalledTimes(1);
    const digest = createHash("sha256").update(canonicalJson({ a: 1, nested: { z: 2, b: 3 } })).digest("hex");
    expect(cache.get).toHaveBeenNthCalledWith(1, JSON.stringify([workflow.id, "work", digest]));
    expect(cache.get).toHaveBeenNthCalledWith(2, cache.get.mock.calls[0]![0]);
    const checkpoint = second.checkpoints.find((item) => item.phase === "after_superstep"
      && item.completedNodeIds.includes("work") && item.nextNodeIds.includes("output"))!;
    expect(checkpoint).toBeDefined();
    expect(checkpoint.state.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "work", cached: true, output: first.steps.find((step) => step.nodeId === "work")!.output })
    ]));
    const resumed = await runner(tools, cache).resume(workflow, { input: null }, {
      checkpoint: JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual(first.output);
    expect(resumed.steps.find((step) => step.nodeId === "work")).toHaveProperty("cached", true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("a different input misses the cache", async () => {
    const cache = memoryCache();
    const { workflow, tools, execute } = counted();
    const run = runner(tools, cache);
    const first = await run.run(workflow, { input: { value: 1 } });
    const second = await run.run(workflow, { input: { value: 2 } });
    expect(second.status).toBe("succeeded");
    expect(second.output).not.toEqual(first.output);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(cache.set).toHaveBeenCalledTimes(2);
    expect(cache.get.mock.calls[0]![0]).not.toBe(cache.get.mock.calls[1]![0]);
    expect(second.steps.find((step) => step.nodeId === "work")).not.toHaveProperty("cached");
    // Neither another workflow nor another node shares the entry, even for equal inputs.
    await run.run({ ...workflow, id: "other-workflow" }, { input: { value: 1 } });
    const otherNode = defineWorkflow({
      id: workflow.id, name: "Other node", steps: [inputStep(), toolStep("other", "count", withCache()), outputStep("output")]
    }).workflow;
    await run.run(otherNode, { input: { value: 1 } });
    expect(execute).toHaveBeenCalledTimes(4);
    expect(new Set(cache.get.mock.calls.map(([key]) => key)).size).toBe(4);
    // Falsy JSON values are hits too; only undefined denotes a miss.
    for (const value of [null, false, 0, ""] as JsonValue[]) {
      const graph = defineWorkflow({ name: "Falsy output", steps: [inputStep(), outputStep("output", withCache())] }).workflow;
      await run.run(graph, { input: value });
      const hit = await run.run(graph, { input: value });
      expect(hit.output).toEqual(value);
      expect(hit.steps.find((step) => step.nodeId === "output")).toHaveProperty("cached", true);
    }
  });

  it("a custom key function controls the cache key", async () => {
    const cache = memoryCache();
    const key = vi.fn((_input: JsonValue) => "shared:key");
    const { workflow, tools, execute } = counted(withCache({ key, ttlMs: 123 }));
    const run = runner(tools, cache);
    const first = await run.run(workflow, { input: { value: 1 } });
    const second = await run.run(workflow, { input: { value: 2 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(second.output).toEqual(first.output);
    expect(key).toHaveBeenNthCalledWith(1, { value: 1 });
    expect(key).toHaveBeenNthCalledWith(2, { value: 2 });
    expect(cache.set).toHaveBeenCalledWith(JSON.stringify([workflow.id, "work", "shared:key"]),
      first.steps.find((step) => step.nodeId === "work")!.output, 123);
    const fixed = counted({ ...withCache({ key }), input: { resolved: true } }, "fixed-input");
    await runner(fixed.tools, cache).run(fixed.workflow, { input: { ignored: true } });
    expect(key).toHaveBeenLastCalledWith({ resolved: true });
  });

  it("failed and waiting nodes are never cached", async () => {
    const cache = memoryCache();
    const execute = vi.fn(() => { throw new Error("node unavailable"); });
    const tool = defineTool({ name: "fail", description: "Fail deterministically.", inputSchema: { type: "object" }, execute });
    const run = runner(new ToolRegistry().register(tool), cache);
    for (const failOnError of [true, false]) {
      const graph = defineWorkflow({ name: `Failure ${failOnError}`, steps: [inputStep(),
        toolStep("work", tool, { ...withCache(), failOnError }), outputStep("output")] }).workflow;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await run.run(graph, { input: {} });
        expect(result.status).toBe(failOnError ? "failed" : "succeeded");
        expect(result.steps.find((step) => step.nodeId === "work")).not.toHaveProperty("cached");
      }
    }
    expect(execute).toHaveBeenCalledTimes(4);
    const waiting = defineWorkflow({ name: "Waiting cache", steps: [inputStep(), waitStep("pause", withCache()), outputStep("output")] }).workflow;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await run.run(waiting, { input: {} });
      expect(result.status).toBe("waiting");
      expect(result.steps.find((step) => step.nodeId === "pause")).not.toHaveProperty("cached");
    }
    expect(cache.get).toHaveBeenCalledTimes(6);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it("a cache write failure keeps the succeeded step and the run's result", async () => {
    const cache = memoryCache();
    cache.set.mockRejectedValue(new Error("cache write unavailable"));
    const { workflow, tools, execute } = counted();
    const result = await runner(tools, cache).run(workflow, { input: { value: 1 } });
    expect(result.status).toBe("succeeded");
    expect(result.output).toMatchObject({ ok: true, content: { input: { value: 1 }, sequence: 1 } });
    expect(result.steps.find((step) => step.nodeId === "work")).toMatchObject({
      status: "succeeded", output: result.output
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("a cache write failure does not discard completed siblings when a join reducer fails", async () => {
    const cache = memoryCache();
    cache.set.mockRejectedValue(new Error("cache write unavailable"));
    const { tools, execute } = counted();
    const mismatch = "Workflow reducer type mismatch.";
    const workflow: core.AgentWorkflow = {
      id: "cache-write-failed-superstep", name: "Cache write failed superstep",
      entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        { id: "a", kind: "decision", config: { input: { count: 1 } } },
        { id: "b", kind: "decision", config: { input: { count: "2" } } },
        { id: "cached", kind: "decision", cache: {}, config: { input: { kept: true } } },
        { id: "effect", kind: "tool", config: { tool: "count", arguments: {} } },
        { id: "join", kind: "decision", reduce: { count: "sum" } },
        { id: "out", kind: "output" }
      ],
      edges: [
        { id: "in-a", source: "in", target: "a" },
        { id: "in-b", source: "in", target: "b" },
        { id: "a-cached", source: "a", target: "cached" },
        { id: "a-effect", source: "a", target: "effect" },
        { id: "a-join", source: "a", target: "join" },
        { id: "b-join", source: "b", target: "join" },
        { id: "cached-out", source: "cached", target: "out" },
        { id: "effect-out", source: "effect", target: "out" },
        { id: "join-out", source: "join", target: "out" }
      ]
    };
    const result = await runner(tools, cache).run(workflow, { input: null });
    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: mismatch });
    expect(result.steps.find((step) => step.nodeId === "join")).toMatchObject({
      status: "failed", superstep: 2, error: mismatch
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
    const checkpoint = JSON.parse(JSON.stringify(result.checkpoints.at(-1))) as AgentWorkflowCheckpoint;
    expect(checkpoint.phase).toBe("failed");
    expect(checkpoint.superstep).toBe(2);
    expect(checkpoint.completedNodeIds).toEqual(["in", "a", "b", "cached", "effect"]);
    expect(checkpoint.state.nodes).toMatchObject({
      cached: { kept: true }, effect: { ok: true, content: { input: {}, sequence: 1 } }
    });
    expect(checkpoint.state.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "cached", status: "succeeded", superstep: 2 }),
      expect.objectContaining({ nodeId: "effect", status: "succeeded", superstep: 2 }),
      expect.objectContaining({ nodeId: "join", status: "failed", superstep: 2, error: mismatch })
    ]));
    const resumed = await runner(tools, cache).resume(workflow, { input: null }, { checkpoint });
    expect(resumed.status).toBe("failed");
    expect(resumed.output).toEqual({ error: mismatch });
    expect(resumed.checkpoints.at(-1)?.phase).toBe("failed");
    expect(resumed.steps.filter((step) => step.nodeId === "effect")).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("a cache write that times out still keeps the succeeded step", async () => {
    const cache = memoryCache();
    cache.set.mockImplementation(() => new Promise<void>(() => {}));
    const { workflow, tools, execute } = counted();
    const bounded = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "work"
        ? { ...node, config: { ...node.config, timeoutMs: 25 } }
        : node)
    };
    const result = await runner(tools, cache).run(bounded, { input: { value: 1 } });
    expect(result.status).toBe("succeeded");
    expect(result.output).toMatchObject({ ok: true, content: { input: { value: 1 }, sequence: 1 } });
    expect(result.steps.find((step) => step.nodeId === "work")).toMatchObject({
      status: "succeeded", output: result.output
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("an expired entry is executed again", async () => {
    const CacheClass = (core as unknown as { InMemoryWorkflowNodeCache?: new () => Cache }).InMemoryWorkflowNodeCache;
    expect(CacheClass).toBeTypeOf("function");
    if (CacheClass === undefined) throw new Error("InMemoryWorkflowNodeCache is not exported");
    const cache = new CacheClass();
    let now = 10_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { workflow, tools, execute } = counted(withCache({ ttlMs: 50 }));
      const run = runner(tools, cache);
      await run.run(workflow, { input: { value: 1 } });
      now += 49;
      const hit = await run.run(workflow, { input: { value: 1 } });
      expect(hit.steps.find((step) => step.nodeId === "work")).toHaveProperty("cached", true);
      expect(execute).toHaveBeenCalledTimes(1);
      now += 1;
      const expired = await run.run(workflow, { input: { value: 1 } });
      expect(expired.status).toBe("succeeded");
      expect(expired.steps.find((step) => step.nodeId === "work")).not.toHaveProperty("cached");
      expect(execute).toHaveBeenCalledTimes(2);
      await cache.set("permanent", { value: 1 });
      now += 1_000_000;
      expect(await cache.get("permanent")).toEqual({ value: 1 });
      await cache.set("zero", null, 0);
      expect(await cache.get("zero")).toBeUndefined();
      const original = { value: 1 };
      await cache.set("isolated", original);
      original.value = 2;
      const retrieved = await cache.get("isolated") as { value: number };
      expect(retrieved.value).toBe(1);
      retrieved.value = 3;
      expect(await cache.get("isolated")).toEqual({ value: 1 });
    } finally {
      clock.mockRestore();
    }
  });

  it("without nodeCache the workflow behaves exactly as before", async () => {
    const key = vi.fn(() => { throw new Error("disabled cache key must not run"); });
    const configured = counted(withCache({ key }));
    const run = runner(configured.tools);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await run.run(configured.workflow, { input: { value: 1 } });
      expect(result.status).toBe("succeeded");
      expect(result.steps.every((step) => !("cached" in step))).toBe(true);
      expect(JSON.stringify(result.checkpoints)).not.toContain('"cached"');
    }
    expect(key).not.toHaveBeenCalled();
    expect(configured.execute).toHaveBeenCalledTimes(2);
    const unconfigured = counted({});
    expect(unconfigured.workflow.nodes.find((node) => node.id === "work")).not.toHaveProperty("cache");
    const cache = memoryCache();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runner(unconfigured.tools, cache).run(unconfigured.workflow, { input: { value: 1 } });
      expect(result.status).toBe("succeeded");
      expect(result.steps.every((step) => !("cached" in step))).toBe(true);
    }
    expect(unconfigured.execute).toHaveBeenCalledTimes(2);
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });
});

describe("workflow node cache approval and cancellation boundaries", () => {
  function gatedCachedRun() {
    const cache = memoryCache();
    const agents: core.AgentSpec[] = [
      { id: "analyst", name: "Analyst", instructions: "Analyze the input.", model: "echo",
        handoffPolicies: [{ toAgentId: "reviewer", requireApproval: true }] },
      { id: "reviewer", name: "Reviewer", instructions: "Review the input.", model: "echo" }
    ];
    const workflow: core.AgentWorkflow = {
      id: "cached-gated-handoff", name: "Cached gated handoff", entryNodeIds: ["analyze"], outputNodeId: "final",
      nodes: [
        { id: "analyze", kind: "agent", config: { agentId: "analyst" } },
        { id: "review", kind: "agent", cache: {}, config: { agentId: "reviewer", input: "Review this input." } },
        { id: "final", kind: "output" }
      ],
      edges: [
        { id: "analyze-review", source: "analyze", target: "review" },
        { id: "review-final", source: "review", target: "final" }
      ]
    };
    const run = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) }),
      agents, nodeCache: cache
    });
    const approved = { input: "review request", metadata: { workflowApprovals: { "handoff:analyze-review": true } } };
    return { cache, workflow, run, approved };
  }

  it("a cached agent step behind an approval-gated handoff still waits for approval on a cache hit", async () => {
    const { cache, workflow, run, approved } = gatedCachedRun();
    const first = await run.run(workflow, approved);
    expect(first.status).toBe("succeeded");
    expect(cache.set).toHaveBeenCalledTimes(1);
    const waiting = await run.run(workflow, { input: approved.input });
    expect(waiting.status).toBe("waiting");
    expect(waiting.steps.find((step) => step.nodeId === "review")).toMatchObject({
      status: "waiting", waiting: { kind: "approval", approvalId: "handoff:analyze-review" }
    });
    expect(waiting.steps.find((step) => step.nodeId === "review")).not.toHaveProperty("cached");
    expect(waiting.steps.some((step) => step.nodeId === "final")).toBe(false);
    expect(cache.get).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
    const allowed = await run.run(workflow, approved);
    expect(allowed.status).toBe("succeeded");
    expect(allowed.steps.find((step) => step.nodeId === "review")).toMatchObject({
      status: "succeeded", cached: true, output: first.steps.find((step) => step.nodeId === "review")!.output
    });
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("a rejected handoff is not bypassed by a cached output", async () => {
    const { cache, workflow, run, approved } = gatedCachedRun();
    expect((await run.run(workflow, approved)).status).toBe("succeeded");
    expect(cache.set).toHaveBeenCalledTimes(1);
    const rejected = await run.run(workflow, {
      input: approved.input,
      metadata: { workflowApprovals: { "handoff:analyze-review": { approved: false, reason: "not approved" } } }
    });
    expect(rejected.status).toBe("failed");
    expect(rejected.steps.find((step) => step.nodeId === "review")).toMatchObject({
      status: "failed", error: "Handoff handoff:analyze-review was rejected: not approved"
    });
    expect(rejected.steps.find((step) => step.nodeId === "review")).not.toHaveProperty("cached");
    expect(rejected.steps.some((step) => step.nodeId === "final")).toBe(false);
    expect(cache.get).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it("aborting while the cache lookup is pending rejects the run with the abort reason", async () => {
    const controller = new AbortController();
    let lookupStarted!: () => void;
    let releaseLookup!: (value: JsonValue | undefined) => void;
    const started = new Promise<void>((resolve) => { lookupStarted = resolve; });
    const cache = {
      get: vi.fn((_key: string) => {
        lookupStarted();
        return new Promise<JsonValue | undefined>((resolve) => { releaseLookup = resolve; });
      }),
      set: vi.fn(async (_key: string, _value: JsonValue) => {})
    };
    const { workflow, tools, execute } = counted();
    const pending = runner(tools, cache).run(workflow, { input: {}, signal: controller.signal });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await started;
      controller.abort(new Error("cancel pending cache"));
      const result = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error("Run remained pending after cache lookup was aborted")), 250);
        })
      ]);
      // The runner reports cancellation as a failed result rather than rejecting its public promise.
      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: "Workflow run was aborted: cancel pending cache" });
      expect(result.steps.find((step) => step.nodeId === "work")).toMatchObject({
        status: "failed", error: "Workflow run was aborted: cancel pending cache"
      });
      expect(result.steps.some((step) => step.nodeId === "output")).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      expect(cache.get).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
    } finally {
      if (watchdog !== undefined) clearTimeout(watchdog);
      releaseLookup?.(undefined);
      await pending;
    }
  });
});
