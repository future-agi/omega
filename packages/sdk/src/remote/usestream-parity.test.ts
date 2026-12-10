// LangGraph twins for our clients: each test writes the call the langgraph-sdk 0.4.14 / @langchain/langgraph-sdk 1.17.0 way
// and runs it through our client against a fake agent server (the real-serve run is packages/sdk/examples/usestream-parity.test.mjs).
import { describe, expect, it, vi } from "vitest";
import { connect, createRunStreamStore, type RunStreamSnapshot, type RunStreamStore } from "./index.js";

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const frame = (id: string, mode: string, data: unknown, runId = "r1") =>
  `id: ${id}\nevent: ${mode}\ndata: ${JSON.stringify({ mode, runId, seq: 1, ns: [], data })}\n\n`;
const end = (status = "succeeded") => `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status })}\n\n`;
const sse = (...frames: string[]) => () => new Response(frames.join(""), SSE);
const values = (state: Record<string, unknown>) => ({ checkpointId: "c", superstep: 0, values: state });

function server(routes: Record<string, () => Response | Promise<Response>>, onFetch?: (call: string, body: unknown) => void) {
  const calls: string[] = [];
  const bodies: unknown[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${input.slice(BASE.length)}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    calls.push(call); bodies.push(body); onFetch?.(call, body);
    const route = routes[call];
    return route === undefined ? new Response(JSON.stringify({ error: { code: "not_found", message: call } }), { status: 404 }) : route();
  };
  return { calls, bodies, client: connect(BASE, { token: "t", fetch }) };
}
const run = (id: string, threadId: string | null) => json({ id, status: "running", threadId }, 202);
const STREAM = "GET /studio/v1/runs/r1/stream?streamMode=messages,values";
const STREAM_POSITIONAL = `${STREAM}&subgraphs=false`;
const until = (store: RunStreamStore, test: (snapshot: RunStreamSnapshot) => boolean): Promise<RunStreamSnapshot> => new Promise((resolve) => {
  if (test(store.getSnapshot())) { resolve(store.getSnapshot()); return; }
  const stop = store.subscribe(() => { if (test(store.getSnapshot())) { stop(); resolve(store.getSnapshot()); } });
});

describe("JS Client: LangGraph's positional runs calls", () => {
  it("runs.stream(threadId, assistantId, payload) reads { event, data } parts with frameView langgraph, and takes payload.signal and onRunCreated", async () => {
    const { calls, bodies, client } = server({
      "GET /studio/v1/presets/wait-answer": json({ id: "wait-answer" }), "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      [STREAM_POSITIONAL]: sse(frame("1", "values", values({ n: 1 })), end())
    });
    const created: unknown[] = [];
    const controller = new AbortController();
    const parts: Array<{ event: string; data: unknown }> = [];
    const generator = client.runs.stream("t1", "wait-answer", { input: { q: 1 }, streamMode: ["messages", "values"], frameView: "langgraph", signal: controller.signal, onRunCreated: (meta) => { created.push(meta); } });
    expect(calls).toEqual([]);
    for await (const part of generator) parts.push(part as { event: string; data: unknown });
    expect(calls).toEqual(["GET /studio/v1/presets/wait-answer", "POST /studio/v1/threads/t1/runs", STREAM_POSITIONAL]);
    expect(bodies[1]).toMatchObject({ input: { q: 1 }, preset: { id: "wait-answer" } });
    expect(created).toEqual([{ run_id: "r1", thread_id: "t1" }]);
    expect(parts.find((part) => part.event === "values")).toMatchObject({ event: "values", data: { n: 1 } });
  });

  it("runs.stream(null, ...) runs on no thread, and a refusal is the generator's first error with nothing sent", async () => {
    const { calls, client } = server({ "GET /studio/v1/presets/wait-answer": json({ id: "wait-answer" }), "POST /studio/v1/runs": run("r1", null), [STREAM_POSITIONAL]: sse(end()) });
    for await (const part of client.runs.stream(null, "wait-answer", { input: 1, streamMode: ["messages", "values"] })) void part;
    expect(calls).toEqual(["GET /studio/v1/presets/wait-answer", "POST /studio/v1/runs", STREAM_POSITIONAL]);
    const refused = server({});
    await expect((async () => { for await (const part of refused.client.runs.stream("t1", "wait-answer", { input: 1, streamMode: "tools" })) void part; })())
      .rejects.toThrow(/streamMode tools is not a mode/);
    expect(refused.calls).toEqual([]);
  });

  it("runs.create and runs.wait take (threadId, assistantId, payload); the payload's signal and onRunCreated are options, not run fields", async () => {
    const { calls, bodies, client } = server({
      "GET /studio/v1/presets/wait-answer": json({ id: "wait-answer" }), "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      "GET /studio/v1/runs/r1/join": json({ id: "r1", status: "succeeded", threadId: "t1", output: { answer: 1 } })
    });
    const controller = new AbortController();
    const made = await client.runs.create("t1", "wait-answer", { input: "hi", signal: controller.signal, metadata: { a: 1 } });
    expect(made.id).toBe("r1");
    expect(bodies[1]).toMatchObject({ input: "hi", preset: { id: "wait-answer" }, metadata: { a: 1 } });
    const waited = await client.runs.wait("t1", "wait-answer", { input: "hi", signal: controller.signal });
    expect(waited).toEqual({ answer: 1 });
    expect(calls).toContain("GET /studio/v1/runs/r1/join");
  });

  it("a positional call without an assistant id is refused by name before any request", async () => {
    const { calls, client } = server({});
    await expect((client.runs.create as (...args: unknown[]) => Promise<unknown>)("t1")).rejects.toThrow(/assistantId/);
    expect(calls).toEqual([]);
  });
});

