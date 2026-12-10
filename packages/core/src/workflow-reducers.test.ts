import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { FileWorkflowRunStore, InMemoryWorkflowRunStore } from "./workflow-runs.js";
import { PostgresWorkflowRunStore } from "./postgres-workflow-run-store.js";
import { planWorkflowFork } from "./workflow-fork.js";
import {
  AgentWorkflowRunner,
  parseAgentWorkflow,
  validateAgentWorkflow,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEventHandler
} from "./workflow.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { createFrameworkBundle, defineWorkflow, frameworkBundleToFiles } from "./framework.js";
import type { JsonObject, JsonValue } from "./types.js";
import { isWorkflowReducer, reduceWorkflowInputs } from "./workflow-reducers.js";

type Reducers = Record<string, "append" | "merge" | "sum" | "last" | "messages" | ((values: readonly JsonValue[]) => JsonValue)>;
const reducers: Reducers = { items: "append", count: "sum", meta: "merge" };
const branches = ["a", "b", "c"] as const;
const contributions: JsonObject[] = [
  { items: ["a", "a2"], count: 1, meta: { shared: "a", a: true }, other: "ignored" },
  { items: ["b"], count: 2, meta: { shared: "b", b: true } },
  { items: ["c"], count: 3, meta: { shared: "c", c: true } }
];
const reduced = {
  items: ["a", "a2", "b", "c"],
  count: 6,
  meta: { shared: "c", a: true, b: true, c: true }
};
const mismatch = "Workflow reducer type mismatch.";

function graph(reduce: Reducers | undefined = reducers, values = contributions): AgentWorkflow {
  // Keep callback fixtures compilable on the tests-only commit, before the reducer union is widened.
  const join = { id: "join", kind: "output" as const, ...(reduce === undefined ? {} : { reduce: reduce as NonNullable<AgentWorkflow["nodes"][number]["reduce"]> }) };
  return {
    id: "reducers",
    name: "Reducers",
    entryNodeIds: ["in"],
    outputNodeId: "join",
    nodes: [
      { id: "in", kind: "input" },
      ...branches.map((id, index) => ({ id, kind: "decision" as const, config: { input: values[index]! } })),
      join
    ],
    edges: [
      ...branches.map((id) => ({ id: `in-${id}`, source: "in", target: id })),
      ...branches.map((id) => ({ id: `${id}-join`, source: id, target: "join" }))
    ]
  };
}

function runner(onEvent?: AgentWorkflowStreamEventHandler) {
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime(), ...(onEvent === undefined ? {} : { onEvent }) });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const completionOrders = [
  ["a", "b", "c"], ["a", "c", "b"], ["b", "a", "c"],
  ["b", "c", "a"], ["c", "a", "b"], ["c", "b", "a"]
] as const;

