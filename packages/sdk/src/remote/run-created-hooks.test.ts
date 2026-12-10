// LangGraph's run and stream callbacks on the deployed-agent client: `onRunCreated` on runs.create, wait and stream,
// `onConnected` and `onReconnect` on streams, and `streamNamespaces` on run streams. No server runs: a fake fetch
// answers the run start the way the server does (the run view, with the run's id and thread) and the stream with SSE.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteStreamPart } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };

async function drain(stream: AsyncIterable<RemoteStreamPart>): Promise<RemoteStreamPart[]> {
  const parts: RemoteStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

async function refusal(work: () => unknown): Promise<RemoteAgentError> {
  try { await work(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const END = "event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n";
const mode = (id: string | undefined, ns: readonly string[] | null, value: string) =>
  `${id === undefined ? "" : `id: ${id}\n`}event: updates\ndata: ${JSON.stringify({ mode: "updates", runId: "r1", seq: 1, ns, data: { value } })}\n\n`;

/** Records each request and each callback in one log, in order. */
function server(answer: (method: string, path: string) => Response) {
  const log: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = input.slice(BASE.length);
    log.push(`${init?.method ?? "GET"} ${path}`);
    return answer(init?.method ?? "GET", path);
  };
  return { log, client: connect(BASE, { token: TOKEN, fetch }) };
}

const running = (threadId: string | null, status = "running") => json(202, { id: "r1", status, threadId, entryId: "echo", output: null });

describe("onRunCreated", () => {
  it("runs.create calls it once with the run and thread ids from the start answer", async () => {
    const { log, client } = server(() => running("t1"));
    const calls: unknown[] = [];
    const run = await client.runs.create({ input: "hi" }, { threadId: "t1", onRunCreated: (params) => { calls.push(params); log.push("created"); } });
    expect(run.id).toBe("r1");
    expect(calls).toEqual([{ run_id: "r1", thread_id: "t1" }]);
    expect(log).toEqual(["POST /studio/v1/threads/t1/runs", "created"]);
  });

  it("leaves thread_id out for a stateless run, as LangGraph does", async () => {
    const { client } = server(() => running(null));
    const calls: object[] = [];
    await client.runs.create({ input: "hi" }, { onRunCreated: (params) => { calls.push(params); } });
    expect(calls).toEqual([{ run_id: "r1" }]);
    expect(Object.hasOwn(calls[0]!, "thread_id")).toBe(false);
  });

  it("runs.wait calls it when the start answers, before it joins a run that is still going", async () => {
    const { log, client } = server((method) => method === "POST" ? running("t1", "queued") : json(200, { id: "r1", status: "succeeded", threadId: "t1" }));
    const run = await client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: () => { log.push("created"); } });
    expect(run.status).toBe("succeeded");
    expect(log).toEqual(["POST /studio/v1/threads/t1/runs", "created", "GET /studio/v1/runs/r1/join"]);
  });

  it("runs.wait calls it once when a start answers after the run stopped, and joins nothing", async () => {
    const { log, client } = server(() => json(200, { id: "r1", status: "succeeded", threadId: "t1" }));
    await client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: () => { log.push("created"); } });
    expect(log).toEqual(["POST /studio/v1/threads/t1/runs", "created"]);
  });

  it("runs.stream calls it once before the stream opens", async () => {
    const { log, client } = server((method) => method === "POST" ? running("t1") : new Response(END, SSE));
    let created = 0;
    const stream = await client.runs.stream({ input: "hi" }, { threadId: "t1", onRunCreated: () => { created += 1; log.push("created"); } });
    await drain(stream);
    expect(created).toBe(1);
    expect(log).toEqual(["POST /studio/v1/threads/t1/runs", "created", "GET /studio/v1/runs/r1/stream"]);
  });

  it("a command resume calls it with the resumed run", async () => {
    const { client } = server((method, path) => method === "GET"
      ? json(200, { interrupts: [{ id: "i1", runId: "r1" }] })
      : path.endsWith("/resolve") ? json(200, { run: { id: "r1", status: "running", threadId: "t1" } }) : json(500, {}));
    const calls: unknown[] = [];
    await client.runs.create({ command: { resume: "yes" } }, { threadId: "t1", onRunCreated: (params) => { calls.push(params); } });
    expect(calls).toEqual([{ run_id: "r1", thread_id: "t1" }]);
  });

  it("refuses an onRunCreated that is not a function before any request", async () => {
    for (const value of ["created", 1, null, {}]) {
      const { log, client } = server(() => running("t1"));
      const options = { threadId: "t1", onRunCreated: value } as never;
      for (const call of [() => client.runs.create({ input: "hi" }, options), () => client.runs.wait({ input: "hi" }, options),
        () => client.runs.stream({ input: "hi" }, options)]) {
        const error = await refusal(call);
        expect(error.code).toBe("invalid_request");
        expect(error.message).toContain("onRunCreated");
      }
      expect(log).toEqual([]);
    }
  });
});