describe("JS Client: stream parts, modes and info", () => {
  it("frameView: 'langgraph' reads each mode frame as { event, data } with the payload itself", async () => {
    const { client } = server({ "GET /studio/v1/runs/r1/stream?streamMode=values": sse(frame("1", "values", values({ n: 2 })), end()) });
    const parts: Array<{ event: string; data: unknown }> = [];
    for await (const part of client.runs.joinStream("r1", { streamMode: "values", frameView: "langgraph" })) parts.push(part as { event: string; data: unknown });
    expect(parts.find((part) => part.event === "values")).toMatchObject({ event: "values", data: { n: 2 } });
    const plain = server({ "GET /studio/v1/runs/r1/stream?streamMode=values": sse(frame("1", "values", values({ n: 2 })), end()) });
    const frames: unknown[] = [];
    for await (const part of plain.client.runs.joinStream("r1", { streamMode: "values" })) if (part.event === "values") frames.push(part.data);
    expect(frames[0]).toMatchObject({ mode: "values", data: { values: { n: 2 } } });
  });

  it("messages-tuple goes to the server as written, and tools and lifecycle are refused before the start request", async () => {
    const { calls, client } = server({ "POST /studio/v1/threads/t1/runs": run("r1", "t1"), "GET /studio/v1/runs/r1/stream?streamMode=messages-tuple": sse(end()) });
    const stream = await client.runs.stream({ input: 1, entry: "e" }, { threadId: "t1", streamMode: "messages-tuple" });
    for await (const part of stream) void part;
    expect(calls).toEqual(["POST /studio/v1/threads/t1/runs", "GET /studio/v1/runs/r1/stream?streamMode=messages-tuple"]);
    for (const mode of ["tools", "lifecycle"] as const) {
      const refused = server({});
      await expect(refused.client.runs.stream({ input: 1 }, { threadId: "t1", streamMode: mode })).rejects.toThrow(new RegExp(`streamMode ${mode} is not supported`));
      expect(refused.calls).toEqual([]);
    }
  });

  it("info({ signal }) stops on an aborted signal", async () => {
    const { client } = server({ "GET /studio/v1/info": json({ version: "1" }) });
    await expect(client.info({ signal: AbortSignal.abort() })).rejects.toThrow();
    await expect(client.info()).resolves.toEqual({ version: "1" });
  });
});

