// LangGraph's Command on remoteGraph invoke and stream: `{ resume }` (or a LangGraph Command instance, with update and goto
// too) resumes the waiting run of the thread named by configurable.thread_id, through client.runs.wait / client.runs.stream.
// A recording fetch pins every request each call makes, in order; refusals make none. No server, model or API runs.
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { JsonValue } from "@omega/core";
import { connect, remoteGraph, RemoteAgentError, type RemoteGraph, type RemoteGraphCommand } from "./index.js";

const BASE = "https://agent.example/team";
const THREAD = "t 1/x";
const CONFIG = { configurable: { thread_id: THREAD } };
const LIST = "/studio/v1/interrupts?status=pending&threadId=t+1%2Fx";
const RESOLVE = "/studio/v1/interrupts/int%201/resolve";
const RESUME = { plan: "pro", seats: 3, note: "é /?#" };
const RUNNING = { id: "run 1", status: "running", threadId: THREAD, output: null };
const DONE = { id: "run 1", status: "succeeded", threadId: THREAD, output: { plan: "pro" } };
const WAITING = { id: "run 1", status: "waiting", threadId: THREAD, output: null, pause: { nodeId: "approve" } };

const pending = (id: string) => ({
  id, runId: "run 1", threadId: THREAD, entryId: "wait-answer", workflowId: "wait-answer", kind: "wait", nodeId: "plan",
  label: null, key: "plan-change", checkpointId: "cp-1", reason: "Which plan?", input: null, answerSchema: null,
  decisions: ["answer"], status: "pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: null, resolution: null
});
const listOf = (...interrupts: unknown[]) => ({ interrupts, pending: interrupts.length, lastEventId: null });
const resolvedWith = (run: unknown) => ({ interrupt: { ...pending("int 1"), status: "resolved" }, receipt: { id: "rcpt-1" }, run });

interface Call {
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}
function recorder(answers: ReadonlyArray<Response>) {
  const calls: Call[] = [];
  const queue = [...answers];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      path: String(input).slice(BASE.length), method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined
    });
    return queue.shift() ?? json(598, { error: { code: "fixture_exhausted", message: "No reply is left." } });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const END = 'event: studio.end\ndata: {"kind":"studio.end","runId":"run 1","status":"succeeded"}\n\n';
