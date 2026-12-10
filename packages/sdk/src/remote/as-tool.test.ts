// A deployed agent as a tool (`asTool`, our RemoteGraph): the tool has core's shape; each call starts the deployed
// agent's run in the background, follows its stream to the end (resuming after a drop) and reads the run; stopping the
// calling run cancels the deployed run; a stream lost for another reason reads the run once, within a bound, and
// cancels a run still going; a call id becomes an Idempotency-Key scoped to the calling run; the assistant's entry is
// looked up once; a run that did not succeed fails the call with the reason; and an agent built with `runAgent` calls
// it like a local tool. No server runs: a fake fetch answers.
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../index.js";
import { asTool, connect, isRemoteAgentError, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const text = new TextEncoder();

interface Call {
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      path: String(input).slice(BASE.length),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const run = (status: string, output: unknown, extra: Record<string, unknown> = {}) =>
  ({ id: "r1", workflowId: "support", traceId: "trace_1", status, threadId: null, entryId: "support", output, steps: [], checkpoints: [], ...extra });

/** A run stream that ends: one stored event, then the server's `studio.end` frame. */
const ended = (status = "succeeded") => new Response(
  `id: 1\nevent: workflow.completed\ndata: {}\n\nevent: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status })}\n\n`, SSE);

/** A body that sends `chunks` and then neither ends nor sends anything more. */
const stalling = (chunks: readonly string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(text.encode(chunk));
  }
});

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Answers like an agent server: a run starts in the background (202, running), its stream ends at `studio.end`, and
 * reading the run answers `final()`. `preset`, when given, answers the assistant lookup.
 */
function agentServer(final: () => unknown, preset?: unknown) {
  return (call: Call): Response => {
    if (preset !== undefined && call.method === "GET" && call.path.startsWith("/studio/v1/presets/")) return json(200, preset);
    if (call.method === "POST" && call.path.endsWith("/runs")) return json(202, run("running", null));
    if (call.method === "GET" && call.path.startsWith("/studio/v1/runs/r1/stream")) return ended();
    if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, final());
    return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
  };
}

// The execution context a runtime passes a tool; these tests read only its signal and run id.
const context = {} as never;

