// LangGraph's `command` on runs.create, runs.wait and runs.stream: `resume` alone answers the thread's waiting interrupt;
// with `update` or `goto`, the command goes in the thread's run request. A recording fetch pins every request each call
// makes, in order; refusals make none.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteRunRequest } from "./index.js";
// The RemoteRunCommand export and its fields are checked by the typecheck, in type-tests/run-command.ts.

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const THREAD = "t 1/x";
const THREAD_RUNS = "/studio/v1/threads/t%201%2Fx/runs";
const LIST = "/studio/v1/interrupts?status=pending&threadId=t+1%2Fx";
const RESUME = { plan: "pro", seats: 3, note: "é /?#" };
const RUNNING = { id: "run 1", status: "running", threadId: THREAD, output: null };
const DONE = { id: "run 1", status: "succeeded", threadId: THREAD, output: { plan: "pro" } };
const WAITING_RUN = { id: "run 1", status: "waiting", threadId: THREAD, output: null };

const pending = (id: string, extra: Record<string, unknown> = {}) => ({
  id, runId: "run 1", threadId: THREAD, entryId: "wait-answer", workflowId: "wait-answer", kind: "wait", nodeId: "plan",
  label: null, key: "plan-change", checkpointId: "cp-1", reason: "Which plan?", input: null, answerSchema: null,
  decisions: ["answer"], status: "pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: null, resolution: null, ...extra
});
const listOf = (...interrupts: unknown[]) => ({ interrupts, pending: interrupts.length, lastEventId: null });
const resolvedWith = (run: unknown, id = "int 1") => ({ interrupt: { ...pending(id), status: "resolved" }, receipt: { id: "rcpt-1" }, run });

type Method = "create" | "wait" | "stream";
const METHODS: readonly Method[] = ["create", "wait", "stream"];

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal | undefined;
}