describe("onConnected and onReconnect", () => {
  it("report each connection and each reconnect with its attempt, delay, cause and last event id", async () => {
    let connection = 0;
    const { client } = server(() => {
      connection += 1;
      if (connection === 1) return new Response(mode("4", [], "a"), SSE);
      if (connection === 2) return new Response("", SSE);
      return new Response(END, SSE);
    });
    const events: unknown[] = [];
    const stream = client.runs.joinStream("r1", {
      reconnectDelayMs: 1,
      onConnected: async (info) => { events.push(["connected", info]); },
      onReconnect: (info) => { events.push(["reconnect", { attempt: info.attempt, delayMs: info.delayMs, lastEventId: info.lastEventId }]); }
    });
    const parts = await drain(stream);
    expect(parts.map((part) => part.event)).toEqual(["updates", "studio.end"]);
    expect(events).toEqual([
      ["connected", { kind: "initial", attempt: 0 }],
      ["reconnect", { attempt: 1, delayMs: 1, lastEventId: "4" }],
      ["connected", { kind: "reconnected", attempt: 1 }],
      ["reconnect", { attempt: 2, delayMs: 1, lastEventId: "4" }],
      ["connected", { kind: "reconnected", attempt: 2 }]
    ]);
  });

  it("close() and the caller's signal end a stream whose onConnected stays pending", async () => {
    for (const stop of ["close", "signal"] as const) {
      let connected = false;
      const { client } = server(() => new Response(new ReadableStream<Uint8Array>({ start() { /* stays open */ } }), SSE));
      const controller = new AbortController();
      const stream = client.runs.joinStream("r1", {
        reconnectDelayMs: 1, idleTimeoutMs: 0, signal: controller.signal,
        onConnected: () => { connected = true; return new Promise<void>(() => { /* stays pending */ }); }
      });
      const next = stream[Symbol.asyncIterator]().next();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(connected).toBe(true);
      if (stop === "close") stream.close(); else controller.abort();
      const settled = await Promise.race([next.then(() => "ended"), new Promise((resolve) => setTimeout(() => resolve("hung"), 500))]);
      expect(settled).toBe("ended");
    }
  });

  it("gives the drop as the cause of a reconnect", async () => {
    let connection = 0;
    const { client } = server(() => {
      connection += 1;
      if (connection === 1) throw new TypeError("socket hang up");
      return new Response(END, SSE);
    });
    const causes: unknown[] = [];
    await drain(client.runs.joinStream("r1", { reconnectDelayMs: 1, onReconnect: (info) => { causes.push(info.cause); } }));
    expect(causes).toHaveLength(1);
    expect(causes[0]).toBeInstanceOf(Error);
    expect(String((causes[0] as Error).message)).toContain("socket hang up");
  });

  it("a thread stream reports its connection too", async () => {
    const { client } = server(() => new Response(END, SSE));
    const kinds: string[] = [];
    const stream = client.threads.stream("t1", { reconnectDelayMs: 1, maxReconnects: 0, onConnected: (info) => { kinds.push(info.kind); } });
    const reader = stream[Symbol.asyncIterator]();
    await reader.next();
    await reader.return?.();
    expect(kinds).toEqual(["initial"]);
  });

  it("refuses an onConnected or onReconnect that is not a function before any request", async () => {
    for (const name of ["onConnected", "onReconnect"]) {
      const { log, client } = server(() => running("t1"));
      const options = { [name]: "yes" } as never;
      expect((await refusal(() => client.runs.joinStream("r1", options))).message).toContain(name);
      expect((await refusal(() => client.runs.stream({ input: "hi" }, options))).message).toContain(name);
      expect(log).toEqual([]);
    }
  });
});