async function failure(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("asTool", () => {
  it("is a tool in core's shape: a name, a description, an object input schema and execute", () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => { throw new Error("no request expected"); } });
    const tool = asTool(client, { name: "support_agent", description: "Answers billing questions." });
    expect(tool.name).toBe("support_agent");
    expect(tool.description).toBe("Answers billing questions.");
    expect(tool.inputSchema).toMatchObject({
      type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false
    });
    expect(tool.annotations).toMatchObject({ openWorld: true });
    expect(typeof tool.execute).toBe("function");
    expect(asTool(client, { name: "a", description: "b", annotations: { openWorld: false, readOnly: true } }).annotations)
      .toEqual({ openWorld: false, readOnly: true });
  });

  it("a call starts the deployed agent in the background, follows its stream to the end and reads the run; the assistant's entry is looked up once", async () => {
    const preset = { id: "p1", entryId: "billing", name: "Ada", activeVersion: 1, latestVersion: 1, versions: [] };
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", { answer: "Refund sent." }), preset));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "billing", description: "Billing questions.", assistant: "p1" });
    expect(await tool.execute({ input: "Refund order 7" }, context)).toEqual({ answer: "Refund sent." });
    await tool.execute({ input: "And order 8" }, context);
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["GET", "/studio/v1/presets/p1", undefined],
      ["POST", "/studio/v1/runs", { input: "Refund order 7", entry: "billing", preset: { id: "p1" } }],
      ["GET", "/studio/v1/runs/r1/stream", undefined],
      ["GET", "/studio/v1/runs/r1", undefined],
      ["POST", "/studio/v1/runs", { input: "And order 8", entry: "billing", preset: { id: "p1" } }],
      ["GET", "/studio/v1/runs/r1/stream", undefined],
      ["GET", "/studio/v1/runs/r1", undefined]
    ]);
    // A background run: the server answers 202 at the run's first event, so no request waits silently for the whole run.
    expect(calls[1]!.headers.get("prefer")).toBe("respond-async");
    expect(calls[1]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[2]!.headers.get("accept")).toBe("text/event-stream");
    expect(calls[2]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("an entry, a pinned version, a thread, and mapped input and output", async () => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "Refund 7 sent.")));
    const client = connect(BASE, { token: TOKEN, fetch });
    const mapped = asTool(client, {
      name: "refunds", description: "Refunds an order.", entry: "billing", assistant: { id: "p1", version: 2 }, threadId: "t1",
      inputSchema: { type: "object", properties: { order: { type: "number" } }, required: ["order"] },
      toInput: (args) => ({ question: `refund ${String(args.order)}` }),
      toOutput: (finished) => ({ runId: finished.id, said: finished.output })
    });
    expect(mapped.inputSchema).toEqual({ type: "object", properties: { order: { type: "number" } }, required: ["order"] });
    expect(await mapped.execute({ order: 7 }, context)).toEqual({ runId: "r1", said: "Refund 7 sent." });
    const plain = asTool(client, { name: "orders", description: "Reads orders.", entry: "orders", inputSchema: { type: "object" } });
    await plain.execute({ order: 8, note: "rush" }, context);
    const bare = asTool(client, { name: "default", description: "The default entry." });
    await bare.execute({ input: "hello" }, context);
    expect(calls.filter((call) => call.method === "POST").map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/studio/v1/threads/t1/runs", { input: { question: "refund 7" }, entry: "billing", preset: { id: "p1", version: 2 } }],
      ["POST", "/studio/v1/runs", { input: { order: 8, note: "rush" }, entry: "orders" }],
      ["POST", "/studio/v1/runs", { input: "hello" }]
    ]);
  });

  it("stopping the calling run cancels the deployed run: a cancel request for its id, on a signal of its own", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        setTimeout(() => controller.abort(new Error("stopped by the caller")), 20);
        return new Response(stalling(["id: 1\nevent: workflow.started\ndata: {}\n\n"]), SSE);
      }
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    await expect(tool.execute({ input: "hi" }, { signal: controller.signal } as never)).rejects.toThrow("stopped by the caller");
    const cancels = calls.filter((call) => call.path.endsWith("/cancel"));
    expect(cancels.map((call) => [call.method, call.path, call.body])).toEqual([["POST", "/studio/v1/runs/r1/cancel", {}]]);
    // The caller's signal has fired: on it, the cancel would stop before it is sent. It gets its own, with a time limit.
    const own = cancels[0]!.init?.signal;
    expect(own).toBeInstanceOf(AbortSignal);
    expect(own).not.toBe(controller.signal);
    expect(own?.aborted).toBe(false);
  });

  it("a call stopped while its run is starting cancels the run as soon as the server names it", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(async (call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") {
        await sleep(40);
        return json(202, run("running", null));
      }
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    setTimeout(() => controller.abort(new Error("stopped by the caller")), 5);
    await expect(tool.execute({ input: "hi" }, { signal: controller.signal } as never)).rejects.toThrow("stopped by the caller");
    await vi.waitFor(() => {
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /studio/v1/runs", "POST /studio/v1/runs/r1/cancel"]);
    });
    // The start went out without the caller's signal, so the run it may have created is known and cancelled.
    expect(calls[0]!.init?.signal).toBeUndefined();
  });

  it("a run that lasts longer than a proxy's idle limit completes through the stream's heartbeats", async () => {
    // A proxy in front of the server answers 504 to any request the server leaves silent for 50 ms; the run takes 150 ms.
    const startedAt = Date.now();
    const { calls, fetch } = recorder(async (call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") {
        if (call.headers.get("prefer") === "respond-async") return json(202, run("running", null));
        await sleep(50);
        return new Response("<html>Gateway Timeout</html>", { status: 504 });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/join") {
        await sleep(50);
        return new Response("<html>Gateway Timeout</html>", { status: 504 });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            while (Date.now() - startedAt < 150) {
              await sleep(15);
              controller.enqueue(text.encode(": hb\n\n"));
            }
            controller.enqueue(text.encode("event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n"));
            controller.close();
          }
        }), SSE);
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("succeeded", "Answered after 150 ms."));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    expect(await tool.execute({ input: "hi" }, context)).toBe("Answered after 150 ms.");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /studio/v1/runs", "GET /studio/v1/runs/r1/stream", "GET /studio/v1/runs/r1"
    ]);
  });

  it("a dropped stream resumes with Last-Event-ID, and the call still returns the run's output", async () => {
    let streams = 0;
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        streams += 1;
        // The first connection is cut after one event (a proxy, a redeploy); the second resumes after it and ends.
        return streams === 1
          ? new Response("id: 1\nevent: workflow.started\ndata: {}\n\n: hb\n\n", SSE)
          : new Response("id: 2\nevent: workflow.completed\ndata: {}\n\nevent: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n", SSE);
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("succeeded", "Done."));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    expect(await tool.execute({ input: "hi" }, context)).toBe("Done.");
    expect(calls.filter((call) => call.path === "/studio/v1/runs/r1/stream").map((call) => call.headers.get("last-event-id"))).toEqual([null, "1"]);
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("a stream lost while the run is still running cancels the run, and the stream's error names the run", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      // A proxy in front of the server redirects the stream: the client refuses it, and the run goes on with no one following it.
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/stream" } });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("running", null));
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    const lost = await failure(tool.execute({ input: "hi" }, context));
    // The stream's status, code and details, with the run's id added; the words are the tool's own, as the run is cancelled.
    expect([lost.code, lost.status, lost.details]).toEqual(["redirect_refused", 307, { runId: "r1" }]);
    expect(lost.message).toContain("The deployed agent's run r1 lost its stream, so the tool cancelled the run. To run it again, make a new call with a new call id.");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /studio/v1/runs", "GET /studio/v1/runs/r1/stream", "GET /studio/v1/runs/r1", "POST /studio/v1/runs/r1/cancel"
    ]);
    expect(calls[3]!.body).toEqual({});
    expect(calls[3]!.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("a stream lost after the run succeeded answers with the run's output, mapped as usual, and cancels nothing", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      // The server ends the stream with its error frame (it could not read the run's log), though the run had finished.
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response("id: 1\nevent: workflow.completed\ndata: {}\n\n" +
          "event: studio.error\ndata: {\"kind\":\"studio.error\",\"runId\":\"r1\",\"error\":\"the run log could not be read\"}\n\n", SSE);
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("succeeded", "Refund sent."));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const plain = asTool(client, { name: "support_agent", description: "Support.", entry: "support" });
    expect(await plain.execute({ input: "hi" }, context)).toBe("Refund sent.");
    const mapped = asTool(client, {
      name: "refunds", description: "Refunds an order.", entry: "support",
      toOutput: (finished) => ({ runId: finished.id, said: finished.output })
    });
    expect(await mapped.execute({ input: "hi" }, context)).toEqual({ runId: "r1", said: "Refund sent." });
    expect(calls.filter((call) => call.path.endsWith("/cancel"))).toEqual([]);
  });

  it("a stream lost after the run ended without succeeding fails the call as a run that did not succeed, and cancels nothing", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      // The run's worker exited: the server ends the stream with its error frame, and the run is interrupted.
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response("event: studio.error\ndata: {\"kind\":\"studio.error\",\"runId\":\"r1\",\"error\":\"the worker exited\"}\n\n", SSE);
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("interrupted", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    const lost = await failure(tool.execute({ input: "hi" }, context));
    expect([lost.code, lost.details]).toEqual(["run_not_succeeded", { runId: "r1", status: "interrupted" }]);
    expect(lost.message).toContain("interrupted");
    expect(calls.filter((call) => call.path.endsWith("/cancel"))).toEqual([]);
  });

  it("a read after a lost stream that never answers still settles the call within its bound, and cancels the run", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let reading: () => void = () => undefined;
      const read = new Promise<void>((resolve) => { reading = () => { resolve(); }; });
      const { calls, fetch } = recorder((call) => {
        if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
        if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") return new Response("<html>Bad Gateway</html>", { status: 502 });
        if (call.method === "GET" && call.path === "/studio/v1/runs/r1") {
          reading();
          return new Promise<Response>(() => undefined);
        }
        if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
        return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
      });
      const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
      const settled = tool.execute({ input: "hi" }, context).then(() => undefined, (error: unknown) => error);
      await Promise.race([read, settled]);
      // The read of the run is bounded by a timer of the tool's own: ten seconds, on the fake clock.
      await vi.advanceTimersByTimeAsync(10_000);
      const lost = await settled;
      expect(lost).toBeInstanceOf(RemoteAgentError);
      expect([(lost as RemoteAgentError).code, (lost as RemoteAgentError).details]).toEqual(["http_502", { runId: "r1" }]);
      expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
        "POST /studio/v1/runs", "GET /studio/v1/runs/r1/stream", "GET /studio/v1/runs/r1", "POST /studio/v1/runs/r1/cancel"
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a call stopped while the read after a lost stream is pending rejects with the caller's reason and cancels the run once", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/stream" } });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") {
        // The read never answers; the caller stops while it is pending.
        setTimeout(() => controller.abort(new Error("stopped by the caller")), 5);
        return new Promise<Response>(() => undefined);
      }
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    await expect(tool.execute({ input: "hi" }, { signal: controller.signal } as never)).rejects.toThrow("stopped by the caller");
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.path.endsWith("/cancel")).map((call) => `${call.method} ${call.path}`)).toEqual(["POST /studio/v1/runs/r1/cancel"]);
    });
  });

  it("a read after a lost stream that fails cancels the run, and the stream's error names the run", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("running", null));
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/stream" } });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(503, { error: { code: "unavailable", message: "x" } });
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    const lost = await failure(tool.execute({ input: "hi" }, context));
    expect([lost.code, lost.details]).toEqual(["redirect_refused", { runId: "r1" }]);
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.path.endsWith("/cancel"))).toHaveLength(1);
    });
  });

  it("a queued run whose first stream connection is refused is cancelled, and the run id joins the error's own details", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.path === "/studio/v1/runs") return json(202, run("queued", null));
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1/stream") {
        return json(404, { error: { code: "run_not_found", message: "x", details: { hint: "h" } } });
      }
      if (call.method === "GET" && call.path === "/studio/v1/runs/r1") return json(200, run("queued", null));
      if (call.method === "POST" && call.path === "/studio/v1/runs/r1/cancel") return json(200, run("cancelled", null));
      return json(404, { error: { code: "not_found", message: `no route for ${call.method} ${call.path}` } });
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    const lost = await failure(tool.execute({ input: "hi" }, context));
    expect(lost.details).toEqual({ hint: "h", runId: "r1" });
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.path.endsWith("/cancel"))).toHaveLength(1);
    });
  });

  it("a call id becomes an Idempotency-Key scoped to the calling run, so a retry starts no second run; it is not part of the run's input", async () => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const plain = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "orders", description: "Reads orders.", entry: "orders", inputSchema: { type: "object" } });
    await plain.execute({ order: 8, callId: "call_1" }, { runId: "run_a" } as never);
    await plain.execute({ order: 8, callId: "call_1" }, { runId: "run_a" } as never); // the same call, retried
    await plain.execute({ order: 8, callId: "call_1" }, { runId: "run_b" } as never); // another run's call with the same id
    await plain.execute({ order: 8 }, { runId: "run_a" } as never); // no call id
    await plain.execute({ order: 8, callId: "call_2" }, context); // no calling run id
    const posts = calls.filter((call) => call.method === "POST");
    const keys = posts.map((call) => call.headers.get("idempotency-key"));
    expect(keys[0]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys.slice(3)).toEqual([null, null]);
    expect(posts.map((call) => call.body)).toEqual(Array.from({ length: 5 }, () => ({ input: { order: 8 }, entry: "orders" })));
  });

  it.each([
    { label: "ordinary", runId: "run_a", callId: "call_1", expected: "orders:run_a:call_1" },
    { label: "escaped", runId: "run:a/b", callId: "call:1 %", expected: "orders:run%3Aa%2Fb:call%3A1%20%25" },
    { label: "unicode", runId: "実行", callId: "呼出", expected: "orders:%E5%AE%9F%E8%A1%8C:%E5%91%BC%E5%87%BA" },
    { label: "numeric zero", runId: "run_a", callId: 0, expected: "orders:run_a:0" },
    { label: "255-character boundary", runId: "r".repeat(246), callId: "c", expected: `orders:${"r".repeat(246)}:c` }
  ])("preserves existing key bytes for $label identities", async ({ runId, callId, expected }) => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "orders", description: "Reads orders." });
    await tool.execute({ input: "hello", callId }, { runId } as never);
    expect(calls.find((call) => call.method === "POST")!.headers.get("idempotency-key")).toBe(expected);
  });

  it.each([
    { label: "256-character boundary", name: "orders", runId: "r".repeat(247), callId: "c" },
    { label: "long run", name: "orders", runId: `run_${"r".repeat(256)}`, callId: "call_1" },
    { label: "long call", name: "orders", runId: "run_a", callId: `call_${"c".repeat(256)}` },
    { label: "unicode expansion", name: "orders", runId: "実行".repeat(20), callId: "呼出" },
    { label: "long tool name", name: "部署".repeat(20), runId: "run_a", callId: "call_1" }
  ])("keeps bounded stable keys for $label and distinguishes the complete tuple", async ({ name, runId, callId }) => {
    // In-memory transport only: inspect key generation, not server replay or duplicate-run behavior.
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const client = connect(BASE, { token: TOKEN, fetch });
    const tool = asTool(client, { name, description: "Reads orders." });
    await tool.execute({ input: "hello", callId }, { runId } as never);
    // A fresh wrapper must reconstruct the same identity without process-local key state.
    await asTool(client, { name, description: "Reads orders." }).execute({ input: "hello", callId }, { runId } as never);
    await tool.execute({ input: "hello", callId }, { runId: `${runId}_other` } as never);
    await tool.execute({ input: "hello", callId: `${callId}_other` }, { runId } as never);
    await asTool(client, { name: `${name}_other`, description: "Reads orders." }).execute({ input: "hello", callId }, { runId } as never);
    const keys = calls.filter((call) => call.method === "POST").map((call) => call.headers.get("idempotency-key"));
    expect(keys).toHaveLength(5);
    for (const key of keys) {
      expect(key).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(key).toMatch(/^[\x21-\x7e]{1,255}$/);
    }
    expect(keys[1]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(4);
  });

  it("uses the full SHA-256 digest of the complete encoded overflow tuple", async () => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "orders", description: "Reads orders." });
    // Reference SHA-256 of the 256 ASCII bytes: "orders:" + 247 copies of "r" + ":c".
    await tool.execute({ input: "hello", callId: "c" }, { runId: "r".repeat(247) } as never);
    expect(calls.find((call) => call.method === "POST")!.headers.get("idempotency-key"))
      .toBe("sha256:ff3d0ec61e95cd0a9bf615ad9ad7012173ea03e12279195375251d71dbcc0223");
  });

  it("keeps overflow tuple boundaries distinct when identities contain colons", async () => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "orders", description: "Reads orders." });
    const runId = "r".repeat(256);
    await tool.execute({ input: "hello", callId: "b" }, { runId: `${runId}:a` } as never);
    await tool.execute({ input: "hello", callId: "a:b" }, { runId } as never);
    const keys = calls.filter((call) => call.method === "POST").map((call) => call.headers.get("idempotency-key"));
    expect(keys[0]).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(keys[1]).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    { label: "missing run", runId: undefined, callId: "call_1" },
    { label: "empty run", runId: "", callId: "call_1" },
    { label: "missing call", runId: "run_a", callId: undefined },
    { label: "empty call", runId: "run_a", callId: "" }
  ])("leaves $label identity intentionally unkeyed", async ({ runId, callId }) => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "ok")));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "orders", description: "Reads orders." });
    await tool.execute({ input: "hello", ...(callId === undefined ? {} : { callId }) }, { runId } as never);
    expect(calls.find((call) => call.method === "POST")!.headers.get("idempotency-key")).toBeNull();
  });

  it("a run that did not succeed fails the call and says why", async () => {
    const answers = [
      run("failed", null, { steps: [{ nodeId: "answer", kind: "agent", status: "failed", error: "model unavailable" }] }),
      run("waiting", null),
      run("cancelled", null)
    ];
    const { fetch } = recorder(agentServer(() => answers.shift()));
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Support.", entry: "support" });
    const failed = await failure(tool.execute({ input: "hi" }, context));
    expect([failed.code, failed.details]).toEqual(["run_not_succeeded", { runId: "r1", status: "failed" }]);
    expect(failed.message).toContain("r1");
    expect(failed.message).toContain("model unavailable");
    const waiting = await failure(tool.execute({ input: "hi" }, context));
    expect(waiting.details).toEqual({ runId: "r1", status: "waiting" });
    expect(waiting.message).toMatch(/waiting for a person/);
    const cancelled = await failure(tool.execute({ input: "hi" }, context));
    expect(cancelled.message).toContain("cancelled");
  });

  it("a refused assistant lookup fails the call and is tried again on the next one", async () => {
    let lookups = 0;
    const server = agentServer(() => run("succeeded", "ok"));
    const { fetch } = recorder((call) => {
      if (call.path === "/studio/v1/presets/p1") {
        lookups += 1;
        return lookups === 1 ? json(503, { error: { code: "storage_unavailable", message: "try again" } }) : json(200, { id: "p1", entryId: "billing" });
      }
      return server(call);
    });
    const tool = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "billing", description: "Billing.", assistant: "p1" });
    expect((await failure(tool.execute({ input: "hi" }, context))).code).toBe("storage_unavailable");
    expect(await tool.execute({ input: "hi" }, context)).toBe("ok");
    expect(lookups).toBe(2);
  });

  it("refuses options it cannot use", () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => json(200, {}) });
    const cases: Array<[unknown, unknown]> = [
      [client, { name: "", description: "Support." }],
      [client, { name: "support", description: " " }],
      [client, { description: "Support." }],
      [client, undefined],
      [{}, { name: "support", description: "Support." }]
    ];
    for (const [target, options] of cases) {
      let caught: unknown;
      try { asTool(target as never, options as never); } catch (error) { caught = error; }
      expect(isRemoteAgentError(caught, "invalid_options"), JSON.stringify(options)).toBe(true);
    }
  });

  it("one agent calls a deployed agent through runAgent like a local tool", async () => {
    const { calls, fetch } = recorder(agentServer(() => run("succeeded", "The refund was sent.")));
    const support = asTool(connect(BASE, { token: TOKEN, fetch }), { name: "support_agent", description: "Answers support questions.", entry: "support" });
    const result = await runAgent(
      { name: "Router", instructions: "Send support questions to the support agent.", model: "fixture", tools: [support], sandbox: { mode: "none" } },
      "Refund order 7",
      {
        providers: [{
          id: "fixture",
          supports: ["text"],
          async generate(request) {
            const answered = request.messages.some((message) => message.role === "tool");
            return answered
              ? { content: "Done: the refund was sent." }
              : { content: "", toolCalls: [{ id: "call_1", name: "support_agent", arguments: { input: "Refund order 7" } }] };
          }
        }]
      }
    );
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toMatchObject({ name: "support_agent", ok: true, content: "The refund was sent." });
    expect(result.content).toBe("Done: the refund was sent.");
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => [call.method, call.path, call.body])).toEqual([["POST", "/studio/v1/runs", { input: "Refund order 7", entry: "support" }]]);
    // The runtime gives the tool its call id: the run is started with a key made from it and the calling run's id.
    expect(posts[0]!.headers.get("idempotency-key")).toMatch(/call_1$/);
  });
});
