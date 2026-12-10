// Deterministic wire contract; no child, framework or network. Missing methods fail assertions on BASE.
import { describe, expect, it } from "vitest";
import { BridgeClient, type BridgeFetch } from "./client.js";
import * as protocol from "./protocol.js";
import type { BridgeFrame } from "./protocol.js";

// Local contract types let BASE collect every test and fail a named assertion, not an import.
type Checkpoint = { checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: ""; next: string[]; values: unknown };
type HistoryResult = { status: "ok"; checkpoints: Checkpoint[] } | { status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
type History = (entryId: string, threadId: string, limit: number, timeoutMs?: number) => Promise<HistoryResult>;
type ReplayRequest = { entryId: string; runId: string; checkpointId: string; traceparent: string; contentLane: boolean };
type Replay = (threadId: string, request: ReplayRequest, signal: AbortSignal | undefined) => AsyncGenerator<BridgeFrame, { status: "unsupported" | "busy" } | void>;
const connection = { port: 12345, token: "fixture-token" };
const replayRequest: ReplayRequest = { entryId: "echo", runId: "run /雪", checkpointId: "older", traceparent: "", contentLane: true };
const checkpoints: Checkpoint[] = [
  { checkpoint_id: "newer", parent_checkpoint_id: "older", checkpoint_ns: "", next: [], values: { count: 2 } },
  { checkpoint_id: "older", parent_checkpoint_id: null, checkpoint_ns: "", next: ["finish"], values: { count: 1 } }
];
const historyBody = () => ({ entryId: "echo", threadId: "thread", checkpoints });
function history(client: BridgeClient, id: string): History {
  const operation = (client as unknown as { history?: History }).history;
  expect(operation, `${id}: the client must expose checkpoint history`).toBeTypeOf("function");
  return operation!.bind(client);
}
function replay(client: BridgeClient, id: string): Replay {
  const operation = (client as unknown as { replay?: Replay }).replay;
  expect(operation, `${id}: the client must expose checkpoint replay`).toBeTypeOf("function");
  return operation!.bind(client);
}
const sse = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
async function collect(stream: ReturnType<Replay>): Promise<BridgeFrame[]> {
  const frames: BridgeFrame[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

type CopyResult = { status: string; threadId?: string };
function copy(client: BridgeClient) {
  const operation = (client as BridgeClient & { copy?: (entry: string, source: string, target: string) => Promise<CopyResult> }).copy;
  expect(operation, "R17C-CLIENT-WIRE-ACK: the client must expose native copy").toBeTypeOf("function");
  return operation!.bind(client);
}

describe("bridge native checkpoint wire (deterministic transport, not SDK proof)", () => {
  it("R23D-CLIENT-HISTORY encodes the route, sends the exact body and keeps newest-first order", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const threadId = "thread /?#雪";
    const client = new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      return Response.json({ ...historyBody(), threadId });
    });
    const operation = history(client, "R23D-CLIENT-HISTORY");
    expect(await operation("echo", threadId, 2, 5_000)).toEqual({ status: "ok", checkpoints });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/thread%20%2F%3F%23%E9%9B%AA/history");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json" } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "echo", limit: 2 });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    const empty = history(new BridgeClient(connection, async () => Response.json({ ...historyBody(), checkpoints: [] })), "R23D-CLIENT-HISTORY");
    expect(await empty("echo", "thread", 1)).toEqual({ status: "ok", checkpoints: [] });
    expect(await operation("echo", threadId, 100)).toEqual({ status: "ok", checkpoints });
  });

  it("R23D-CLIENT-HISTORY-STRICT rejects extra, missing, inherited and malformed fields without exposing response text", async () => {
    let answer: unknown = historyBody();
    // Deliberately bypass JSON serialization to exercise inherited and non-JSON values too.
    const operation = history(new BridgeClient(connection, async () => Object.assign(new Response(), { json: async () => answer })), "R23D-CLIENT-HISTORY-STRICT");
    const parser = (protocol as unknown as { parseHistory?: (value: unknown, entry: string, thread: string, limit: number) => HistoryResult }).parseHistory;
    expect(parser, "R23D-CLIENT-HISTORY-STRICT: expose the strict history parser").toBeTypeOf("function");
    const checkpoint = checkpoints[0]!;
    const item = (patch: Record<string, unknown>) => ({ ...historyBody(), checkpoints: [{ ...checkpoint, ...patch }] });
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    const malformed: unknown[] = [
      null, [], "private diagnostic", { ...historyBody(), extra: "private diagnostic" },
      { ...historyBody(), entryId: "other" }, { ...historyBody(), threadId: "other" },
      { ...historyBody(), checkpoints: {} }, { ...historyBody(), checkpoints: [...checkpoints, checkpoint] },
      Object.create(historyBody()), { ...historyBody(), checkpoints: [Object.create(checkpoint)] },
      item({ extra: "private diagnostic" }), item({ checkpoint_id: "" }), item({ checkpoint_id: 2 }),
      item({ parent_checkpoint_id: 2 }), item({ checkpoint_ns: "child" }), item({ checkpoint_ns: null }),
      item({ next: "finish" }), item({ next: [1] }), item({ next: Array(1) }),
      ...[undefined, NaN, Infinity, () => null, new Date(0), { x: undefined }, [undefined], Array(1), cycle, Object.create({ x: 1 })].map(values => item({ values }))
    ];
    for (const key of Object.keys(historyBody())) {
      const missing: Record<string, unknown> = { ...historyBody() }; delete missing[key];
      malformed.push(missing, Object.assign(Object.create({ [key]: historyBody()[key as keyof ReturnType<typeof historyBody>] }), missing));
    }
    for (const key of Object.keys(checkpoint)) {
      const missing: Record<string, unknown> = { ...checkpoint }; delete missing[key];
      malformed.push({ ...historyBody(), checkpoints: [missing] }, { ...historyBody(), checkpoints: [Object.assign(Object.create({ [key]: checkpoint[key as keyof Checkpoint] }), missing)] });
    }
    for (const value of malformed) {
      answer = value;
      expect(await operation("echo", "thread", 2)).toEqual({ status: "invalid" });
      expect(parser!(value, "echo", "thread", 2)).toEqual({ status: "invalid" });
    }
    for (const values of [null, true, 3, "text", [], { nested: [false, null, { text: "雪" }] }]) {
      answer = item({ values });
      expect(await operation("echo", "thread", 2)).toEqual({ status: "ok", checkpoints: [{ ...checkpoint, values }] });
    }
    const brokenJson = history(new BridgeClient(connection, async () => new Response("private diagnostic")), "R23D-CLIENT-HISTORY-STRICT");
    expect(await brokenJson("echo", "thread", 2)).toEqual({ status: "invalid" });
  });

  it("R23D-CLIENT-HISTORY-OUTCOMES maps child refusals and transport failures to fixed outcomes", async () => {
    let answer = async () => Response.json({});
    const operation = history(new BridgeClient(connection, async () => answer()), "R23D-CLIENT-HISTORY-OUTCOMES");
    for (const [code, error, status] of [
      [400, "checkpoint_history_invalid_request", "invalid"], [409, "checkpoint_history_unsupported", "unsupported"],
      [409, "thread_busy", "busy"], [413, "checkpoint_history_too_large", "too-large"],
      [500, "checkpoint_history_failed", "failed"], [409, "private diagnostic", "failed"], [404, "private diagnostic", "failed"]] as const) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: code });
      expect(await operation("echo", "thread", 2)).toEqual({ status });
    }
    answer = async () => Object.assign(new Response("", { status: 409 }), { json: async () => Object.create({ error: "thread_busy" }) });
    expect(await operation("echo", "thread", 2)).toEqual({ status: "failed" });
    answer = async () => new Response("private diagnostic", { status: 500 });
    expect(await operation("echo", "thread", 2)).toEqual({ status: "failed" });
    for (const error of [new Error("private diagnostic"), new DOMException("private diagnostic", "TimeoutError")]) {
      answer = async () => { throw error; };
      expect(await operation("echo", "thread", 2)).toEqual({ status: "failed" });
    }
  });

  it("R23D-LIMIT-LOCAL rejects non-integer and out-of-range limits before sending", async () => {
    let sent = 0;
    const operation = history(new BridgeClient(connection, async () => { sent++; return Response.json(historyBody()); }), "R23D-LIMIT-LOCAL");
    for (const limit of [true, false, 0, -1, 101, 1.5, NaN, Infinity, "2", null, undefined]) {
      expect(await operation("echo", "thread", limit as number)).toEqual({ status: "invalid" });
    }
    expect(sent).toBe(0);
  });

  it("R23D-CLIENT-REPLAY-SSE streams parsed frames in order and sends only the five request fields", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const text = ": keep-alive\n\n" + sse("future-kind", { ignored: true }) + sse("message", { text: "雪" })
      + sse("update", { node: "finish", data: { count: 2 } }) + sse("final", { output: "done" });
    const operation = replay(new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      const bytes = new TextEncoder().encode(text);
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        for (let at = 0; at < bytes.length; at += 2) controller.enqueue(bytes.slice(at, at + 2));
        controller.close();
      } }));
    }), "R23D-CLIENT-REPLAY-SSE");
    const controller = new AbortController();
    expect(await collect(operation("thread /?#雪", { ...replayRequest, threadId: "not-in-body", input: "not-in-body", resume: "not-in-body" } as ReplayRequest, controller.signal))).toEqual([
      { kind: "message", text: "雪" }, { kind: "update", node: "finish", data: { count: 2 } }, { kind: "final", output: "done" }
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/thread%20%2F%3F%23%E9%9B%AA/replay");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fixture-token", accept: "text/event-stream", "content-type": "application/json" } });
    expect(calls[0]!.init.signal).toBe(controller.signal);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(replayRequest);
    const invalid = replay(new BridgeClient(connection, async () => new Response(sse("message", {}))), "R23D-CLIENT-REPLAY-SSE");
    await expect(collect(invalid("thread", replayRequest, undefined))).rejects.toThrow("a message frame has no text");
  });

  it("R23D-CLIENT-REPLAY-OUTCOMES returns unsupported or busy before streaming, sanitizing other refusals", async () => {
    let answer = async () => Response.json({});
    let sent = 0;
    const operation = replay(new BridgeClient(connection, async () => { sent++; return answer(); }), "R23D-CLIENT-REPLAY-OUTCOMES");
    for (const [error, status] of [["checkpoint_replay_unsupported", "unsupported"], ["thread_busy", "busy"]]) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: 409 });
      const stream = operation("thread", replayRequest, undefined);
      expect(await stream.next()).toEqual({ done: true, value: { status } });
      expect(await stream.next()).toEqual({ done: true, value: undefined });
    }
    expect(sent).toBe(2);
    for (const status of [400, 409, 500]) {
      answer = async () => new Response("private diagnostic", { status });
      await expect(collect(operation("thread", replayRequest, undefined))).rejects.toThrow(`checkpoint replay was refused with ${status}`);
    }
    answer = async () => Object.assign(new Response("", { status: 409 }), { json: async () => Object.create({ error: "thread_busy" }) });
    await expect(collect(operation("thread", replayRequest, undefined))).rejects.toThrow("checkpoint replay was refused with 409");
  });

  it("R23D-CLIENT-REPLAY-TERMINAL-ERROR yields the child error once without retry or fallback", async () => {
    let sent = 0;
    const operation = replay(new BridgeClient(connection, async () => {
      sent++;
      return new Response(sse("error", { message: "Unknown or foreign checkpoint\nsecond line", code: "checkpoint_not_found" }) + sse("final", { output: "must not appear" }));
    }), "R23D-CLIENT-REPLAY-TERMINAL-ERROR");
    expect(await collect(operation("thread", { ...replayRequest, checkpointId: "foreign" }, undefined))).toEqual([
      { kind: "error", message: "Unknown or foreign checkpoint", code: "checkpoint_not_found" }
    ]);
    expect(sent).toBe(1);
  });

  it("R23D-CLIENT-ABORT forwards abort, closes replay consumption and retains explicit best-effort cancel", async () => {
    const controller = new AbortController();
    let closed = false;
    const calls: string[] = [];
    const client = new BridgeClient(connection, async (url, init) => {
      calls.push(url);
      if (url.endsWith("/cancel")) return Response.json({});
      expect(init.signal).toBe(controller.signal);
      return new Response(new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(sse("message", { text: "started" })));
          init.signal!.addEventListener("abort", () => { closed = true; stream.error(new DOMException("aborted", "AbortError")); }, { once: true });
        },
        cancel() { closed = true; }
      }));
    });
    const operation = replay(client, "R23D-CLIENT-ABORT");
    const stream = operation("thread", replayRequest, controller.signal);
    expect(await stream.next()).toEqual({ done: false, value: { kind: "message", text: "started" } });
    const pending = stream.next();
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await rejected;
    expect(closed).toBe(true);
    await client.cancel(replayRequest.runId);
    expect(calls).toEqual([
      "http://127.0.0.1:12345/omega-bridge/v1/threads/thread/replay",
      "http://127.0.0.1:12345/omega-bridge/v1/runs/run%20%2F%E9%9B%AA/cancel"
    ]);
    let returned = false;
    const early = replay(new BridgeClient(connection, async () => new Response(new ReadableStream<Uint8Array>({
      start(body) { body.enqueue(new TextEncoder().encode(sse("message", { text: "started" }))); },
      cancel() { returned = true; }
    }))), "R23D-CLIENT-ABORT")("thread", replayRequest, undefined);
    await early.next();
    await early.return();
    expect(returned).toBe(true);
  });
});