describe("streamNamespaces", () => {
  const frames = [
    mode("1", [], "root"), mode("2", ["research"], "research"), mode("3", ["research", "deep"], "deep"),
    mode("4", ["writer"], "writer"), mode(undefined, null, "custom"), END
  ].join("");
  const values = (parts: readonly RemoteStreamPart[]) =>
    parts.map((part) => part.event === "updates" ? (part.data as { data: { value: string } }).data.value : part.event);

  it("keeps the frames at or below a named namespace, frames that name none, and the run's own frames", async () => {
    const { log, client } = server(() => new Response(frames, SSE));
    const stream = client.runs.joinStream("r1", { streamMode: "updates", streamNamespaces: ["research"] });
    expect(values(await drain(stream))).toEqual(["research", "deep", "custom", "studio.end"]);
    expect(stream.lastEventId()).toBe("4");
    expect(log).toEqual(["GET /studio/v1/runs/r1/stream?streamMode=updates"]);
  });

  it("joins nested steps with | and treats \"\" as the root graph", async () => {
    const deep = server(() => new Response(frames, SSE));
    expect(values(await drain(deep.client.runs.joinStream("r1", { streamMode: "updates", streamNamespaces: ["research|deep", "writer"] }))))
      .toEqual(["deep", "writer", "custom", "studio.end"]);
    const root = server(() => new Response(frames, SSE));
    expect(values(await drain(root.client.runs.joinStream("r1", { streamMode: "updates", streamNamespaces: [""] }))))
      .toEqual(["root", "research", "deep", "writer", "custom", "studio.end"]);
    const none = server(() => new Response(frames, SSE));
    expect(values(await drain(none.client.runs.joinStream("r1", { streamMode: "updates", streamNamespaces: [] }))))
      .toEqual(["root", "research", "deep", "writer", "custom", "studio.end"]);
  });

  it("applies to runs.stream", async () => {
    const { client } = server((method) => method === "POST" ? running("t1") : new Response(frames, SSE));
    const stream = await client.runs.stream({ input: "hi" }, { threadId: "t1", streamMode: "updates", streamNamespaces: ["writer"] });
    expect(values(await drain(stream))).toEqual(["writer", "custom", "studio.end"]);
  });

  it("refuses streamNamespaces without streamMode before any request: raw events name no graph", async () => {
    const { log, client } = server(() => running("t1"));
    const options = { streamNamespaces: ["research"] };
    expect((await refusal(() => client.runs.joinStream("r1", options))).message).toContain("streamMode");
    expect((await refusal(() => client.runs.stream({ input: "hi" }, options))).message).toContain("streamMode");
    expect(log).toEqual([]);
  });

  it("refuses streamNamespaces that are not a list of strings before any request", async () => {
    for (const value of ["research", [1], [null], {}]) {
      const { log, client } = server(() => running("t1"));
      const options = { streamMode: "updates", streamNamespaces: value } as never;
      expect((await refusal(() => client.runs.joinStream("r1", options))).message).toContain("streamNamespaces");
      expect((await refusal(() => client.runs.stream({ input: "hi" }, options))).message).toContain("streamNamespaces");
      expect(log).toEqual([]);
    }
  });
});