describe("workflow declarative join reducers", () => {
  for (const order of completionOrders) {
    it(`reduces append, sum and merge in declaration order when completion is ${order.join(",")}`, async () => {
      const gates = new Map(branches.map((id) => [id, { started: deferred(), release: deferred(), finished: deferred() }]));
      const finished: string[] = [];
      const run = runner(async (event) => {
        const gate = gates.get(event.nodeId as typeof branches[number]);
        if (gate === undefined) return;
        if (event.kind === "workflow.step.started") {
          gate.started.resolve();
          await gate.release.promise;
        }
        if (event.kind === "workflow.step.finished") {
          finished.push(event.nodeId!);
          gate.finished.resolve();
        }
      }).run(graph(), { input: "start" });
      await Promise.all([...gates.values()].map((gate) => gate.started.promise));
      for (const id of order) {
        gates.get(id)!.release.resolve();
        await gates.get(id)!.finished.promise;
      }
      const result = await run;
      expect(finished).toEqual([...order]);
      expect(result.status).toBe("succeeded");
      expect(result.output).toEqual(reduced);
      expect(result.steps.find((step) => step.nodeId === "join")?.input).toEqual(reduced);
    });
  }

  it("last uses incoming edge declaration order, not node order or output-map insertion order", async () => {
    const base = graph({ items: "last" });
    const workflow = {
      ...base,
      edges: [
        ...base.edges.filter((edge) => edge.target !== "join"),
        ...["c", "a", "b"].map((id) => ({ id: `${id}-join`, source: id, target: "join" }))
      ]
    };
    const result = await runner().run(workflow, { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ items: ["b"] });
  });

  const badContributions: Array<{ name: string; reduce: Reducers; values: JsonObject[] }> = [
    { name: "sum over a string", reduce: { count: "sum" }, values: [{ count: 1 }, { count: "2" }, { count: 3 }] },
    { name: "sum over null", reduce: { count: "sum" }, values: [{ count: 1 }, { count: null }, { count: 3 }] },
    { name: "append over a non-array", reduce: { items: "append" }, values: [{ items: [] }, { items: "b" }, { items: [] }] },
    { name: "merge over an array", reduce: { meta: "merge" }, values: [{ meta: {} }, { meta: [] }, { meta: {} }] },
    { name: "merge over null", reduce: { meta: "merge" }, values: [{ meta: {} }, { meta: null }, { meta: {} }] },
    { name: "sum overflowing JSON numbers", reduce: { count: "sum" }, values: [{ count: Number.MAX_VALUE }, { count: Number.MAX_VALUE }, { count: 0 }] }
  ];
  for (const { name, reduce, values } of badContributions) {
    it(`fails the run with the fixed message for ${name}`, async () => {
      const events: string[] = [];
      const result = await runner((event) => {
        if (event.kind === "workflow.failed") events.push(event.error!);
      }).run(graph(reduce, values), { input: null });
      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: mismatch });
      expect(events).toEqual([mismatch]);
      expect(result.steps.some((step) => step.nodeId === "join" && step.status === "succeeded")).toBe(false);
    });
  }

  for (const { maxConcurrency, callback } of [
    { maxConcurrency: 1, callback: false }, { maxConcurrency: undefined, callback: false },
    { maxConcurrency: 1, callback: true }, { maxConcurrency: undefined, callback: true },
    { maxConcurrency: 1, callback: "mutating" }, { maxConcurrency: undefined, callback: "mutating" },
    { maxConcurrency: undefined, callback: "rejected promise" },
    { maxConcurrency: undefined, callback: "nested rejected promise" },
    { maxConcurrency: undefined, callback: "rejecting thenable" },
    { maxConcurrency: undefined, callback: "two rejected promises" },
    { maxConcurrency: undefined, callback: "invalid first property" },
    { maxConcurrency: undefined, callback: "changing then getter" }
  ]) {
    const concurrency = maxConcurrency === undefined ? "uncapped concurrency" : "maxConcurrency 1";
    const name = callback === "mutating"
      ? "a callback that mutates its arguments cannot change predecessor outputs, and a throw after mutating still checkpoints siblings"
      : typeof callback === "string"
        ? callback === "two rejected promises"
          ? "a result holding two rejected promises causes no unhandled rejection"
          : callback === "invalid first property"
            ? "an invalid first property followed by a rejected promise causes no unhandled rejection"
            : callback === "changing then getter"
              ? "a thenable whose then getter changes after the first read causes no unhandled rejection"
              : `a callback returning a ${callback} fails the join with the fixed message and causes no unhandled rejection`
        : callback
          ? "a throwing callback fails the join step with a fixed message and keeps completed siblings checkpointed"
          : "checkpoints sibling side effects after a reducer mismatch without replaying them";
    it(`${name} (${concurrency})`, async () => {
      const toolStarted = deferred();
      const releaseTool = deferred();
      const toolFinished = deferred();
      const joinFailed = deferred();
      let invocations = 0;
      let returned = false;
      let completedAfterReturn = false;
      const unhandled: unknown[] = [];
      let observedThenables = 0;
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      const observeRejections = typeof callback === "string" && callback !== "mutating";
      const aOutput: JsonObject = { count: callback === "mutating" ? { nested: { items: [1] } } : 1 };
      const bOutput: JsonObject = { count: "2" };
      const callbackReducer = (values: readonly JsonValue[]): JsonValue => {
        if (callback === "mutating") {
          const first = values[0] as { nested: { items: JsonValue[] } };
          first.nested.items.push(first.nested.items);
        }
        if (callback === "rejected promise" || callback === "nested rejected promise") {
          const rejected = Promise.reject(new Error("private callback detail"));
          return (callback === "rejected promise" ? rejected : { nested: rejected }) as unknown as JsonValue;
        }
        if (callback === "two rejected promises") {
          return [
            Promise.reject(new Error("private callback detail")),
            Promise.reject(new Error("private callback detail"))
          ] as unknown as JsonValue;
        }
        if (callback === "invalid first property") {
          return { invalid: undefined, rejected: Promise.reject(new Error("private callback detail")) } as unknown as JsonValue;
        }
        if (callback === "rejecting thenable") {
          return { then(_resolve: unknown, reject: (reason: unknown) => void) {
            observedThenables += 1;
            reject(new Error("private callback detail"));
          } } as unknown as JsonValue;
        }
        if (callback === "changing then getter") {
          const rejected = Promise.reject(new Error("private callback detail"));
          let reads = 0;
          return { get then() {
            return reads++ === 0 ? rejected.then.bind(rejected) : undefined;
          } } as unknown as JsonValue;
        }
        throw new Error("private callback detail");
      };
      const runtime = new OmegaRuntime({
        tools: new ToolRegistry().register(defineTool({
          name: "record_effect",
          description: "Record a side effect that must not repeat on resume.",
          inputSchema: { type: "object", properties: {} },
          async execute() {
            invocations += 1;
            toolStarted.resolve();
            await releaseTool.promise;
            completedAfterReturn = returned;
            return { invocations };
          }
        }))
      });
      const workflow: AgentWorkflow = {
        id: "reducer-failed-superstep",
        name: "Reducer failed superstep",
        entryNodeIds: ["in"],
        outputNodeId: "out",
        nodes: [
          { id: "in", kind: "input" },
          { id: "a", kind: "decision", config: { input: aOutput } },
          { id: "b", kind: "decision", config: { input: bOutput } },
          { id: "effect", kind: "tool", config: { tool: "record_effect", arguments: {} } },
          { id: "join", kind: "decision", reduce: { count: callback ? callbackReducer : "sum" } },
          { id: "out", kind: "output" }
        ],
        edges: [
          { id: "in-a", source: "in", target: "a" },
          { id: "in-b", source: "in", target: "b" },
          { id: "a-effect", source: "a", target: "effect" },
          { id: "a-join", source: "a", target: "join" },
          { id: "b-join", source: "b", target: "join" },
          { id: "effect-out", source: "effect", target: "out" },
          { id: "join-out", source: "join", target: "out" }
        ]
      };
      const ready: string[][] = [];
      const failures: string[] = [];
      const checkpointed: string[] = [];
      if (maxConcurrency !== undefined) releaseTool.resolve();
      if (observeRejections) process.on("unhandledRejection", onUnhandled);
      const run = new AgentWorkflowRunner({
        runtime,
        ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
        onEvent(event) {
          if (event.kind === "workflow.superstep.started") ready.push([...(event.currentNodeIds ?? [])]);
          if (event.kind === "workflow.step.finished" && event.nodeId === "effect") toolFinished.resolve();
          if (event.kind === "workflow.step.failed" && event.nodeId === "join") {
            failures.push(event.error!);
            joinFailed.resolve();
          }
          if (event.kind === "workflow.checkpointed") checkpointed.push(event.checkpoint!.id);
        }
      }).run(workflow, { input: null }).then((result) => {
        returned = true;
        return result;
      });
      try {
        if (maxConcurrency === undefined) {
          // A mismatch must become a node failure while the sibling is still gated, not return early.
          const first = await Promise.race([
            joinFailed.promise.then(() => "join-failed"),
            run.then(() => "returned")
          ]);
          expect(first).toBe("join-failed");
          await toolStarted.promise;
          expect(returned).toBe(false);
          releaseTool.resolve();
        }
        const result = await run;
        expect(result.status).toBe("failed");
        expect(result.output).toEqual({ error: mismatch });
        expect(JSON.stringify(result)).not.toContain("private callback detail");
        expect(ready).toEqual([["in"], ["a", "b"], ["effect", "join"]]);
        expect(failures).toEqual([mismatch]);
        expect(invocations).toBe(1);
        expect(completedAfterReturn).toBe(false);
        expect(result.steps.find((step) => step.nodeId === "join")).toMatchObject({
          status: "failed", superstep: 2, error: mismatch
        });
        const checkpoint = JSON.parse(JSON.stringify(result.checkpoints.at(-1))) as AgentWorkflowCheckpoint;
        expect(checkpoint.phase).toBe("failed");
        expect(checkpoint.superstep).toBe(2);
        expect(checkpointed.at(-1)).toBe(checkpoint.id);
        expect(checkpoint.completedNodeIds).toEqual(["in", "a", "b", "effect"]);
        expect(checkpoint.state.nodes).toMatchObject({ a: aOutput, b: bOutput, effect: { ok: true, content: { invocations: 1 } } });
        expect(result.steps.find((item) => item.nodeId === "a")?.output).toEqual(aOutput);
        expect(result.steps.find((item) => item.nodeId === "b")?.output).toEqual(bOutput);
        expect(checkpoint.state.steps).toEqual(expect.arrayContaining([
          expect.objectContaining({ nodeId: "effect", status: "succeeded", superstep: 2 }),
          expect.objectContaining({ nodeId: "join", status: "failed", superstep: 2, error: mismatch })
        ]));
        const restarted: string[] = [];
        const resumed = await new AgentWorkflowRunner({
          runtime,
          ...(maxConcurrency === undefined ? {} : { maxConcurrency }),
          onEvent(event) {
            if (event.kind === "workflow.step.started") restarted.push(event.nodeId!);
          }
        }).resume(workflow, { input: null }, { checkpoint });
        expect(resumed.status).toBe("failed");
        expect(resumed.output).toEqual({ error: mismatch });
        expect(resumed.checkpoints.at(-1)?.phase).toBe("failed");
        expect(restarted).toEqual(["join"]);
        expect(invocations).toBe(1);
        expect(resumed.steps.filter((step) => step.nodeId === "effect")).toHaveLength(1);
        expect(resumed.checkpoints.at(-1)?.state.nodes).toMatchObject({ a: aOutput, b: bOutput });
        if (observeRejections) {
          // Advance a turn so Node would emit any unobserved rejection from either attempt.
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(unhandled).toEqual([]);
          if (callback === "rejecting thenable") expect(observedThenables).toBe(2);
        }
      } finally {
        // Also drain the uncapped baseline's orphaned sibling when the RED assertion fails.
        releaseTool.resolve();
        try {
          await run;
          await toolFinished.promise;
        } finally {
          if (observeRejections) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            process.off("unhandledRejection", onUnhandled);
          }
        }
      }
    });
  }

  it("recomputes the same reduction after a JSON checkpoint with two of three branches completed", async () => {
    const third: AgentWorkflow = {
      id: "third-branch",
      name: "Third branch",
      entryNodeIds: ["reply"],
      outputNodeId: "out",
      nodes: [
        { id: "reply", kind: "wait", config: { resumeKey: "value" } },
        { id: "out", kind: "output", config: { inputFrom: "nodes.reply.value" } }
      ],
      edges: [{ id: "reply-out", source: "reply", target: "out" }]
    };
    const base = graph();
    const workflow: AgentWorkflow = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "c"
        ? { id: "c", kind: "workflow", config: { workflow: third as unknown as JsonObject } }
        : node)
    };
    const answer = { input: "start", metadata: { workflowResumes: { "c/value": contributions[2]! } } };
    const uninterrupted = await runner().run(workflow, answer);
    const parked = await runner().run(workflow, { input: "start" });
    expect(parked.status).toBe("waiting");
    const checkpoint = JSON.parse(JSON.stringify(parked.checkpoints.at(-1))) as AgentWorkflowCheckpoint;
    expect(checkpoint.completedNodeIds).toEqual(["in", "a", "b"]);
    expect(checkpoint.state.nodes).toMatchObject({ a: contributions[0], b: contributions[1] });
    const rerun: string[] = [];
    const resumed = await runner((event) => {
      if (event.workflowId === workflow.id && event.kind === "workflow.step.started") rerun.push(event.nodeId!);
    }).resume(parseAgentWorkflow(JSON.parse(JSON.stringify(workflow))), answer, { checkpoint });
    expect(rerun).toEqual(["c", "join"]);
    expect(uninterrupted.status).toBe("succeeded");
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toEqual(reduced);
    expect(resumed.output).toEqual(uninterrupted.output);
    expect(resumed.checkpoints.at(-1)?.state.nodes.join).toEqual(reduced);
  });

  it("resumes a checkpoint immediately before the join without reducing twice", async () => {
    const workflow = graph();
    const first = await runner().run(workflow, { input: null });
    const checkpoint = first.checkpoints.find((item) => item.nextNodeIds.includes("join"))!;
    const restored = JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint;
    const result = await runner().resume(workflow, { input: null }, { checkpoint: restored });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(reduced);
  });

  it("omits missing contributions and uses empty identities for declared keys", async () => {
    const result = await runner().run(graph(
      { items: "append", count: "sum", meta: "merge", missing: "last" },
      [{}, { count: 2 }, {}]
    ), { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ items: [], count: 2, meta: {} });
  });

  it("reduces only matched predecessors and keeps a single predecessor's reduced shape", async () => {
    const base = graph();
    const workflow: AgentWorkflow = {
      ...base,
      edges: base.edges.map((edge) => edge.target === "join" && edge.source !== "a"
        ? { ...edge, condition: { path: "output.missing", exists: true } }
        : edge)
    };
    const result = await runner().run(workflow, { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ items: ["a", "a2"], count: 1, meta: { shared: "a", a: true } });
  });

  it("merge is shallow and last accepts null", async () => {
    const result = await runner().run(graph(
      { meta: "merge", value: "last" },
      [{ meta: { nested: { a: 1 } }, value: "a" }, { meta: { nested: { b: 2 } } }, { value: null }]
    ), { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ meta: { nested: { b: 2 } }, value: null });
  });

  it("keeps reducer state keys and merged properties as own data, including __proto__", async () => {
    const reduce = JSON.parse('{"__proto__":"merge","constructor":"last"}') as Reducers;
    const values = [
      JSON.parse('{"__proto__":{"__proto__":{"a":1}},"constructor":"a"}') as JsonObject,
      JSON.parse('{"__proto__":{"safe":true},"constructor":"b"}') as JsonObject,
      {}
    ];
    const result = await runner().run(graph(reduce, values), { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(JSON.parse('{"__proto__":{"__proto__":{"a":1},"safe":true},"constructor":"b"}'));
  });

  it("rejects invalid reducer names at validation and parsing before any node runs", async () => {
    const base = graph();
    const workflow = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "join" ? { ...node, reduce: { items: "median" } } : node)
    } as unknown as AgentWorkflow;
    expect(validateAgentWorkflow(workflow)).toContainEqual({
      severity: "error", path: "$.nodes[4].reduce.items", nodeId: "join",
      message: 'Reducer must be "append", "merge", "sum", "last" or "messages".'
    });
    expect(() => parseAgentWorkflow(workflow)).toThrow("Invalid AgentWorkflow");
    const started: string[] = [];
    await expect(runner((event) => { started.push(event.kind); }).run(workflow, { input: null }))
      .rejects.toThrow("Invalid AgentWorkflow");
    expect(started).toEqual([]);
  });

  for (const value of [null, [], "append", 1, { count: null }]) {
    it(`rejects malformed reducer declarations: ${JSON.stringify(value)}`, () => {
      const base = graph();
      const workflow = {
        ...base,
        nodes: base.nodes.map((node) => node.id === "join" ? { ...node, reduce: value } : node)
      } as unknown as AgentWorkflow;
      expect(validateAgentWorkflow(workflow).some((issue) => issue.severity === "error" && issue.path.startsWith("$.nodes[4].reduce"))).toBe(true);
    });
  }

  it("leaves no-reduce workflows' input, output and checkpoint JSON unchanged", async () => {
    const workflow = graph();
    const withoutReduce: AgentWorkflow = {
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "join" ? { id: "join", kind: "output" } : node)
    };
    const result = await runner().run(withoutReduce, { input: null });
    const legacy = JSON.stringify({ inputs: contributions });
    expect(result.status).toBe("succeeded");
    expect(JSON.stringify(result.output)).toBe(legacy);
    expect(JSON.stringify(result.steps.find((step) => step.nodeId === "join")?.input)).toBe(legacy);
    expect(JSON.stringify(result.checkpoints.at(-1)?.state.nodes.join)).toBe(legacy);
  });

  it("preserves explicit input mapping precedence on a reducer node", async () => {
    const base = graph();
    const workflow: AgentWorkflow = {
      ...base,
      nodes: base.nodes.map((node) => node.id === "join" ? { ...node, config: { inputFrom: "nodes.a" } } : node)
    };
    const result = await runner().run(workflow, { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(contributions[0]);
  });
});