describe("bridge entry-scoped forget wire", () => {
  it("R29-FORGET-ENTRY sends the selected entry with an encoded thread route", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      return Response.json({ status: "forgotten" });
    });
    // Structural type keeps BASE collectable: its one-argument method ignores the entry.
    const forget = client.forget.bind(client) as (threadId: string, entryId?: string) => Promise<boolean>;
    expect(await forget("thread /?#雪", "left")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/thread%20%2F%3F%23%E9%9B%AA");
    expect(calls[0]!.init).toMatchObject({ method: "DELETE", redirect: "error", headers: {
      authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json"
    } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "left" });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("R29-FORGET-LEGACY keeps bodyless single-entry callers and refusal outcomes", async () => {
    for (const status of [200, 404, 405, 400, 409, 500, 503]) {
      const client = new BridgeClient(connection, async (_url, init) => {
        expect(init.body).toBeUndefined();
        return new Response("{}", { status });
      });
      expect(await client.forget("thread")).toBe([200, 404, 405].includes(status));
    }
  });
});

describe("bridge native deletion wire", () => {
  it("R30-DELETE-SCOPE carries the owning entry ID without changing the thread route", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new BridgeClient(connection, async (url, init) => { calls.push({ url, init }); return Response.json({ status: "forgotten" }); });
    const scoped = client.forgetOutcome.bind(client) as (thread: string, entry: string) => Promise<boolean | "ambiguous">;
    expect(await scoped("thread /?#雪", "echo")).toBe(true);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/thread%20%2F%3F%23%E9%9B%AA");
    expect(calls[0]!.init).toMatchObject({ method: "DELETE", redirect: "error", headers: { authorization: "Bearer fixture-token", "content-type": "application/json" } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "echo" });
  });

  it("R30-DELETE-ACK only accepts a completed 200 forgotten contract", async () => {
    let answer: () => Promise<Response> = async () => Response.json({ status: "forgotten" });
    const client = new BridgeClient(connection, async () => answer());
    expect(await client.forgetOutcome("thread")).toBe(true);
    for (const [status, body] of [[200, {}], [200, { status: "pending" }], [200, null], [200, []], [202, { status: "forgotten" }], [201, { status: "forgotten" }], [404, {}], [405, {}], [500, {}]] as const) {
      answer = async () => Response.json(body, { status });
      expect(await client.forgetOutcome("thread"), `status ${status}, body ${JSON.stringify(body)}`).toBe("ambiguous");
    }
    answer = async () => new Response(null, { status: 204 });
    expect(await client.forgetOutcome("thread")).toBe("ambiguous");
    answer = async () => new Response("malformed", { status: 200 });
    expect(await client.forgetOutcome("thread")).toBe("ambiguous");
    answer = async () => Object.assign(new Response(), { json: async () => Object.create({ status: "forgotten" }) });
    expect(await client.forgetOutcome("thread")).toBe("ambiguous");
    answer = async () => Response.json({ error: "thread_busy" }, { status: 409 });
    expect(await client.forgetOutcome("thread")).toBe(false);
    answer = async () => { throw new Error("lost acknowledgement"); };
    expect(await client.forgetOutcome("thread")).toBe("ambiguous");
  });
});