// What a callback that fails does to the call, and the run ids the head of a waiting start carries while the run goes on.
/** What the call throws, which has to be a RemoteAgentError: a callback's own error does not reach the caller bare. */
async function failure(work: () => unknown): Promise<RemoteAgentError> {
  let thrown: unknown;
  try { await work(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(RemoteAgentError);
  return thrown as RemoteAgentError;
}
/** A callback that returns a rejected promise, already handled: only the client's own handling can make it reach the caller. */
const rejecting = (error: Error) => () => { const failed = Promise.reject(error); failed.catch(() => undefined); return failed; };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const within = async <T>(work: Promise<T>, ms = 750): Promise<T | "pending"> =>
  Promise.race([work, new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms))]);

describe("an onRunCreated that is async", () => {
  it("is awaited: the call returns after the callback finished", async () => {
    const { log, client } = server(() => running("t1"));
    for (const start of [
      (onRunCreated: () => Promise<void>) => client.runs.create({ input: "hi" }, { threadId: "t1", onRunCreated }),
      (onRunCreated: () => Promise<void>) => client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated })
    ]) {
      log.length = 0;
      await start(async () => { await sleep(20); log.push("callback done"); });
      log.push("call returned");
      // A wait joins a run that still goes on, after the callback: the join is the one request that may sit between them.
      expect(log.filter((entry) => !entry.startsWith("GET "))).toEqual([log[0], "callback done", "call returned"]);
      const joined = log.findIndex((entry) => entry.startsWith("GET "));
      expect(joined === -1 || log.indexOf("callback done") < joined).toBe(true);
    }
  });

  it("that rejects reaches the caller like a throw, with the run ids and the original as cause", async () => {
    const original = new Error("callback broke");
    for (const callback of [() => { throw original; }, rejecting(original)]) {
      const { client } = server(() => running("t1"));
      const error = await failure(() => client.runs.create({ input: "hi" }, { threadId: "t1", onRunCreated: callback }));
      expect(error.code).toBe("callback_failed");
      expect(error.message).toContain("callback broke");
      expect(error.cause).toBe(original);
      expect([error.runId, error.threadId]).toEqual(["r1", "t1"]);
    }
  });

  it("a failing callback on a stateless run gives the run id and no thread id", async () => {
    const { client } = server(() => running(null));
    const error = await failure(() => client.runs.create({ input: "hi" }, { onRunCreated: () => { throw new Error("no"); } }));
    expect(error.runId).toBe("r1");
    expect(error.threadId).toBeUndefined();
  });

  it("a failing callback on wait and stream also gives the run ids, and the run that started is not joined", async () => {
    const wait = server((method) => method === "POST" ? running("t1") : json(200, { id: "r1", status: "succeeded", threadId: "t1" }));
    const waited = await failure(() => wait.client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: rejecting(new Error("no")) }));
    expect([waited.code, waited.runId, waited.threadId]).toEqual(["callback_failed", "r1", "t1"]);
    expect(wait.log).toEqual(["POST /studio/v1/threads/t1/runs"]);
    const streamed = server((method) => method === "POST" ? running("t1") : new Response(END, SSE));
    const failed = await failure(() => streamed.client.runs.stream({ input: "hi" }, { threadId: "t1", onRunCreated: () => { throw new Error("no"); } }));
    expect([failed.code, failed.runId, failed.threadId]).toEqual(["callback_failed", "r1", "t1"]);
    expect(streamed.log).toEqual(["POST /studio/v1/threads/t1/runs"]);
  });

  it("an error that is not a callback's carries no run ids", async () => {
    const { client } = server(() => json(404, { error: { code: "thread_not_found", message: "no" } }));
    const error = await failure(() => client.runs.create({ input: "hi" }, { threadId: "t1" }));
    expect(error.code).toBe("thread_not_found");
    expect(error.runId).toBeUndefined();
    expect(error.threadId).toBeUndefined();
  });
});

