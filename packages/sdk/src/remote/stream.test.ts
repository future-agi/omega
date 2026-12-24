// Streams of a deployed agent: the SSE parser, run streams in modes, resume with Last-Event-ID, the end and error
// frames, the reconnect budget (a proxy's 502, 503 or 504 on a reconnect counts as a drop), the idle watchdog, close,
// and thread streams that stay open. No server runs: a fake
// fetch answers with SSE bodies, some of which stall. The parser vector and the resume and watchdog cases follow the
// protocol reader's own tests (packages/studio-protocol/src/client/client.test.ts).
import { describe, expect, it } from "vitest";
import { connect, type RemoteStreamPart } from "./index.js";
import { RemoteSseParser, type RemoteSseFrame } from "./sse.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const text = new TextEncoder();

async function drain(stream: AsyncIterable<RemoteStreamPart>): Promise<RemoteStreamPart[]> {
  const parts: RemoteStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

/** A body that sends `chunks` and then neither ends nor sends anything more. */
const stalling = (chunks: readonly string[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(text.encode(chunk));
  }
});

describe("SSE parser", () => {
  it("dispatches a CR-terminated frame without waiting for another chunk", () => {
    const frames: RemoteSseFrame[] = [];
    const parser = new RemoteSseParser((frame) => frames.push(frame));
    parser.push("id: 7\revent: studio.end\rdata: {}\r\r");
    expect(frames).toEqual([{ id: "7", event: "studio.end", data: "{}" }]);
  });

  it("keeps a split CRLF inside a multi-line frame even across empty chunks", () => {
    const frames: RemoteSseFrame[] = [];
    const parser = new RemoteSseParser((frame) => frames.push(frame));
    parser.push("data: first\r");
    parser.push("");
    parser.push("\ndata: second\r\n\r\n");
    expect(frames).toEqual([{ id: undefined, event: "message", data: "first\nsecond" }]);
  });

  it("parses frames split anywhere, with CRLF, multi-line data and comments", () => {
    const frames: RemoteSseFrame[] = [];
    let comments = 0;
    const parser = new RemoteSseParser((frame) => frames.push(frame), () => { comments += 1; });
    const body = "id: 1\r\nevent: a\r\ndata: {\"x\":\r\ndata: 1}\r\n\r\n: hb\n\nevent: studio.replayed\ndata: {}\n\nid: 2\ndata: plain\n\n";
    for (const char of body) parser.push(char);
    expect(frames).toEqual([
      { id: "1", event: "a", data: "{\"x\":\n1}" }, { id: undefined, event: "studio.replayed", data: "{}" }, { id: "2", event: "message", data: "plain" }
    ]);
    expect(comments).toBe(1);
  });
});

