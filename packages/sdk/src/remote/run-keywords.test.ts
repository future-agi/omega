// LangGraph's run keywords on the remote client: `ifNotExists` ("create" or "reject"; thread runs only), `onDisconnect`
// ("cancel" or "continue") and `durability` ("sync", "exit" or "async") on runs.create, runs.wait and runs.stream. Each is sent
// as written in the run request when it holds an allowed value, and left out when it is absent or undefined. A value
// the server would refuse, `ifNotExists` without a thread id, and any of them beside a `command` are refused before
// any request. No server runs: a fake fetch records each request as it was sent and answers it.
import { describe, expect, expectTypeOf, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteRunRequest } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const THREAD = "t 1/x";
const THREAD_RUNS = "/studio/v1/threads/t%201%2Fx/runs";
const RUNS = "/studio/v1/runs";

type Method = "create" | "wait" | "stream";
const METHODS: readonly Method[] = ["create", "wait", "stream"];

interface Sent {
  readonly method: string;
  readonly path: string;
  /** The body exactly as the client sent it. */
  readonly body: string | undefined;
  readonly prefer: string | null;
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const run = (status: string) => ({ id: "r1", status, threadId: null, output: status === "succeeded" ? { answer: "done" } : null });

/** A fake agent server: each start answers with a settled run (or a running one in the background), streams end at once. */
function server() {
  const sent: Sent[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const request: Sent = {
      method: init?.method ?? "GET",
      path: String(input).slice(BASE.length),
      body: typeof init?.body === "string" ? init.body : undefined,
      prefer: new Headers(init?.headers).get("prefer")
    };
    sent.push(request);
    if (request.method === "POST") return request.prefer === "respond-async" ? json(202, run("running")) : json(200, run("succeeded"));
    return new Response("event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { sent, client: connect(BASE, { token: TOKEN, fetch }) };
}

type RunsCall = (request: RemoteRunRequest, options?: Record<string, unknown>) => Promise<unknown>;
const call = (client: ReturnType<typeof connect>, method: Method): RunsCall =>
  (client.runs[method] as unknown as RunsCall).bind(client.runs);

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** Casts keep these tests compiling where a refused value is the point. */
const asRequest = (value: unknown): RemoteRunRequest => value as RemoteRunRequest;

const FIELDS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["ifNotExists", ["create", "reject"]],
  ["onDisconnect", ["cancel", "continue"]],
  ["durability", ["sync", "exit", "async"]]
];

describe("run keywords ifNotExists, onDisconnect and durability", () => {
  it("are typed on the run request with their allowed values", () => {
    expectTypeOf<RemoteRunRequest["ifNotExists"]>().toEqualTypeOf<"create" | "reject" | undefined>();
    expectTypeOf<RemoteRunRequest["onDisconnect"]>().toEqualTypeOf<"cancel" | "continue" | undefined>();
    // The server accepts durability "async" alongside "sync" and "exit".
    expectTypeOf<RemoteRunRequest["durability"]>().toEqualTypeOf<"sync" | "exit" | "async" | undefined>();
  });

  it.each(METHODS)("%s sends each allowed value as written, on a thread", async (method) => {
    for (const [field, values] of FIELDS) {
      for (const value of values) {
        const { sent, client } = server();
        const request = asRequest({ input: { question: "café?" }, metadata: { note: "a" }, [field]: value });
        const given = structuredClone(request);
        await call(client, method)(request, { threadId: THREAD });
        expect(sent[0]).toMatchObject({ method: "POST", path: THREAD_RUNS });
        expect(sent[0]?.body).toBe(JSON.stringify({ input: { question: "café?" }, metadata: { note: "a" }, [field]: value }));
        expect(request).toEqual(given);
      }
    }
  });

  it.each(METHODS)("%s sends all three together with the other run fields", async (method) => {
    const { sent, client } = server();
    const request: RemoteRunRequest = {
      input: "x", multitaskStrategy: "enqueue", afterSeconds: 0, ifNotExists: "create", onDisconnect: "continue", durability: "exit"
    };
    await call(client, method)(request, { threadId: THREAD, idempotencyKey: "k1" });
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual(request);
    expect(sent[0]?.path).toBe(THREAD_RUNS);
  });

  it.each(METHODS)("%s without the fields, or with them undefined, sends nothing for them", async (method) => {
    for (const request of [{ input: "x" }, { input: "x", ifNotExists: undefined, onDisconnect: undefined, durability: undefined }]) {
      const { sent, client } = server();
      await call(client, method)(asRequest(request), {});
      expect(sent[0]).toMatchObject({ method: "POST", path: RUNS, body: JSON.stringify({ input: "x" }) });
    }
  });

  it.each(METHODS)("%s sends onDisconnect and durability on a stateless run", async (method) => {
    const { sent, client } = server();
    await call(client, method)({ input: "x", onDisconnect: "cancel", durability: "sync" });
    expect(sent[0]).toMatchObject({ path: RUNS, body: JSON.stringify({ input: "x", onDisconnect: "cancel", durability: "sync" }) });
  });

  const BAD: readonly unknown[] = [null, "", "CREATE", "Create", " create", "yes", true, 1, ["create"], { value: "create" }];

  it.each(METHODS)("%s refuses a value that is not allowed before any request", async (method) => {
    for (const [field, values] of FIELDS) {
      for (const value of [...BAD, ...FIELDS.filter(([other]) => other !== field).flatMap(([, others]) => others)]) {
        const { sent, client } = server();
        const error = await refusal(call(client, method)(asRequest({ input: "x", [field]: value }), { threadId: THREAD }));
        expect(error.code).toBe("invalid_request");
        expect(error.message).toContain(`${field} is ${values[0]} or ${values[1]}`);
        expect(sent).toEqual([]);
      }
    }
  });

  it.each(METHODS)("%s refuses ifNotExists without a thread id before any request", async (method) => {
    for (const value of ["create", "reject"]) {
      for (const options of [undefined, {}, { threadId: undefined }, { threadId: "" }]) {
        const { sent, client } = server();
        const error = await refusal(call(client, method)(asRequest({ input: "x", ifNotExists: value }), options));
        expect(error.code).toBe("invalid_request");
        expect(error.message).toContain("ifNotExists needs a thread id (options.threadId)");
        expect(sent).toEqual([]);
      }
    }
  });

  it.each(METHODS)("%s reads each field once and sends the value it checked", async (method) => {
    const { sent, client } = server();
    let reads = 0;
    const request = asRequest({ input: "x" });
    Object.defineProperty(request, "durability", { enumerable: true, get: () => (reads++ === 0 ? "sync" : "bogus") });
    await call(client, method)(request);
    expect(reads).toBe(1);
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({ input: "x", durability: "sync" });
  });

  it.each(METHODS)("%s names a field that is not allowed before a breakpoint conflict", async (method) => {
    const { sent, client } = server();
    const request = asRequest({ input: "x", durability: "bogus", interruptBefore: ["a"], breakpoints: { before: ["b"] } });
    const error = await refusal(call(client, method)(request));
    expect(error.message).toContain("durability is sync or exit");
    expect(sent).toEqual([]);
  });

  it.each(METHODS)("%s reads the thread id once, for the check and the path alike", async (method) => {
    const { sent, client } = server();
    await call(client, method)(asRequest({ input: "x", ifNotExists: "create" }), Object.create({ threadId: THREAD }) as Record<string, unknown>);
    expect(sent[0]?.path).toBe(THREAD_RUNS);
    const changing = server();
    let reads = 0;
    const options = Object.defineProperty({}, "threadId", { enumerable: true, get: () => (reads++ === 0 ? THREAD : undefined) });
    await call(changing.client, method)(asRequest({ input: "x", ifNotExists: "create" }), options);
    expect(reads).toBe(1);
    expect(changing.sent[0]?.path).toBe(THREAD_RUNS);
  });

  it("createBatch refuses ifNotExists on any item before any request: batch runs are stateless", async () => {
    for (const value of ["create", "reject"]) {
      const { sent, client } = server();
      const error = await refusal(client.runs.createBatch([{ input: "a" }, asRequest({ input: "b", ifNotExists: value })]));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain("runs[1] must not name ifNotExists");
      expect(sent).toEqual([]);
    }
  });

  it("createBatch refuses an onDisconnect or durability value that is not allowed before any request", async () => {
    for (const [field, values] of FIELDS.filter(([name]) => name !== "ifNotExists")) {
      const { sent, client } = server();
      const error = await refusal(client.runs.createBatch([{ input: "a" }, asRequest({ input: "b", [field]: "bogus" })]));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(`runs[1]: ${field} is ${values[0]} or ${values[1]}`);
      expect(sent).toEqual([]);
    }
  });

  it("createBatch sends allowed onDisconnect and durability values as written", async () => {
    const sent: Sent[] = [];
    const client = connect(BASE, { token: TOKEN, fetch: async (input: string, init?: RequestInit) => {
      sent.push({ method: init?.method ?? "GET", path: String(input).slice(BASE.length), body: typeof init?.body === "string" ? init.body : undefined, prefer: null });
      return json(202, { runs: [run("running"), run("running")] });
    } });
    await client.runs.createBatch([{ input: "a", onDisconnect: "continue" }, { input: "b", durability: "exit" }]);
    expect(sent[0]?.path).toBe("/studio/v1/runs/batch");
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({ runs: [{ input: "a", onDisconnect: "continue" }, { input: "b", durability: "exit" }] });
  });

  it.each(METHODS)("%s refuses each field beside a command before any request", async (method) => {
    for (const [field, values] of FIELDS) {
      const { sent, client } = server();
      const error = await refusal(call(client, method)(asRequest({ command: { resume: "pro" }, [field]: values[0] }), { threadId: THREAD }));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toContain(`these run fields do not apply: ${field}`);
      expect(sent).toEqual([]);
    }
  });
});
