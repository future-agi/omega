// The run calls written the way @langchain/langgraph-sdk 1.17.0 writes them, against our client: positional
// (threadId, assistantId, payload) starts, (threadId, runId) reads, a synchronous async-iterable stream, state-values
// answers from wait and join with raiseError, the LangGraph frame view, status aliases and the keyword fields. No server
// runs: a fake fetch records each request and answers it.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly body: Record<string, unknown> | undefined;
  readonly headers: Headers;
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const frame = (event: string, data: unknown, id?: string) =>
  `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

interface Script {
  status?: string;
  threadId?: string | null;
  output?: unknown;
  stream?: string;
  extra?: Record<string, unknown>;
}

/** A fake agent server for one run `r1` on thread `t1`; `script` shapes the run it answers with. */
function server(script: Script = {}) {
  const calls: Call[] = [];
  const view = (status: string) => ({
    id: "r1", status, threadId: script.threadId === undefined ? "t1" : script.threadId, entryId: "agent",
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:01.000Z",
    output: script.output ?? (status === "succeeded" ? { answer: "done" } : null),
    preset: { id: "as_1", name: "Support", version: 1 }, ...script.extra
  });
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    // A start reads its assistant id as a preset first; that read answers with the preset and is not one of the run requests below.
    if (method === "GET" && url.pathname.startsWith("/studio/v1/presets/")) return json(200, { id: url.pathname.split("/").pop(), name: "Support", version: 1 });
    calls.push({ method, path: url.pathname, url, headers, body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined });
    if (method === "POST" && /\/runs$/.test(url.pathname)) {
      return headers.get("prefer") === "respond-async" ? json(202, view("running")) : json(200, view(script.status ?? "succeeded"));
    }
    if (method === "POST" && url.pathname.endsWith("/cancel")) return json(200, view("cancelled"));
    if (method === "DELETE") return json(200, { deleted: "r1" });
    if (url.pathname.endsWith("/join")) return json(200, view(script.status ?? "succeeded"));
    if (url.pathname.endsWith("/stream")) {
      return new Response(script.stream ?? (
        frame("studio.replayed", { kind: "studio.replayed", runId: "r1", threadId: "t1", lastEventId: null }) +
        frame("values", { mode: "values", runId: "r1", seq: 1, ns: [], data: { checkpointId: "c1", superstep: 0, values: { answer: "hi" } } }, "1") +
        frame("studio.end", { kind: "studio.end", runId: "r1", status: script.status ?? "succeeded" })
      ), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/studio/v1/runs" || url.pathname.endsWith("/runs")) {
      return json(200, { runs: [view("succeeded")], total: 1, nextOffset: null });
    }
    return json(200, view(script.status ?? "succeeded"));
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

// The calls below are typed through `any` only where a case passes a value the types refuse on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

describe("gap 1: positional create, wait and stream", () => {
  it("create(threadId, assistantId, payload) starts a background run on the thread with the assistant", async () => {
    const { client, calls } = server();
    const run = await client.runs.create("t1", "as_1", { input: { q: 1 }, metadata: { k: "v" }, multitaskStrategy: "enqueue" });
    expect(run).toMatchObject({ id: "r1", run_id: "r1", thread_id: "t1", assistant_id: "as_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/studio/v1/threads/t1/runs");
    expect(calls[0]!.headers.get("prefer")).toBe("respond-async");
    expect(calls[0]!.body).toEqual({ input: { q: 1 }, metadata: { k: "v" }, multitaskStrategy: "enqueue", preset: { id: "as_1" } });
  });

  it("a null thread id starts a stateless run, and the signal and command are carried", async () => {
    const { client, calls } = server();
    await client.runs.create(null, "as_1", { input: "hi" });
    expect(calls[0]!.path).toBe("/studio/v1/runs");
    const controller = new AbortController();
    await client.runs.create("t1", "as_1", { command: { resume: "yes" }, signal: controller.signal }).catch(() => undefined);
    expect(calls.some((call) => call.path === "/studio/v1/interrupts")).toBe(true);
  });

  it("wait(threadId, assistantId, payload) answers with the run's output values", async () => {
    const { client, calls } = server();
    const values = await client.runs.wait("t1", "as_1", { input: { q: 1 } });
    expect(values).toEqual({ answer: "done" });
    expect(calls[0]!.headers.get("prefer")).toBe("respond-early");
  });

  it("the Omega call shape still answers with the run", async () => {
    const { client } = server();
    expect(await client.runs.wait({ input: "x" }, { threadId: "t1" })).toMatchObject({ id: "r1", status: "succeeded" });
  });

  it("refuses a missing assistant id and a non-object payload before any request", async () => {
    const { client, calls } = server();
    expect((await refusal(client.runs.create("t1", "" as Loose, {}))).code).toBe("invalid_request");
    expect((await refusal(client.runs.create("t1", "as_1", "x" as Loose))).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("gaps 2 and 3: config, context and checkpoint on create", () => {
  it.each(["config", "context", "checkpoint", "checkpointId"])("%s is refused by name before any request (the server has no such field)", async (field) => {
    const { client, calls } = server();
    const error = await refusal(client.runs.create("t1", "as_1", { input: 1, [field]: field === "checkpointId" ? "c1" : { configurable: { a: 1 } } } as Loose));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(field);
    expect(calls).toHaveLength(0);
  });

  it("an undefined, null or empty value is not a request for the field", async () => {
    const { client, calls } = server();
    await client.runs.create("t1", "as_1", { input: 1, config: {}, context: undefined, checkpoint: null, checkpointId: undefined } as Loose);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).not.toHaveProperty("config");
    expect(calls[0]!.body).not.toHaveProperty("context");
  });
});

describe("gap 6: runs.stream in the LangGraph form returns an async iterable at once", () => {
  it("is not a promise, and starts the run when first read", async () => {
    const { client, calls } = server();
    const stream = client.runs.stream("t1", "as_1", { input: { q: 1 } });
    expect(typeof (stream as unknown as { then?: unknown }).then).toBe("undefined");
    expect(calls).toHaveLength(0);
    const events: string[] = [];
    for await (const part of stream) events.push(part.event);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /studio/v1/threads/t1/runs", "GET /studio/v1/runs/r1/stream"]);
    expect(events.length).toBeGreaterThan(0);
  });

  it("close() before the first read starts nothing", async () => {
    const { client, calls } = server();
    const stream = client.runs.stream("t1", "as_1", { input: 1 });
    stream.close();
    for await (const part of stream) void part;
    expect(calls).toHaveLength(0);
  });

  it("the Omega form still returns a promise of the stream", async () => {
    const { client } = server();
    const stream = await client.runs.stream({ input: 1 }, { threadId: "t1" });
    expect(stream.run.id).toBe("r1");
  });
});

describe("gap 7: the LangGraph frame view", () => {
  it("frameView langgraph yields metadata first, values as state, and end last", async () => {
    const { client } = server();
    const parts = [];
    for await (const part of client.runs.stream("t1", "as_1", { input: 1, streamMode: "values", frameView: "langgraph" })) parts.push(part);
    expect(parts.map((part) => part.event)).toEqual(["metadata", "values", "end"]);
    expect(parts[0]!.data).toEqual({ run_id: "r1", thread_id: "t1" });
    expect(parts[1]!.data).toEqual({ answer: "hi" });
  });

  it("the first metadata frame of a joined stream names the thread the call named", async () => {
    const { client } = server();
    const parts = [];
    for await (const part of client.runs.joinStream("t1", "r1", { frameView: "langgraph" })) parts.push(part);
    expect(parts[0]).toMatchObject({ event: "metadata", data: { run_id: "r1", thread_id: "t1" } });
    expect(Object.keys(parts[0]!.data as object).sort()).toEqual(["run_id", "thread_id"]);
  });

  it("a failed run yields an error event before end", async () => {
    const { client } = server({ status: "failed" });
    const events = [];
    for await (const part of client.runs.stream("t1", "as_1", { input: 1, frameView: "langgraph" })) events.push(part.event);
    expect(events).toEqual(["metadata", "values", "error", "end"]);
  });

  it("a studio.error frame becomes an error event, not a throw", async () => {
    const stream = frame("studio.error", { kind: "studio.error", runId: "r1", error: "boom" });
    const { client } = server({ stream });
    const parts = [];
    for await (const part of client.runs.joinStream("t1", "r1", { frameView: "langgraph" })) parts.push(part);
    expect(parts.map((part) => part.event)).toEqual(["metadata", "error", "end"]);
    expect(parts[1]!.data).toMatchObject({ message: expect.stringContaining("boom") });
  });

  it("without the option, the frames are the server's, studio.end included", async () => {
    const { client } = server();
    const events = [];
    for await (const part of client.runs.joinStream("r1")) events.push(part.event);
    expect(events.at(-1)).toBe("studio.end");
  });
});

describe("gap 8: stream mode default and alias", () => {
  it("the LangGraph form reads values by default", async () => {
    const { client, calls } = server();
    for await (const part of client.runs.stream("t1", "as_1", { input: 1 })) void part;
    expect(calls[1]!.url.searchParams.get("streamMode")).toBe("values");
    expect(calls[1]!.url.searchParams.get("subgraphs")).toBe("false");
  });

  it("messages-tuple is accepted, and an unknown mode is refused by name", async () => {
    const { client, calls } = server();
    for await (const part of client.runs.stream("t1", "as_1", { input: 1, streamMode: ["messages-tuple", "updates"] })) void part;
    expect(calls[1]!.url.searchParams.get("streamMode")).toBe("messages-tuple,updates");
    const stream = client.runs.stream("t1", "as_1", { input: 1, streamMode: "tools" as Loose });
    await expect((async () => { for await (const part of stream) void part; })()).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("tools") });
  });
});

describe("gap 9: wait and join answer with values and raiseError", () => {
  it("a failed run raises by default and answers {__error__} with raiseError false", async () => {
    const { client } = server({ status: "failed" });
    const error = await refusal(client.runs.wait("t1", "as_1", { input: 1 }));
    expect(error.code).toBe("run_failed");
    expect(await client.runs.wait("t1", "as_1", { input: 1, raiseError: false })).toMatchObject({ __error__: { error: "RunFailed" } });
  });

  it("a run that reached its recursion limit names the limit in the error, with the recursion_limit code", async () => {
    const steps = [{ nodeId: "loop", kind: "agent", status: "failed", superstep: 5, error: "GraphRecursionError: Recursion limit of 5 reached without hitting a stop condition." }];
    const { client } = server({ status: "failed", extra: { steps, metadata: { recursionLimit: 5 } } });
    const error = await refusal(client.runs.wait("t1", "as_1", { input: 1 }));
    expect(error.code).toBe("recursion_limit");
    expect(error.message).toBe("The run reached its recursion limit (5).");
    expect(await client.runs.wait("t1", "as_1", { input: 1, raiseError: false })).toEqual({
      __error__: { error: "GraphRecursionError", message: "The run reached its recursion limit (5)." }
    });
  });

  it("a native step-limit stop names the limit from the run's stop reason", async () => {
    const stopReason = { kind: "step_limit", message: "Stopped at the step limit of 7 steps", stepLimit: 7, loops: [] };
    const { client } = server({ status: "failed", extra: { stopReason } });
    const error = await refusal(client.runs.join("t1", "r1"));
    expect(error.code).toBe("recursion_limit");
    expect(error.message).toBe("The run reached its recursion limit (7).");
  });

  it("a cancelled run raises run_cancelled", async () => {
    const { client } = server({ status: "cancelled" });
    expect((await refusal(client.runs.wait("t1", "as_1", { input: 1 }))).code).toBe("run_cancelled");
  });

  it("join(threadId, runId) answers with values and joins the run", async () => {
    const { client, calls } = server();
    expect(await client.runs.join("t1", "r1")).toEqual({ answer: "done" });
    expect(calls.at(-1)!.path).toBe("/studio/v1/runs/r1/join");
  });

  it("join(threadId, runId, { raiseError: false }) on a failed run answers {__error__}", async () => {
    const { client } = server({ status: "failed" });
    expect(await client.runs.join("t1", "r1", { raiseError: false })).toMatchObject({ __error__: { error: "RunFailed" } });
    expect((await refusal(client.runs.join("t1", "r1"))).code).toBe("run_failed");
  });

  it("the Omega forms keep answering with the run and do not raise", async () => {
    const { client } = server({ status: "failed" });
    expect(await client.runs.wait({ input: 1 }, { threadId: "t1" })).toMatchObject({ status: "failed" });
    expect(await client.runs.join("r1")).toMatchObject({ status: "failed" });
  });
});

describe("gap 10: cancelMany selectors the server does not have", () => {
  it("a status alone and a thread with run ids are refused by name", async () => {
    const { client, calls } = server();
    const statusOnly = await refusal(client.runs.cancelMany({ status: "running" } as Loose));
    expect(statusOnly.code).toBe("invalid_request");
    expect(statusOnly.message).toContain("status without threadId");
    const both = await refusal(client.runs.cancelMany({ threadId: "t1", runIds: ["r1"] } as Loose));
    expect(both.message).toContain("threadId with runIds");
    expect(calls).toHaveLength(0);
  });
});

describe("gap 11: positional (threadId, runId) forms and keywords", () => {
  it("get(threadId, runId) reads the run and gives it the LangGraph names", async () => {
    const { client, calls } = server();
    expect(await client.runs.get("t1", "r1")).toMatchObject({ id: "r1", run_id: "r1", thread_id: "t1", assistant_id: "as_1", created_at: "2026-11-01T00:00:00.000Z" });
    expect(calls[0]!.path).toBe("/studio/v1/runs/r1");
  });

  it("a run of another thread is not found", async () => {
    const { client } = server({ threadId: "other" });
    expect((await refusal(client.runs.get("t1", "r1"))).code).toBe("run_not_found");
  });

  it("delete and cancel check the thread first, then act", async () => {
    const { client, calls } = server();
    expect(await client.runs.delete("t1", "r1")).toMatchObject({ deleted: "r1" });
    await client.runs.cancel("t1", "r1", true, "rollback");
    expect(calls.map((call) => `${call.method} ${call.path}${call.url.search}`)).toEqual([
      "GET /studio/v1/runs/r1", "DELETE /studio/v1/runs/r1", "GET /studio/v1/runs/r1",
      "POST /studio/v1/runs/r1/cancel?action=rollback"
    ]);
  });

  it("cancel keeps its Omega form: (runId, action, options)", async () => {
    const { client, calls } = server();
    await client.runs.cancel("r1", "rollback");
    expect(calls.map((call) => `${call.method} ${call.path}${call.url.search}`)).toEqual(["POST /studio/v1/runs/r1/cancel?action=rollback"]);
  });

  it("list(threadId, options) answers with an array and honours select, limit, offset and status", async () => {
    const { client, calls } = server();
    const runs = await client.runs.list("t1", { limit: 5, offset: 2, status: "success", select: ["status"] });
    expect(Array.isArray(runs)).toBe(true);
    expect(runs[0]).toEqual({ id: "r1", run_id: "r1", status: "succeeded" });
    expect(calls[0]!.path).toBe("/studio/v1/threads/t1/runs");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ status: "succeeded", limit: "5", offset: "2" });
  });

  it("headers and params ride on every request of the call, but cannot replace the token", async () => {
    const { client, calls } = server();
    await client.runs.get("t1", "r1", { headers: { "x-trace": "a" }, params: { debug: "1" } });
    expect(calls[0]!.headers.get("x-trace")).toBe("a");
    expect(calls[0]!.url.searchParams.get("debug")).toBe("1");
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect((await refusal(client.runs.get("t1", "r1", { headers: { Authorization: "Bearer x" } }))).code).toBe("invalid_request");
  });

  it("joinStream(threadId, runId, options) opens lazily and cancelOnDisconnect cancels a run left early", async () => {
    const { client, calls } = server();
    const stream = client.runs.joinStream("t1", "r1", { cancelOnDisconnect: true, streamMode: "values" });
    expect(calls).toHaveLength(0);
    for await (const part of stream) { void part; break; }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.some((call) => call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel")).toBe(true);
  });

  it("the Omega joinStream(runId, options) still opens at once", async () => {
    const { client } = server();
    const stream = client.runs.joinStream("r1", { streamMode: "values" });
    expect(typeof stream.close).toBe("function");
  });
});

describe("gap 12: status aliases", () => {
  it("success, error and pending filter as succeeded, failed and queued", async () => {
    const { client, calls } = server();
    await client.runs.list({ status: ["success", "error", "pending"] as Loose });
    expect(calls[0]!.url.searchParams.get("status")).toBe("succeeded,failed,queued");
  });

  it("an alias beside its native name is a duplicate, and timeout has no equivalent", async () => {
    const { client, calls } = server();
    expect((await refusal(client.runs.list({ status: ["success", "succeeded"] as Loose }))).code).toBe("invalid_request");
    const timeout = await refusal(client.runs.list({ status: "timeout" as Loose }));
    expect(timeout.message).toContain("timeout");
    expect(calls).toHaveLength(0);
  });
});

describe("gap 13: durability and the fields accepted, ignored or refused", () => {
  // The server accepts durability "async" directly (background checkpoints on LangGraph bridge entries, "sync" elsewhere).
  it("durability async is sent as async", async () => {
    const { client, calls } = server();
    await client.runs.create("t1", "as_1", { input: 1, durability: "async" });
    expect(calls[0]!.body).toMatchObject({ durability: "async" });
  });

  it("streamResumable, feedbackKeys and checkpointDuring are accepted and not sent", async () => {
    const { client, calls } = server();
    await client.runs.create("t1", "as_1", { input: 1, streamResumable: true, feedbackKeys: ["a"], checkpointDuring: true });
    expect(calls[0]!.body).toEqual({ input: 1, preset: { id: "as_1" } });
  });

  it("onCompletion is sent as the server takes it", async () => {
    const { client, calls } = server();
    await client.runs.create(null, "as_1", { input: 1, onCompletion: "keep" });
    expect(calls[0]!.body).toMatchObject({ onCompletion: "keep" });
    expect((await refusal(client.runs.create(null, "as_1", { input: 1, onCompletion: "x" } as Loose))).code).toBe("invalid_request");
  });

  it.each(["langsmithTracing", "strictResume", "version", "params"])("%s is refused by name", async (field) => {
    const { client, calls } = server();
    const error = await refusal(client.runs.create("t1", "as_1", { input: 1, [field]: field === "params" ? { a: "b" } : true } as Loose));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain(field);
    expect(calls).toHaveLength(0);
  });
});
