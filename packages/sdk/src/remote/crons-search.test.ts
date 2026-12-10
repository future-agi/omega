// LangGraph's crons.search and crons.count: exact filters sent to the server's search and count routes, and the
// client's own rule for threadId null (crons on no thread), which the server has no filter for.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteCron, RemoteCronSearchFilter } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
type Filter = RemoteCronSearchFilter | undefined;

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly init: RequestInit | undefined;
  readonly body: Record<string, unknown>;
}

const own = (holder: unknown, key: string): unknown =>
  holder !== null && typeof holder === "object" && Object.hasOwn(holder, key) ? (holder as Record<string, unknown>)[key] : undefined;

// The server's exact matches on own fields, in its order, over a fixed set of crons.
function server(items: readonly unknown[]) {
  return (call: Call): Response => {
    const { entry, threadId, paused, limit = 10, offset = 0 } = call.body as { entry?: string; threadId?: string; paused?: boolean; limit?: number; offset?: number };
    const matches = items.filter((item) => (entry === undefined || own(item, "entry") === entry) &&
      (threadId === undefined || own(item, "threadId") === threadId) && (paused === undefined || own(item, "paused") === paused));
    return call.url.endsWith("/count") ? json(200, { count: matches.length })
      : json(200, { crons: matches.slice(offset, offset + limit), total: matches.length });
  };
}

function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), init,
      body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {} };
    calls.push(call);
    return answer(call);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