function recorder(answers: ReadonlyArray<Response | (() => Response)>) {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({
      url, path: url.slice(BASE.length), method: init?.method ?? "GET",
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === "string" ? init.body : undefined, signal: init?.signal ?? undefined
    });
    const next = queue.shift();
    if (next === undefined) return json(598, { error: { code: "fixture_exhausted" } });
    return typeof next === "function" ? next() : next;
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const END = 'event: studio.end\ndata: {"kind":"studio.end","runId":"run 1","status":"succeeded"}\n\n';
const sse = () => new Response(END, { status: 200, headers: { "content-type": "text/event-stream" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

// The request types accept command; casts keep these tests compiling where a refusal is the point.
const asRequest = (value: unknown): RemoteRunRequest => value as RemoteRunRequest;
type RunsCall = (request: RemoteRunRequest, options?: Record<string, unknown>) => Promise<unknown>;
const call = (client: ReturnType<typeof connect>, method: Method): RunsCall =>
  client.runs[method] as unknown as RunsCall;

async function drain(stream: unknown): Promise<unknown[]> {
  const frames: unknown[] = [];
  for await (const frame of stream as AsyncIterable<unknown>) frames.push(frame);
  return frames;
}

describe("runs with command", () => {
  it.each(METHODS)("%s without command sends exactly the requests it sent before, byte for byte", async (method) => {
    const body = { input: { q: "hi" }, metadata: { a: 1 }, interruptBefore: ["plan"] };
    const expectedBody = '{"input":{"q":"hi"},"metadata":{"a":1},"breakpoints":{"before":["plan"]}}';
    for (const request of [body, { ...body, command: undefined }]) {
      const answers = method === "stream" ? [json(202, RUNNING), sse()] : [json(method === "create" ? 202 : 200, DONE)];
      const { calls, client } = recorder(answers);
      const result = await call(client, method)(asRequest(request), { threadId: THREAD, idempotencyKey: "k1" });
      if (method === "stream") await drain(result);
      expect(calls[0]).toMatchObject({ method: "POST", path: THREAD_RUNS, body: expectedBody });
      expect(calls[0]!.headers).toEqual({
        accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "idempotency-key": "k1",
        prefer: method === "wait" ? "respond-early" : "respond-async"
      });
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual(method === "stream"
        ? [`POST ${THREAD_RUNS}`, "GET /studio/v1/runs/run%201/stream"] : [`POST ${THREAD_RUNS}`]);
    }
  });

  it("create resumes the one waiting interrupt with the resume value as its answer and returns the resumed run", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING))]);
    const signal = new AbortController().signal;
    const run = await client.runs.create({ command: { resume: RESUME } }, { threadId: THREAD, idempotencyKey: "k2", signal });
    expect(run).toEqual(RUNNING);
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`, "POST /studio/v1/interrupts/int%201/resolve"]);
    expect(calls[0]!.headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
    expect(calls[1]!.body).toBe(JSON.stringify({ decision: "answer", answer: RESUME }));
    expect(calls[1]!.headers).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
      prefer: "respond-async", "idempotency-key": "k2"
    });
    expect(calls.map((item) => item.signal)).toEqual([signal, signal]);
  });

  it.each(METHODS)("%s unwraps an object keyed by the one waiting interrupt's id and sends its value as the answer", async (method) => {
    const answers = [json(200, listOf(pending("int 1"))), json(method === "wait" ? 200 : 202, resolvedWith(method === "wait" ? DONE : RUNNING))];
    if (method === "stream") answers.push(sse());
    const { calls, client } = recorder(answers);
    const result = await call(client, method)(asRequest({ command: { resume: { "int 1": RESUME } } }), { threadId: THREAD });
    if (method === "stream") await drain(result);
    expect(calls[1]).toMatchObject({ method: "POST", path: "/studio/v1/interrupts/int%201/resolve" });
    expect(calls[1]!.body).toBe(JSON.stringify({ decision: "answer", answer: RESUME }));
  });

  it.each([
    ["one waiting interrupt", [pending("a")], { a: undefined }],
    ["several waiting interrupts", [pending("a"), pending("b")], { a: undefined, b: 1 }]
  ])("refuses an id-keyed undefined answer with %s after only the list; null is sent as null", async (_label, waiting, resume) => {
    const { calls, client } = recorder([json(200, listOf(...waiting))]);
    const error = await refusal(client.runs.create(asRequest({ command: { resume } }), { threadId: THREAD }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("interrupt a with undefined");
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    const sent = recorder([json(200, listOf(...waiting)), json(202, waiting.length === 1 ? resolvedWith(RUNNING) : { receipts: [] }), json(200, RUNNING)]);
    await sent.client.runs.create(asRequest({ command: { resume: { ...resume, a: null } } }), { threadId: THREAD });
    expect(sent.calls[1]!.body).toBe(waiting.length === 1 ? '{"decision":"answer","answer":null}'
      : '{"resolutions":[{"interruptId":"a","decision":"answer","answer":null},{"interruptId":"b","decision":"answer","answer":1}]}');
  });

  it("sends an object answer that does not name the waiting interrupt's id as it is", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("a"))), json(202, resolvedWith(RUNNING))]);
    await client.runs.create({ command: { resume: { b: "B" } } }, { threadId: THREAD });
    expect(calls[1]!.body).toBe('{"decision":"answer","answer":{"b":"B"}}');
  });

  it("refuses an object keyed by interrupt ids that do not name the one waiting interrupt, after only the list", async () => {
    for (const stale of ["run 1:wait:old", "run 1:approval:old", "5c3bbab5020df8238911fef77302b826"]) {
      const { calls, client } = recorder([json(200, listOf(pending("run 1:wait:a"))), json(202, resolvedWith(RUNNING))]);
      const error = await refusal(client.runs.create({ command: { resume: { [stale]: "L2" } } }, { threadId: THREAD }));
      expect(error.code).toBe("invalid_interrupt_batch");
      expect(error.message).toContain(stale);
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    }
  });

  it("sends an object as the answer unless every key is an interrupt id, and refuses an all-id object that names no waiting interrupt", async () => {
    const hex = "a".repeat(32);
    for (const value of [{ [hex]: "v1", plain: "v2" }, { "release:wait:notes": "n" }, { "run 1:wait:old": "x", plain: 1 }]) {
      const { calls, client } = recorder([json(200, listOf(pending("run 1:wait:a"))), json(202, resolvedWith(RUNNING))]);
      await client.runs.create({ command: { resume: value } }, { threadId: THREAD });
      expect(JSON.parse(calls[1]!.body!)).toEqual({ decision: "answer", answer: value });
    }
    for (const stale of [{ [hex]: "v1", ["b".repeat(32)]: "v2" }, { "run 1:wait:old": "x", "run 1:approval:older": "y" }]) {
      const { calls, client } = recorder([json(200, listOf(pending("run 1:wait:a"))), json(202, resolvedWith(RUNNING))]);
      const error = await refusal(client.runs.create({ command: { resume: stale } }, { threadId: THREAD }));
      expect(error.code).toBe("invalid_interrupt_batch");
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    }
  });

  it("reads a native run id `<prefix>_<uuid>` as an interrupt id: another run's id is refused after only the list, the waiting one's answers", async () => {
    const own = "workflow_run_3b1f8c52-6d0e-4a47-9a56-0c9f2d7e1a10", other = "workflow_run_9e2d4c71-1f3a-4b68-8d05-7a6c3e5f2b21";
    const waiting = `${own}:wait:plan-change`;
    for (const stale of [{ [`${other}:wait:plan-change`]: "x" }, { [`${other}:approval:older`]: "x", [`${own}:wait:gone`]: "y" }]) {
      const { calls, client } = recorder([json(200, listOf(pending(waiting, { runId: own }))), json(202, resolvedWith(RUNNING))]);
      const error = await refusal(client.runs.create({ command: { resume: stale } }, { threadId: THREAD }));
      expect(error.code).toBe("invalid_interrupt_batch");
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    }
    const { calls, client } = recorder([json(200, listOf(pending(waiting, { runId: own }))), json(202, resolvedWith(RUNNING))]);
    await client.runs.create({ command: { resume: { [waiting]: "team" } } }, { threadId: THREAD });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ decision: "answer", answer: "team" });
  });

  it("does not read a hyphenated or digit-first prefix as an id: such an object is the answer", async () => {
    const uuid = "9e2d4c71-1f3a-4b68-8d05-7a6c3e5f2b21";
    for (const value of [{ [`workflow-run-${uuid}:wait:k`]: "x" }, { [`1run_${uuid}:wait:k`]: "x" }, { [`Run Id_${uuid}:wait:k`]: "x" }]) {
      const { calls, client } = recorder([json(200, listOf(pending("run 1:wait:a"))), json(202, resolvedWith(RUNNING))]);
      await client.runs.create({ command: { resume: value } }, { threadId: THREAD });
      expect(JSON.parse(calls[1]!.body!)).toEqual({ decision: "answer", answer: value });
    }
  });

  it("refuses an object keyed by the one waiting interrupt's id and other keys, after only the list", async () => {
    // The caller saw a and b waiting; b was answered before the list was read.
    for (const method of METHODS) {
      const { calls, client } = recorder([json(200, listOf(pending("a"))), json(202, resolvedWith(RUNNING)), sse()]);
      const error = await refusal(call(client, method)(asRequest({ command: { resume: { a: "A", b: "B" } } }), { threadId: THREAD }));
      expect(error.code).toBe("invalid_request");
      expect(error.status).toBeNull();
      expect(error.message).toContain("1 waiting interrupt (a)");
      expect(error.message).toContain("b");
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    }
  });

  it("wait resolves without respond-async and returns the run when it has stopped", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(200, resolvedWith(DONE))]);
    expect(await client.runs.wait({ command: { resume: 0 } }, { threadId: THREAD })).toEqual(DONE);
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`, "POST /studio/v1/interrupts/int%201/resolve"]);
    expect(calls[1]!.body).toBe('{"decision":"answer","answer":0}');
    expect(calls[1]!.headers.prefer).toBeUndefined();
  });

  it("wait joins the resumed run when the resolve answers while it still runs", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(200, resolvedWith(RUNNING)), json(200, DONE)]);
    expect(await client.runs.wait({ command: { resume: "pro" } }, { threadId: THREAD })).toEqual(DONE);
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([
      `GET ${LIST}`, "POST /studio/v1/interrupts/int%201/resolve", "GET /studio/v1/runs/run%201/join"
    ]);
  });

  it("stream resolves in the background and streams the resumed run", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING)), sse()]);
    const stream = await client.runs.stream({ command: { resume: RESUME } }, { threadId: THREAD, streamMode: "values" });
    expect(stream.run).toEqual(RUNNING);
    const frames = await drain(stream);
    expect(frames).toHaveLength(1);
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([
      `GET ${LIST}`, "POST /studio/v1/interrupts/int%201/resolve", "GET /studio/v1/runs/run%201/stream?streamMode=values"
    ]);
    expect(calls[1]!.headers.prefer).toBe("respond-async");
    expect(calls[2]!.headers.accept).toBe("text/event-stream");
  });

  it("refuses with a clear error when the thread has no waiting interrupt, after only the list", async () => {
    for (const method of METHODS) {
      const { calls, client } = recorder([json(200, listOf())]);
      const error = await refusal(call(client, method)({ command: { resume: 1 } } as unknown as RemoteRunRequest, { threadId: THREAD }));
      expect(error.code).toBe("no_waiting_interrupt");
      expect(error.status).toBeNull();
      expect(error.message).toContain("this thread has no waiting interrupt to resume");
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
    }
  });

  it("sends the idempotency key on the resolve, and a retry after the answer finds no waiting interrupt and points at the runs", async () => {
    // A command resume is not deduplicated: the list carries no key, so a retry reads the thread as it is now.
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING)), json(200, listOf())]);
    expect(await client.runs.create({ command: { resume: "pro" } }, { threadId: THREAD, idempotencyKey: "k9" })).toEqual(RUNNING);
    const error = await refusal(client.runs.create({ command: { resume: "pro" } }, { threadId: THREAD, idempotencyKey: "k9" }));
    expect(error.code).toBe("no_waiting_interrupt");
    expect(error.message).toContain("runs.list({ threadId })");
    expect(calls.map((item) => [`${item.method} ${item.path}`, item.headers["idempotency-key"]])).toEqual([
      [`GET ${LIST}`, undefined], ["POST /studio/v1/interrupts/int%201/resolve", "k9"], [`GET ${LIST}`, undefined]
    ]);
  });

  it.each(METHODS)("%s answers several waiting interrupts at once from a mapping keyed by interrupt id", async (method) => {
    const answers = [json(200, listOf(pending("a 1"), pending("b"))), json(method === "wait" ? 200 : 202, { receipts: [{ id: "r1" }, { id: "r2" }] })];
    answers.push(json(200, method === "wait" ? DONE : RUNNING));
    if (method === "stream") answers.push(sse());
    const { calls, client } = recorder(answers);
    const result = await call(client, method)(asRequest({ command: { resume: { b: "second", "a 1": { first: true } } } }), { threadId: THREAD, idempotencyKey: "k3" });
    if (method === "stream") {
      expect((result as { run: unknown }).run).toEqual(RUNNING);
      await drain(result);
    } else {
      expect(result).toEqual(method === "wait" ? DONE : RUNNING);
    }
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([
      `GET ${LIST}`, "POST /studio/v1/interrupts/resolve", "GET /studio/v1/runs/run%201",
      ...(method === "stream" ? ["GET /studio/v1/runs/run%201/stream"] : [])
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ resolutions: [
      { interruptId: "a 1", decision: "answer", answer: { first: true } },
      { interruptId: "b", decision: "answer", answer: "second" }
    ] });
    expect(calls[1]!.headers["idempotency-key"]).toBe("k3");
    expect(calls[1]!.headers.prefer).toBe(method === "wait" ? undefined : "respond-async");
  });

  it("wait joins after a batch when the run still runs", async () => {
    const { calls, client } = recorder([
      json(200, listOf(pending("a"), pending("b"))), json(200, { receipts: [] }), json(200, RUNNING), json(200, DONE)
    ]);
    expect(await client.runs.wait({ command: { resume: { a: 1, b: 2 } } }, { threadId: THREAD })).toEqual(DONE);
    expect(calls.map((item) => `${item.method} ${item.path}`).slice(2)).toEqual(["GET /studio/v1/runs/run%201", "GET /studio/v1/runs/run%201/join"]);
  });

  it.each([
    ["a plain value", "yes"],
    ["an empty mapping", {}],
    ["an array", [1, 2]]
  ])("refuses several waiting interrupts answered with %s, naming the count, after only the list", async (_label, resume) => {
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b")))]);
    const error = await refusal(client.runs.create({ command: { resume } } as unknown as RemoteRunRequest, { threadId: THREAD }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("2 waiting interrupts");
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["a mapping with an extra id", { a: 1, b: 2, c: 3 }],
    ["a mapping of the same count with a wrong id", { a: 1, c: 2 }]
  ])("refuses several waiting interrupts answered with %s, naming the id, after only the list", async (_label, resume) => {
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b")))]);
    const error = await refusal(client.runs.create({ command: { resume } } as unknown as RemoteRunRequest, { threadId: THREAD }));
    expect(error.code).toBe("invalid_interrupt_batch");
    expect(error.message).toContain("c");
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`]);
  });

  it("answers one of two waiting interrupts with a mapping of its id, and the other keeps waiting", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b"))), json(200, { receipts: [] }), json(200, RUNNING)]);
    expect(await client.runs.create({ command: { resume: { a: "first" } } }, { threadId: THREAD })).toEqual(RUNNING);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ resolutions: [{ interruptId: "a", decision: "answer", answer: "first" }] });
  });

  it("answers every waiting interrupt in the list's order, whatever order the mapping names them", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b"))), json(200, { receipts: [] }), json(200, RUNNING)]);
    await client.runs.create({ command: { resume: { b: "second", a: "first" } } }, { threadId: THREAD });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ resolutions: [
      { interruptId: "a", decision: "answer", answer: "first" }, { interruptId: "b", decision: "answer", answer: "second" }] });
  });

  it("answers some of the waiting interrupts, and the rest keep waiting", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b"))), json(200, { receipts: [] }), json(200, RUNNING)]);
    expect(await client.runs.create({ command: { resume: { b: "second" } } }, { threadId: THREAD })).toEqual(RUNNING);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ resolutions: [{ interruptId: "b", decision: "answer", answer: "second" }] });
  });

  it("takes a bridged row's LangGraph id as the key, beside a listed id, in the waiting order", async () => {
    const rows = listOf({ ...pending("a"), key: "langgraph:id:lg-a" }, { ...pending("b"), key: "langgraph:id:lg-b" });
    const { calls, client } = recorder([json(200, rows), json(200, { receipts: [] }), json(200, RUNNING)]);
    await client.runs.create({ command: { resume: { b: "second", "lg-a": "first" } } }, { threadId: THREAD });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ resolutions: [
      { interruptId: "a", decision: "answer", answer: "first" }, { interruptId: "b", decision: "answer", answer: "second" }] });
  });

  it("refuses a listed id and its LangGraph id together, and an id that names no waiting interrupt of the thread, before any resolve", async () => {
    const rows = listOf({ ...pending("a"), key: "langgraph:id:lg-a" }, pending("b"));
    const twice = recorder([json(200, rows)]);
    const error = await refusal(twice.client.runs.create({ command: { resume: { a: 1, "lg-a": 2 } } }, { threadId: THREAD }));
    expect(error.code).toBe("invalid_request");
    expect(twice.calls).toHaveLength(1);
    const unknown = recorder([json(200, rows)]);
    const refused = await refusal(unknown.client.runs.create({ command: { resume: { nope: "secret", b: 1 } } }, { threadId: THREAD }));
    expect(refused.code).toBe("invalid_interrupt_batch");
    expect(refused.message).not.toContain("secret");
    expect(unknown.calls).toHaveLength(1);
  });

  it("refuses a list answer without an interrupts array as invalid_response", async () => {
    const { calls, client } = recorder([json(200, { pending: 0 })]);
    const error = await refusal(client.runs.create({ command: { resume: 1 } }, { threadId: THREAD }));
    expect(error.code).toBe("invalid_response");
    expect(calls).toHaveLength(1);
  });

  it("keeps a resolve refusal's status, code and details without retrying", async () => {
    const details = { field: "answer" };
    const { calls, client } = recorder([
      json(200, listOf(pending("int 1"))), json(422, { error: { code: "invalid_answer", message: "No.", details } }), json(200, DONE)
    ]);
    const error = await refusal(client.runs.wait({ command: { resume: 1 } }, { threadId: THREAD }));
    expect([error.status, error.code, error.details]).toEqual([422, "invalid_answer", details]);
    expect(calls).toHaveLength(2);
  });

  const refusals: Array<[string, unknown, Record<string, unknown> | undefined, string]> = [
    ["a null resume beside update", { resume: null, update: { a: 1 } }, { threadId: THREAD }, "command.resume is null"],
    ["a null resume alone", { resume: null }, { threadId: THREAD }, "command.resume is null"],
    ["an undefined resume beside update", { resume: undefined, update: { a: 1 } }, { threadId: THREAD }, "beside update or goto is undefined"],
    ["a null update beside resume", { resume: 1, update: null }, { threadId: THREAD }, "command.update is null"],
    ["a null goto beside resume", { resume: 1, goto: null }, { threadId: THREAD }, "command.goto is null"],
    ["a null update beside goto", { goto: "late", update: null }, { threadId: THREAD }, "command.update is null"],
    ["an update that is not a plain object", { update: "a" }, { threadId: THREAD }, "command.update is a plain object"],
    ["an empty update list alone", { update: [] }, { threadId: THREAD }, "changes nothing"],
    ["an empty update object alone", { update: {} }, { threadId: THREAD }, "changes nothing"],
    ["an update pair with three items", { resume: 1, update: [["a", 1, 2]] }, { threadId: THREAD }, "two items each"],
    ["an update pair that is not a list", { resume: 1, update: ["a", 1] }, { threadId: THREAD }, "two items each"],
    ["an update pair with a blank channel", { resume: 1, update: [["", 1]] }, { threadId: THREAD }, "non-empty string"],
    ["an update pair with a numeric channel", { resume: 1, update: [[1, 1]] }, { threadId: THREAD }, "non-empty string"],
    ["an empty goto list", { goto: [] }, { threadId: THREAD }, "command.goto is a node name"],
    ["a blank goto", { goto: " " }, { threadId: THREAD }, "command.goto is a node name"],
    ["a goto Send without input", { goto: { node: "x" } }, { threadId: THREAD }, "command.goto is a node name"],
    ["a goto Send with other keys", { goto: [{ node: "x", input: 1, extra: 2 }] }, { threadId: THREAD }, "command.goto is a node name"],
    ["a goto Send with an undefined input", { goto: { node: "x", input: undefined } }, { threadId: THREAD }, "needs its input"],
    ["update without a thread id", { update: { a: 1 } }, {}, "thread id"],
    ["graph", { resume: 1, graph: "__parent__" }, { threadId: THREAD }, "Command.PARENT"],
    ["unknown keys", { resume: 1, later: true, other: 2 }, { threadId: THREAD }, "later, other"],
    ["no resume", {}, { threadId: THREAD }, "command needs resume"],
    ["an undefined resume", { resume: undefined }, { threadId: THREAD }, "command.resume is undefined"],
    ["no thread id", { resume: 1 }, {}, "thread id"],
    ["an empty thread id", { resume: 1 }, { threadId: "" }, "thread id"]
  ];
  it.each(refusals)("refuses a command with %s before any request", async (_label, command, options, words) => {
    for (const method of METHODS) {
      const { calls, client } = recorder([]);
      const error = await refusal(call(client, method)(asRequest({ command }), options));
      expect(error.code).toBe("invalid_request");
      expect(error.status).toBeNull();
      expect(error.message).toContain(words);
      expect(calls).toEqual([]);
    }
  });

  it.each([
    ["an array", [{ resume: 1 }]], ["a string", "resume"], ["a number", 1],
    ["a class instance", new (class Command { resume = 1; })()], ["a Map", new Map([["resume", 1]])]
  ])("refuses command as %s before any request", async (_label, command) => {
    const { calls, client } = recorder([]);
    const error = await refusal(client.runs.create(asRequest({ command }), { threadId: THREAD }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("command is a plain object");
    expect(calls).toEqual([]);
  });

  it("reads a null command as no command, as LangGraph does: the run request starts a run", async () => {
    const { calls, client } = recorder([json(202, RUNNING)]);
    await client.runs.create(asRequest({ assistantId: "ask", command: null }), { threadId: THREAD });
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`POST ${THREAD_RUNS}`]);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ assistantId: "ask" });
  });

  it("refuses command together with input, and with other run fields, before any request", async () => {
    for (const [request, words] of [
      [{ input: { q: 1 }, command: { resume: 1 } }, "input or command, not both"],
      [{ input: 0, command: { resume: 1 } }, "input or command, not both"],
      [{ command: { resume: 1 }, metadata: { a: 1 }, interruptBefore: ["x"] }, "metadata, interruptBefore"]
    ] as const) {
      const { calls, client } = recorder([]);
      const error = await refusal(client.runs.create(asRequest(request), { threadId: THREAD }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(words);
      expect(calls).toEqual([]);
    }
  });

  const GOTO = ["late", { node: "side", input: { topic: "cats" } }];
  it.each(METHODS)("%s sends a command with update and goto in the thread's run request, Sends included", async (method) => {
    const answers = method === "stream" ? [json(202, RUNNING), sse()] : [json(method === "create" ? 202 : 200, DONE)];
    const { calls, client } = recorder(answers);
    const command = { resume: RESUME, update: { plan: "pro" }, goto: GOTO };
    const result = await call(client, method)(asRequest({ command, input: null }), { threadId: THREAD, idempotencyKey: "k9" });
    if (method === "stream") await drain(result);
    else expect(result).toEqual(DONE);
    expect(calls[0]).toMatchObject({ method: "POST", path: THREAD_RUNS });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ command });
    expect(calls[0]!.headers).toMatchObject({ "idempotency-key": "k9", prefer: method === "wait" ? "respond-early" : "respond-async" });
    expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual(method === "stream"
      ? [`POST ${THREAD_RUNS}`, "GET /studio/v1/runs/run%201/stream"] : [`POST ${THREAD_RUNS}`]);
  });

  it("sends update or goto without resume, a LangGraph Send instance as { node, input }, (an update as an object or [channel, value] pairs), and leaves out an undefined one", async () => {
    const send = { lg_name: "Send", node: "side", args: { topic: "dogs" } };
    for (const [command, sent] of [
      [{ update: { plan: "pro" } }, { update: { plan: "pro" } }],
      [{ goto: send }, { goto: { node: "side", input: { topic: "dogs" } } }],
      [{ goto: [send, "late"], update: undefined }, { goto: [{ node: "side", input: { topic: "dogs" } }, "late"] }],
      [{ update: [["plan", "pro"], ["note", "n"]] }, { update: [["plan", "pro"], ["note", "n"]] }],
      [{ resume: 1, update: [["plan", "pro"]], goto: "late" }, { resume: 1, update: [["plan", "pro"]], goto: "late" }],
      [{ resume: 1, update: undefined, goto: "late" }, { resume: 1, goto: "late" }],
      // A channel named twice is LangGraph's own form for a reducer channel: sent as given, the server decides.
      [{ resume: 1, update: [["items", ["a"]], ["items", ["b"]]] }, { resume: 1, update: [["items", ["a"]], ["items", ["b"]]] }]
    ] as const) {
      const { calls, client } = recorder([json(202, RUNNING)]);
      await client.runs.create(asRequest({ command }), { threadId: THREAD });
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`POST ${THREAD_RUNS}`]);
      expect(JSON.parse(calls[0]!.body!)).toEqual({ command: sent });
    }
  });

  it("wait with update or goto asks for the early head and reports the resumed run to onRunCreated from it; create and stream do not ask", async () => {
    const head = { "content-location": "/studio/v1/runs/run 1", "studio-thread-id": THREAD };
    const waited = recorder([new Response(JSON.stringify(DONE), { status: 200, headers: { "content-type": "application/json", ...head } })]);
    const created: unknown[] = [];
    await waited.client.runs.wait(asRequest({ command: { update: { plan: "pro" } } }), { threadId: THREAD, onRunCreated: (params) => { created.push(params); } });
    expect(waited.calls.map((item) => `${item.method} ${item.path}`)).toEqual([`POST ${THREAD_RUNS}`]);
    expect(waited.calls[0]!.headers.prefer).toBe("respond-early");
    expect(created).toEqual([{ run_id: "run 1", thread_id: THREAD }]);
    const background = recorder([json(202, RUNNING)]);
    await background.client.runs.create(asRequest({ command: { update: { plan: "pro" } } }), { threadId: THREAD });
    expect(background.calls[0]!.headers.prefer).toBe("respond-async");
  });

  it("sends an empty update beside a resume or a goto as given: it changes nothing, as in LangGraph", async () => {
    for (const command of [
      { resume: 1, update: [] }, { resume: 1, update: {} }, { goto: "late", update: [] }, { goto: "late", update: {} },
      { resume: 1, update: [], goto: "late" }
    ]) {
      const { calls, client } = recorder([json(202, RUNNING)]);
      await client.runs.create(asRequest({ command }), { threadId: THREAD });
      expect(calls.map((item) => `${item.method} ${item.path}`), JSON.stringify(command)).toEqual([`POST ${THREAD_RUNS}`]);
      expect(JSON.parse(calls[0]!.body!), JSON.stringify(command)).toEqual({ command });
    }
  });

  it("answers the interrupt as before when update and goto are undefined beside resume", async () => {
    for (const command of [{ resume: 1, update: undefined }, { resume: 1, goto: undefined }]) {
      const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING))]);
      await client.runs.create(asRequest({ command }), { threadId: THREAD });
      expect(calls.map((item) => `${item.method} ${item.path}`)).toEqual([`GET ${LIST}`, "POST /studio/v1/interrupts/int%201/resolve"]);
    }
  });

  it("sends a goto for a native workflow as any other, and keeps the server's refusal: its status, code and details, without retrying", async () => {
    const details = { field: "command.goto", nodeId: "late" };
    const message = "command.goto names \"late\", a node this workflow does not have";
    const { calls, client } = recorder([json(409, { error: { code: "invalid_run", message, details } })]);
    const error = await refusal(client.runs.wait({ command: { resume: "yes", goto: "late" } }, { threadId: THREAD }));
    expect([error.status, error.code, error.details]).toEqual([409, "invalid_run", details]);
    expect(error.message).toContain("does not have");
    expect(calls).toHaveLength(1);
  });

  it("sends goto alone and keeps the server's retryable invalid_run for a waiting run outside the authorized set, without retrying", async () => {
    const details = { threadId: THREAD, retryable: true };
    const { calls, client } = recorder([json(409, { error: { code: "invalid_run", message: "The waiting run changed while the command was authorized; send the command again", details } })]);
    const error = await refusal(client.runs.create(asRequest({ command: { goto: "late" } }), { threadId: THREAD }));
    expect([error.status, error.code, error.details]).toEqual([409, "invalid_run", details]);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ command: { goto: "late" } });
    expect(calls).toHaveLength(1);
  });

  it("reads update and goto once each, and each Send's fields once", async () => {
    let updateReads = 0, nodeReads = 0;
    const command: Record<string, unknown> = {};
    Object.defineProperty(command, "update", { enumerable: true, get: () => { updateReads += 1; return { plan: updateReads === 1 ? "first" : "later" }; } });
    const target: Record<string, unknown> = { input: 1 };
    Object.defineProperty(target, "node", { enumerable: true, get: () => { nodeReads += 1; return nodeReads === 1 ? "side" : "elsewhere"; } });
    command.goto = target;
    const { calls, client } = recorder([json(202, RUNNING)]);
    await client.runs.create(asRequest({ command }), { threadId: THREAD });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ command: { update: { plan: "first" }, goto: { node: "side", input: 1 } } });
    expect([updateReads, nodeReads]).toEqual([1, 1]);
  });

  it("accepts input left undefined or null next to command", async () => {
    for (const input of [undefined, null]) {
      const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING))]);
      await client.runs.create(asRequest({ input, command: { resume: 1 } }), { threadId: THREAD });
      expect(calls).toHaveLength(2);
    }
  });

  it("reads the request's command and the command's resume once each, own fields only", async () => {
    const reads: string[] = [];
    let resumeReads = 0;
    const command: Record<string, unknown> = {};
    Object.defineProperty(command, "resume", { enumerable: true, get: () => { resumeReads += 1; return resumeReads === 1 ? "first" : "later"; } });
    const request = new Proxy({ command }, {
      get(target, key, receiver) { reads.push(String(key)); return Reflect.get(target, key, receiver); }
    });
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING))]);
    // Inherited names are not the command's own: they neither refuse nor count as run fields.
    const prototype = Object.prototype as Record<string, unknown>;
    prototype.update = 1;
    prototype.goto = "x";
    prototype.metadata = { inherited: true };
    try {
      await client.runs.create(request as unknown as RemoteRunRequest, { threadId: THREAD });
    } finally {
      delete prototype.update;
      delete prototype.goto;
      delete prototype.metadata;
    }
    expect(reads.filter((key) => key === "command")).toHaveLength(1);
    expect(resumeReads).toBe(1);
    expect(calls[1]!.body).toBe('{"decision":"answer","answer":"first"}');
  });

  it("reads an undefined command once and starts the run without it", async () => {
    let reads = 0;
    const request: Record<string, unknown> = { input: "hi" };
    Object.defineProperty(request, "command", { enumerable: true, get: () => { reads += 1; return reads === 1 ? undefined : { update: { a: 1 } }; } });
    const { calls, client } = recorder([json(202, RUNNING)]);
    await client.runs.create(request as unknown as RemoteRunRequest, { threadId: THREAD });
    expect(reads).toBe(1);
    expect(calls.map((item) => [item.method, item.path, item.body])).toEqual([["POST", THREAD_RUNS, '{"input":"hi"}']]);
  });

  it("reads each mapped answer once when several interrupts wait", async () => {
    const counts: Record<string, number> = { a: 0, b: 0 };
    const resume = new Proxy({ a: "A", b: "B" }, {
      get(target, key, receiver) { if (typeof key === "string") counts[key] = (counts[key] ?? 0) + 1; return Reflect.get(target, key, receiver); }
    });
    const { calls, client } = recorder([json(200, listOf(pending("a"), pending("b"))), json(202, { receipts: [] }), json(200, RUNNING)]);
    await client.runs.create({ command: { resume } }, { threadId: THREAD });
    expect(counts).toEqual({ a: 1, b: 1 });
    expect(JSON.parse(calls[1]!.body!).resolutions.map((item: { answer: unknown }) => item.answer)).toEqual(["A", "B"]);
  });
});
