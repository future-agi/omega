// LangGraph's count names on the remote client: the thread count route, or the server's cron count.
// A fake fetch pins the requests, own-field reads, refusals, cancellation and absence of retries.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient, type RemoteThreadCountFilter } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

// Describe the new methods here so these tests can compile against a client that does not implement them yet.
type CountClient = RemoteAgentClient & {
  readonly threads: {
    count(filter?: RemoteThreadCountFilter, options?: { readonly signal?: AbortSignal }): Promise<number>;
  };
  readonly crons: {
    count(filter?: { readonly entry?: string; readonly threadId?: string | null }, options?: { readonly signal?: AbortSignal }): Promise<number>;
  };
};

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

function expectGet(call: Call, path: string): void {
  expect([call.method, call.url, call.body]).toEqual(["GET", BASE + path, undefined]);
  expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
  expect(call.init?.body).toBeUndefined();
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

const CRONS = [
  { id: "c1", entry: "support", threadId: null },
  { id: "c2", entry: "support", threadId: "thread_1" },
  { id: "c3", entry: "billing", threadId: "thread_1" },
  { id: "c4", entry: "billing", threadId: null },
  { id: "c5", entry: "support", threadId: "thread_2" }
];
const CRON_LIST = { crons: CRONS, limit: 100 };

describe("threads.count: LangGraph's count from POST /studio/v1/threads/count", () => {
  const expectCount = (call: Call, body: unknown): void => {
    expect([call.method, call.url, call.body]).toEqual(["POST", `${BASE}/studio/v1/threads/count`, body]);
    expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json" });
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
    expect(call.url).not.toContain(TOKEN);
  };

  it("posts every filter the count route takes and returns its count", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 2400 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const filter = Object.freeze({ search: "Ada / team", entry: "support/a", status: "interrupted" as const, metadata: { team: "a", tier: 2 }, ids: ["thread_1", "thread_2"] });
    const count: number = await client.threads.count(filter);
    expect(count).toBe(2400);
    expect(calls).toHaveLength(1);
    expectCount(calls[0]!, { search: "Ada / team", entry: "support/a", status: "interrupted", metadata: { team: "a", tier: 2 }, ids: ["thread_1", "thread_2"] });
  });

  it("counts all threads when filters are omitted, empty or undefined, including a count of zero", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 0 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    expect(await client.threads.count()).toBe(0);
    expect(await client.threads.count({})).toBe(0);
    expect(await client.threads.count({ search: undefined, status: undefined, metadata: undefined })).toBe(0);
    expect(calls).toHaveLength(3);
    for (const call of calls) expectCount(call, {});
  });

  it("passes the signal and reads each option once from its own fields", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(() => json(200, { count: 3 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    expect(await client.threads.count({ status: "idle" }, { signal: controller.signal })).toBe(3);
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    const inherited = Object.create({ search: "inherited", status: "idle" }) as object;
    expect(await client.threads.count(inherited)).toBe(3);
    expectCount(calls[1]!, {});
  });

  it.each(["limit", "offset", "sort", "order", "select", "extract", "values", "sortBy", "unknown"])("refuses %s before any request", async (field) => {
    const { calls, fetch } = recorder(() => json(200, { count: 19 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.threads.count({ status: "idle", [field]: 1 } as never));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["a numeric search", { search: 7 }], ["a numeric entry", { entry: 7 }], ["an unknown status type", { status: 7 }],
    ["array metadata", { metadata: [] }], ["null metadata", { metadata: null }], ["string ids", { ids: "thread_1" }],
    ["empty ids", { ids: [] }], ["numeric ids", { ids: [7] }], ["a non-object filter", "idle"]
  ])("refuses %s before any request", async (_label, filter) => {
    const { calls, fetch } = recorder(() => json(200, { count: 1 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.threads.count(filter as never));
    expect(refused.code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("refuses ids the server would refuse before any request: bad ids and more than 100 distinct ids", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 1 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const many = Array.from({ length: 101 }, (_, index) => `thread_${index}`);
    for (const ids of [["bad id"], [""], [".hidden"], ["-dash"], ["a".repeat(129)], ["thread_1", "bad/id"], many]) {
      const refused = await refusal(client.threads.count({ ids }));
      expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    }
    expect(calls).toHaveLength(0);
  });

  it("accepts exactly 100 distinct ids, and duplicates do not count toward the limit", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 4 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const hundred = Array.from({ length: 100 }, (_, index) => `thread_${index}`);
    expect(await client.threads.count({ ids: hundred })).toBe(4);
    expect(await client.threads.count({ ids: [...hundred, ...hundred] })).toBe(4);
    expect(calls).toHaveLength(2);
    expect((calls[0]!.body as { ids: string[] }).ids).toHaveLength(100);
  });

  it("treats null search, entry, status and ids like an omitted filter, and still refuses null metadata", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 2 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    expect(await client.threads.count({ search: null, entry: null, status: null, ids: null } as never)).toBe(2);
    expectCount(calls[0]!, {});
    expect(await client.threads.count({ search: null, status: "idle" } as never)).toBe(2);
    expectCount(calls[1]!, { status: "idle" });
    const refused = await refusal(client.threads.count({ metadata: null } as never));
    expect(refused.code).toBe("invalid_request");
    expect(calls).toHaveLength(2);
  });

  it("reads ids and the signal only from own fields, and each own accessor once", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 5 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const controller = new AbortController();
    Object.defineProperty(Object.prototype, "ids", { configurable: true, writable: true, value: ["thread_inherited"] });
    Object.defineProperty(Object.prototype, "signal", { configurable: true, writable: true, value: controller.signal });
    try {
      expect(await client.threads.count({ status: "idle" }, {})).toBe(5);
    } finally {
      delete (Object.prototype as Record<string, unknown>).ids;
      delete (Object.prototype as Record<string, unknown>).signal;
    }
    expectCount(calls[0]!, { status: "idle" });
    expect(calls[0]!.init?.signal).not.toBe(controller.signal);
    let idReads = 0, signalReads = 0;
    const filter = Object.defineProperty({}, "ids", { enumerable: true, get: () => { idReads += 1; return ["thread_1"]; } });
    const options = Object.defineProperty({}, "signal", { enumerable: true, get: () => { signalReads += 1; return controller.signal; } });
    expect(await client.threads.count(filter, options)).toBe(5);
    expect([idReads, signalReads]).toEqual([1, 1]);
    expectCount(calls[1]!, { ids: ["thread_1"] });
    expect(calls[1]!.init?.signal).toBe(controller.signal);
  });

  it("keeps the server's refusal status, code and details", async () => {
    const { calls, fetch } = recorder(() => json(400, { error: { code: "invalid_request", message: "status is not a thread status", details: { field: "status" } } }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.threads.count({ status: "unheard-of" as never }));
    expect([refused.status, refused.code]).toEqual([400, "invalid_request"]);
    expect(calls).toHaveLength(1);
  });

  const malformed: Array<[string, unknown]> = [
    ["a missing count", { total: 2 }],
    ["a null count", { count: null }],
    ["a string count", { count: "7" }],
    ["a boolean count", { count: true }],
    ["an object count", { count: {} }],
    ["an array count", { count: [7] }],
    ["a negative count", { count: -1 }],
    ["a fractional count", { count: 1.5 }],
    ["a null response", null],
    ["an array response", [{ count: 7 }]],
    ["a numeric response", 7]
  ];

  it.each(malformed)("refuses %s as invalid_response after one request", async (_label, answer) => {
    const { calls, fetch } = recorder(() => json(200, answer));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.threads.count());
    expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
    expect(refused.details).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it.each(["1e400", "-1e400"])("refuses a non-finite count encoded as %s", async (count) => {
    const { calls, fetch } = recorder(() => new Response(`{"count":${count}}`, { status: 200 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.threads.count());
    expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a 503", async () => {
    const { calls, fetch } = recorder(() => json(503, { error: { code: "unavailable", message: "away" } }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    await refusal(client.threads.count());
    expect(calls).toHaveLength(1);
  });

  it("never reads an inherited count, and still accepts its own zero", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "count");
    Object.defineProperty(Object.prototype, "count", { configurable: true, writable: true, value: 17 });
    try {
      let replies = 0;
      const { calls, fetch } = recorder(() => json(200, ++replies === 1 ? { total: 5 } : { count: 0 }));
      const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
      const refused = await refusal(client.threads.count());
      expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
      expect(await client.threads.count()).toBe(0);
      expect(calls).toHaveLength(2);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "count");
      else Object.defineProperty(Object.prototype, "count", previous);
    }
  });
});

function expectCountPost(call: Call, body: unknown, route = "/studio/v1/crons/count"): void {
  expect([call.method, call.url, call.body]).toEqual(["POST", BASE + route, body]);
  expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", "content-type": "application/json", authorization: `Bearer ${TOKEN}` });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

describe("crons.count: LangGraph's count from one POST /studio/v1/crons/count", () => {
  const cases: Array<[string, Parameters<CountClient["crons"]["count"]>[0], Record<string, unknown>]> = [
    ["all crons", undefined, {}], ["an empty filter", {}, {}],
    ["one entry", { entry: "support" }, { entry: "support" }],
    ["one thread", { threadId: "thread_1" }, { threadId: "thread_1" }],
    ["both filters", { entry: "support", threadId: "thread_1" }, { entry: "support", threadId: "thread_1" }],
    ["a case-sensitive entry", { entry: "Support" }, { entry: "Support" }]
  ];

  it.each(cases)("sends %s and returns the server's count, not the deployment's cron limit", async (_label, filter, body) => {
    const { calls, fetch } = recorder(() => json(200, { count: 3, limit: 100 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const count: number = await client.crons.count(filter === undefined ? undefined : Object.freeze(filter));
    expect(count).toBe(3);
    expect(calls).toHaveLength(1);
    expectCountPost(calls[0]!, body);
  });

  it("returns zero for an empty deployment and permits omitting the filter", async () => {
    const { calls, fetch } = recorder(() => json(200, { count: 0 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    expect(await client.crons.count()).toBe(0);
    expect(calls).toHaveLength(1);
    expectCountPost(calls[0]!, {});
  });

  const invalidFilters: Array<[string, unknown]> = [
    ["an empty entry", { entry: "" }], ["a null entry", { entry: null }],
    ["a numeric entry", { entry: 7 }], ["a boolean entry", { entry: false }],
    ["an array entry", { entry: [] }], ["an object entry", { entry: {} }],
    ["an empty thread id", { threadId: "" }],
    ["a numeric thread id", { threadId: 7 }], ["a boolean thread id", { threadId: false }],
    ["an array thread id", { threadId: [] }], ["an object thread id", { threadId: {} }],
    ["an invalid thread id with a valid entry", { entry: "support", threadId: 7 }]
  ];

  it.each(invalidFilters)("refuses %s with invalid_request before any request", async (_label, filter) => {
    const { calls, fetch } = recorder(() => json(200, { count: 0 }));
    const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
    const refused = await refusal(client.crons.count(filter as never));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(refused.details).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("counts crons on no thread from search pages, matching an own null threadId rather than a missing one", async () => {
    const previousThread = Object.getOwnPropertyDescriptor(Object.prototype, "threadId");
    Object.defineProperty(Object.prototype, "threadId", { configurable: true, writable: true, value: null });
    try {
      const crons = [{ id: "missing", entry: "support" }, ...CRONS];
      // Applies the body's entry filter, as the server does.
      const { calls, fetch } = recorder((call) => {
        const entry = (call.body as { entry?: string }).entry;
        const matching = crons.filter((cron) => entry === undefined || cron.entry === entry);
        return json(200, { crons: matching, total: matching.length });
      });
      const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
      expect(await client.crons.count({ threadId: null })).toBe(2);
      expect(await client.crons.count({ entry: "support", threadId: null })).toBe(1);
      expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
        ["POST", "/studio/v1/crons/search", { sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 }],
        ["POST", "/studio/v1/crons/search", { entry: "support", sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 }]
      ]);
    } finally {
      if (previousThread === undefined) Reflect.deleteProperty(Object.prototype, "threadId");
      else Object.defineProperty(Object.prototype, "threadId", previousThread);
    }
  });

  it("refuses a missing or malformed count as invalid_response", async () => {
    for (const answer of [{}, { count: null }, { count: -1 }, { count: 2.5 }, { count: "2" }, CRON_LIST, [], null]) {
      const { calls, fetch } = recorder(() => json(200, answer));
      const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
      const refused = await refusal(client.crons.count());
      expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
      expect(calls).toHaveLength(1);
    }
  });

  it("does not read an inherited count", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "count");
    Object.defineProperty(Object.prototype, "count", { configurable: true, writable: true, value: 5 });
    try {
      const { calls, fetch } = recorder(() => json(200, {}));
      const client = connect(BASE, { token: TOKEN, fetch }) as CountClient;
      const refused = await refusal(client.crons.count());
      expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
      expect(calls).toHaveLength(1);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "count");
      else Object.defineProperty(Object.prototype, "count", previous);
    }
  });
});

describe("count cancellation and refusals without retries", () => {
  const operations: Array<[string, (client: CountClient, signal?: AbortSignal) => Promise<number>, string]> = [
    ["threads.count", (client, signal) => client.threads.count({ entry: "support" }, signal === undefined ? {} : { signal }), "POST /studio/v1/threads/count"],
    ["crons.count", (client, signal) => client.crons.count({ entry: "support" }, signal === undefined ? {} : { signal }), "POST /studio/v1/crons/count"]
  ];

  it.each(operations)("%s passes the separate options signal to its only request", async (_label, count, path) => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(() => json(200, { ...CRON_LIST, total: 3, count: 3 }));
    expect(await count(connect(BASE, { token: TOKEN, fetch }) as CountClient, controller.signal)).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    if (path.startsWith("POST ")) expectCountPost(calls[0]!, { entry: "support" }, path.slice(5));
    else expectGet(calls[0]!, path);
  });

  it.each(operations)("%s preserves an abort reason without retrying", async (_label, count) => {
    const controller = new AbortController();
    const reason = new Error("caller stopped counting");
    controller.abort(reason);
    const { calls, fetch } = recorder(() => { throw reason; });
    await expect(count(connect(BASE, { token: TOKEN, fetch }) as CountClient, controller.signal)).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it.each(operations)("%s preserves a server refusal's status, code and details", async (_label, count) => {
    for (const status of [403, 422, 503]) {
      const error = { code: "count_refused", message: "Counting is unavailable.", details: { operation: "count", retryable: false } };
      const { calls, fetch } = recorder(() => json(status, { error }));
      const refused = await refusal(count(connect(BASE, { token: TOKEN, fetch }) as CountClient));
      expect([refused.status, refused.code, refused.details]).toEqual([status, error.code, error.details]);
      expect(refused.message).toContain(error.message);
      expect(calls).toHaveLength(1);
    }
  });

  it.each(operations)("%s refuses a proxy's non-JSON 503 once, without retrying", async (_label, count) => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const refused = await refusal(count(connect(BASE, { token: TOKEN, fetch }) as CountClient));
    expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s reports a network error after one attempt", async (_label, count) => {
    const { calls, fetch } = recorder(() => { throw new TypeError("fetch failed"); });
    const refused = await refusal(count(connect(BASE, { token: TOKEN, fetch }) as CountClient));
    expect([refused.status, refused.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });
});
