// The run stream store resumes a waiting thread with LangGraph's `submit(undefined, { command: { resume, update, goto } })` and its
// `resume(value)` shorthand, through the client's own `runs.stream(..., { command, threadId })`. No server runs: a fake
// fetch answers the run start, the run streams, the interrupt list and the resolve, as stream-store.test.ts does.
import { describe, expect, it } from "vitest";
import { connect, createRunStreamStore, RemoteAgentError, type RunStreamStore } from "./index.js";

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };

type Route = () => Response | Promise<Response>;
interface Seen { readonly call: string; readonly body: unknown; readonly key: string | null }

function server(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${input.slice(BASE.length)}`;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    seen.push({ call, body, key: new Headers(init?.headers).get("idempotency-key") });
    const route = routes[call];
    return route === undefined ? new Response(JSON.stringify({ error: { code: "not_found", message: call } }), { status: 404 }) : route();
  };
  return { seen, calls: () => seen.map((entry) => entry.call), client: connect(BASE, { token: "test-token", fetch }) };
}

const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status });
const sse = (...frames: string[]) => () => new Response(frames.join(""), SSE);
const frame = (id: string, mode: string, data: unknown, runId: string) =>
  `id: ${id}\nevent: ${mode}\ndata: ${JSON.stringify({ mode, runId, seq: 1, ns: [], data })}\n\n`;
const piece = (text: string, callId: string) => ({ nodeId: "answer", text, model: "m1", turn: 1, callId });
const values = (state: Record<string, unknown>) => ({ checkpointId: "c", superstep: 0, values: state });
const end = (status: string, runId: string) => `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId, status })}\n\n`;
const PENDING = { id: "i1", runId: "r1", threadId: "t1", status: "pending", kind: "question", prompt: "Which colour?" };
const FIRST = "GET /studio/v1/runs/r1/stream?streamMode=messages,values";
const RESUMED = "GET /studio/v1/runs/r2/stream?streamMode=messages,values";
const LIST = "GET /studio/v1/interrupts?status=pending&threadId=t1";
const RESOLVE = "POST /studio/v1/interrupts/i1/resolve";

/** A thread whose first run stops to wait, and whose resumed run (r2) streams to its end. */
function waitingThread() {
  return server({
    "POST /studio/v1/threads/t1/runs": json({ id: "r1", status: "running", threadId: "t1" }, 202),
    [FIRST]: sse(frame("1", "messages", piece("Asking", "c1"), "r1"), frame("2", "values", values({ asked: true })), end("waiting", "r1")),
    "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [PENDING], pending: 1, lastEventId: null }),
    [LIST]: json({ interrupts: [PENDING] }),
    [RESOLVE]: json({ run: { id: "r2", status: "running", threadId: "t1" } }),
    [RESUMED]: sse(frame("3", "messages", piece("Blue it is", "c2"), "r2"), frame("4", "values", values({ asked: true, answer: "blue" })), end("succeeded", "r2"))
  });
}

async function waiting(store: RunStreamStore): Promise<void> {
  await store.submit("start");
  expect(store.getSnapshot()).toMatchObject({ interrupt: PENDING, runId: "r1", isLoading: false, error: null });
}

describe("run stream store: command resume", () => {
  it("submit(undefined, { command: { resume } }) resumes the waiting thread and streams the resumed run into the same store", async () => {
    const { seen, calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    const before = calls().length;
    await store.submit(undefined, { command: { resume: "blue" } });
    expect(calls().slice(before)).toEqual([LIST, RESOLVE, RESUMED]);
    expect(seen.find((entry) => entry.call === RESOLVE)?.body).toEqual({ decision: "answer", answer: "blue" });
    const snapshot = store.getSnapshot();
    expect(snapshot).toMatchObject({ interrupt: null, runId: "r2", threadId: "t1", isLoading: false, error: null, lastEventId: "4" });
    expect(snapshot.values).toEqual({ asked: true, answer: "blue" });
    expect(snapshot.messages.map((message) => [message.runId, message.text])).toEqual([["r1", "Asking"], ["r2", "Blue it is"]]);
  });

  it("a command resume accepts null as the input, the thread from the options, and an idempotency key", async () => {
    const { seen, calls, client } = waitingThread();
    const store = createRunStreamStore(client);
    await store.submit(null, { command: { resume: { colour: "blue" } }, threadId: "t1", idempotencyKey: "resume-1" });
    expect(calls()).toEqual([LIST, RESOLVE, RESUMED]);
    expect(seen.find((entry) => entry.call === RESOLVE)).toMatchObject({ body: { decision: "answer", answer: { colour: "blue" } }, key: "resume-1" });
    expect(store.getSnapshot()).toMatchObject({ runId: "r2", threadId: "t1", error: null });
  });

  it("resume(value) is submit(undefined, { command: { resume: value } })", async () => {
    const { seen, calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    const before = calls().length;
    await store.resume("blue");
    expect(calls().slice(before)).toEqual([LIST, RESOLVE, RESUMED]);
    expect(seen.find((entry) => entry.call === RESOLVE)?.body).toEqual({ decision: "answer", answer: "blue" });
    expect(store.getSnapshot()).toMatchObject({ interrupt: null, runId: "r2", error: null });
  });

  it("a command resume does not look the assistant's entry up, and sends no entry or assistant", async () => {
    const { calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1", assistant: "a1" });
    await store.resume("blue");
    expect(calls()).toEqual([LIST, RESOLVE, RESUMED]);
  });

  it.each([
    ["no thread id in the store or the options", undefined, { command: { resume: "blue" } }, "command needs a thread id (options.threadId)"],
    ["a non-null input", "hello", { command: { resume: "blue" } }, "Send input or command, not both"],
    ["a goto Send without its input", undefined, { command: { resume: "blue", goto: { node: "x" } } }, "command.goto is a node name"],
    ["a command with none of resume, update and goto", undefined, { command: {} }, "command needs resume, update or goto"],
    ["another run field beside the command", undefined, { command: { resume: "blue" }, config: { a: 1 } }, "these run fields do not apply: config"]
  ] as const)("refuses %s before any request, with the client's own refusal as the error", async (_case, input, options, message) => {
    const { seen, client } = server({});
    const threadless = _case.startsWith("no thread");
    const store = createRunStreamStore(client, threadless ? {} : { threadId: "t1" });
    await (store.submit as (input: unknown, options: unknown) => Promise<void>)(input, options);
    const { error, isLoading, runId } = store.getSnapshot();
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect((error as RemoteAgentError).code).toBe("invalid_request");
    expect((error as Error).message).toContain(message);
    expect({ isLoading, runId }).toEqual({ isLoading: false, runId: null });
    expect(seen).toEqual([]);
  });

  it("a command with update and goto goes in the thread's run request, and the run the server resumed streams into the store", async () => {
    let starts = 0;
    const { seen, calls, client } = server({
      "POST /studio/v1/threads/t1/runs": () => json({ id: ++starts === 1 ? "r1" : "r2", status: "running", threadId: "t1" }, 202)(),
      [FIRST]: sse(frame("1", "messages", piece("Asking", "c1"), "r1"), end("waiting", "r1")),
      "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [PENDING], pending: 1, lastEventId: null }),
      [RESUMED]: sse(frame("2", "values", values({ answer: "blue", note: "n" }), "r2"), end("succeeded", "r2"))
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    const before = calls().length;
    await store.submit(undefined, { command: { resume: "blue", update: { note: "n" }, goto: ["late", { node: "side", input: 1 }] }, idempotencyKey: "k1" });
    expect(calls().slice(before)).toEqual(["POST /studio/v1/threads/t1/runs", RESUMED]);
    expect(seen.at(-2)).toMatchObject({ body: { command: { resume: "blue", update: { note: "n" }, goto: ["late", { node: "side", input: 1 }] } }, key: "k1" });
    expect(store.getSnapshot()).toMatchObject({ runId: "r2", interrupt: null, error: null, values: { answer: "blue", note: "n" } });
  });

  it("a plain submit after a resume starts a new run on the same thread, as before", async () => {
    const { calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1" });
    await store.resume("blue");
    await store.submit("again");
    expect(calls().slice(-3)).toEqual(["POST /studio/v1/threads/t1/runs", FIRST, "GET /studio/v1/interrupts?runId=r1"]);
  });

  it("a resume that keeps the waiting run's id replays its earlier messages without doubling them", async () => {
    let opened = 0;
    const { calls, client } = server({
      "POST /studio/v1/threads/t1/runs": json({ id: "r1", status: "running", threadId: "t1" }, 202),
      [FIRST]: () => (++opened === 1
        ? sse(frame("1", "messages", piece("Asking", "c1"), "r1"), end("waiting", "r1"))
        : sse(frame("1", "messages", piece("Asking", "c1"), "r1"), frame("2", "messages", piece("Done", "c2"), "r1"),
          frame("3", "values", values({ answer: "blue" }), "r1"), end("succeeded", "r1")))(),
      "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [PENDING], pending: 1, lastEventId: null }),
      [LIST]: json({ interrupts: [PENDING] }),
      [RESOLVE]: json({ run: { id: "r1", status: "running", threadId: "t1" } })
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    await store.resume("blue");
    expect(calls().slice(-3)).toEqual([LIST, RESOLVE, FIRST]);
    expect(store.getSnapshot()).toMatchObject({ runId: "r1", interrupt: null, error: null, values: { answer: "blue" } });
    expect(store.getSnapshot().messages.map((message) => message.text)).toEqual(["Asking", "Done"]);
  });

  it.each([
    ["an update that is not an object", { command: { resume: "x", update: "a" } }],
    ["a command with none of resume, update and goto", { command: {} }]
  ] as const)("keeps the pending interrupt when the client refuses %s", async (_case, options) => {
    const { client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    await (store.submit as (input: unknown, options: unknown) => Promise<void>)(undefined, options);
    expect(store.getSnapshot()).toMatchObject({ interrupt: PENDING, isLoading: false });
    expect(store.getSnapshot().error).toBeInstanceOf(RemoteAgentError);
  });

  it("keeps the pending interrupt when the server refuses the answer", async () => {
    const { client } = server({
      "POST /studio/v1/threads/t1/runs": json({ id: "r1", status: "running", threadId: "t1" }, 202),
      [FIRST]: sse(end("waiting", "r1")),
      "GET /studio/v1/interrupts?runId=r1": json({ interrupts: [PENDING], pending: 1, lastEventId: null }),
      [LIST]: json({ interrupts: [PENDING] }),
      [RESOLVE]: json({ error: { code: "invalid_answer", message: "The answer does not match the question" } }, 400)
    });
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    await store.resume(42);
    expect(store.getSnapshot()).toMatchObject({ interrupt: PENDING, isLoading: false, runId: "r1" });
    expect((store.getSnapshot().error as RemoteAgentError).status).toBe(400);
  });

  it("two overlapping resumes of one thread answer once and stream the resumed run", async () => {
    const { calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t1" });
    await waiting(store);
    const before = calls().length;
    await Promise.all([store.resume("blue"), store.resume("blue")]);
    expect(calls().slice(before)).toEqual([LIST, RESOLVE, RESUMED]);
    expect(store.getSnapshot()).toMatchObject({ runId: "r2", interrupt: null, error: null, isLoading: false, values: { asked: true, answer: "blue" } });
  });

  it("reads the command once, so a non-enumerable or changing command is sent as the resume", async () => {
    for (const make of [
      () => Object.defineProperty({ threadId: "t1" }, "command", { value: { resume: "blue" }, enumerable: false }),
      () => { let reads = 0; return { threadId: "t1", get command() { reads += 1; return reads === 1 ? { resume: "blue" } : undefined; } }; }
    ]) {
      const { seen, calls, client } = waitingThread();
      const store = createRunStreamStore(client);
      await (store.submit as (input: unknown, options: unknown) => Promise<void>)(undefined, make());
      expect(calls()).toEqual([LIST, RESOLVE, RESUMED]);
      expect(seen.find((entry) => entry.call === RESOLVE)?.body).toEqual({ decision: "answer", answer: "blue" });
    }
  });

  it("resume(value, options) passes the thread and the idempotency key", async () => {
    const { seen, calls, client } = waitingThread();
    await createRunStreamStore(client).resume("blue", { threadId: "t1", idempotencyKey: "k" });
    expect(calls()).toEqual([LIST, RESOLVE, RESUMED]);
    expect(seen.find((entry) => entry.call === RESOLVE)?.key).toBe("k");
  });

  it("the thread in the options wins over the store's thread", async () => {
    const { calls, client } = waitingThread();
    const store = createRunStreamStore(client, { threadId: "t0" });
    await store.resume("blue", { threadId: "t1" });
    expect(calls()[0]).toBe(LIST);
  });
});