describe("run streams", () => {
  it("runs.stream starts a background run and reads it in stream modes until studio.end", async () => {
    const seen: Array<{ method: string; url: string; headers: Headers; credentials: RequestCredentials | undefined }> = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      seen.push({ method: init?.method ?? "GET", url: input, headers: new Headers(init?.headers), credentials: init?.credentials });
      if (init?.method === "POST") return new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t1" }), { status: 202 });
      return new Response([
        "event: studio.replayed\ndata: {\"kind\":\"studio.replayed\",\"runId\":\"r1\",\"threadId\":null,\"lastEventId\":null}\n\n",
        "id: 1\nevent: values\ndata: {\"mode\":\"values\",\"runId\":\"r1\",\"seq\":1,\"ns\":[],\"data\":{\"checkpointId\":\"c1\",\"superstep\":0,\"values\":{}}}\n\n",
        ": hb\n\n",
        "event: updates\ndata: {\"mode\":\"updates\",\"runId\":\"r1\",\"seq\":2,\"ns\":[],\"data\":{\"answer\":\"hi\"}}\n\n",
        "id: 2\nevent: values\ndata: {\"mode\":\"values\",\"runId\":\"r1\",\"seq\":2,\"ns\":[],\"data\":{\"checkpointId\":\"c2\",\"superstep\":1,\"values\":{\"answer\":\"hi\"}}}\n\n",
        "event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n",
        "id: 9\nevent: values\ndata: {}\n\n"
      ].join(""), SSE);
    };
    const client = connect(BASE, { token: TOKEN, fetch });
    const stream = await client.runs.stream({ input: "hi" }, { threadId: "t1", streamMode: ["values", "updates"] });
    expect(stream.run).toMatchObject({ id: "r1", status: "running" });
    const parts = await drain(stream);
    expect(parts.map((part) => [part.event, part.id])).toEqual([
      ["studio.replayed", undefined], ["values", "1"], ["updates", undefined], ["values", "2"], ["studio.end", undefined]
    ]);
    expect(parts[3]!.data).toMatchObject({ mode: "values", seq: 2, data: { values: { answer: "hi" } } });
    expect(parts.at(-1)!.data).toEqual({ kind: "studio.end", runId: "r1", status: "succeeded" });
    expect(stream.lastEventId()).toBe("2");
    expect(seen.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://agent.example/studio/v1/threads/t1/runs",
      "GET https://agent.example/studio/v1/runs/r1/stream?streamMode=values,updates"
    ]);
    expect(seen[0]!.headers.get("prefer")).toBe("respond-async");
    const read = seen[1]!;
    expect(read.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(read.headers.get("accept")).toBe("text/event-stream");
    expect(read.headers.get("last-event-id")).toBeNull();
    expect(read.credentials).toBe("omit");
  });

  it("joinStream reads a run that already started: raw events, or modes without subgraphs from an id", async () => {
    const seen: Array<{ url: string; lastEventId: string | null }> = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url: input, lastEventId: new Headers(init?.headers).get("last-event-id") });
      return new Response("id: 6\nevent: workflow.completed\ndata: {\"kind\":\"workflow.completed\"}\n\nevent: studio.end\ndata: {}\n\n", SSE);
    };
    const client = connect(BASE, { token: TOKEN, fetch });
    const raw = await drain(client.runs.joinStream("r 1"));
    expect(raw.map((part) => part.event)).toEqual(["workflow.completed", "studio.end"]);
    await drain(client.runs.joinStream("r1", { streamMode: "messages", subgraphs: false, lastEventId: "5" }));
    expect(seen).toEqual([
      { url: `${BASE}/studio/v1/runs/r%201/stream`, lastEventId: null },
      { url: `${BASE}/studio/v1/runs/r1/stream?streamMode=messages&subgraphs=false`, lastEventId: "5" }
    ]);
  });

  it("a dropped stream reconnects with Last-Event-ID and reads only what it had not seen", async () => {
    const lastIds: Array<string | null> = [];
    const bodies = [
      "id: 1\nevent: e\ndata: {}\n\nid: 2\nevent: e\ndata: {}\n\n",
      "id: 3\nevent: e\ndata: {}\n\nevent: studio.end\ndata: {\"kind\":\"studio.end\"}\n\n"
    ];
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      lastIds.push(new Headers(init?.headers).get("last-event-id"));
      return new Response(bodies.shift() ?? "", SSE);
    };
    const stream = connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r1", { reconnectDelayMs: 1 });
    const parts = await drain(stream);
    expect(parts.map((part) => part.id)).toEqual(["1", "2", "3", undefined]);
    expect(lastIds).toEqual([null, "2"]);
    expect(stream.lastEventId()).toBe("3");
  });

  it("a refused stream is a RemoteAgentError and is not retried", async () => {
    let served = 0;
    const fetch = async (): Promise<Response> => {
      served += 1;
      return new Response(JSON.stringify({ error: { code: "not_found", message: "run r9 was not found" } }), { status: 404 });
    };
    const stream = connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r9", { reconnectDelayMs: 1 });
    await expect(drain(stream)).rejects.toMatchObject({ name: "RemoteAgentError", status: 404, code: "not_found" });
    expect(served).toBe(1);
  });

  it("on a reconnect, a 502, 503 or 504 (a proxy while the server restarts) is a drop that counts against maxReconnects; on the first connection it is a refusal", async () => {
    const lastIds: Array<string | null> = [];
    const answers: Array<() => Response> = [
      () => new Response("id: 1\nevent: e\ndata: {}\n\n", SSE),
      () => new Response("<html>Bad Gateway</html>", { status: 502 }),
      () => new Response("", { status: 503 }),
      () => new Response("<html>Gateway Timeout</html>", { status: 504 }),
      () => new Response("id: 2\nevent: e\ndata: {}\n\nevent: studio.end\ndata: {}\n\n", SSE)
    ];
    const redeploying = async (_input: string, init?: RequestInit): Promise<Response> => {
      lastIds.push(new Headers(init?.headers).get("last-event-id"));
      const answer = answers.shift();
      if (answer === undefined) throw new Error("no more answers");
      return answer();
    };
    const parts = await drain(connect(BASE, { token: TOKEN, fetch: redeploying }).runs.joinStream("r1", { reconnectDelayMs: 1, maxReconnects: 4 }));
    expect(parts.map((part) => part.id)).toEqual(["1", "2", undefined]);
    expect(lastIds).toEqual([null, "1", "1", "1", "1"]);

    let served = 0;
    const restarting = async (): Promise<Response> => {
      served += 1;
      return served === 1 ? new Response("id: 1\nevent: e\ndata: {}\n\n", SSE) : new Response("", { status: 503 });
    };
    const failing = connect(BASE, { token: TOKEN, fetch: restarting }).runs.joinStream("r1", { reconnectDelayMs: 1, maxReconnects: 2 });
    await expect(drain(failing)).rejects.toMatchObject({ name: "RemoteAgentError", code: "stream_dropped", details: { lastEventId: "1" } });
    expect(served).toBe(3);

    let first = 0;
    const down = async (): Promise<Response> => { first += 1; return new Response("<html>Bad Gateway</html>", { status: 502 }); };
    await expect(drain(connect(BASE, { token: TOKEN, fetch: down }).runs.joinStream("r1", { reconnectDelayMs: 1 })))
      .rejects.toMatchObject({ name: "RemoteAgentError", status: 502, code: "http_502" });
    expect(first).toBe(1);
  });

  it("a studio.error frame ends the stream with stream_failed after what came before it", async () => {
    let served = 0;
    const fetch = async (): Promise<Response> => {
      served += 1;
      return new Response("id: 1\nevent: e\ndata: {}\n\nevent: studio.error\ndata: {\"kind\":\"studio.error\",\"runId\":\"r1\",\"error\":\"the run log could not be read\"}\n\n", SSE);
    };
    const stream = connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r1", { reconnectDelayMs: 1 });
    const parts: RemoteStreamPart[] = [];
    const reading = (async () => { for await (const part of stream) parts.push(part); })();
    await expect(reading).rejects.toMatchObject({ name: "RemoteAgentError", code: "stream_failed" });
    await expect(reading).rejects.toThrow(/the run log could not be read/);
    expect(parts.map((part) => part.id)).toEqual(["1"]);
    expect(served).toBe(1);
  });

  it("outlives any number of drops that each delivered something; drops that deliver nothing give up", async () => {
    let served = 0;
    const delivering = async (): Promise<Response> => {
      served += 1;
      return new Response(served > 25 ? "event: studio.end\ndata: {}\n\n" : `id: ${served}\nevent: e\ndata: {}\n\n`, SSE);
    };
    await drain(connect(BASE, { token: TOKEN, fetch: delivering }).runs.joinStream("r1", { reconnectDelayMs: 1, maxReconnects: 3 }));
    expect(served).toBe(26);
    let empty = 0;
    const silent = async (): Promise<Response> => { empty += 1; return new Response("", SSE); };
    const stream = connect(BASE, { token: TOKEN, fetch: silent }).runs.joinStream("r1", { reconnectDelayMs: 1, maxReconnects: 3 });
    await expect(drain(stream)).rejects.toMatchObject({ name: "RemoteAgentError", code: "stream_dropped" });
    expect(empty).toBe(4);
  });

  it("drops a connection that sends nothing, not even a heartbeat, and resumes after the last id; an unanswered fetch too", async () => {
    const lastIds: Array<string | null> = [];
    let served = 0;
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      lastIds.push(new Headers(init?.headers).get("last-event-id"));
      served += 1;
      // The first request is never answered, the second stalls after one frame, the third ends.
      if (served === 1) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
      if (served === 2) return new Response(stalling(["id: 1\nevent: e\ndata: {}\n\n"]), SSE);
      return new Response("id: 2\nevent: e\ndata: {}\n\nevent: studio.end\ndata: {}\n\n", SSE);
    };
    const stream = connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r1", { reconnectDelayMs: 1, idleTimeoutMs: 40 });
    const parts = await drain(stream);
    expect(parts.map((part) => part.id).filter((id) => id !== undefined)).toEqual(["1", "2"]);
    expect(lastIds).toEqual([null, null, "1"]);
  });

  it("keeps a connection whose heartbeats arrive", async () => {
    let served = 0;
    const fetch = async (): Promise<Response> => {
      served += 1;
      // Seven heartbeats 15 ms apart (105 ms in all, well past the 40 ms watchdog), then the end.
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let beat = 0; beat < 7; beat += 1) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            controller.enqueue(text.encode(": hb\n\n"));
          }
          controller.enqueue(text.encode("event: studio.end\ndata: {}\n\n"));
          controller.close();
        }
      });
      return new Response(body, SSE);
    };
    const parts = await drain(connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r1", { reconnectDelayMs: 1, idleTimeoutMs: 40 }));
    expect(parts.map((part) => part.event)).toEqual(["studio.end"]);
    expect(served).toBe(1);
  });

  it("close() while a connection stalls ends the stream without a reconnect; so does the caller's signal", async () => {
    let served = 0;
    const fetch = async (): Promise<Response> => { served += 1; return new Response(stalling(["id: 1\nevent: e\ndata: {}\n\n"]), SSE); };
    const client = connect(BASE, { token: TOKEN, fetch });
    const closed = client.runs.joinStream("r1", { reconnectDelayMs: 1, idleTimeoutMs: 1_000 });
    setTimeout(() => closed.close(), 20);
    expect((await drain(closed)).map((part) => part.id)).toEqual(["1"]);
    expect(served).toBe(1);
    const controller = new AbortController();
    const stopped = client.runs.joinStream("r1", { reconnectDelayMs: 1, idleTimeoutMs: 1_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect((await drain(stopped)).map((part) => part.id)).toEqual(["1"]);
    expect(served).toBe(2);
  });

  it("a stream is read once", async () => {
    const fetch = async (): Promise<Response> => new Response("event: studio.end\ndata: {}\n\n", SSE);
    const stream = connect(BASE, { token: TOKEN, fetch }).runs.joinStream("r1");
    await drain(stream);
    expect(() => stream[Symbol.asyncIterator]()).toThrow(/once/);
  });
});

