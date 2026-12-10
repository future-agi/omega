// The run stream store: a deployed agent's runs as an immutable snapshot that changes as frames arrive. No server
// runs: a fake fetch answers the run start, the run stream (SSE bodies, some of which stall), the cancel and the
// interrupt list, as stream.test.ts does. The frame shapes are the stream modes' own (studio-protocol stream-modes.ts).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { connect, createRunStreamStore, type RunStreamSnapshot, type RunStreamStore } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const text = new TextEncoder();

type Route = () => Response | Promise<Response>;
interface Seen { readonly call: string; readonly lastEventId: string | null; readonly body: unknown }

/** A fake agent server: each route answers `METHOD /path?query`; any other request is a 404. */
function server(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${input.slice(BASE.length)}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    seen.push({ call, lastEventId: new Headers(init?.headers).get("last-event-id"), body });
    const route = routes[call];
    return route === undefined ? new Response(JSON.stringify({ error: { code: "not_found", message: call } }), { status: 404 }) : route();
  };
  return { seen, calls: () => seen.map((entry) => entry.call), client: connect(BASE, { token: TOKEN, fetch }) };
}

const run = (id: string, threadId: string | null) => () => new Response(JSON.stringify({ id, status: "running", threadId }), { status: 202 });
const sse = (...frames: string[]) => () => new Response(frames.join(""), SSE);
/** A body that sends `frames` and then neither ends nor sends anything more. */
const stalling = (...frames: string[]) => () => new Response(new ReadableStream<Uint8Array>({
  start(controller) { for (const frame of frames) controller.enqueue(text.encode(frame)); }
}), SSE);
const frame = (id: string | undefined, mode: string, data: unknown, runId = "r1") =>
  `${id === undefined ? "" : `id: ${id}\n`}event: ${mode}\ndata: ${JSON.stringify({ mode, runId, seq: 1, ns: [], data })}\n\n`;
const piece = (textPiece: string | null, extra: Record<string, unknown> = {}) =>
  ({ nodeId: "answer", text: textPiece, model: "m1", turn: 1, callId: "c1", ...extra });
const values = (state: Record<string, unknown>) => ({ checkpointId: "c", superstep: 0, values: state });
const end = (status: string, runId = "r1") => `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId, status })}\n\n`;
const REPLAYED = "event: studio.replayed\ndata: {\"kind\":\"studio.replayed\",\"runId\":\"r1\",\"threadId\":null,\"lastEventId\":null}\n\n";
const STREAM = "GET /studio/v1/runs/r1/stream?streamMode=messages,values";

/** Every snapshot the store notified its subscribers of, in order. */
function record(store: RunStreamStore): RunStreamSnapshot[] {
  const seen: RunStreamSnapshot[] = [];
  store.subscribe(() => { seen.push(store.getSnapshot()); });
  return seen;
}

/** Resolves once the store's snapshot satisfies `test`. */
function until(store: RunStreamStore, test: (snapshot: RunStreamSnapshot) => boolean): Promise<RunStreamSnapshot> {
  return new Promise((resolve) => {
    if (test(store.getSnapshot())) { resolve(store.getSnapshot()); return; }
    const stop = store.subscribe(() => {
      if (test(store.getSnapshot())) { stop(); resolve(store.getSnapshot()); }
    });
  });
}