describe("bridge native copy wire", () => {
  it("R17C-CLIENT-WIRE-ACK encodes the source, sends exact IDs, validates acknowledgements and keeps outcomes value-free", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let answer: () => Promise<Response> = async () => Response.json({ status: "copied", threadId: "target" });
    const send: BridgeFetch = async (url, init) => { calls.push({ url, init }); return answer(); };
    const operation = copy(new BridgeClient({ port: 12345, token: "fixture-token" }, send));
    expect(await operation("echo", "source /?#雪", "target")).toEqual({ status: "copied", threadId: "target" });
    const { url, init } = calls[0]!;
    expect(url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/source%20%2F%3F%23%E9%9B%AA/copy");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json" } });
    expect(JSON.parse(String(init.body))).toEqual({ entryId: "echo", targetThreadId: "target" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    for (const invalid of [{ status: "copied", threadId: "other" }, { threadId: "target" }, null, [], "private diagnostic"]) {
      answer = async () => Response.json(invalid);
      expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
    }
    for (const [error, status] of [["thread_busy", "busy"], ["thread_copy_unsupported", "unsupported"], ["thread_copy_target_exists", "target_exists"]]) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: 409 });
      expect(await operation("echo", "source", "target")).toEqual({ status });
    }
    answer = async () => Response.json({ error: "private diagnostic" }, { status: 500 });
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
    answer = async () => new Response("invalid json", { status: 200 });
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
    answer = async () => { throw new Error("lost acknowledgement: private diagnostic"); };
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
    answer = async () => { throw new DOMException("timeout", "TimeoutError"); };
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
  });
});