describe("thread streams", () => {
  it("stay open past a run's end, resume with run-qualified ids, and stop when the reader breaks", async () => {
    const seen: Array<{ url: string; lastEventId: string | null }> = [];
    const bodies = [
      "id: r1:1\nevent: workflow.started\ndata: {\"runId\":\"r1\",\"seq\":1,\"event\":{}}\n\nevent: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n",
      "id: r2:1\nevent: workflow.started\ndata: {\"runId\":\"r2\",\"seq\":1,\"event\":{}}\n\n"
    ];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      seen.push({ url: input, lastEventId: new Headers(init?.headers).get("last-event-id") });
      return new Response(bodies.shift() ?? "", SSE);
    };
    const stream = connect(BASE, { token: TOKEN, fetch }).threads.stream("t1", { reconnectDelayMs: 1 });
    const ids: Array<string | undefined> = [];
    for await (const part of stream) {
      ids.push(part.id);
      if (part.id === "r2:1") break;
    }
    expect(ids).toEqual(["r1:1", undefined, "r2:1"]);
    expect(seen).toEqual([
      { url: `${BASE}/studio/v1/threads/t1/stream`, lastEventId: null },
      { url: `${BASE}/studio/v1/threads/t1/stream`, lastEventId: "r1:1" }
    ]);
    expect(stream.lastEventId()).toBe("r2:1");
  });

  it("yield one run's studio.error and go on: the server keeps a thread stream open past it", async () => {
    const fetch = async (): Promise<Response> => new Response([
      "event: studio.error\ndata: {\"kind\":\"studio.error\",\"runId\":\"r1\",\"error\":\"the run log could not be read\"}\n\n",
      "id: r2:1\nevent: workflow.started\ndata: {\"runId\":\"r2\",\"seq\":1,\"event\":{}}\n\n"
    ].join(""), SSE);
    const stream = connect(BASE, { token: TOKEN, fetch }).threads.stream("t1", { reconnectDelayMs: 1 });
    const events: string[] = [];
    for await (const part of stream) {
      events.push(part.event);
      if (part.id === "r2:1") break;
    }
    expect(events).toEqual(["studio.error", "workflow.started"]);
  });
});