describe("run stream store", () => {
  it("starts empty and idle, and sends nothing until a run is submitted", () => {
    const { seen, client } = server({});
    const store = createRunStreamStore(client, { threadId: "t1" });
    expect(store.getSnapshot()).toEqual({
      messages: [], values: null, isLoading: false, error: null, threadId: "t1", runId: null, lastEventId: null, interrupt: null
    });
    expect(store.getSnapshot()).toBe(store.getSnapshot());
    expect(Object.isFrozen(store.getSnapshot())).toBe(true);
    expect(seen).toEqual([]);
  });

  it("submit streams a run: loading, messages joined by call and turn, values replaced, then done", async () => {
    const { seen, calls, client } = server({
      "POST /studio/v1/threads/t1/runs": run("r1", "t1"),
      [STREAM]: sse(
        REPLAYED,
        frame("1", "messages", piece("Hel")),
        frame("2", "values", values({ answer: "Hel" })),
        ": hb\n\n",
        frame("3", "messages", piece("lo")),
        frame("4", "messages", piece("Bye", { nodeId: "closer", callId: "c2", model: null })),
        frame("5", "values", values({ answer: "Hello" })),
        end("succeeded")
      )
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    const snapshots = record(store);
    const submitted = store.submit("hi");
    expect(store.getSnapshot()).toMatchObject({ isLoading: true, error: null });
    await submitted;
    expect(store.getSnapshot()).toEqual({
      messages: [
        { id: "r1:answer:c1:1", runId: "r1", nodeId: "answer", model: "m1", turn: 1, callId: "c1", text: "Hello" },
        { id: "r1:closer:c2:1", runId: "r1", nodeId: "closer", model: null, turn: 1, callId: "c2", text: "Bye" }
      ],
      values: { answer: "Hello" }, isLoading: false, error: null, threadId: "t1", runId: "r1", lastEventId: "5", interrupt: null
    });
    expect(snapshots.some((snapshot) => snapshot.isLoading && snapshot.messages[0]?.text === "Hel" && snapshot.values?.answer === "Hel")).toBe(true);
    expect(calls()).toEqual(["POST /studio/v1/threads/t1/runs", STREAM]);
    expect(seen[0]!.body).toEqual({ input: "hi" });
    expect(seen[1]!.lastEventId).toBeNull();
  });

  it("a retracted piece withdraws the earlier pieces of its call and turn; the pieces after it are the answer", async () => {
    const { client } = server({
      "POST /studio/v1/runs": run("r1", null),
      [STREAM]: sse(
        frame("1", "messages", piece("draft")),
        frame("2", "messages", piece(null, { retracted: true })),
        frame("3", "messages", piece("Final")),
        end("succeeded")
      )
    });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    expect(store.getSnapshot().messages.map((message) => message.text)).toEqual(["Final"]);
    expect(store.getSnapshot().threadId).toBeNull();
  });

  it("looks up the assistant's entry once, and starts the next run on the thread the first one reported", async () => {
    const { seen, calls, client } = server({
      "GET /studio/v1/presets/a1": () => new Response(JSON.stringify({ id: "a1", entryId: "support" })),
      "POST /studio/v1/runs": run("r1", "t9"),
      "POST /studio/v1/threads/t9/runs": run("r2", "t9"),
      "GET /studio/v1/runs/r1/stream?streamMode=values": sse(end("succeeded")),
      "GET /studio/v1/runs/r2/stream?streamMode=values": sse(end("succeeded", "r2"))
    });
    const store = createRunStreamStore(client, { assistant: "a1", streamMode: ["values"] });
    await store.submit("one", { metadata: { from: "test" } });
    expect(store.getSnapshot()).toMatchObject({ threadId: "t9", runId: "r1", error: null });
    await store.submit("two");
    expect(store.getSnapshot()).toMatchObject({ threadId: "t9", runId: "r2", error: null });
    expect(calls()).toEqual([
      "GET /studio/v1/presets/a1", "POST /studio/v1/runs", "GET /studio/v1/runs/r1/stream?streamMode=values",
      "POST /studio/v1/threads/t9/runs", "GET /studio/v1/runs/r2/stream?streamMode=values"
    ]);
    expect(seen[1]!.body).toEqual({ input: "one", entry: "support", preset: { id: "a1" }, metadata: { from: "test" } });
    expect(seen[3]!.body).toEqual({ input: "two", entry: "support", preset: { id: "a1" } });
  });

  it("a refused start is the snapshot's error, and is not retried", async () => {
    const { calls, client } = server({
      "POST /studio/v1/threads/t1/runs": () => new Response(JSON.stringify({ error: { code: "thread_busy", message: "busy" } }), { status: 409 })
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    await expect(store.submit("hi")).resolves.toBeUndefined();
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, runId: null, error: { name: "RemoteAgentError", status: 409, code: "thread_busy" } });
    expect(calls()).toEqual(["POST /studio/v1/threads/t1/runs"]);
  });

  it("a studio.error frame is the snapshot's error after what came before it; the stream is read once", async () => {
    const { calls, client } = server({
      "POST /studio/v1/runs": run("r1", null),
      [STREAM]: sse(frame("1", "values", values({ step: 1 })), "event: studio.error\ndata: {\"kind\":\"studio.error\",\"runId\":\"r1\",\"error\":\"lost\"}\n\n")
    });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, values: { step: 1 }, lastEventId: "1", error: { code: "stream_failed" } });
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM]);
  });

  it("a new submit clears the last error and interrupt", async () => {
    let starts = 0;
    const { client } = server({
      "POST /studio/v1/runs": () => (starts += 1) === 1 ? new Response("{}", { status: 500 }) : run("r1", null)(),
      [STREAM]: sse(end("succeeded"))
    });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    expect(store.getSnapshot().error).not.toBeNull();
    await store.submit("hi");
    expect(store.getSnapshot()).toMatchObject({ error: null, interrupt: null, runId: "r1", isLoading: false });
    expect(starts).toBe(2);
  });

  it("stop() closes the stream and sends one cancel; a second stop sends nothing", async () => {
    const { calls, client } = server({
      "POST /studio/v1/runs": run("r1", null),
      [STREAM]: stalling(frame("1", "messages", piece("Hel"))),
      "POST /studio/v1/runs/r1/cancel": () => new Response(JSON.stringify({ id: "r1", status: "cancelled", threadId: null }))
    });
    const store = createRunStreamStore(client);
    const submitted = store.submit("hi");
    await until(store, (snapshot) => snapshot.messages.length === 1);
    await Promise.all([store.stop(), store.stop()]);
    await store.stop();
    await submitted;
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: null, runId: "r1", lastEventId: "1" });
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM, "POST /studio/v1/runs/r1/cancel"]);
  });

  it("a stop while the start is in flight cancels the run once it answers and never reads its stream", async () => {
    let answer: () => void = () => undefined;
    const { calls, client } = server({
      "POST /studio/v1/runs": () => new Promise<Response>((resolve) => { answer = () => resolve(run("r1", null)()); }),
      "POST /studio/v1/runs/r1/cancel": () => new Response(JSON.stringify({ id: "r1", status: "cancelled", threadId: null }))
    });
    const store = createRunStreamStore(client);
    const submitted = store.submit("hi");
    await vi.waitFor(() => { expect(calls()).toHaveLength(1); });
    await store.stop();
    expect(store.getSnapshot().isLoading).toBe(false);
    answer();
    await submitted;
    expect(calls()).toEqual(["POST /studio/v1/runs", "POST /studio/v1/runs/r1/cancel"]);
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: null });
  });

  it("stop() after the run ended sends nothing", async () => {
    const { calls, client } = server({ "POST /studio/v1/runs": run("r1", null), [STREAM]: sse(end("succeeded")) });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    await store.stop();
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM]);
  });

  it("join() re-attaches to a running run after lastEventId, as after a reload, and starts nothing", async () => {
    const { seen, calls, client } = server({
      [STREAM]: sse(frame("6", "messages", piece("lo")), frame("7", "values", values({ answer: "Hello" })), end("succeeded"))
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    const joined = store.join("r1", "5");
    expect(store.getSnapshot()).toMatchObject({ isLoading: true, runId: "r1", lastEventId: "5" });
    await joined;
    expect(calls()).toEqual([STREAM]);
    expect(seen[0]!.lastEventId).toBe("5");
    expect(store.getSnapshot()).toMatchObject({
      isLoading: false, error: null, runId: "r1", threadId: "t1", lastEventId: "7", values: { answer: "Hello" },
      messages: [{ id: "r1:answer:c1:1", text: "lo" }]
    });
  });

  it("join() without lastEventId reads the run from its start and does not repeat its messages", async () => {
    const body = sse(frame("1", "messages", piece("Hel")), frame("2", "messages", piece("lo")), end("succeeded"));
    const { calls, client } = server({ "POST /studio/v1/runs": run("r1", null), [STREAM]: body });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    await store.join("r1");
    expect(store.getSnapshot().messages.map((message) => message.text)).toEqual(["Hello"]);
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM, STREAM]);
  });

  it("a refused join is the snapshot's error, and is not retried", async () => {
    const { calls, client } = server({});
    const store = createRunStreamStore(client);
    await store.join("r1", "5");
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: { status: 404 } });
    expect(calls()).toEqual([STREAM]);
  });

  it("a run that stopped to wait for a person fills interrupt with its pending interrupt", async () => {
    const pending = { id: "i1", runId: "r1", kind: "approval", status: "pending", decisions: ["approve", "reject"] };
    const { calls, client } = server({
      "POST /studio/v1/runs": run("r1", null),
      [STREAM]: sse(frame("1", "values", values({ step: 1 })), end("waiting")),
      "GET /studio/v1/interrupts?runId=r1": () => new Response(JSON.stringify({ interrupts: [pending], pending: 1, lastEventId: null }))
    });
    const store = createRunStreamStore(client);
    await store.submit("hi");
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: null, interrupt: pending });
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM, "GET /studio/v1/interrupts?runId=r1"]);
  });

  it("notifies subscribers once per change, never for frames that change nothing, and stops after unsubscribe", async () => {
    const notified = async (frames: string[]): Promise<RunStreamSnapshot[]> => {
      const { client } = server({ "POST /studio/v1/runs": run("r1", null), [STREAM]: sse(...frames) });
      const store = createRunStreamStore(client);
      const snapshots = record(store);
      await store.submit("hi");
      return snapshots;
    };
    const plain = await notified([frame("1", "values", values({ a: 1 })), frame("2", "messages", piece("x")), end("succeeded")]);
    const noisy = await notified([
      REPLAYED, ": hb\n\n", frame("1", "values", values({ a: 1 })), REPLAYED, ": hb\n\n",
      frame("2", "messages", piece("x")), frame(undefined, "updates", { answer: "x" }), end("succeeded")
    ]);
    for (const snapshots of [plain, noisy]) {
      snapshots.forEach((snapshot, index) => {
        if (index > 0) expect(snapshot).not.toBe(snapshots[index - 1]);
        if (index > 0) expect(snapshot).not.toEqual(snapshots[index - 1]);
      });
      expect(snapshots.at(-1)).toMatchObject({ isLoading: false, lastEventId: "2", values: { a: 1 } });
    }
    expect(noisy.length).toBe(plain.length);

    const { client } = server({ "POST /studio/v1/runs": run("r1", null), [STREAM]: sse(end("succeeded")) });
    const store = createRunStreamStore(client);
    let calls = 0;
    const unsubscribe = store.subscribe(() => { calls += 1; });
    unsubscribe();
    await store.submit("hi");
    expect(calls).toBe(0);
  });

  it("close() ends the stream without a cancel, and the store stays usable", async () => {
    const { calls, client } = server({
      "POST /studio/v1/runs": run("r1", null),
      [STREAM]: stalling(frame("1", "messages", piece("Hel")))
    });
    const store = createRunStreamStore(client);
    const submitted = store.submit("hi");
    await until(store, (snapshot) => snapshot.messages.length === 1);
    store.close();
    await submitted;
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: null, runId: "r1", lastEventId: "1" });
    expect(calls()).toEqual(["POST /studio/v1/runs", STREAM]);
  });

  it("the package root and the client's index never import react", () => {
    for (const file of ["../index.ts", "./index.ts", "./stream-store.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/from\s+["']react["']|["']\.\.?\/react/);
    }
  });
});