describe("a failing onConnected or onReconnect", () => {
  it("ends the stream with a RemoteAgentError callback_failed that has the original as its cause", async () => {
    const original = new Error("hook broke");
    const hooks: Array<[string, Record<string, unknown>]> = [
      ["onConnected sync", { onConnected: () => { throw original; } }],
      ["onConnected async", { onConnected: async () => { throw original; } }],
      ["onReconnect", { onReconnect: () => { throw original; } }]
    ];
    for (const [label, options] of hooks) {
      let connection = 0;
      const { client } = server(() => { connection += 1; return connection === 1 && label === "onReconnect" ? new Response("", SSE) : new Response(END, SSE); });
      const error = await failure(() => drain(client.runs.joinStream("r1", { reconnectDelayMs: 1, ...options } as never)));
      expect([label, error.code]).toEqual([label, "callback_failed"]);
      expect(error.cause).toBe(original);
      expect(error.message).toContain("hook broke");
    }
  });
});

describe("the head of a waiting start, while the run goes on", () => {
  /** A fake fetch whose start answers its head now and its body when the test says. */
  function held(headers: Record<string, string>) {
    let finish!: (body: string) => void;
    const log: string[] = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const path = input.slice(BASE.length);
      log.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.method !== "POST") return json(200, { id: "r1", status: "succeeded", threadId: "t1" });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) { finish = (text) => { controller.enqueue(encoder.encode(text)); controller.close(); }; }
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json", ...headers } });
    };
    return { log, finish: (body: string) => finish(body), client: connect(BASE, { token: TOKEN, fetch }) };
  }
  const ENDED = JSON.stringify({ id: "r1", status: "succeeded", threadId: "t1", entryId: "echo", output: null });

  it("onRunCreated is called from Content-Location and Studio-Thread-Id before wait returns", async () => {
    const { log, finish, client } = held({ "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" });
    const calls: unknown[] = [];
    const waiting = client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: (params) => { calls.push(params); } });
    let settled = false;
    void waiting.then(() => { settled = true; }, () => { settled = true; });
    await sleep(100);
    expect(calls).toEqual([{ run_id: "r1", thread_id: "t1" }]);
    expect(settled).toBe(false);
    finish(ENDED);
    expect((await waiting).status).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(log).toEqual(["POST /studio/v1/threads/t1/runs"]);
  });

  it("a stateless head names no thread", async () => {
    const { finish, client } = held({ "content-location": "/studio/v1/runs/r1" });
    const calls: object[] = [];
    const waiting = client.runs.wait({ input: "hi" }, { onRunCreated: (params) => { calls.push(params); } });
    await sleep(100);
    expect(calls).toEqual([{ run_id: "r1" }]);
    expect(Object.hasOwn(calls[0] ?? {}, "thread_id")).toBe(false);
    finish(JSON.stringify({ id: "r1", status: "succeeded", threadId: null }));
    await waiting;
    expect(calls).toHaveLength(1);
  });

  it("a callback that fails from the head ends the wait with the run ids, without waiting for the body", async () => {
    const { finish, client } = held({ "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" });
    const waiting = failure(() => client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: () => { throw new Error("no"); } }));
    const outcome = await within(waiting);
    expect(outcome).not.toBe("pending");
    const error = outcome as RemoteAgentError;
    expect([error.code, error.runId, error.threadId]).toEqual(["callback_failed", "r1", "t1"]);
    finish(ENDED);
  });

  it("a head that names no run in the Content-Location form is ignored: the body gives the ids, once", async () => {
    const { finish, client } = held({ "content-location": "/elsewhere/r9", "studio-thread-id": "t9" });
    const calls: unknown[] = [];
    const waiting = client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: (params) => { calls.push(params); } });
    await sleep(100);
    expect(calls).toEqual([]);
    finish(ENDED);
    await waiting;
    expect(calls).toEqual([{ run_id: "r1", thread_id: "t1" }]);
  });

  it("a head with the ids and a body with the same ids call it once", async () => {
    const { finish, client } = held({ "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" });
    let created = 0;
    const waiting = client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: () => { created += 1; } });
    await sleep(50);
    finish(ENDED);
    await waiting;
    expect(created).toBe(1);
  });
});