function expectPost(call: Call, path: "search" | "count", body: Record<string, unknown>): void {
  expect([call.method, call.url, call.body]).toEqual(["POST", `${BASE}/studio/v1/crons/${path}`, body]);
  expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", "content-type": "application/json", authorization: `Bearer ${TOKEN}` });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

const CRONS = [
  { id: "z", entry: "echo", threadId: null, paused: true, schedule: "@daily", metadata: { team: "ops" } },
  { id: "b", entry: "echo", threadId: "t/1", paused: false },
  { id: "a", entry: "echo-more", threadId: null },
  { id: "y", entry: "Echo", threadId: "t/1" },
  { id: "d", entry: "echo", threadId: "t/10" },
  { id: "c", entry: "echo", threadId: "" },
  { id: "x", entry: "café /?&", threadId: "t/1" }
];

const invalidFilters: Array<[string, unknown]> = [
  ["an empty entry", { entry: "" }], ["a null entry", { entry: null }],
  ["a numeric entry", { entry: 7 }], ["a boolean entry", { entry: false }],
  ["an array entry", { entry: [] }], ["an object entry", { entry: {} }],
  ["an empty thread id", { threadId: "" }],
  ["a numeric thread id", { threadId: 7 }], ["a boolean thread id", { threadId: false }],
  ["an array thread id", { threadId: [] }], ["an object thread id", { threadId: {} }],
  ["an invalid thread id with a valid entry", { entry: "echo", threadId: 7 }],
  ...[0, -1, 1001, 1.5, NaN, Infinity, -Infinity, null, true, false, "10", [], {}].map(
    (limit): [string, unknown] => [`invalid limit ${String(limit)}`, { limit }]),
  ...[-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, true, false, "0", [], {}].map(
    (offset): [string, unknown] => [`invalid offset ${String(offset)}`, { offset }])
];

describe("crons.search: LangGraph's search on POST /studio/v1/crons/search", () => {
  it("returns a bare array of unchanged crons with default limit 10 and offset 0", async () => {
    const crons = Array.from({ length: 14 }, (_, index) => ({ ...CRONS[0], id: `cron-${14 - index}` }));
    const { calls, client } = recorder(server(crons));
    for (const filter of [undefined, {}, { entry: undefined, threadId: undefined, limit: undefined, offset: undefined }]) {
      const result: readonly RemoteCron[] = await client.crons.search(filter as Filter);
      expect(result).toEqual(crons.slice(0, 10));
      expect(Array.isArray(result)).toBe(true);
    }
    expect(calls).toHaveLength(3);
    for (const call of calls) expectPost(call, "search", { limit: 10, offset: 0 });
  });

  // [label, filter, matching indices, filter fields sent]; a null threadId pages the search route without it.
  const cases: Array<[string, Filter, number[], Record<string, unknown>]> = [
    ["all crons", undefined, [0, 1, 2, 3, 4, 5, 6], {}],
    ["an empty filter", {}, [0, 1, 2, 3, 4, 5, 6], {}],
    ["an exact entry", { entry: "echo" }, [0, 1, 4, 5], { entry: "echo" }],
    ["a case-sensitive entry", { entry: "Echo" }, [3], { entry: "Echo" }],
    ["no entry substring match", { entry: "ech" }, [], { entry: "ech" }],
    ["an exact thread", { threadId: "t/1" }, [1, 3, 6], { threadId: "t/1" }],
    ["no thread substring match", { threadId: "t" }, [], { threadId: "t" }],
    ["a case-sensitive thread", { threadId: "T/1" }, [], { threadId: "T/1" }],
    ["unbound crons", { threadId: null }, [0, 2], {}],
    ["both filters", { entry: "echo", threadId: "t/1" }, [1], { entry: "echo", threadId: "t/1" }],
    ["entry and null thread", { entry: "echo", threadId: null }, [0], { entry: "echo" }],
    ["incompatible filters", { entry: "Echo", threadId: null }, [], { entry: "Echo" }],
    ["paused crons", { paused: true }, [0], { paused: true }],
    ["special characters", { entry: "café /?&" }, [6], { entry: "café /?&" }],
    ["an absent entry", { entry: "missing" }, [], { entry: "missing" }]
  ];

  it.each(cases)("matches %s exactly as count does", async (_label, filter, indices, body) => {
    const { calls, client } = recorder(server(CRONS));
    const frozen = filter === undefined ? undefined : Object.freeze(filter);
    const unbound = filter?.threadId === null;
    expect(await client.crons.search(frozen)).toEqual(indices.map((index) => CRONS[index]));
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, "search", { ...body, limit: unbound ? 100 : 10, offset: 0 });
    expect(await client.crons.count(frozen)).toBe(indices.length);
    expect(calls).toHaveLength(2);
    if (unbound) expectPost(calls[1]!, "search", { ...body, sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 });
    else expectPost(calls[1]!, "count", body);
  });

  const pages: Array<[Filter, number[], Record<string, unknown>]> = [
    [{ limit: 1 }, [0], { limit: 1, offset: 0 }], [{ offset: 5 }, [5, 6], { limit: 10, offset: 5 }],
    [{ entry: "echo", limit: 2, offset: 1 }, [1, 4], { entry: "echo", limit: 2, offset: 1 }],
    [{ threadId: "t/1", limit: 1, offset: 1 }, [3], { threadId: "t/1", limit: 1, offset: 1 }],
    [{ threadId: null, limit: 1, offset: 1 }, [2], { limit: 100, offset: 0 }],
    [{ entry: "echo", offset: 4 }, [], { entry: "echo", limit: 10, offset: 4 }], [{ offset: 7 }, [], { limit: 10, offset: 7 }],
    [{ offset: 100 }, [], { limit: 10, offset: 100 }],
    [{ offset: Number.MAX_SAFE_INTEGER }, [], { limit: 10, offset: Number.MAX_SAFE_INTEGER }]
  ];

  it.each(pages)("pages in server order with %j", async (filter, indices, body) => {
    const { calls, client } = recorder(server(CRONS));
    expect(await client.crons.search(Object.freeze(filter!))).toEqual(indices.map((index) => CRONS[index]));
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, "search", body);
  });

  it("asks for a limit above 100 in pages of 100 and stops on the short page", async () => {
    const crons = Array.from({ length: 230 }, (_, index) => ({ id: `c${index}`, entry: "echo", threadId: null }));
    const { calls, client } = recorder(server(crons));
    expect(await client.crons.search({ entry: "echo", limit: 1000, offset: 2 })).toEqual(crons.slice(2));
    expect(calls.map((call) => call.body)).toEqual([0, 1, 2].map((page) => ({ entry: "echo", limit: 100, offset: 2 + page * 100 })));
  });

  it("applies the default page size to unbound matches, including a nonzero offset", async () => {
    const crons = Array.from({ length: 30 }, (_, index) => ({ id: `c${index}`, entry: "echo", threadId: index % 2 ? null : "t/1" }));
    const { calls, client } = recorder(server(crons));
    expect(await client.crons.search({ threadId: null, offset: 2 })).toEqual(crons.filter((cron) => cron.threadId === null).slice(2, 12));
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, "search", { limit: 100, offset: 0 });
  });

  it("returns an empty array for an empty deployment", async () => {
    const { calls, client } = recorder(server([]));
    expect(await client.crons.search()).toEqual([]);
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, "search", { limit: 10, offset: 0 });
  });

  it.each(invalidFilters)("refuses %s before any request", async (_label, filter) => {
    const { calls, client } = recorder(server(CRONS));
    const error = await refusal(client.crons.search(filter as never));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(calls).toHaveLength(0);
  });

  it("ignores inherited filter and pagination fields", async () => {
    const { calls, client } = recorder(server(CRONS));
    expect(await client.crons.search(Object.create({ entry: "absent", threadId: null, limit: 1, offset: 4 }) as Filter)).toEqual(CRONS);
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, "search", { limit: 10, offset: 0 });
  });

  it("keeps only crons with an own null threadId, distinguishing null from missing", async () => {
    const previousThread = Object.getOwnPropertyDescriptor(Object.prototype, "threadId");
    Object.defineProperty(Object.prototype, "threadId", { configurable: true, writable: true, value: null });
    try {
      const crons = [{ id: "missing", entry: "echo" }, { id: "null", threadId: null },
        { id: "both", entry: "echo", threadId: null }, { id: "aliases", entryId: "echo", thread_id: null }];
      const { calls, client } = recorder(server(crons));
      expect(await client.crons.search({ threadId: null })).toEqual([crons[1], crons[2]]);
      expect(await client.crons.search({ entry: "echo", threadId: null })).toEqual([crons[2]]);
      expect(await client.crons.search({ threadId: null, offset: 1, limit: 1 })).toEqual([crons[2]]);
      expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { entry: "echo", limit: 100, offset: 0 }, { limit: 100, offset: 0 }]);
    } finally {
      if (previousThread === undefined) Reflect.deleteProperty(Object.prototype, "threadId");
      else Object.defineProperty(Object.prototype, "threadId", previousThread);
    }
  });

  it("refuses malformed search answers even when the requested offset is beyond all matches", async () => {
    for (const answer of [{}, { crons: null }, { crons: {} }, { crons: "crons" }, { crons: 3 }, [], null, 7]) {
      const { calls, client } = recorder(() => json(200, answer));
      const error = await refusal(client.crons.search({ entry: "absent", offset: 1000 }));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_response", undefined]);
      expect(calls).toHaveLength(1);
      expectPost(calls[0]!, "search", { entry: "absent", limit: 10, offset: 1000 });
    }
  });

  it("refuses an inherited cron list", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "crons");
    Object.defineProperty(Object.prototype, "crons", { configurable: true, writable: true, value: CRONS });
    try {
      const { calls, client } = recorder(() => json(200, {}));
      const error = await refusal(client.crons.search());
      expect([error.status, error.code]).toEqual([null, "invalid_response"]);
      expect(calls).toHaveLength(1);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "crons");
      else Object.defineProperty(Object.prototype, "crons", previous);
    }
  });
});

