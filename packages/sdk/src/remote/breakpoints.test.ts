// Run breakpoint reads and replacements, and LangGraph's interruptBefore/interruptAfter names on run starts.
// No server runs: a fake fetch records each request, including headers and bodies, and answers it once.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient, type RemoteStreamPart } from "./index.js";
import type { RemoteBreakpoints, RemoteRunOptions, RemoteRunRequest } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`, a fresh Response each time. */
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const call: Call = {
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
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

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

async function drain(stream: AsyncIterable<RemoteStreamPart>): Promise<RemoteStreamPart[]> {
  const parts: RemoteStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

// Keep this test compilable before the methods exist: the missing methods must fail at runtime, not at import time.
interface BreakpointResult {
  readonly runId: string;
  readonly breakpoints: { readonly before: readonly string[]; readonly after: readonly string[] };
  readonly live: boolean;
}
type BreakpointRuns = RemoteAgentClient["runs"] & {
  getBreakpoints(runId: string, options?: { readonly signal?: AbortSignal }): Promise<BreakpointResult>;
  setBreakpoints(runId: string, breakpoints: RemoteBreakpoints, options?: { readonly signal?: AbortSignal }): Promise<BreakpointResult>;
};
type StartRequest = RemoteRunRequest & {
  readonly interruptBefore?: readonly string[];
  readonly interruptAfter?: readonly string[];
};
const breakpointRuns = (client: RemoteAgentClient): BreakpointRuns => client.runs as BreakpointRuns;
const methods = ["create", "wait", "stream"] as const;
type StartMethod = typeof methods[number];

async function start(client: RemoteAgentClient, method: StartMethod, request: StartRequest, options: RemoteRunOptions = {}): Promise<unknown> {
  if (method === "stream") return drain(await client.runs.stream(request, options));
  return client.runs[method](request, options);
}

const BREAKPOINTS: BreakpointResult = { runId: "r 1/a?#%", breakpoints: { before: ["review"], after: ["draft"] }, live: true };
const PATH = "/studio/v1/runs/r%201%2Fa%3F%23%25/breakpoints";
const RUN = { id: "r 1/a", status: "succeeded", output: "done" };
const END = "event: studio.end\ndata: {}\n\n";
const startAnswer = (call: Call): Response => call.method === "POST"
  ? json(call.headers.has("prefer") ? 202 : 200, RUN)
  : new Response(END, { status: 200, headers: { "content-type": "text/event-stream" } });

function expectPlain(call: Call): void {
  const label = `${call.method} ${call.path}`;
  expect(call.headers.get("authorization"), label).toBe(`Bearer ${TOKEN}`);
  expect(call.headers.get("idempotency-key"), label).toBeNull();
  expect(call.headers.get("prefer"), label).toBeNull();
  expect(call.init?.credentials, label).toBe("omit");
  expect(call.init?.redirect, label).toBe("manual");
  expect(call.url, label).not.toContain(TOKEN);
}

const invalidLists: Array<[string, unknown]> = [
  ["null", null], ["a string", "review"], ["a number", 1], ["a boolean", true], ["an object", {}],
  ["an empty node id", ["review", ""]], ["a non-string node id", ["review", 1]],
  ["a null node id", [null]], ["a nested array", [["review"]]], ["a sparse array", new Array<string>(1)]
];

/** A blocking call sends the caller's signal joined with the connect bound: the same signal, or one that is not aborted unless the caller's is. */
function joinsCaller(sent: AbortSignal | null | undefined, caller: AbortSignal | undefined): void {
  if (sent === caller) return;
  expect(sent).toBeInstanceOf(AbortSignal);
  expect(sent?.aborted).toBe(caller?.aborted ?? false);
}

describe("run breakpoints", () => {
  it("reads the encoded run's breakpoint resource once, with the caller's signal", async () => {
    const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
    const client = connect(BASE, { token: TOKEN, fetch });
    const controller = new AbortController();
    expect(await breakpointRuns(client).getBreakpoints(BREAKPOINTS.runId, { signal: controller.signal })).toEqual(BREAKPOINTS);
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET", BASE + PATH, undefined]]);
    expect(Object.fromEntries(calls[0]!.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expectPlain(calls[0]!);
  });

  it("reads without options and preserves live=false and empty lists", async () => {
    const answer = { runId: "r_1", breakpoints: { before: [], after: [] }, live: false };
    const { calls, fetch } = recorder(() => json(200, answer));
    expect(await breakpointRuns(connect(BASE, { token: TOKEN, fetch })).getBreakpoints("r_1")).toEqual(answer);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBeUndefined();
  });

  it("replaces both sides with PUT, not PATCH, carrying only JSON headers and the signal", async () => {
    const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
    const client = connect(BASE, { token: TOKEN, fetch });
    const controller = new AbortController();
    const before = Object.freeze(["review"]), after = Object.freeze(["draft"]);
    const breakpoints = Object.freeze({ before, after });
    expect(await breakpointRuns(client).setBreakpoints(BREAKPOINTS.runId, breakpoints, { signal: controller.signal })).toEqual(BREAKPOINTS);
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["PUT", BASE + PATH, { before: ["review"], after: ["draft"] }]]);
    expect(Object.fromEntries(calls[0]!.headers)).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json"
    });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expectPlain(calls[0]!);
    expect(breakpoints).toEqual({ before: ["review"], after: ["draft"] });
  });

  const replacements: Array<[string, RemoteBreakpoints, RemoteBreakpoints]> = [
    ["neither side", {}, { before: [], after: [] }],
    ["before only", { before: ["review"] }, { before: ["review"], after: [] }],
    ["after only", { after: ["draft"] }, { before: [], after: ["draft"] }],
    ["empty lists", { before: [], after: [] }, { before: [], after: [] }],
    ["undefined sides", { before: undefined, after: undefined } as unknown as RemoteBreakpoints, { before: [], after: [] }]
  ];
  it.each(replacements)("sends both keys for %s without options", async (_label, breakpoints, expected) => {
    const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
    await breakpointRuns(connect(BASE, { token: TOKEN, fetch })).setBreakpoints("r_1", breakpoints);
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["PUT", `${BASE}/studio/v1/runs/r_1/breakpoints`, expected]]);
    expect(calls[0]!.init?.signal).toBeUndefined();
    expectPlain(calls[0]!);
  });

  for (const side of ["before", "after"] as const) {
    it.each(invalidLists)(`refuses ${side} containing %s before any request`, async (_label, value) => {
      const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
      const error = await refusal(breakpointRuns(connect(BASE, { token: TOKEN, fetch })).setBreakpoints("r_1", { [side]: value } as RemoteBreakpoints));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(calls).toHaveLength(0);
    });
  }

  it.each([[null], ["review"], [[]], [1]])("refuses a non-object breakpoint request (%s) before fetch", async (value) => {
    const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
    const error = await refusal(breakpointRuns(connect(BASE, { token: TOKEN, fetch })).setBreakpoints("r_1", value as unknown as RemoteBreakpoints));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it("reads breakpoint sides only as own fields, without invoking inherited getters", async () => {
    const inherited = { get before(): never { throw new Error("inherited before"); }, get after(): never { throw new Error("inherited after"); } };
    const { calls, fetch } = recorder(() => json(200, BREAKPOINTS));
    await breakpointRuns(connect(BASE, { token: TOKEN, fetch })).setBreakpoints("r_1", Object.create(inherited) as RemoteBreakpoints);
    expect(calls.map((call) => call.body)).toEqual([{ before: [], after: [] }]);
  });
});

describe.each(methods)("runs.%s breakpoint names", (method) => {
  it("maps both names without sending them, preserving the request, options, and headers", async () => {
    const { calls, fetch } = recorder(startAnswer);
    const client = connect(BASE, { token: TOKEN, fetch });
    const controller = new AbortController();
    const request = Object.freeze({
      input: { question: "hello" }, entry: "support", metadata: { source: "test" }, durability: "sync" as const,
      interruptBefore: Object.freeze(["review"]), interruptAfter: Object.freeze(["draft"])
    });
    await start(client, method, request, { threadId: "t 1/a", idempotencyKey: "once", signal: controller.signal });
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["POST", `${BASE}/studio/v1/threads/t%201%2Fa/runs`],
      ...(method === "stream" ? [["GET", `${BASE}/studio/v1/runs/r%201%2Fa/stream`]] : [])
    ]);
    const call = calls[0]!;
    expect(call.body).toEqual({
      input: { question: "hello" }, entry: "support", metadata: { source: "test" }, durability: "sync",
      breakpoints: { before: ["review"], after: ["draft"] }
    });
    expect(Object.fromEntries(call.headers)).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "idempotency-key": "once",
      prefer: method === "wait" ? "respond-early" : "respond-async"
    });
    joinsCaller(call.init?.signal, controller.signal);
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
    expect(request.interruptBefore).toEqual(["review"]);
    expect(Object.hasOwn(request, "breakpoints")).toBe(false);
    if (method === "stream") expect(calls[1]!.headers.get("accept")).toBe("text/event-stream");
  });

  const mappings: Array<[string, StartRequest, unknown]> = [
    ["before only", { input: null, interruptBefore: ["review"] }, { input: null, breakpoints: { before: ["review"] } }],
    ["after only", { input: null, interruptAfter: ["draft"] }, { input: null, breakpoints: { after: ["draft"] } }],
    ["empty names", { input: null, interruptBefore: [], interruptAfter: [] }, { input: null, breakpoints: { before: [], after: [] } }],
    ["before with native after", { input: null, interruptBefore: ["review"], breakpoints: { after: ["draft"] } }, { input: null, breakpoints: { before: ["review"], after: ["draft"] } }],
    ["after with native before", { input: null, interruptAfter: ["draft"], breakpoints: { before: ["review"] } }, { input: null, breakpoints: { before: ["review"], after: ["draft"] } }],
    ["native names", { input: null, breakpoints: { before: ["review"], after: ["draft"] } }, { input: null, breakpoints: { before: ["review"], after: ["draft"] } }],
    ["no breakpoints", { input: null }, { input: null }],
    ["undefined names", { input: null, interruptBefore: undefined, interruptAfter: undefined } as unknown as StartRequest, { input: null }]
  ];
  it.each(mappings)("sends %s on the stateless run route", async (_label, request, body) => {
    const { calls, fetch } = recorder(startAnswer);
    await start(connect(BASE, { token: TOKEN, fetch }), method, request);
    expect([calls[0]!.method, calls[0]!.url, calls[0]!.body]).toEqual(["POST", `${BASE}/studio/v1/runs`, body]);
    expect(calls).toHaveLength(method === "stream" ? 2 : 1);
  });

  for (const [alias, side] of [["interruptBefore", "before"], ["interruptAfter", "after"]] as const) {
    const conflicts: Array<[string, readonly string[], readonly string[]]> = [
      ["empty", [], []], ["equal", ["review"], ["review"]], ["different", ["review"], ["draft"]]
    ];
    it.each(conflicts)(`refuses ${alias} together with breakpoints.${side} when %s`, async (_label, named, native) => {
      const { calls, fetch } = recorder(startAnswer);
      const request = { input: null, [alias]: named, breakpoints: { [side]: native } };
      const error = await refusal(start(connect(BASE, { token: TOKEN, fetch }), method, request));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(calls).toHaveLength(0);
    });

    it.each(invalidLists)(`refuses ${alias} containing %s before any request`, async (_label, value) => {
      const { calls, fetch } = recorder(startAnswer);
      const request = { input: null, [alias]: value } as StartRequest;
      const error = await refusal(start(connect(BASE, { token: TOKEN, fetch }), method, request));
      expect([error.status, error.code]).toEqual([null, "invalid_request"]);
      expect(calls).toHaveLength(0);
    });
  }

  it.each([[null], ["review"], [[]], [1]])("refuses a non-object native breakpoint request (%s) when mapping names", async (value) => {
    const { calls, fetch } = recorder(startAnswer);
    const request = { input: null, interruptBefore: ["review"], breakpoints: value } as unknown as StartRequest;
    const error = await refusal(start(connect(BASE, { token: TOKEN, fetch }), method, request));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it("does not read inherited names or inherited breakpoints", async () => {
    const inherited = {
      get interruptBefore(): never { throw new Error("inherited interruptBefore"); },
      get interruptAfter(): never { throw new Error("inherited interruptAfter"); },
      get breakpoints(): never { throw new Error("inherited breakpoints"); }
    };
    const request = Object.defineProperty(Object.create(inherited), "input", { value: null, enumerable: true }) as StartRequest;
    const { calls, fetch } = recorder(startAnswer);
    await start(connect(BASE, { token: TOKEN, fetch }), method, request);
    expect(calls[0]!.body).toEqual({ input: null });
  });

  it("does not treat inherited breakpoint sides as conflicts or send them", async () => {
    const inherited = { get before(): never { throw new Error("inherited before"); }, get after(): never { throw new Error("inherited after"); } };
    const request = { input: null, interruptBefore: ["review"], interruptAfter: ["draft"], breakpoints: Object.create(inherited) as RemoteBreakpoints };
    const { calls, fetch } = recorder(startAnswer);
    await start(connect(BASE, { token: TOKEN, fetch }), method, request);
    expect(calls[0]!.body).toEqual({ input: null, breakpoints: { before: ["review"], after: ["draft"] } });
  });

  it("maps a non-enumerable own name", async () => {
    const request = Object.defineProperty({ input: null }, "interruptBefore", { value: ["review"] });
    const { calls, fetch } = recorder(startAnswer);
    await start(connect(BASE, { token: TOKEN, fetch }), method, request);
    expect(calls[0]!.body).toEqual({ input: null, breakpoints: { before: ["review"] } });
  });
});

const operations: Array<[string, (client: RemoteAgentClient) => Promise<unknown>]> = [
  ["runs.getBreakpoints", (client) => breakpointRuns(client).getBreakpoints("r_1")],
  ["runs.setBreakpoints", (client) => breakpointRuns(client).setBreakpoints("r_1", { before: ["review"] })],
  ...methods.map((method): [string, (client: RemoteAgentClient) => Promise<unknown>] =>
    [`runs.${method}`, (client) => start(client, method, { input: null, interruptBefore: ["review"] })])
];

describe.each(operations)("%s refusals", (_label, call) => {
  const refusals: Array<[number, string]> = [
    [400, "invalid_request"], [404, "not_found"], [409, "run_already_ended"],
    [422, "breakpoint_before_entry"], [422, "breakpoint_after_terminal"], [422, "breakpoint_unknown_node"]
  ];
  it.each(refusals)("keeps status %s, code %s and details, sent once", async (status, code) => {
    const error = { code, message: "The server refused the breakpoint.", details: { runId: "r_1", nodeId: "review" } };
    const { calls, fetch } = recorder(() => json(status, { error }));
    const refused = await refusal(call(connect(BASE, { token: TOKEN, fetch })));
    expect([refused.status, refused.code, refused.details]).toEqual([status, code, error.details]);
    expect(refused.message).toContain(error.message);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a proxy's 503", async () => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const refused = await refusal(call(connect(BASE, { token: TOKEN, fetch })));
    expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a fetch failure", async () => {
    let tries = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { tries += 1; throw new TypeError("fetch failed"); } });
    const refused = await refusal(call(client));
    expect([refused.status, refused.code]).toEqual([null, "network_error"]);
    expect(tries).toBe(1);
  });
});

describe("server refusal own fields", () => {
  it.each(["error", "code", "message", "details"])("does not use inherited %s", async (field) => {
    const response = json(422, field === "error" ? {} : { error: {} });
    const { calls, fetch } = recorder(() => response);
    const client = connect(BASE, { token: TOKEN, fetch });
    const value = field === "error" ? { code: "inherited", message: "inherited message", details: { inherited: true } }
      : field === "details" ? { inherited: true } : "inherited";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, field);
    Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
    let error: RemoteAgentError;
    try {
      error = await refusal(breakpointRuns(client).getBreakpoints("r_1"));
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, field);
      else Object.defineProperty(Object.prototype, field, previous);
    }
    expect([error.status, error.code, error.details]).toEqual([422, "http_422", undefined]);
    expect(error.message).not.toContain("inherited");
    expect(calls).toHaveLength(1);
  });
});