describe("bridge native fork wire", () => {
  it("F2-CLIENT sends checkpointId only when given and types the three 409 refusals without body text", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let answer: () => Promise<Response> = async () => Response.json({ status: "copied", threadId: "target" });
    const send: BridgeFetch = async (url, init) => { calls.push({ url, init }); return answer(); };
    const client = new BridgeClient({ port: 12345, token: "fixture-token" }, send);
    const operation = (client as BridgeClient & { copy: (entry: string, source: string, target: string, checkpointId?: string) => Promise<CopyResult> }).copy.bind(client);
    expect(await operation("echo", "source", "target")).toEqual({ status: "copied", threadId: "target" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "echo", targetThreadId: "target" });
    expect(await operation("echo", "source", "target", "cp-1")).toEqual({ status: "copied", threadId: "target" });
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ entryId: "echo", targetThreadId: "target", checkpointId: "cp-1" });
    for (const [error, status] of [["checkpoint_not_found", "checkpoint_not_found"], ["thread_fork_subgraph_unsupported", "subgraph_unsupported"],
      ["thread_fork_markers_unsupported", "markers_unsupported"]]) {
      answer = async () => Response.json({ error, diagnostic: "private diagnostic" }, { status: 409 });
      expect(await operation("echo", "source", "target", "cp-1")).toEqual({ status });
    }
    answer = async () => Response.json({ error: "invalid_thread_copy_request", diagnostic: "private diagnostic" }, { status: 400 });
    expect(await operation("echo", "source", "target", "cp-1")).toEqual({ status: "invalid" });
    // Without a checkpoint a 400 or a fork code is never read as a typed refusal.
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
    answer = async () => Response.json({ error: "checkpoint_not_found" }, { status: 409 });
    expect(await operation("echo", "source", "target")).toEqual({ status: "ambiguous" });
  });
});