describe("crons.search cancellation and refusals without retries", () => {
  it("passes the separate options signal with either a supplied or omitted filter", async () => {
    const controller = new AbortController();
    const { calls, client } = recorder(server(CRONS));
    expect(await client.crons.search({ entry: "echo", limit: 1, offset: 1 }, { signal: controller.signal })).toEqual([CRONS[1]]);
    expect(await client.crons.search(undefined, { signal: controller.signal })).toEqual(CRONS);
    expect(await client.crons.search({ threadId: null }, { signal: controller.signal })).toEqual([CRONS[0], CRONS[2]]);
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });

  it("preserves an abort reason without retrying", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped searching");
    controller.abort(reason);
    const { calls, client } = recorder(() => { throw reason; });
    await expect(client.crons.search(undefined, { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it.each([403, 422, 503])("preserves a %s refusal's status, code and details after one attempt", async (status) => {
    const error = { code: "search_refused", message: "Search is unavailable.", details: { operation: "search", retryable: false } };
    const { calls, client } = recorder(() => json(status, { error }));
    const refused = await refusal(client.crons.search({ entry: "echo" }));
    expect([refused.status, refused.code, refused.details]).toEqual([status, error.code, error.details]);
    expect(refused.message).toContain(error.message);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a non-JSON 503", async () => {
    const { calls, client } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const error = await refusal(client.crons.search());
    expect([error.status, error.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it("reports a network error without retrying", async () => {
    const { calls, client } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(client.crons.search());
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });
});
