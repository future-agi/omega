// Deterministic HTTP fixtures only: the facade uses connect(), never a live server.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteStreamPart } from "./index.js";
import type { JsonObject } from "@omega/core";
import type { RemoteGraph, RemoteGraphConfig, RemoteGraphOptions } from "./graph.js";

type Factory = (client: ReturnType<typeof connect>, options?: RemoteGraphOptions) => RemoteGraph;
const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const frame = "id: 1\nevent: values\ndata: {\"answer\":\"hi\"}\n\n";
const end = "event: studio.end\ndata: {\"status\":\"succeeded\"}\n\n";

// The existing barrel loads on BASE too: a missing export is an assertion RED,
// not an unresolved-module collection failure. The graph import above is type-only.
async function factory(): Promise<Factory> {
  const exports: Record<string, unknown> = await import("./index.js");
  expect(exports.remoteGraph, "remoteGraph must be exported by the remote client").toBeTypeOf("function");
  return exports.remoteGraph as Factory;
}

interface Call {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Headers;
  readonly init: RequestInit | undefined;
}
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const call = {
      path: url.slice(BASE.length), method: init?.method ?? "GET", init,
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      headers: new Headers(init?.headers)
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const run = (status = "succeeded", extra: Record<string, unknown> = {}) => ({
  id: "r1", workflowId: "support", traceId: "trace1", status, output: { answer: "hi" },
  threadId: null, entryId: "support", steps: [], checkpoints: [], ...extra
});
async function drain(stream: AsyncIterable<RemoteStreamPart>): Promise<RemoteStreamPart[]> {
  const parts: RemoteStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

const state = {
  threadId: "t 1", runId: "r1", state: {
    runId: "r1", threadId: "t 1", status: "waiting", checkpointId: "c2", phase: "waiting",
    superstep: 2, values: { answer: "hi" }, next: ["review"], completed: ["draft"], output: null
  }
};

/** A blocking call sends the caller's signal joined with the connect bound: the same signal, or one that is not aborted unless the caller's is. */
function joinsCaller(sent: AbortSignal | null | undefined, caller: AbortSignal | undefined): void {
  if (sent === caller) return;
  expect(sent).toBeInstanceOf(AbortSignal);
  expect(sent?.aborted).toBe(caller?.aborted ?? false);
}

describe("remoteGraph", () => {
  it("exports the same factory at the package root", async () => {
    const remoteGraph = await factory();
    const sdk: Record<string, unknown> = await import("../index.js");
    expect(sdk.remoteGraph).toBe(remoteGraph);
  });

  it("invokes threadless and threaded runs with exact bodies and inherited transport rules", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(run()));
    expect(await remoteGraph(client).invoke("hello")).toEqual({ answer: "hi" });
    const signal = new AbortController().signal;
    const graph = remoteGraph(client, { entry: "support", assistant: { id: "p1", version: 2 } });
    expect(await graph.invoke({ question: "hi" }, {
      configurable: { thread_id: "t 1" }, metadata: { origin: "graph" }, signal
    })).toEqual({ answer: "hi" });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/studio/v1/runs", { input: "hello" }],
      ["POST", "/studio/v1/threads/t%201/runs", {
        input: { question: "hi" }, entry: "support", preset: { id: "p1", version: 2 }, metadata: { origin: "graph" }
      }]
    ]);
    joinsCaller(calls[1]!.init?.signal, signal);
    for (const call of calls) {
      // invoke waits for its run: it asks for the early head.
      expect(call.headers.get("prefer")).toBe("respond-early");
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.init?.credentials).toBe("omit");
      expect(call.init?.redirect).toBe("manual");
      expect(call.path).not.toContain(TOKEN);
    }
  });

  it("normalizes an assistant id and resolves its entry instead of using the server default", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder((call) => call.method === "GET"
      ? json({ id: "p 1", entryId: "support" }) : json(run()));
    await remoteGraph(client, { assistant: "p 1" }).invoke(null);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/presets/p%201", undefined],
      ["POST", "/studio/v1/runs", { input: null, entry: "support", preset: { id: "p 1" } }]
    ]);
  });

  it("joins an unsettled run through runs.wait and forwards the signal", async () => {
    const remoteGraph = await factory();
    const signal = new AbortController().signal;
    const { client, calls } = recorder((call) => json(run(call.path.endsWith("/join") ? "succeeded" : "queued")));
    expect(await remoteGraph(client).invoke("hello", { signal })).toEqual({ answer: "hi" });
    expect(calls.map((call) => call.path)).toEqual(["/studio/v1/runs", "/studio/v1/runs/r1/join"]);
    for (const call of calls) joinsCaller(call.init?.signal, signal);
  });

  it.each([
    [{ approvals: [{ id: "approval1", nodeId: "review", input: { plan: "a" }, runId: "r1" }] }, [{ id: "approval1", value: { plan: "a" } }]],
    [{ pause: { nodeId: "review", reason: "approval", input: { plan: "b" } } }, [{ id: null, value: { plan: "b" } }]],
    [{ pause: { nodeId: "review", reason: "approval" } }, [{ id: null, value: null }]],
    [{}, []]
  ])("returns the documented waiting interrupt shape, LangGraph's { value, id } and not the Omega record: %j", async (extra, interruptions) => {
    const remoteGraph = await factory();
    const { client } = recorder(() => json(run("waiting", extra)));
    expect(await remoteGraph(client).invoke("hello")).toEqual({ __interrupt__: interruptions, runId: "r1" });
  });

  it.each(["failed", "paused", "interrupted", "cancelled"])("rejects %s instead of returning partial output", async (status) => {
    const remoteGraph = await factory();
    const { client } = recorder(() => json(run(status)));
    const result = remoteGraph(client).invoke("hello");
    await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(result).rejects.toMatchObject({ code: "run_not_succeeded", details: { runId: "r1", status } });
  });

  it("names the limit when a run stopped at its recursion limit, with the recursion_limit code", async () => {
    const remoteGraph = await factory();
    const steps = [{ nodeId: "loop", kind: "agent", status: "failed", error: "GraphRecursionError: Recursion limit of 5 reached without hitting a stop condition." }];
    const { client } = recorder(() => json(run("failed", { steps, metadata: { recursionLimit: 5 } })));
    await expect(remoteGraph(client).invoke("hello")).rejects.toMatchObject({
      code: "recursion_limit", message: "The run reached its recursion limit (5).", details: { runId: "r1", status: "failed" }
    });
  });

  it("preserves HTTP refusal errors", async () => {
    const remoteGraph = await factory();
    const { client } = recorder(() => json({ error: { code: "thread_busy", message: "busy" } }, 409));
    await expect(remoteGraph(client).invoke("hello")).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  });

  it("merges defaults, withConfig and per-call overrides without mutating the original", async () => {
    const remoteGraph = await factory();
    const first = new AbortController().signal;
    const second = new AbortController().signal;
    const third = new AbortController().signal;
    const config: RemoteGraphConfig = {
      configurable: { thread_id: "original" }, metadata: { keep: true, source: "base" }, signal: first
    };
    const { client, calls } = recorder(() => json(run()));
    const graph = remoteGraph(client, { config });
    const derived = graph.withConfig({ metadata: { source: "derived", added: 1 }, signal: second });
    expect(derived).not.toBe(graph);
    await derived.invoke("inherited");
    await derived.invoke("override", {
      configurable: { thread_id: "other" }, metadata: { source: "call" }, signal: third
    });
    await graph.invoke("original");
    expect(calls.map(({ path, body }) => [path, body])).toEqual([
      ["/studio/v1/threads/original/runs", { input: "inherited", metadata: { keep: true, source: "derived", added: 1 } }],
      ["/studio/v1/threads/other/runs", { input: "override", metadata: { keep: true, source: "call", added: 1 } }],
      ["/studio/v1/threads/original/runs", { input: "original", metadata: { keep: true, source: "base" } }]
    ]);
    [second, third, first].forEach((caller, index) => { joinsCaller(calls[index]!.init?.signal, caller); });
    expect(config).toEqual({ configurable: { thread_id: "original" }, metadata: { keep: true, source: "base" }, signal: first });
  });

  it("maps current state and empty threads, reading tasks from the pending interrupts of a waiting run", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder((call) => json(call.path.includes("empty")
      ? { threadId: "empty", runId: null, state: null } : state));
    const graph = remoteGraph(client).withConfig({ configurable: { thread_id: "t 1" }, metadata: { requestOnly: true } });
    expect(await graph.getState()).toEqual({
      values: { answer: "hi" }, next: ["review"],
      config: { configurable: { thread_id: "t 1", checkpoint_id: "c2" } }, metadata: { run_id: "r1", status: "waiting" }, tasks: [], createdAt: null, parentConfig: null
    });
    expect(await graph.getState({ configurable: { thread_id: "empty" } })).toEqual({
      values: null, next: [], config: { configurable: { thread_id: "empty" } }, metadata: { run_id: null, status: null }, tasks: [], createdAt: null, parentConfig: null
    });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/threads/t%201/state", undefined], ["GET", "/studio/v1/interrupts?status=pending&runId=r1", undefined],
      ["GET", "/studio/v1/threads/empty/state", undefined]
    ]);
  });

  it.each([undefined, "", "   "])("refuses a missing or blank thread_id (%j) before reading state or history", async (threadId) => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json({}));
    const graph = remoteGraph(client);
    const config = threadId === undefined ? {} : { configurable: { thread_id: threadId } };
    await expect(graph.getState(config)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(graph.getStateHistory(config)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("returns one raw history page in server order and forwards pagination options", async () => {
    const remoteGraph = await factory();
    const items = [
      { threadId: "t 1", runId: "r1", checkpoint: { id: "c2", values: { count: 2 } } },
      { threadId: "t 1", runId: "r1", checkpoint: { id: "c1", values: { count: 1 } } }
    ];
    const { client, calls } = recorder(() => json({ order: "newest_first", items, before: "c1" }));
    const graph = remoteGraph(client, { config: { configurable: { thread_id: "t 1" } } });
    expect(await graph.getStateHistory(undefined, { limit: 2, before: "c 3" })).toEqual(items);
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/studio/v1/threads/t%201/history?limit=2&before=c+3"]
    ]);
    const empty = recorder(() => json({ order: "newest_first", items: [], before: null }));
    expect(await remoteGraph(empty.client).getStateHistory({ configurable: { thread_id: "t1" } })).toEqual([]);
    expect(empty.calls[0]!.path).toBe("/studio/v1/threads/t1/history?limit=10");
  });

  it.each([
    { streamMode: undefined }, { streamMode: "messages" as const }, { streamMode: ["values", "updates"] as const }
  ])("streams existing parts with mode %j", async ({ streamMode }) => {
    const remoteGraph = await factory();
    const signal = new AbortController().signal;
    const { client, calls } = recorder((call) => call.method === "POST"
      ? json(run("running"), 202) : new Response(frame + end, SSE));
    const graph = remoteGraph(client, { entry: "support", assistant: "p1" });
    const parts = await drain(graph.stream("hi", {
      configurable: { thread_id: "t 1" }, metadata: { source: "stream" }, signal
    }, streamMode === undefined ? {} : { streamMode }));
    expect(parts).toEqual([
      { event: "values", id: "1", data: { answer: "hi" } },
      { event: "studio.end", id: undefined, data: { status: "succeeded" } }
    ]);
    const mode = streamMode === undefined ? "values" : typeof streamMode === "string" ? streamMode : streamMode.join(",");
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/studio/v1/threads/t%201/runs", {
        input: "hi", entry: "support", preset: { id: "p1" }, metadata: { source: "stream" }
      }],
      ["GET", `/studio/v1/runs/r1/stream?streamMode=${mode}`, undefined]
    ]);
    expect(calls[0]!.headers.get("prefer")).toBe("respond-async");
    expect(calls[0]!.init?.signal).toBe(signal);
  });

  it("closing the iterator closes the underlying stream without cancelling the run", async () => {
    const remoteGraph = await factory();
    let cancelled = false;
    const { client, calls } = recorder((call) => call.method === "POST" ? json(run("running"), 202) : new Response(
      new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(frame)); },
        cancel() { cancelled = true; }
      }), SSE
    ));
    const iterator = remoteGraph(client).stream("hi")[Symbol.asyncIterator]();
    try {
      expect((await iterator.next()).value).toEqual({ event: "values", id: "1", data: { answer: "hi" } });
    } finally {
      await iterator.return?.();
    }
    expect(cancelled).toBe(true);
    expect(calls.map((call) => call.path)).toEqual(["/studio/v1/runs", "/studio/v1/runs/r1/stream?streamMode=values"]);
  });

  it("forwards the caller's stream signal to the underlying stream", async () => {
    const remoteGraph = await factory();
    let cancelled = false;
    const controller = new AbortController();
    const { client } = recorder((call) => call.method === "POST" ? json(run("running"), 202) : new Response(
      new ReadableStream<Uint8Array>({
        start(body) { body.enqueue(new TextEncoder().encode(frame)); },
        cancel() { cancelled = true; }
      }), SSE
    ));
    const iterator = remoteGraph(client).stream("hi", { signal: controller.signal })[Symbol.asyncIterator]();
    try {
      await iterator.next();
      controller.abort();
      expect((await iterator.next()).done).toBe(true);
    } finally {
      await iterator.return?.();
    }
    expect(cancelled).toBe(true);
  });

  it.each(["invoke", "stream"] as const)("aborts a pending assistant lookup before %s starts a run", async (mode) => {
    const remoteGraph = await factory();
    const { calls, client } = recorder((call) => new Promise<Response>((_, reject) => {
      const signal = call.init?.signal;
      if (!signal) return;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const controller = new AbortController();
    const graph = remoteGraph(client, { assistant: "p1" });
    const started = mode === "invoke" ? graph.invoke(null, { signal: controller.signal })
      : drain(graph.stream(null, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.map((call) => [call.method, call.path])).toEqual([["GET", "/studio/v1/presets/p1"]]);
    controller.abort(new Error("caller stopped"));
    await expect(started).rejects.toThrow("caller stopped");
    expect(calls).toHaveLength(1);
  });

  it("refuses unsupported checkpoint selection", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json({}));
    const graph = remoteGraph(client);
    const config = { configurable: { thread_id: "t1", checkpoint_id: "c1" } };
    await expect(graph.getState(config)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(graph.getStateHistory(config)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(graph.invoke("hi", config)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(drain(graph.stream("hi", config))).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  const written = (checkpointId: string | null = "c9") => ({
    run: run("paused", { id: "r2", threadId: "t 1" }), plan: { kind: "fork", runId: "r1", checkpointId: "c2" },
    state: { ...state.state, runId: "r2", status: "paused", checkpointId, values: { answer: "edited" } }
  });

  it("writes thread state with one POST on the client, sending only the fields given", async () => {
    const signal = new AbortController().signal;
    const { client, calls } = recorder(() => json(written(), 201));
    expect(await client.threads.updateState("t 1", { answer: "edited" }, {
      asNode: "draft", checkpointId: "c2", reason: "shorter", acknowledgeDrift: true, signal
    })).toEqual({ ...written(), checkpoint: { thread_id: "t 1", checkpoint_ns: "", checkpoint_id: "c9", checkpoint_map: {} } });
    await client.threads.updateState("t 1", { answer: "edited" });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/studio/v1/threads/t%201/state", {
        values: { answer: "edited" }, asNode: "draft", checkpointId: "c2", reason: "shorter", acknowledgeDrift: true
      }],
      ["POST", "/studio/v1/threads/t%201/state", { values: { answer: "edited" } }]
    ]);
    expect(calls[0]!.init?.signal).toBe(signal);
    expect(calls[0]!.headers.get("prefer")).toBeNull();
  });

  it("updates state through the thread state route and resolves to the new run's config", async () => {
    const remoteGraph = await factory();
    const signal = new AbortController().signal;
    const { client, calls } = recorder(() => json(written(), 201));
    const graph = remoteGraph(client).withConfig({ configurable: { thread_id: "t 1" }, metadata: { requestOnly: true } });
    expect(await graph.updateState({ configurable: { checkpoint_id: "c2" }, signal }, { answer: "edited", "a/b": [1], gone: null }, "draft"))
      .toEqual({ configurable: { thread_id: "t 1", checkpoint_id: "c9", run_id: "r2" } });
    expect(await graph.updateState({}, { answer: "edited" })).toEqual({ configurable: { thread_id: "t 1", checkpoint_id: "c9", run_id: "r2" } });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/studio/v1/threads/t%201/state", { values: { answer: "edited", "a/b": [1], gone: null }, asNode: "draft", checkpointId: "c2" }],
      ["POST", "/studio/v1/threads/t%201/state", { values: { answer: "edited" } }]
    ]);
    expect(calls[0]!.init?.signal).toBe(signal);
    expect(calls[1]!.init?.signal).toBeUndefined();
  });

  it("returns a null checkpoint_id when the new run's state has none, and accepts that config back", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(written(null), 201));
    const graph = remoteGraph(client);
    const next = await graph.updateState({ configurable: { thread_id: "t 1" } }, { answer: "edited" }, "draft");
    expect(next).toEqual({ configurable: { thread_id: "t 1", checkpoint_id: null, run_id: "r2" } });
    await graph.updateState(next, { answer: "again" });
    expect(calls[1]!.body).toEqual({ values: { answer: "again" } });
  });

  const many = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`k${index}`, index]));
  it.each([
    { config: {}, values: { answer: "edited" } },
    { config: { configurable: { thread_id: "" } }, values: { answer: "edited" } },
    { config: { configurable: { thread_id: "   " } }, values: { answer: "edited" } },
    { config: { configurable: { thread_id: "t 1" } }, values: null },
    { config: { configurable: { thread_id: "t 1" } }, values: {} },
    { config: { configurable: { thread_id: "t 1" } }, values: [] },
    { config: { configurable: { thread_id: "t 1" } }, values: "edited" },
    { config: { configurable: { thread_id: "t 1" } }, values: many }
  ])("refuses updateState before any request: %j", async ({ config, values }) => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(written(), 201));
    const result = remoteGraph(client).updateState(config, values as unknown as JsonObject, "draft");
    await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(result).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it.each([
    { status: 409, code: "thread_has_no_state" },
    { status: 422, code: "as_node_required" },
    { status: 409, code: "thread_busy" },
    { status: 422, code: "checkpoint_not_found" },
    { status: 500, code: "internal" }
  ])("preserves the server's $status $code without retrying", async ({ status, code }) => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json({ error: { code, message: "no" } }, status));
    const result = remoteGraph(client).updateState({ configurable: { thread_id: "t 1" } }, { answer: "edited" });
    await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(result).rejects.toMatchObject({ status, code });
    expect(calls).toHaveLength(1);
  });

  const document = {
    protocol: "studio-graph/1", entryId: "sup port", kind: "workflow", static: true, workflowId: "support",
    name: "support", fingerprint: "sha256:abc", entryNodeIds: ["draft"], outputNodeId: "review",
    xray: { requested: 0, available: 1 }, nodes: [{ id: "draft", subgraph: null }], edges: [], issues: [],
    future: { kept: true }
  };
  const isLookup = (call: Call) => call.path.startsWith("/studio/v1/presets/");

  it("reads the graph's own entry with one GET and returns the document unchanged", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(document));
    const graph = remoteGraph(client, { entry: "sup port", assistant: "p1" });
    expect(await graph.getGraph()).toEqual(document);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/entries/sup%20port/graph", undefined]
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    { xray: undefined, search: "" }, { xray: false, search: "" }, { xray: 0, search: "" },
    { xray: true, search: "?xray=1" }, { xray: 1, search: "?xray=1" }, { xray: 2, search: "?xray=2" }
  ])("sends xray $xray as '$search'", async ({ xray, search }) => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(document));
    await remoteGraph(client, { entry: "support" }).getGraph(undefined, xray === undefined ? {} : { xray });
    expect(calls.map((call) => call.path)).toEqual([`/studio/v1/entries/support/graph${search}`]);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, {}])("refuses xray %s before any request", async (xray) => {
    const remoteGraph = await factory();
    for (const options of [{ entry: "support" }, { assistant: "p1" }, {}] as RemoteGraphOptions[]) {
      const { client, calls } = recorder(() => json(document));
      const result = remoteGraph(client, options).getGraph(undefined, { xray: xray as unknown as number });
      await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
      await expect(result).rejects.toMatchObject({ code: "invalid_request" });
      expect(calls).toEqual([]);
    }
  });

  it("refuses a graph with neither an entry nor an assistant before any request", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json(document));
    const graph = remoteGraph(client, { config: { configurable: { thread_id: "t1" } } });
    for (const result of [graph.getGraph(), graph.getGraph(undefined, { xray: true })]) {
      await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
      await expect(result).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(calls).toEqual([]);
  });

  it("looks up an assistant's entry once per graph object", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder((call) => json(isLookup(call) ? { id: "p 1", entryId: "sup port" } : document));
    const graph = remoteGraph(client, { assistant: { id: "p 1", version: 2 } });
    expect(await graph.getGraph()).toEqual(document);
    expect(await graph.getGraph({ configurable: { thread_id: "t1" } }, { xray: true })).toEqual(document);
    await remoteGraph(client, { assistant: "p 1" }).getGraph();
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/presets/p%201", undefined],
      ["GET", "/studio/v1/entries/sup%20port/graph", undefined],
      ["GET", "/studio/v1/entries/sup%20port/graph?xray=1", undefined],
      ["GET", "/studio/v1/presets/p%201", undefined],
      ["GET", "/studio/v1/entries/sup%20port/graph", undefined]
    ]);
  });

  it("does not keep a failed assistant lookup", async () => {
    const remoteGraph = await factory();
    let lookups = 0;
    const { client, calls } = recorder((call) => !isLookup(call) ? json(document)
      : ++lookups === 1 ? json({ error: { code: "preset_not_found", message: "no" } }, 404) : json({ id: "p1", entryId: "support" }));
    const graph = remoteGraph(client, { assistant: "p1" });
    const failed = graph.getGraph();
    await expect(failed).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(failed).rejects.toMatchObject({ status: 404, code: "preset_not_found" });
    expect(calls).toHaveLength(1);
    expect(await graph.getGraph()).toEqual(document);
    expect(calls.map((call) => call.path)).toEqual([
      "/studio/v1/presets/p1", "/studio/v1/presets/p1", "/studio/v1/entries/support/graph"
    ]);
  });

  it.each([
    { answer: { id: "p1" } }, { answer: { id: "p1", entryId: 7 } }, { answer: { id: "p1", entryId: "" } },
    { answer: { id: "p1", entryId: null } }, { answer: [] }
  ])(
    "refuses an assistant answer without an entry id ($answer) and does not keep it", async ({ answer }) => {
      const remoteGraph = await factory();
      const { client, calls } = recorder(() => json(answer));
      const graph = remoteGraph(client, { assistant: "p1" });
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = graph.getGraph();
        await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
        await expect(result).rejects.toMatchObject({ code: "invalid_response" });
      }
      expect(calls.map((call) => call.path)).toEqual(["/studio/v1/presets/p1", "/studio/v1/presets/p1"]);
    }
  );

  it("reads only the assistant answer's own entryId", async () => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json({ id: "p1" }));
    Object.defineProperty(Object.prototype, "entryId", { value: "inherited", configurable: true, writable: true });
    try {
      await expect(remoteGraph(client, { assistant: "p1" }).getGraph()).rejects.toMatchObject({ code: "invalid_response" });
    } finally {
      Reflect.deleteProperty(Object.prototype, "entryId");
    }
    expect(calls.map((call) => call.path)).toEqual(["/studio/v1/presets/p1"]);
  });

  it.each([
    { status: 404, code: "entry_not_found" },
    { status: 500, code: "internal" }
  ])("preserves the graph route's $status $code without retrying", async ({ status, code }) => {
    const remoteGraph = await factory();
    const { client, calls } = recorder(() => json({ error: { code, message: "no" } }, status));
    const result = remoteGraph(client, { entry: "support" }).getGraph();
    await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(result).rejects.toMatchObject({ status, code });
    expect(calls).toHaveLength(1);
  });

  it("stops the lookup and the graph request with the options signal only", async () => {
    const remoteGraph = await factory();
    const signal = new AbortController().signal;
    const other = new AbortController().signal;
    const { client, calls } = recorder((call) => json(isLookup(call) ? { id: "p1", entryId: "support" } : document));
    await remoteGraph(client, { assistant: "p1", config: { signal: other } }).getGraph({ signal: other }, { signal });
    expect(calls).toHaveLength(2);
    for (const call of calls) joinsCaller(call.init?.signal, signal);
    const unsignalled = recorder((call) => json(isLookup(call) ? { id: "p1", entryId: "support" } : document));
    await remoteGraph(unsignalled.client, { assistant: "p1", config: { signal: other } }).getGraph({ signal: other });
    expect(unsignalled.calls).toHaveLength(2);
    expect(unsignalled.calls.every((call) => call.init?.signal === undefined)).toBe(true);
  });

  it("aborts a pending assistant lookup before reading the graph", async () => {
    const remoteGraph = await factory();
    const { calls, client } = recorder((call) => new Promise<Response>((_, reject) => {
      const signal = call.init?.signal;
      if (!signal) return;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const controller = new AbortController();
    const started = remoteGraph(client, { assistant: "p1" }).getGraph(undefined, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error("caller stopped"));
    await expect(started).rejects.toThrow("caller stopped");
    expect(calls.map((call) => [call.method, call.path])).toEqual([["GET", "/studio/v1/presets/p1"]]);
  });
});