describe("workflow messages reducer", () => {
  // Allow runtime RED tests before the named-reducer union is widened; check that union separately below.
  const messageReducer = "messages" as NonNullable<AgentWorkflow["nodes"][number]["reduce"]>[string];
  const reduceMessages = (outputs: readonly JsonObject[]) => reduceWorkflowInputs({ messages: messageReducer }, outputs);

  it("recognizes messages as a named JSON reducer", () => {
    expect(isWorkflowReducer("messages")).toBe(true);
    expect(isWorkflowReducer(() => [])).toBe(false);
  });

  it("appends messages without ids in predecessor and element order", () => {
    const values = [
      { messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }] },
      { messages: [{ content: "three", metadata: { nested: [null, true, 1] } }] }
    ];
    expect(reduceMessages(values)).toEqual({ messages: [...values[0]!.messages, ...values[1]!.messages] });
    expect(values[0]!.messages).toHaveLength(2);
  });

  it("uses an empty messages identity for missing keys and empty arrays", () => {
    expect(reduceMessages([{}, { messages: [] }, {}])).toEqual({ messages: [] });
    expect(reduceMessages([])).toEqual({ messages: [] });
  });

  it("replaces a matching id in place with the complete last message", () => {
    const original = { id: "a", content: "old", stale: true };
    expect(reduceMessages([
      { messages: [original, { content: "middle" }, { id: "b", content: "keep" }] },
      { messages: [{ id: "a", content: "new" }, { id: "a", content: "last" }] }
    ])).toEqual({ messages: [
      { id: "a", content: "last" }, { content: "middle" }, { id: "b", content: "keep" }
    ] });
    expect(original).toEqual({ id: "a", content: "old", stale: true });
  });

  it("removes an id without retaining the marker and ignores unknown removals", () => {
    expect(reduceMessages([
      { messages: [{ id: "a" }, { content: "keep" }, { id: "b" }] },
      { messages: [{ id: "a", remove: true }, { id: "missing", remove: true }, { id: "a", remove: true }] }
    ])).toEqual({ messages: [{ content: "keep" }, { id: "b" }] });
  });

  it("appends a reintroduced id after removal and keeps later replacements in that position", () => {
    expect(reduceMessages([
      { messages: [{ id: "a" }, { id: "b" }] },
      { messages: [{ id: "a", remove: true }, { id: "a", content: "again" }, { content: "tail" }] },
      { messages: [{ id: "a", content: "last" }] }
    ])).toEqual({ messages: [{ id: "b" }, { id: "a", content: "last" }, { content: "tail" }] });
  });

  it("treats empty and prototype-like ids as ordinary string ids", () => {
    expect(reduceMessages([
      { messages: [{ id: "", content: "old" }, { id: "__proto__" }, { id: "constructor" }] },
      { messages: [{ id: "", content: "new" }, { id: "__proto__", remove: true }, { id: "constructor", content: "new" }] }
    ])).toEqual({ messages: [{ id: "", content: "new" }, { id: "constructor", content: "new" }] });
  });

  it("ignores Object.prototype ids when appending messages without own ids", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "id");
    let result: JsonObject | undefined;
    try {
      Object.defineProperty(Object.prototype, "id", { value: 42, writable: true, configurable: true });
      result = reduceMessages([{ messages: [{ content: "one" }, { content: "two" }, { id: "own", content: "three" }] }]);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "id");
      else Object.defineProperty(Object.prototype, "id", descriptor);
    }
    expect(result).toEqual({ messages: [{ content: "one" }, { content: "two" }, { id: "own", content: "three" }] });
  });

  it("ignores Object.prototype removal markers when replacing messages", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "remove");
    let result: JsonObject | undefined;
    try {
      Object.defineProperty(Object.prototype, "remove", { value: true, writable: true, configurable: true });
      result = reduceMessages([{ messages: [{ id: "a", content: "old" }, { id: "a", content: "new" }] }]);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, "remove");
      else Object.defineProperty(Object.prototype, "remove", descriptor);
    }
    expect(result).toEqual({ messages: [{ id: "a", content: "new" }] });
  });

  it("rejects inherited message-array holes without deleting an existing message", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    const previous = { messages: [{ id: "a", content: "keep" }] };
    const incoming: JsonValue[] = new Array(1);
    let result: JsonObject | undefined;
    let error: unknown;
    try {
      Object.defineProperty(Array.prototype, "0", { value: { id: "a", remove: true }, writable: true, configurable: true });
      try { result = reduceMessages([previous, { messages: incoming }]); }
      catch (caught) { error = caught; }
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Array.prototype, "0");
      else Object.defineProperty(Array.prototype, "0", descriptor);
    }
    expect(error).toEqual(new Error(mismatch));
    expect(result).toBeUndefined();
    expect(previous).toEqual({ messages: [{ id: "a", content: "keep" }] });
  });

  it("uses own numeric message order instead of a reversing iterator, including after JSON restore", () => {
    const messages = [{ id: "a", content: "old" }, { id: "a", content: "new" }];
    let iteratorCalls = 0;
    Object.defineProperty(messages, Symbol.iterator, { value: function* () {
      iteratorCalls += 1;
      yield messages[1]!;
      yield messages[0]!;
    } });
    const restored = JSON.parse(JSON.stringify(messages)) as JsonValue[];
    const result = reduceMessages([{ messages }]);
    expect(result).toEqual({ messages: [{ id: "a", content: "new" }] });
    expect(result).toEqual(reduceMessages([{ messages: restored }]));
    expect(iteratorCalls).toBe(0);
  });

  it("rejects inherited holes in nested message content arrays", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "0");
    const content: JsonValue[] = new Array(1);
    let result: JsonObject | undefined;
    let error: unknown;
    try {
      Object.defineProperty(Array.prototype, "0", { value: "inherited content", writable: true, configurable: true });
      try { result = reduceMessages([{ messages: [{ id: "a", content }] }]); }
      catch (caught) { error = caught; }
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(Array.prototype, "0");
      else Object.defineProperty(Array.prototype, "0", descriptor);
    }
    expect(error).toEqual(new Error(mismatch));
    expect(result).toBeUndefined();
    expect(Object.hasOwn(content, 0)).toBe(false);
  });

  it("bounds a message-array snapshot before an element getter extends the input", () => {
    const messages: JsonValue[] = new Array(1);
    let reads = 0;
    Object.defineProperty(messages, "0", { enumerable: true, get() {
      reads += 1;
      messages.push({ id: "a", content: "later" });
      return { id: "a", content: "initial" };
    } });
    expect(reduceMessages([{ messages }])).toEqual({ messages: [{ id: "a", content: "initial" }] });
    expect(reads).toBe(1);
    expect(messages).toHaveLength(2);
  });

  it("reads input slots, message fields and nested content through their own descriptors", () => {
    const content = new Proxy(["own content"], { get(target, key, receiver) {
      return key === "0" ? "other content" : Reflect.get(target, key, receiver);
    } });
    const message = new Proxy({ id: "a", content }, { get(target, key, receiver) {
      return key === "id" ? "other id" : Reflect.get(target, key, receiver);
    } });
    const messages = new Proxy([message], { get(target, key, receiver) {
      return key === "0" ? { id: "other slot" } : Reflect.get(target, key, receiver);
    } });
    expect(reduceMessages([{ messages }])).toEqual({ messages: [{ id: "a", content: ["own content"] }] });
  });

  const cyclicMessage: Record<string, unknown> = { id: "cycle" };
  cyclicMessage.self = cyclicMessage;
  const invalidMessages: Array<{ name: string; value: unknown }> = [
    { name: "a non-array object", value: { id: "a" } },
    { name: "a non-array string", value: "private message detail" },
    { name: "a null input", value: null },
    { name: "a null message", value: [null] },
    { name: "a string message", value: ["private message detail"] },
    { name: "an array message", value: [[]] },
    { name: "a numeric id", value: [{ id: 1 }] },
    { name: "a null id", value: [{ id: null }] },
    { name: "an undefined own id", value: [{ id: undefined }] },
    { name: "a removal without an id", value: [{ remove: true }] },
    { name: "a non-JSON nested value", value: [{ id: "a", content: { value: undefined } }] },
    { name: "a non-finite number", value: [{ content: Infinity }] },
    { name: "a function", value: [{ content: () => "private message detail" }] },
    { name: "a date message", value: [new Date(0)] },
    { name: "a cycle", value: [cyclicMessage] },
    { name: "a sparse message array", value: new Array(1) },
    { name: "a throwing getter", value: [{ get id() { throw new Error("private message detail"); } }] }
  ];
  for (const { name, value } of invalidMessages) {
    it(`rejects ${name} with the fixed reducer mismatch error`, () => {
      expect(() => reduceMessages([{ messages: value as JsonValue }])).toThrowError(new Error(mismatch));
    });
  }

  it("merges three parallel branches at a parsed join in edge order, not completion or node order", async () => {
    const base = graph({ messages: "messages" }, [
      { messages: [{ id: "shared", content: "a" }, { content: "a-note" }] },
      { messages: [{ id: "shared", content: "b" }, { id: "b", content: "b" }] },
      { messages: [{ id: "shared", content: "c" }, { id: "b", remove: true }, { content: "c-note" }] }
    ]);
    const workflow = parseAgentWorkflow(JSON.parse(JSON.stringify({
      ...base, nodes: [base.nodes[0], base.nodes[3], base.nodes[2], base.nodes[1], base.nodes[4]]
    })));
    const gates = new Map(branches.map((id) => [id, { started: deferred(), release: deferred(), finished: deferred() }]));
    const finished: string[] = [];
    const run = runner(async (event) => {
      const gate = gates.get(event.nodeId as typeof branches[number]);
      if (gate === undefined) return;
      if (event.kind === "workflow.step.started") { gate.started.resolve(); await gate.release.promise; }
      if (event.kind === "workflow.step.finished") { finished.push(event.nodeId!); gate.finished.resolve(); }
    }).run(workflow, { input: null });
    try {
      await Promise.all([...gates.values()].map((gate) => gate.started.promise));
      for (const id of ["c", "b", "a"] as const) {
        gates.get(id)!.release.resolve();
        await gates.get(id)!.finished.promise;
      }
      const result = await run;
      const expected = { messages: [{ id: "shared", content: "c" }, { content: "a-note" }, { content: "c-note" }] };
      expect(finished).toEqual(["c", "b", "a"]);
      expect(result.status).toBe("succeeded");
      expect(result.output).toEqual(expected);
      expect(result.steps.find((step) => step.nodeId === "join")?.input).toEqual(expected);
      const checkpoint = JSON.parse(JSON.stringify(result.checkpoints.find((item) => item.nextNodeIds.includes("join")))) as AgentWorkflowCheckpoint;
      expect((await runner().resume(workflow, { input: null }, { checkpoint })).output).toEqual(expected);
    } finally {
      for (const gate of gates.values()) gate.release.resolve();
      await run;
    }
  });

  it("accepts messages in the node reducer union alongside callback reducers", async () => {
    expectTypeOf<"messages">().toMatchTypeOf<NonNullable<AgentWorkflow["nodes"][number]["reduce"]>[string]>();
    const result = await runner().run(graph({ messages: "messages", count: (values) => [...values] }, [
      { messages: [{ id: "a", content: "old" }], count: 1 },
      { messages: [{ content: "middle" }], count: 2 },
      { messages: [{ id: "a", content: "new" }], count: 3 }
    ]), { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ messages: [{ id: "a", content: "new" }, { content: "middle" }], count: [1, 2, 3] });
  });

  it("fails an invalid messages join with the existing value-free reducer error", async () => {
    const failures: string[] = [];
    const result = await runner((event) => {
      if (event.kind === "workflow.step.failed") failures.push(event.error!);
    }).run(graph({ messages: "messages" }, [
      { messages: [{ id: "a" }] }, { messages: [{ id: 7, content: "private message detail" }] }, { messages: [] }
    ]), { input: null });
    expect(result.status).toBe("failed");
    expect(result.output).toEqual({ error: mismatch });
    expect(failures).toEqual([mismatch]);
    expect(result.steps.find((step) => step.nodeId === "join")).toMatchObject({ status: "failed", error: mismatch });
  });

  function channelGraph(updates: JsonObject[], initial: JsonValue = [{ id: "seed", content: "old" }]): AgentWorkflow {
    return {
      id: "message-channels", name: "Message channels", entryNodeIds: ["in"], outputNodeId: "out",
      state: { channels: { messages: { reducer: messageReducer, default: initial }, empty: { reducer: messageReducer } } },
      nodes: [
        { id: "in", kind: "input" },
        ...branches.map((id, index) => ({ id, kind: "decision" as const, config: { input: { omegaCommand: { update: updates[index]! } } } })),
        { id: "out", kind: "output", config: { inputFrom: "state" } }
      ],
      edges: [...branches].reverse().flatMap((id) => [
        { id: `in-${id}`, source: "in", target: id }, { id: `${id}-out`, source: id, target: "out" }
      ])
    };
  }

  it("supports messages channels, defaults and checkpoint resume in node declaration order", async () => {
    const workflow = parseAgentWorkflow(JSON.parse(JSON.stringify(channelGraph([
      { messages: [{ id: "seed", content: "a" }, { content: "a-note" }] },
      { messages: [{ id: "seed", remove: true }, { id: "b", content: "b" }] },
      { messages: [{ id: "seed", content: "c" }, { id: "b", content: "last" }] }
    ]))));
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    const result = await runner().run(workflow, { input: null });
    const expected = { messages: [{ content: "a-note" }, { id: "b", content: "last" }, { id: "seed", content: "c" }], empty: [] };
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual(expected);
    expect(result.state).toEqual(expected);
    expect(result.checkpoints.at(-1)?.state.state).toEqual(expected);
    const checkpoint = JSON.parse(JSON.stringify(result.checkpoints.find((item) => item.nextNodeIds.includes("out")))) as AgentWorkflowCheckpoint;
    expect((await runner().resume(workflow, { input: null }, { checkpoint })).state).toEqual(expected);
    expect(validateAgentWorkflow({ ...workflow, state: { channels: { messages: { reducer: () => [] } } } })
      .some((issue) => issue.path === "$.state.channels.messages.reducer")).toBe(true);
  });

  it("rejects an incompatible messages channel default before execution", () => {
    const workflow = channelGraph([{}, {}, {}], [{ id: 1 }]);
    expect(validateAgentWorkflow(workflow)).toContainEqual({
      severity: "error", path: "$.state.channels.messages.default", message: "Channel default must match its reducer."
    });
    expect(() => parseAgentWorkflow(workflow)).toThrow("Invalid AgentWorkflow");
  });

  it("uses the existing typed channel failure for an invalid messages update", async () => {
    const result = await runner().run(channelGraph([{ messages: [{ id: 1 }] }, {}, {}]), { input: null });
    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "a")).toMatchObject({
      status: "failed", metadata: { failure: "state_channel_type_mismatch" }
    });
    expect(result.state).toEqual({ messages: [{ id: "seed", content: "old" }], empty: [] });
  });
});