const sse = () => new Response(END, { status: 200, headers: { "content-type": "text/event-stream" } });
const wire = (calls: readonly Call[]) => calls.map(({ method, path }) => [method, path]);

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}
async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const frames: unknown[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

/** The shape of LangGraph JS's Command: a class instance whose fields are own fields, goto defaulting to []. */
class Command {
  readonly lg_name = "Command";
  lc_direct_tool_output = true;
  graph?: string;
  update?: unknown;
  resume?: unknown;
  goto: unknown = [];
  static PARENT = "__parent__";
  constructor(args: { resume?: unknown; update?: unknown; goto?: unknown; graph?: string }) {
    this.resume = args.resume;
    this.graph = args.graph;
    this.update = args.update;
    if (args.goto !== undefined) this.goto = Array.isArray(args.goto) ? args.goto : [args.goto];
  }
}
const lg = (args: ConstructorParameters<typeof Command>[0]): RemoteGraphCommand => new Command(args);
const anyInput = (value: unknown): JsonValue => value as JsonValue;

describe("RemoteGraph with a LangGraph Command", () => {
  it("invoke({ resume }) answers the thread's waiting interrupt through runs.wait and returns the output", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(200, resolvedWith(RUNNING)), json(200, DONE)]);
    // An assistant would be looked up for a new run; a resume carries on the waiting run, so nothing is looked up.
    const graph = remoteGraph(client, { assistant: "support", config: { metadata: { source: "app" }, model: "m" } });
    expect(await graph.invoke({ resume: RESUME }, CONFIG)).toEqual({ plan: "pro" });
    expect(wire(calls)).toEqual([["GET", LIST], ["POST", RESOLVE], ["GET", "/studio/v1/runs/run%201/join"]]);
    expect(calls[1]!.body).toEqual({ decision: "answer", answer: RESUME });
    expect(calls[1]!.headers.prefer).toBeUndefined();
  });

  it("invoke takes a LangGraph Command instance and reads resume, update, goto and graph once each", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(200, resolvedWith(DONE))]);
    const command = new Command({ resume: RESUME });
    const reads: Record<string, number> = {};
    for (const key of ["resume", "update", "goto", "graph"] as const) {
      const value: unknown = command[key];
      Object.defineProperty(command, key, { enumerable: true, get: () => { reads[key] = (reads[key] ?? 0) + 1; return value; } });
    }
    expect(await remoteGraph(client).invoke(command, CONFIG)).toEqual({ plan: "pro" });
    expect(reads).toEqual({ resume: 1, update: 1, goto: 1, graph: 1 });
    expect(wire(calls)).toEqual([["GET", LIST], ["POST", RESOLVE]]);
    expect(calls[1]!.body).toEqual({ decision: "answer", answer: RESUME });
  });

  it("a resumed run that waits again returns the interrupt shape, and the thread comes from withConfig", async () => {
    const again = { ...pending("int 2"), input: { question: "Again?" } };
    const { client } = recorder([json(200, listOf(pending("int 1"))), json(200, resolvedWith(WAITING)), json(200, listOf(again))]);
    const graph = remoteGraph(client).withConfig(CONFIG);
    expect(await graph.invoke(lg({ resume: 0 }))).toEqual({ __interrupt__: [{ id: "int 2", value: { question: "Again?" } }], runId: "run 1" });
  });

  it("stream({ resume }) resolves in the background and streams the resumed run in the asked mode", async () => {
    const { calls, client } = recorder([json(200, listOf(pending("int 1"))), json(202, resolvedWith(RUNNING)), sse()]);
    const frames = await drain(remoteGraph(client, { entry: "wait-answer" }).stream({ resume: RESUME }, CONFIG, { streamMode: "updates" }));
    expect(frames).toEqual([{ event: "studio.end", data: { kind: "studio.end", runId: "run 1", status: "succeeded" }, id: undefined }]);
    expect(wire(calls)).toEqual([["GET", LIST], ["POST", RESOLVE], ["GET", "/studio/v1/runs/run%201/stream?streamMode=updates"]]);
    expect(calls[1]!.headers.prefer).toBe("respond-async");
  });

  it("refuses a Command without configurable.thread_id before any request", async () => {
    const { calls, client } = recorder([]);
    const graph = remoteGraph(client, { entry: "wait-answer" });
    for (const input of [{ resume: 1 }, lg({ resume: 1 })]) {
      const invoked = await refusal(graph.invoke(input));
      expect(invoked.code).toBe("invalid_request");
      expect(invoked.message).toBe("A Command resumes the thread named by configurable.thread_id: supply one.");
      expect((await refusal(drain(graph.stream(input, { configurable: {} })))).message).toBe(invoked.message);
    }
    expect(calls).toEqual([]);
  });

  it("refuses graph with the client's command message, before any request", async () => {
    const { calls, client } = recorder([]);
    const graph = remoteGraph(client, { entry: "wait-answer" });
    const parent = "command.graph is not sent by a client: Command.PARENT is returned by a node inside a graph to reach its parent graph.";
    for (const input of [{ resume: 1, graph: "__parent__" }, lg({ resume: 1, graph: Command.PARENT }), lg({ goto: "x", graph: Command.PARENT })]) {
      const invoked = await refusal(graph.invoke(anyInput(input), CONFIG));
      expect([invoked.code, invoked.message]).toEqual(["invalid_request", parent]);
      const streamed = await refusal(drain(graph.stream(anyInput(input), CONFIG)));
      expect([streamed.code, streamed.message]).toEqual(["invalid_request", parent]);
    }
    expect(calls).toEqual([]);
  });

  it("sends update and goto (a node, a Send, a list) in the thread's run request, through invoke and stream", async () => {
    const send = { lg_name: "Send", node: "side", args: { topic: "cats" } };
    const cases: [unknown, unknown][] = [
      [{ resume: 1, update: { a: 1 } }, { resume: 1, update: { a: 1 } }],
      [lg({ goto: "final" }), { goto: ["final"] }],
      [lg({ resume: 1, update: { a: 1 }, goto: ["x", send] }), { resume: 1, update: { a: 1 }, goto: ["x", { node: "side", input: { topic: "cats" } }] }]
    ];
    for (const [input, command] of cases) {
      const invoking = recorder([json(200, DONE)]);
      expect(await remoteGraph(invoking.client).invoke(anyInput(input), CONFIG)).toEqual(DONE.output);
      expect(wire(invoking.calls)).toEqual([["POST", "/studio/v1/threads/t%201%2Fx/runs"]]);
      expect(invoking.calls[0]!.body).toEqual({ command });
      const streaming = recorder([json(202, RUNNING), sse()]);
      await drain(remoteGraph(streaming.client).stream(anyInput(input), CONFIG));
      expect(wire(streaming.calls)[0]).toEqual(["POST", "/studio/v1/threads/t%201%2Fx/runs"]);
      expect(streaming.calls[0]!.body).toEqual({ command });
      // Without a thread there is nothing to resume.
      const unthreaded = recorder([]);
      expect((await refusal(remoteGraph(unthreaded.client).invoke(anyInput(input), {}))).message)
        .toBe("A Command resumes the thread named by configurable.thread_id: supply one.");
      expect(unthreaded.calls).toEqual([]);
    }
  });

  it("refuses a Command sent with other input, and a Command without an answer, before any request", async () => {
    const { calls, client } = recorder([]);
    const graph = remoteGraph(client);
    const mixed = await refusal(graph.invoke({ resume: 1, ticket: "a-1", note: "x" }, CONFIG));
    expect([mixed.code, mixed.message]).toEqual(["invalid_request",
      "Send input or a Command, not both: an input with resume is read as a Command, and this one also has ticket, note. " +
        "To start a run with this input, call client.runs.wait or client.runs.stream."]);
    expect((await refusal(drain(graph.stream({ resume: 1, ticket: "a-1" }, CONFIG)))).message).toMatch(/^Send input or a Command, not both/);
    // update or goto beside other input keys is refused the same way: no key is dropped.
    expect((await refusal(graph.invoke({ resume: 1, update: { a: 1 }, ticket: "a-1" }, CONFIG))).message).toMatch(/also has ticket\./);
    expect((await refusal(graph.invoke({ resume: 1, goto: "x", note: "n" }, CONFIG))).message).toMatch(/also has note\./);
    expect((await refusal(graph.invoke(lg({}), CONFIG))).message)
      .toBe("command needs resume, update or goto: resume answers the thread's waiting interrupt.");
    expect((await refusal(graph.invoke(anyInput({ resume: undefined }), CONFIG))).message)
      .toBe("command.resume is undefined: give the answer.");
    expect((await refusal(graph.invoke({ resume: 1 }, { configurable: { thread_id: THREAD, checkpoint_id: "cp-1" } }))).message)
      .toBe("checkpoint_id selection is not supported; use history's before cursor.");
    expect(calls).toEqual([]);
  });

  it("batch refuses a Command among its inputs before any request, saying why", async () => {
    const { calls, client } = recorder([]);
    const graph = remoteGraph(client, { entry: "echo" });
    for (const inputs of [["first", { resume: 1 }], [lg({ resume: 1 })]]) {
      const error = await refusal(graph.batch(inputs as JsonValue[], CONFIG, { returnExceptions: true }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toBe(`batch input ${inputs.length - 1} is a Command: batch starts a new run for each input, and a ` +
        "Command answers one thread's waiting interrupt and is not deduplicated across retries. Resume the thread with invoke or stream.");
    }
    expect(calls).toEqual([]);
  });

  it("plain inputs, including objects without an own resume, send exactly the requests they sent before", async () => {
    const inherited = Object.create({ resume: 1 }) as JsonValue;
    for (const input of ["hi", null, 7, ["resume"], { ticket: "a-1" }, { update: { a: 1 }, goto: "final" }, inherited]) {
      const { calls, client } = recorder([json(200, { ...DONE, output: "ok" })]);
      expect(await remoteGraph(client, { entry: "echo" }).invoke(input, CONFIG)).toBe("ok");
      expect(wire(calls)).toEqual([["POST", "/studio/v1/threads/t%201%2Fx/runs"]]);
      expect(calls[0]!.body).toEqual({ input, entry: "echo" });
    }
  });

  it("types invoke and stream to take a Command", () => {
    expectTypeOf<Parameters<RemoteGraph["invoke"]>[0]>().toEqualTypeOf<JsonValue | RemoteGraphCommand>();
    expectTypeOf<Parameters<RemoteGraph["stream"]>[0]>().toEqualTypeOf<JsonValue | RemoteGraphCommand>();
    expectTypeOf<Parameters<RemoteGraph["batch"]>[0]>().toEqualTypeOf<JsonValue[]>();
  });
});