describe("bridge streams without a caller signal are bounded by an idle timeout", () => {
  const encoder = new TextEncoder();
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Like fetch, the body errors with the signal's reason once the request is aborted.
  const silent: BridgeFetch = async (_url, init) => new Response(new ReadableStream<Uint8Array>({
    start(controller) { init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason)); }
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const deadline = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2_000))]);
  const runRequest = { runId: "r", entryId: "echo", threadId: "t", input: "x", previous: null, history: [], resume: null, traceparent: "", contentLane: true };
  // Structural constructor: BASE takes two arguments and ignores the third.
  const make = (send: BridgeFetch) =>
    new (BridgeClient as unknown as new (c: typeof connection, s: BridgeFetch, o: { streamIdleMs: number }) => BridgeClient)(connection, send, { streamIdleMs: 100 });
  const frames = async (stream: AsyncGenerator<BridgeFrame, unknown>) => { const seen: BridgeFrame[] = []; for await (const frame of stream) seen.push(frame); return seen; };

  it("BSEND-RUN-IDLE: a run whose stream sends nothing fails, naming the idle seconds and how to take control", async () => {
    await expect(deadline(make(silent).run(runRequest as never, undefined).next())).rejects.toThrow(/sent nothing for 0\.1 s.*pass an AbortSignal/);
  });

  it("BSEND-REPLAY-IDLE: a checkpoint replay whose stream sends nothing fails the same way", async () => {
    const client = make(silent);
    await expect(deadline(replay(client, "BSEND-REPLAY-IDLE")("thread", replayRequest, undefined).next())).rejects.toThrow(/sent nothing for 0\.1 s.*pass an AbortSignal/);
  });

  it("BSEND-HEARTBEAT-ACTIVITY: comment heartbeats count as activity, so a slow run still finishes", async () => {
    const beating: BridgeFetch = async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let beat = 0; beat < 6; beat += 1) { controller.enqueue(encoder.encode(": beat\n\n")); await sleep(50); }
        controller.enqueue(encoder.encode(sse("final", { output: "done" })));
        controller.close();
      }
    }), { status: 200 });
    expect(await frames(make(beating).run(runRequest as never, undefined))).toEqual([{ kind: "final", output: "done" }]);
  });

  it("BSEND-SLOW-CONSUMER: time the caller spends on a frame is not idle time; a heartbeating stream still finishes", async () => {
    const heartbeating: BridgeFetch = async (_url, init) => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        let aborted = false;
        init.signal?.addEventListener("abort", () => { aborted = true; controller.error(init.signal!.reason); });
        controller.enqueue(encoder.encode(sse("message", { text: "first" })));
        for (let beat = 0; beat < 8 && !aborted; beat += 1) { await sleep(50); if (!aborted) controller.enqueue(encoder.encode(": beat\n\n")); }
        if (!aborted) { controller.enqueue(encoder.encode(sse("final", { output: "done" }))); controller.close(); }
      }
    }), { status: 200 });
    const seen: BridgeFrame[] = [];
    for await (const frame of make(heartbeating).run(runRequest as never, undefined)) { seen.push(frame); if (frame.kind === "message") await sleep(300); }
    expect(seen).toEqual([{ kind: "message", text: "first" }, { kind: "final", output: "done" }]);
  });

  it("BSEND-STALLED-REFUSAL: a refusal whose body never finishes still fails with the idle error, not a generic refusal", async () => {
    const stalled = (status: number): BridgeFetch => async (_url, init) => new Response(new ReadableStream<Uint8Array>({
      start(controller) { init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason)); }
    }), { status });
    await expect(deadline(make(stalled(500)).run(runRequest as never, undefined).next())).rejects.toThrow(/sent nothing for 0\.1 s.*pass an AbortSignal/);
    const client = make(stalled(409));
    await expect(deadline(replay(client, "BSEND-STALLED-REFUSAL")("thread", replayRequest, undefined).next())).rejects.toThrow(/sent nothing for 0\.1 s/);
  });

  it("BSEND-CALLER-SIGNAL-WINS: with a caller signal no idle limit applies; the caller decides", async () => {
    const late: BridgeFetch = async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) { await sleep(300); controller.enqueue(encoder.encode(sse("final", { output: "late" }))); controller.close(); }
    }), { status: 200 });
    expect(await frames(make(late).run(runRequest as never, new AbortController().signal))).toEqual([{ kind: "final", output: "late" }]);
  });
});