describe("workflow callback join reducers", () => {
  const codeOnly = "Callback reducers are allowed only in code-defined workflows; use append, merge, sum, last or messages.";

  it("a callback reducer combines a key's values in edge declaration order", async () => {
    const calls: JsonValue[][] = [];
    const base = graph({ count: (values) => { calls.push([...values]); return [...values]; } });
    const workflow = {
      ...base,
      edges: [
        ...base.edges.filter((edge) => edge.target !== "join"),
        ...["c", "a", "b"].map((id) => ({ id: `${id}-join`, source: id, target: "join" }))
      ]
    };
    const completed: string[] = [];
    const result = await runner((event) => {
      if (event.kind === "workflow.step.finished" && branches.includes(event.nodeId as typeof branches[number])) {
        completed.push(event.nodeId!);
      }
    }).run(workflow, { input: null });
    expect(completed).toEqual(["a", "b", "c"]);
    expect(calls).toEqual([[3, 1, 2]]);
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ count: [3, 1, 2] });
  });

  it("a callback reducer sees only predecessors that carry the key", async () => {
    const calls: JsonValue[][] = [];
    const result = await runner().run(graph({ count: (values) => {
      calls.push([...values]);
      return [...values];
    } }, [{}, { count: null }, { count: 3 }]), { input: null });
    expect(calls).toEqual([[null, 3]]);
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ count: [null, 3] });
  });

  it("a callback receives only matched predecessors and an empty list for an absent key", async () => {
    const base = graph({ count: (values) => [...values], absent: (values) => [...values] });
    const result = await runner().run({
      ...base,
      edges: base.edges.map((edge) => edge.target === "join" && edge.source !== "b"
        ? { ...edge, condition: { path: "output.missing", exists: true } }
        : edge)
    }, { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ count: [2], absent: [] });
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const invalidResults: Array<{ name: string; value: unknown }> = [
    { name: "undefined", value: undefined },
    { name: "a function", value: () => 1 },
    { name: "a bigint", value: 1n },
    { name: "a symbol", value: Symbol("invalid") },
    { name: "NaN", value: NaN },
    { name: "infinity", value: Infinity },
    { name: "nested undefined", value: { nested: undefined } },
    { name: "an undefined array slot", value: [undefined] },
    { name: "a sparse array", value: new Array(1) },
    { name: "a cycle", value: cyclic },
    { name: "a date", value: new Date(0) },
    { name: "a promise", value: Promise.resolve(1) },
    { name: "a throwing getter", value: { get nested() { throw new Error("private callback detail"); } } }
  ];
  for (const { name, value } of invalidResults) {
    it(`a callback returning a non-JSON value fails the join step (${name})`, async () => {
      const failures: string[] = [];
      const result = await runner((event) => {
        if (event.kind === "workflow.step.failed") failures.push(event.error!);
      }).run(graph({ count: () => value as JsonValue }), { input: null });
      expect(result.status).toBe("failed");
      expect(result.output).toEqual({ error: mismatch });
      expect(failures).toEqual([mismatch]);
      expect(result.steps.find((step) => step.nodeId === "join")).toMatchObject({ status: "failed", error: mismatch });
      expect(JSON.stringify(result)).not.toContain("private callback detail");
    });
  }

  it("a successful callback receives detached deep snapshots of predecessor outputs", async () => {
    let captured: { nested: { items: JsonValue[] } } | undefined;
    const original = { nested: { items: [1] } };
    const result = await runner().run(graph({ meta: (values) => {
      captured = values[0] as typeof captured;
      captured!.nested.items.push(2);
      return captured!;
    } }, [{ meta: original }, {}, {}]), { input: null });
    expect(result.status).toBe("succeeded");
    expect(result.output).toEqual({ meta: { nested: { items: [1, 2] } } });
    captured!.nested.items.push(3);
    expect(result.output).toEqual({ meta: { nested: { items: [1, 2] } } });
    expect(result.steps.find((step) => step.nodeId === "a")?.output).toEqual({ meta: original });
    expect(result.checkpoints.at(-1)?.state.nodes).toMatchObject({ a: { meta: original } });
    expect(original).toEqual({ nested: { items: [1] } });
  });

  const shapes = ["direct", "workflow", "map"] as const;
  function callbackGraph(shape: typeof shapes[number], value = 6): AgentWorkflow {
    const child = graph({ count: () => value });
    if (shape === "direct") return child;
    const base = graph();
    return { ...base, nodes: base.nodes.map((node) => node.id === "c"
      ? { id: "c", kind: shape, config: { workflow: child as unknown as JsonObject } }
      : node) };
  }

  for (const shape of shapes) {
    for (const method of ["save", "saveIf"] as const) {
      it(`a file run store refuses to save a workflow with a callback reducer, including a nested one (${shape}, ${method})`, async () => {
        const directory = await mkdtemp(path.join(tmpdir(), "callback-run-store-"));
        const filePath = path.join(directory, "runs.json");
        try {
          const store = new FileWorkflowRunStore(filePath);
          const input = { input: null };
          const workflow = graph();
          const run = await runner().run(workflow, input);
          const record = { workflow: callbackGraph(shape), input, run };
          const save = () => method === "save" ? store.save(record) : store.saveIf(run.id, () => record);
          await expect(save()).rejects.toThrow(codeOnly);
          await expect(readFile(filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
          if (method === "save") expect(await readdir(directory)).toEqual([]);
          await store.save({ workflow, input, run });
          const before = await readFile(filePath, "utf8");
          await expect(save()).rejects.toThrow(codeOnly);
          expect(await readFile(filePath, "utf8")).toBe(before);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });

      it(`a Postgres run store refuses to save a workflow with a callback reducer (${shape}, ${method})`, async () => {
        const queries: string[] = [];
        const store = new PostgresWorkflowRunStore({ client: { async query(text) {
          queries.push(text);
          return { rows: [] };
        } } });
        const input = { input: null };
        const run = await runner().run(graph(), input);
        const record = { workflow: callbackGraph(shape), input, run };
        await expect(method === "save" ? store.save(record) : store.saveIf(run.id, () => record)).rejects.toThrow(codeOnly);
        if (method === "save") expect(queries).toEqual([]);
        else {
          // Conditional builders need a locked read; refusal must happen before an INSERT or COMMIT.
          expect(queries.some((query) => query.startsWith("INSERT"))).toBe(false);
          expect(queries).not.toContain("COMMIT");
          expect(queries.at(-1)).toBe("ROLLBACK");
        }
      });
    }
  }

  it("the in-memory run store keeps a callback workflow", async () => {
    const store = new InMemoryWorkflowRunStore();
    const input = { input: null };
    const run = await runner().run(graph(), input);
    for (const shape of shapes) {
      const workflow = callbackGraph(shape);
      const record = { workflow, input, run };
      expect((await store.save(record)).workflow).toBe(workflow);
      expect((await store.get(run.id))?.workflow).toBe(workflow);
      expect((await store.saveIf(run.id, () => record))?.workflow).toBe(workflow);
      expect((await store.get(run.id))?.workflow).toBe(workflow);
    }
  });

  for (const shape of shapes) {
    for (const side of ["source", "target", "both"] as const) {
      for (const kind of ["fork", "replay"] as const) {
        it(`fork/replay refuses a callback-bearing workflow with the code-defined-only message (${shape}, ${side}, ${kind})`, async () => {
          const workflow = graph();
          const input = { input: null };
          const run = await runner().run(workflow, input);
          const checkpoint = run.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 1)!;
          expect(checkpoint).toBeDefined();
          expect(() => planWorkflowFork({
            source: { workflow: side === "target" ? workflow : callbackGraph(shape, 1), input, steps: run.steps, checkpoints: run.checkpoints },
            workflow: side === "source" ? workflow : callbackGraph(shape, 2),
            checkpointId: checkpoint.id,
            ...(kind === "fork" ? { patch: [{ nodeId: "a", op: "replace" as const, path: "/count", value: 9 }] } : {})
          })).toThrow(codeOnly);
        });
      }
    }
  }

  it("parseAgentWorkflow refuses a callback reducer with the code-defined-only message", () => {
    expect(() => parseAgentWorkflow(graph({ count: () => 6 }))).toThrow(codeOnly);
  });

  it("validateAgentWorkflow accepts a callback reducer on a code-defined workflow", () => {
    expect(validateAgentWorkflow(graph({ count: () => 6 })).filter((issue) => issue.severity === "error")).toEqual([]);
  });

  it("defineWorkflow preserves code-defined callback reducers", async () => {
    const base = graph({ count: (values) => [...values] });
    const { workflow } = defineWorkflow({ ...base, steps: base.nodes });
    expect(workflow.nodes.at(-1)?.reduce).toBe(base.nodes.at(-1)?.reduce);
    expect((await runner().run(workflow, { input: null })).output).toEqual({ count: [1, 2, 3] });
  });

  for (const kind of ["workflow", "map"] as const) {
    it(`parseAgentWorkflow refuses callback reducers in a nested ${kind}`, () => {
      const workflow: AgentWorkflow = {
        id: "parent", name: "Parent", outputNodeId: "out",
        nodes: [
          { id: "child", kind, config: { workflow: graph({ count: () => 6 }) as unknown as JsonObject } },
          { id: "out", kind: "output" }
        ],
        edges: [{ id: "child-out", source: "child", target: "out" }]
      };
      expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
      expect(() => parseAgentWorkflow(workflow)).toThrow(codeOnly);
    });
  }

  it("framework bundle fingerprints refuse callback reducers before serialization", () => {
    expect(() => createFrameworkBundle({ name: "Callbacks", workflows: [graph({ count: () => 6 })] })).toThrow(codeOnly);
  });

  it("framework bundle files refuse callback reducers instead of silently dropping them", () => {
    const bundle = createFrameworkBundle({ name: "Callbacks", workflows: [graph()] });
    expect(() => frameworkBundleToFiles({ ...bundle, workflows: [graph({ count: () => 6 })] })).toThrow(codeOnly);
  });
});