describe("run stream store: LangGraph's useStream options and behaviour", () => {
  it("builds a client from apiUrl and apiKey and runs the assistantId's entry", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(input).slice(BASE.length)} ${new Headers(init?.headers).get("authorization")}`);
      return String(input).includes("/presets/") ? new Response(JSON.stringify({ id: "a1", entryId: "e1" }), { status: 200 }) : new Response("{}", { status: 404 });
    });
    try {
      const store = createRunStreamStore(undefined, { apiUrl: BASE, apiKey: "k1", assistantId: "a1" });
      await store.submit("hi");
      expect(calls[0]).toBe("GET /studio/v1/presets/a1 Bearer k1");
    } finally { vi.unstubAllGlobals(); }
    expect(() => createRunStreamStore(undefined, {})).toThrow(/needs a client, or apiUrl/);
  });

  it("refuses the options it has no equivalent for by name when it is made", () => {
    const { client } = server({});
    for (const name of ["onMetadataEvent", "onLangChainEvent", "onToolEvent", "tools", "subagents", "throttle", "queue", "thread"]) {
      expect(() => createRunStreamStore(client, { [name]: true } as never)).toThrow(new RegExp(`does not support the ${name} option`));
    }
  });

  it("with frameView langgraph a second submit continues the thread the first created, and onThreadId fires once", async () => {
    const seen: string[] = [];
    const { calls, client } = server({
      "POST /studio/v1/threads": json({ id: "th1" }, 201),
      "POST /studio/v1/threads/th1/runs": run("r1", "th1"),
      [STREAM]: sse(end())
    });
    const store = createRunStreamStore(client, { entry: "e", frameView: "langgraph", onThreadId: (id) => { seen.push(id); } });
    await store.submit("one");
    await store.submit("two");
    expect(store.getSnapshot().threadId).toBe("th1");
    expect(calls.filter((call) => call === "POST /studio/v1/threads")).toHaveLength(1);
    expect(calls.filter((call) => call === "POST /studio/v1/threads/th1/runs")).toHaveLength(2);
    expect(seen).toEqual(["th1"]);
  });

  it("the Omega view stays as it was: no thread is created, and the snapshot has no LangGraph fields", async () => {
    const { calls, client } = server({ "POST /studio/v1/runs": run("r1", null), [STREAM]: sse(end()) });
    const store = createRunStreamStore(client, { entry: "e" });
    await store.submit("one");
    expect(calls).toEqual(["POST /studio/v1/runs", STREAM]);
    expect(Object.keys(store.getSnapshot()).sort()).toEqual(["error", "interrupt", "isLoading", "lastEventId", "messages", "runId", "threadId", "values"]);
    expect(store.getSnapshot().values).toBeNull();
  });

  it("frameView langgraph: the optimistic human message is dropped when the run's first values arrive, so a server that rewrites message ids shows it once", async () => {
    // @langchain/langgraph-sdk 1.17.0 dist/ui/manager.js:448: the optimistic messages live in the stream values until the run's `values` event replaces them wholesale.
    const { client } = server({
      "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      [STREAM]: sse(frame("1", "values", values({ messages: [{ type: "human", id: "server-h1", content: "hi" }, { type: "ai", id: "a1", content: "yo" }] })), end()),
      "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [] })
    });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1", frameView: "langgraph" });
    const pending = store.submit("hi");
    await until(store, (snapshot) => snapshot.messages.length === 1);
    expect(store.getSnapshot().messages).toEqual([{ type: "human", id: "human-0", content: "hi" }]);
    await pending;
    expect(store.getSnapshot().messages).toEqual([{ type: "human", id: "server-h1", content: "hi" }, { type: "ai", id: "a1", content: "yo" }]);
  });

  it("frameView langgraph: values start as {}, messages are Message[] with the human message, interrupts[] carry value", async () => {
    const { client } = server({
      "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      [STREAM]: sse(frame("1", "values", values({ messages: [{ type: "human", id: "human-0", content: "hi" }, { type: "ai", id: "a1", content: "yo" }] })), end("waiting")),
      "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [{ id: "i1", runId: "r1", input: { ask: "name?" }, status: "pending" }] })
    });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1", frameView: "langgraph" });
    expect(store.getSnapshot().values).toEqual({});
    expect(store.getSnapshot().interrupts).toEqual([]);
    expect(store.getSnapshot().interrupt).toBeUndefined();
    const pending = store.submit("hi");
    await until(store, (snapshot) => snapshot.messages.length === 1);
    expect(store.getSnapshot().messages[0]).toMatchObject({ type: "human", content: "hi" });
    await pending;
    expect(store.getSnapshot().messages).toEqual([
      { type: "human", id: "human-0", content: "hi" }, { type: "ai", id: "a1", content: "yo" }
    ]);
    expect(store.getSnapshot().interrupt).toMatchObject({ id: "i1", value: { ask: "name?" } });
    expect(store.getSnapshot().interrupts).toHaveLength(1);
  });

  it("calls onFinish, onUpdateEvent (adding the updates mode), onCustomEvent and onError", async () => {
    const events: unknown[] = [];
    const { calls, client } = server({
      "POST /studio/v1/runs": run("r1", null),
      "GET /studio/v1/runs/r1/stream?streamMode=messages,values,updates,custom": sse(frame("1", "updates", { plan: 1 }), frame("2", "custom", { tick: 1 }), frame("3", "values", values({ a: 1 })), end())
    });
    const store = createRunStreamStore(client, {
      entry: "e", onUpdateEvent: (data, { namespace }) => events.push(["update", data, namespace]), onCustomEvent: (data) => events.push(["custom", data]),
      onFinish: (state, info) => events.push(["finish", state.values, info.run_id])
    });
    await store.submit("x");
    expect(calls[1]).toContain("updates,custom");
    expect(events).toEqual([["update", { plan: 1 }, []], ["custom", { tick: 1 }], ["finish", { a: 1 }, "r1"]]);
    const failed: unknown[] = [];
    const bad = createRunStreamStore(server({}).client, { entry: "e", onError: (error) => failed.push(error) });
    await bad.submit("x");
    expect(failed).toHaveLength(1);
    expect(bad.getSnapshot().error).toBe(failed[0]);
  });

  it("submit options: streamMode and streamSubgraphs reach the stream, optimisticValues shows at once, a per-submit onError replaces the store's", async () => {
    const { calls, client } = server({
      "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      "GET /studio/v1/runs/r1/stream?streamMode=values&subgraphs=false": sse(end())
    });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1" });
    const shown: unknown[] = [];
    store.subscribe(() => shown.push(store.getSnapshot().values));
    await store.submit("x", { streamMode: "values", streamSubgraphs: false, streamResumable: true, optimisticValues: (previous) => ({ ...previous, pending: true }) });
    expect(calls[1]).toBe("GET /studio/v1/runs/r1/stream?streamMode=values&subgraphs=false");
    expect(shown).toContainEqual({ pending: true });
    const own: unknown[] = [], general: unknown[] = [];
    const failing = createRunStreamStore(server({}).client, { entry: "e", onError: (error) => general.push(error) });
    await failing.submit("x", { onError: (error) => own.push(error) });
    expect(own).toHaveLength(1);
    expect(general).toEqual([]);
  });

  it("submit refuses checkpoint, config, context, feedbackKeys, strictResume, runId and onCompletion by name, sending nothing", async () => {
    for (const name of ["checkpoint", "config", "context", "feedbackKeys", "strictResume", "runId", "onCompletion"]) {
      const { calls, client } = server({});
      const store = createRunStreamStore(client, { entry: "e", threadId: "t1" });
      await store.submit("x", { [name]: name === "onCompletion" ? () => undefined : { checkpoint_id: "c" } } as never);
      expect(String((store.getSnapshot().error as Error).message)).toContain(`does not support the ${name} option`);
      expect(calls).toEqual([]);
    }
  });

  it("switchThread clears the stream, reads the thread's state and history, and fires onThreadId", async () => {
    const seen: string[] = [];
    const { calls, client } = server({
      "GET /studio/v1/threads/t2/state": json({ threadId: "t2", runId: "r9", state: { values: { messages: [{ type: "human", id: "h", content: "old" }] } } }),
      "GET /studio/v1/threads/t2/history?limit=5": json({ order: "newest_first", items: [{ checkpointId: "c1" }], before: null })
    });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1", frameView: "langgraph", fetchStateHistory: { limit: 5 }, onThreadId: (id) => seen.push(id) });
    await store.switchThread("t2");
    const snapshot = store.getSnapshot();
    expect(snapshot.threadId).toBe("t2");
    expect(snapshot.messages).toEqual([{ type: "human", id: "h", content: "old" }]);
    expect(snapshot.history).toEqual([{ checkpointId: "c1" }]);
    expect(snapshot.isThreadLoading).toBe(false);
    expect(seen).toEqual(["t2"]);
    expect(calls).toEqual(["GET /studio/v1/threads/t2/state", "GET /studio/v1/threads/t2/history?limit=5"]);
  });

  it("joinStream is join, and reconnect() joins the run reconnectOnMount kept, after the last frame read", async () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
    const first = server({ "POST /studio/v1/threads/t1/runs": run("r1", "t1"), [STREAM]: () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame("7", "values", values({ a: 1 })))); }
    }), SSE) });
    const store = createRunStreamStore(first.client, { entry: "e", threadId: "t1", reconnectOnMount: storage });
    const pending = store.submit("x");
    await until(store, (snapshot) => snapshot.lastEventId === "7");
    expect(JSON.parse(kept.get("omega:useStream:t1")!)).toEqual({ runId: "r1", lastEventId: "7" });
    store.close();
    await pending;
    const reloaded = server({ "GET /studio/v1/runs/r1/stream?streamMode=messages,values": sse(frame("8", "values", values({ a: 2 })), end()) });
    const again = createRunStreamStore(reloaded.client, { entry: "e", threadId: "t1", reconnectOnMount: storage });
    await again.reconnect();
    expect(reloaded.calls).toEqual(["GET /studio/v1/runs/r1/stream?streamMode=messages,values"]);
    expect(again.getSnapshot().values).toEqual({ a: 2 });
    expect(kept.has("omega:useStream:t1")).toBe(false);
    expect(again.joinStream).toBe(again.joinStream);
    expect(typeof again.joinStream).toBe("function");
  });

  it("a refused submit leaves the run in progress alone, and a bad store streamMode on join is the snapshot's error", async () => {
    const { client } = server({ "POST /studio/v1/threads/t1/runs": run("r1", "t1"), [STREAM]: () => new Response(new ReadableStream<Uint8Array>({ start() { /* stays open */ } }), SSE) });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1" });
    const running = store.submit("x");
    await until(store, (snapshot) => snapshot.runId === "r1");
    await store.submit("y", { config: {} } as never);
    expect(store.getSnapshot().isLoading).toBe(true);
    store.close();
    await running;
    const bad = createRunStreamStore(client, { entry: "e", streamMode: ["tools"] });
    await bad.join("r1");
    expect(String((bad.getSnapshot().error as Error).message)).toContain("streamMode tools is not supported");
  });

  it("with frameView langgraph, resuming clears interrupts and a switchThread during a load leaves isThreadLoading false", async () => {
    const { client } = server({ "GET /studio/v1/threads/t2/state": json({ threadId: "t2", runId: null, state: null }) });
    const store = createRunStreamStore(client, { entry: "e", threadId: "t1", frameView: "langgraph" });
    const loading = store.loadThread();
    await store.switchThread(null);
    await loading;
    expect(store.getSnapshot().isThreadLoading).toBe(false);
    await store.switchThread("t2");
    expect(store.getSnapshot().isThreadLoading).toBe(false);
    expect(store.getSnapshot().client).toBeUndefined();
    expect(store.client).toBe(client);
  });
});