describe("RemoteGraph on a waiting run", () => {
  const PAUSE = { nodeId: "answer", kind: "wait", resumeKey: "answer", input: { ask: "plan?" } };
  const waiting = (fields: Record<string, unknown>) => json(200, { id: "run 1", status: "waiting", threadId: null, output: null, ...fields });
  const row = { ...pending("int 7"), input: { ask: "listed?" } };
  // The interrupts list is read first: its rows are the answer, as { value: the row's input, id: the row's id }. A run the list
  // holds no row for answers with its own approvals, else its pause, in the same { value, id } shape.
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, unknown[], unknown[]]> = [
    ["a listed row, over approvals and a pause", { approvals: [{ id: "a1", input: { a: 1 } }], pause: PAUSE }, [row], [{ id: "int 7", value: { ask: "listed?" } }]],
    ["non-empty approvals and no row", { approvals: [{ id: "a1", input: { a: 1 }, runId: "run 1" }], pause: PAUSE }, [], [{ id: "a1", value: { a: 1 } }]],
    ["approvals [] and a pause and no row", { approvals: [], pause: PAUSE }, [], [{ id: null, value: { ask: "plan?" } }]],
    ["no approvals and a pause and no row", { pause: PAUSE }, [], [{ id: null, value: { ask: "plan?" } }]],
    ["neither approvals nor a pause nor a row", {}, [], []]
  ];
  it.each(cases)("invoke and batch return __interrupt__ for %s", async (_name, fields, rows, expected) => {
    const { client } = recorder([waiting(fields), json(200, listOf(...rows)), waiting(fields), json(200, listOf(...rows))]);
    const graph = remoteGraph(client);
    expect(await graph.invoke("hi")).toEqual({ __interrupt__: expected, runId: "run 1" });
    expect(await graph.batch(["hi"])).toEqual([{ __interrupt__: expected, runId: "run 1" }]);
  });
  it("answers with the run's own approval or pause when the interrupts list cannot be read", async () => {
    const refused = json(403, { error: { code: "forbidden", message: "no" } });
    const { client } = recorder([waiting({ pause: PAUSE }), refused]);
    expect(await remoteGraph(client).invoke("hi")).toEqual({ __interrupt__: [{ id: null, value: { ask: "plan?" } }], runId: "run 1" });
  });
  it("reads only own approvals and pause fields", async () => {
    // The run reaches the graph with inherited fields: a JSON body cannot carry them, so the client's reply is replaced.
    const inherited = Object.assign(Object.create({ approvals: [{ id: "x" }], pause: PAUSE }) as object,
      { id: "run 1", status: "waiting", threadId: null, output: null });
    const { client } = recorder([json(200, listOf())]);
    vi.spyOn(client.runs, "wait").mockResolvedValue(inherited as never);
    expect(await remoteGraph(client).invoke("hi")).toEqual({ __interrupt__: [], runId: "run 1" });
    const own = Object.assign(Object.create({ approvals: [{ id: "x" }] }) as object,
      { id: "run 1", status: "waiting", threadId: null, output: null, pause: PAUSE });
    vi.spyOn(client.runs, "wait").mockResolvedValue(own as never);
    const again = recorder([json(200, listOf())]);
    vi.spyOn(again.client.runs, "wait").mockResolvedValue(own as never);
    expect(await remoteGraph(again.client).invoke("hi")).toEqual({ __interrupt__: [{ id: null, value: { ask: "plan?" } }], runId: "run 1" });
  });
});
