// crons.search and crons.count on the server's POST /studio/v1/crons/search and /studio/v1/crons/count routes.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient } from "./index.js";
import type { RemoteCron } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const SEARCH = "/studio/v1/crons/search";
const COUNT = "/studio/v1/crons/count";

// Keep the contracts compilable against the client before the new filters are implemented.
interface Filter {
  readonly entry?: string;
  readonly threadId?: string | null;
  readonly paused?: boolean;
  readonly sortBy?: "createdAt" | "nextRunAt" | "created_at" | "next_run_at";
  readonly sortOrder?: "asc" | "desc";
  readonly limit?: number;
  readonly offset?: number;
}
type CountFilter = Pick<Filter, "entry" | "threadId" | "paused">;
type ServerClient = RemoteAgentClient & {
  readonly crons: {
    search(filter?: Filter, options?: { readonly signal?: AbortSignal }): Promise<readonly RemoteCron[]>;
    count(filter?: CountFilter, options?: { readonly signal?: AbortSignal }): Promise<number>;
  };
};

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly init: RequestInit | undefined;
  readonly body: unknown;
}

function recorder(answer: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const text = init?.body;
    const call = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers), init,
      body: typeof text === "string" ? JSON.parse(text) as unknown : text };
    calls.push(call);
    return answer(call, calls.length - 1);
  };
  const client = connect(BASE, { token: TOKEN, fetch }) as ServerClient;
  return { calls, client };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

function expectPost(call: Call, path: string, body: unknown): void {
  expect([call.method, call.url]).toEqual(["POST", BASE + path]);
  expect(Object.fromEntries(call.headers)).toEqual({
    accept: "application/json", "content-type": "application/json", authorization: `Bearer ${TOKEN}`
  });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
  expect(typeof call.init?.body).toBe("string");
  expect(call.body).toEqual(body);
}

const cron = (id: string, fields: Record<string, unknown> = {}) => ({ id, entry: "echo", threadId: null, paused: false, schedule: "@daily", ...fields });
const crons = (from: number, length: number) => Array.from({ length }, (_, index) => cron(`c${from + index}`));

describe("crons.search sends POST /studio/v1/crons/search", () => {
  it("sends the default limit and offset and returns the server's crons unchanged", async () => {
    const page = [cron("b", { metadata: { team: "ops" } }), cron("a", { threadId: "t/1" })];
    for (const filter of [undefined, {}, { entry: undefined, threadId: undefined, paused: undefined, sortBy: undefined, sortOrder: undefined, limit: undefined, offset: undefined }]) {
      const { calls, client } = recorder(() => json(200, { crons: page, total: 2 }));
      const result: readonly RemoteCron[] = await client.crons.search(filter as Filter);
      expect(result).toEqual(page);
      expect(result[0]).toEqual(page[0]);
      expect(Array.isArray(result)).toBe(true);
      expect(calls).toHaveLength(1);
      expectPost(calls[0]!, SEARCH, { limit: 10, offset: 0 });
    }
  });

  const bodies: Array<[string, Filter, Record<string, unknown>]> = [
    ["an entry", { entry: "echo" }, { entry: "echo", limit: 10, offset: 0 }],
    ["an entry with special characters", { entry: "café /?&" }, { entry: "café /?&", limit: 10, offset: 0 }],
    ["a thread id", { threadId: "t/1" }, { threadId: "t/1", limit: 10, offset: 0 }],
    ["paused true", { paused: true }, { paused: true, limit: 10, offset: 0 }],
    ["paused false", { paused: false }, { paused: false, limit: 10, offset: 0 }],
    ["sortBy createdAt", { sortBy: "createdAt" }, { sortBy: "createdAt", limit: 10, offset: 0 }],
    ["sortBy nextRunAt", { sortBy: "nextRunAt" }, { sortBy: "nextRunAt", limit: 10, offset: 0 }],
    ["sortBy created_at", { sortBy: "created_at" }, { sortBy: "createdAt", limit: 10, offset: 0 }],
    ["sortBy next_run_at", { sortBy: "next_run_at" }, { sortBy: "nextRunAt", limit: 10, offset: 0 }],
    ["sortOrder asc", { sortOrder: "asc" }, { sortOrder: "asc", limit: 10, offset: 0 }],
    ["sortOrder desc", { sortOrder: "desc" }, { sortOrder: "desc", limit: 10, offset: 0 }],
    ["a limit and offset", { limit: 3, offset: 7 }, { limit: 3, offset: 7 }],
    ["the largest single page", { limit: 100 }, { limit: 100, offset: 0 }],
    ["the largest offset", { offset: Number.MAX_SAFE_INTEGER }, { limit: 10, offset: Number.MAX_SAFE_INTEGER }],
    ["every field", { entry: "echo", threadId: "t/1", paused: false, sortBy: "next_run_at", sortOrder: "asc", limit: 5, offset: 2 },
      { entry: "echo", threadId: "t/1", paused: false, sortBy: "nextRunAt", sortOrder: "asc", limit: 5, offset: 2 }]
  ];

  it.each(bodies)("sends %s in one request", async (_label, filter, body) => {
    const page = [cron("x")];
    const { calls, client } = recorder(() => json(200, { crons: page, total: 1 }));
    expect(await client.crons.search(Object.freeze({ ...filter }))).toEqual(page);
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, SEARCH, body);
  });

  it("reads each filter field once, from own fields only", async () => {
    const reads: string[] = [];
    const fields: Record<string, unknown> = { entry: "echo", threadId: "t/1", paused: true, sortBy: "created_at", sortOrder: "asc", limit: 4, offset: 1 };
    const filter = {};
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(filter, key, { enumerable: true, get: () => { reads.push(key); return value; } });
    }
    const { calls, client } = recorder(() => json(200, { crons: [], total: 0 }));
    expect(await client.crons.search(filter as Filter)).toEqual([]);
    expect(reads.sort()).toEqual(Object.keys(fields).sort());
    expectPost(calls[0]!, SEARCH, { entry: "echo", threadId: "t/1", paused: true, sortBy: "createdAt", sortOrder: "asc", limit: 4, offset: 1 });
  });

  it("ignores inherited filter fields", async () => {
    const { calls, client } = recorder(() => json(200, { crons: [], total: 0 }));
    const inherited = Object.create({ entry: "absent", threadId: null, paused: true, sortBy: "nextRunAt", sortOrder: "asc", limit: 500, offset: 4 }) as Filter;
    expect(await client.crons.search(inherited)).toEqual([]);
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, SEARCH, { limit: 10, offset: 0 });
  });

  it("passes the options signal and does not retry an abort", async () => {
    const controller = new AbortController();
    const { calls, client } = recorder(() => json(200, { crons: [], total: 0 }));
    await client.crons.search({ entry: "echo" }, { signal: controller.signal });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    const reason = new Error("caller stopped searching");
    controller.abort(reason);
    const aborted = recorder(() => { throw reason; });
    await expect(aborted.client.crons.search(undefined, { signal: controller.signal })).rejects.toBe(reason);
    expect(aborted.calls).toHaveLength(1);
  });

  it.each([400, 403, 503])("preserves a %s refusal after one attempt", async (status) => {
    const error = { code: "invalid_request", message: "cron search has no field x", details: { field: "x" } };
    const { calls, client } = recorder(() => json(status, { error }));
    const refused = await refusal(client.crons.search({ entry: "echo" }));
    expect([refused.status, refused.code, refused.details]).toEqual([status, error.code, error.details]);
    expect(calls).toHaveLength(1);
  });

  it("reports a network error without retrying", async () => {
    const { calls, client } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(client.crons.search());
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });

  it.each([{}, { crons: null }, { crons: {} }, { crons: "crons" }, { crons: 3 }, [], null, 7])(
    "refuses the malformed answer %j", async (answer) => {
      const { calls, client } = recorder(() => json(200, answer));
      const error = await refusal(client.crons.search());
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_response", undefined]);
      expect(error.message).toContain("POST /studio/v1/crons/search");
      expect(calls).toHaveLength(1);
    });

  it("refuses an inherited crons list", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "crons");
    Object.defineProperty(Object.prototype, "crons", { configurable: true, writable: true, value: [cron("x")] });
    try {
      const { calls, client } = recorder(() => json(200, { total: 1 }));
      const error = await refusal(client.crons.search());
      expect([error.status, error.code]).toEqual([null, "invalid_response"]);
      expect(calls).toHaveLength(1);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "crons");
      else Object.defineProperty(Object.prototype, "crons", previous);
    }
  });
});

describe("crons.search above 100 asks for successive pages of 100", () => {
  it("requests pages until the limit is collected", async () => {
    const { calls, client } = recorder((call) => {
      const { limit, offset } = call.body as { limit: number; offset: number };
      return json(200, { crons: crons(offset, limit), total: 1000 });
    });
    const result = await client.crons.search({ entry: "echo", sortBy: "next_run_at", sortOrder: "asc", limit: 250, offset: 5 });
    expect(result.map((item) => item.id)).toEqual(crons(5, 250).map((item) => item.id));
    expect(calls).toHaveLength(3);
    const base = { entry: "echo", sortBy: "nextRunAt", sortOrder: "asc" };
    expectPost(calls[0]!, SEARCH, { ...base, limit: 100, offset: 5 });
    expectPost(calls[1]!, SEARCH, { ...base, limit: 100, offset: 105 });
    expectPost(calls[2]!, SEARCH, { ...base, limit: 50, offset: 205 });
  });

  it("stops on a short page", async () => {
    const { calls, client } = recorder((call, index) => {
      const { offset } = call.body as { offset: number };
      return json(200, { crons: crons(offset, index === 0 ? 100 : 30), total: 9999 });
    });
    expect(await client.crons.search({ limit: 1000 })).toHaveLength(130);
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
  });

  it("stops on an empty page", async () => {
    const { calls, client } = recorder((call, index) => json(200, { crons: index === 0 ? crons(0, 100) : [], total: 9999 }));
    expect(await client.crons.search({ limit: 300 })).toHaveLength(100);
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
  });

  it("stops when the offset reaches the reported total", async () => {
    const { calls, client } = recorder((call) => json(200, { crons: crons((call.body as { offset: number }).offset, 100), total: 200 }));
    expect(await client.crons.search({ paused: true, limit: 500 })).toHaveLength(200);
    expect(calls.map((call) => call.body)).toEqual([{ paused: true, limit: 100, offset: 0 }, { paused: true, limit: 100, offset: 100 }]);
  });

  it("stops before an offset above the largest safe integer", async () => {
    const start = Number.MAX_SAFE_INTEGER - 150;
    const { calls, client } = recorder((call) => json(200, { crons: crons((call.body as { offset: number }).offset - start, (call.body as { limit: number }).limit), total: Number.MAX_SAFE_INTEGER }));
    expect(await client.crons.search({ limit: 300, offset: start })).toHaveLength(200);
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: start }, { limit: 100, offset: start + 100 }]);
  });

  it("passes the signal to every page and refuses a malformed later page", async () => {
    const controller = new AbortController();
    const { calls, client } = recorder((_call, index) => json(200, index === 0 ? { crons: crons(0, 100), total: 500 } : { total: 500 }));
    const error = await refusal(client.crons.search({ limit: 200 }, { signal: controller.signal }));
    expect([error.status, error.code]).toEqual([null, "invalid_response"]);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });
});

describe("threadId null keeps only unbound crons on the client", () => {
  it("pages the search route without threadId and keeps crons whose own threadId is null", async () => {
    const first = [...crons(0, 60), ...Array.from({ length: 40 }, (_, index) => cron(`t${index}`, { threadId: `t/${index}` }))];
    const second = [cron("missing", { threadId: undefined }), cron("empty", { threadId: "" }), cron("n1"), cron("n2")];
    const { calls, client } = recorder((_call, index) => json(200, { crons: index === 0 ? first : second, total: 104 }));
    const result = await client.crons.search({ threadId: null, entry: "echo", paused: false, sortBy: "created_at", sortOrder: "asc", limit: 5, offset: 58 });
    expect(result.map((item) => item.id)).toEqual(["c58", "c59", "n1", "n2"]);
    const base = { entry: "echo", paused: false, sortBy: "createdAt", sortOrder: "asc", limit: 100 };
    expect(calls).toHaveLength(2);
    expectPost(calls[0]!, SEARCH, { ...base, offset: 0 });
    expectPost(calls[1]!, SEARCH, { ...base, offset: 100 });
  });

  it("reads threadId as an own field of each cron", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "threadId");
    Object.defineProperty(Object.prototype, "threadId", { configurable: true, writable: true, value: null });
    try {
      const page = [{ id: "missing" }, { id: "null", threadId: null }, { id: "alias", thread_id: null }];
      const { calls, client } = recorder(() => json(200, { crons: page, total: 3 }));
      expect(await client.crons.search({ threadId: null })).toEqual([page[1]]);
      expect(await client.crons.count({ threadId: null })).toBe(1);
      expect(calls).toHaveLength(2);
      expectPost(calls[0]!, SEARCH, { limit: 100, offset: 0 });
      expectPost(calls[1]!, SEARCH, { sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "threadId");
      else Object.defineProperty(Object.prototype, "threadId", previous);
    }
  });

  it("stops paging once offset plus limit matches are collected", async () => {
    const { calls, client } = recorder((call) => json(200, { crons: crons((call.body as { offset: number }).offset, 100), total: 1000 }));
    const result = await client.crons.search({ threadId: null, limit: 20, offset: 150 });
    expect(result.map((item) => item.id)).toEqual(crons(150, 20).map((item) => item.id));
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
  });

  it("stops at the reported total and returns an empty page past the matches", async () => {
    const { calls, client } = recorder((call) => json(200, { crons: crons((call.body as { offset: number }).offset, 100), total: 200 }));
    expect(await client.crons.search({ threadId: null, offset: 500 })).toEqual([]);
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
  });

  it("counts every unbound match across pages", async () => {
    const pages = [[...crons(0, 70), ...Array.from({ length: 30 }, (_, index) => cron(`t${index}`, { threadId: "t/1" }))], [cron("last"), cron("bound", { threadId: "t/2" })]];
    const controller = new AbortController();
    const { calls, client } = recorder((_call, index) => json(200, { crons: pages[index], total: 102 }));
    expect(await client.crons.count({ threadId: null, entry: "echo", paused: true }, { signal: controller.signal })).toBe(71);
    expect(calls).toHaveLength(2);
    expectPost(calls[0]!, SEARCH, { entry: "echo", paused: true, sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 });
    expectPost(calls[1]!, SEARCH, { entry: "echo", paused: true, sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 100 });
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });

  it("refuses a malformed page", async () => {
    const { calls, client } = recorder(() => json(200, { crons: null, total: 0 }));
    const error = await refusal(client.crons.count({ threadId: null }));
    expect([error.status, error.code]).toEqual([null, "invalid_response"]);
    expect(error.message).toContain("POST /studio/v1/crons/search");
    expect(calls).toHaveLength(1);
  });
});

describe("crons.count sends POST /studio/v1/crons/count", () => {
  const bodies: Array<[string, CountFilter | undefined, Record<string, unknown>]> = [
    ["no filter", undefined, {}], ["an empty filter", {}, {}],
    ["undefined fields", { entry: undefined, threadId: undefined, paused: undefined }, {}],
    ["an entry", { entry: "echo" }, { entry: "echo" }], ["a thread id", { threadId: "t/1" }, { threadId: "t/1" }],
    ["paused", { paused: false }, { paused: false }],
    ["every field", { entry: "echo", threadId: "t/1", paused: true }, { entry: "echo", threadId: "t/1", paused: true }]
  ];

  it.each(bodies)("sends %s and returns the server's count", async (_label, filter, body) => {
    const controller = new AbortController();
    const { calls, client } = recorder(() => json(200, { count: 42 }));
    expect(await client.crons.count(filter === undefined ? undefined : Object.freeze({ ...filter }), { signal: controller.signal })).toBe(42);
    expect(calls).toHaveLength(1);
    expectPost(calls[0]!, COUNT, body);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it("ignores inherited filter fields", async () => {
    const { calls, client } = recorder(() => json(200, { count: 0 }));
    expect(await client.crons.count(Object.create({ entry: "absent", threadId: null, paused: true }) as CountFilter)).toBe(0);
    expectPost(calls[0]!, COUNT, {});
  });

  it.each([{}, { count: -1 }, { count: 1.5 }, { count: "3" }, { count: null }, { count: Infinity }, [], null, 7])(
    "refuses the malformed answer %j", async (answer) => {
      const { calls, client } = recorder(() => new Response(JSON.stringify(answer), { status: 200 }));
      const error = await refusal(client.crons.count());
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_response", undefined]);
      expect(error.message).toContain("POST /studio/v1/crons/count");
      expect(calls).toHaveLength(1);
    });

  it("preserves a refusal after one attempt", async () => {
    const error = { code: "invalid_request", message: "paused must be true or false.", details: { field: "paused" } };
    const { calls, client } = recorder(() => json(400, { error }));
    const refused = await refusal(client.crons.count({ paused: true }));
    expect([refused.status, refused.code, refused.details]).toEqual([400, error.code, error.details]);
    expect(calls).toHaveLength(1);
  });
});

const badFilters: Array<[string, unknown]> = [
  ["an empty entry", { entry: "" }], ["a null entry", { entry: null }], ["a numeric entry", { entry: 7 }],
  ["an array entry", { entry: [] }], ["an object entry", { entry: {} }],
  ["an empty thread id", { threadId: "" }], ["a numeric thread id", { threadId: 7 }], ["a boolean thread id", { threadId: false }],
  ["an object thread id", { threadId: {} }], ["a null paused", { paused: null }], ["a string paused", { paused: "true" }],
  ["a numeric paused", { paused: 1 }]
];
const badSearches: Array<[string, unknown]> = [
  ...badFilters,
  ...["created", "CreatedAt", "next-run-at", "", null, 1].map((sortBy): [string, unknown] => [`sortBy ${String(sortBy)}`, { sortBy }]),
  ...["ASC", "up", "", null, 1].map((sortOrder): [string, unknown] => [`sortOrder ${String(sortOrder)}`, { sortOrder }]),
  ...[0, -1, 1001, 1.5, NaN, Infinity, null, true, "10", []].map((limit): [string, unknown] => [`limit ${String(limit)}`, { limit }]),
  ...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE, null, true, "0", []].map(
    (offset): [string, unknown] => [`offset ${String(offset)}`, { offset }]),
  ["a valid filter with a bad limit", { entry: "echo", threadId: null, limit: 0 }]
];

describe("refusals before any request", () => {
  it.each(badSearches)("search refuses %s", async (_label, filter) => {
    const { calls, client } = recorder(() => json(200, { crons: [], total: 0 }));
    const error = await refusal(client.crons.search(filter as Filter));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(calls).toHaveLength(0);
  });

  it.each(badFilters)("count refuses %s", async (_label, filter) => {
    const { calls, client } = recorder(() => json(200, { count: 0 }));
    const error = await refusal(client.crons.count(filter as CountFilter));
    expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
    expect(calls).toHaveLength(0);
  });
});

describe("a page longer than requested is cut to the page size", () => {
  // Each answer holds 150 unbound crons numbered from the request's offset, whatever limit was asked for.
  const oversized = () => recorder((call) => json(200, { crons: crons((call.body as { offset: number }).offset, 150), total: 300 }));

  it("returns at most limit crons from one request", async () => {
    const { calls, client } = oversized();
    expect((await client.crons.search({ limit: 10 })).map((item) => item.id)).toEqual(crons(0, 10).map((item) => item.id));
    expect(calls.map((call) => call.body)).toEqual([{ limit: 10, offset: 0 }]);
  });

  it("advances the offset by the page size when paging above 100", async () => {
    const { calls, client } = oversized();
    expect((await client.crons.search({ limit: 150 })).map((item) => item.id)).toEqual(crons(0, 150).map((item) => item.id));
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 0 }, { limit: 50, offset: 100 }]);
  });

  it("counts unbound crons from pages of 100", async () => {
    const { calls, client } = oversized();
    expect(await client.crons.count({ threadId: null })).toBe(300);
    expect(calls.map((call) => call.body)).toEqual([0, 100, 200].map((offset) => ({ sortBy: "createdAt", sortOrder: "asc", limit: 100, offset })));
  });
});

describe("a multi-page read while crons change between pages", () => {
  interface Stored { readonly id: string; readonly entry: string; readonly threadId: string | null; readonly paused: boolean; readonly createdAt: string }
  // Created `second` seconds into 2026; the id sorts as the creation order does.
  const stored = (second: number, threadId: string | null = null, id = `u${String(second).padStart(3, "0")}`): Stored =>
    ({ id, entry: "echo", threadId, paused: false, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString() });
  // Filters, sorts by createdAt then id (newest first unless sortOrder is asc) and pages as the server does. `changed`
  // runs after each page is cut, so the next page sees the change.
  function live(initial: readonly Stored[], changed: (store: Stored[], index: number) => void) {
    const store = [...initial];
    return recorder((call, index) => {
      const body = call.body as { entry?: string; threadId?: string; paused?: boolean; sortOrder?: string; limit: number; offset: number };
      const direction = body.sortOrder === "asc" ? 1 : -1;
      const matching = store.filter((item) => (body.entry === undefined || item.entry === body.entry)
        && (body.threadId === undefined || item.threadId === body.threadId) && (body.paused === undefined || item.paused === body.paused))
        .sort((a, b) => direction * (a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
      const page = matching.slice(body.offset, body.offset + body.limit);
      changed(store, index);
      return json(200, { crons: page, total: matching.length });
    });
  }
  const ids = (items: readonly RemoteCron[]) => items.map((item) => item.id);
  const oldest150 = Array.from({ length: 150 }, (_, index) => stored(index));
  const newestFirst = ids(oldest150 as unknown as RemoteCron[]).reverse();

  it("returns no cron twice and drops no older cron when one is created after the first page", async () => {
    const { calls, client } = live(oldest150, (store, index) => { if (index === 0) store.push(stored(500)); });
    const result = await client.crons.search({ limit: 150 });
    expect(ids(result)).toEqual(newestFirst);
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("returns no unbound cron twice when one is created after the first page", async () => {
    const { client } = live(oldest150, (store, index) => { if (index === 0) store.push(stored(500)); });
    const result = await client.crons.search({ threadId: null, limit: 150 });
    expect(new Set(ids(result)).size).toBe(result.length);
    expect(ids(result)).toEqual(newestFirst.slice(0, result.length));
  });

  it("counts unbound crons oldest first, so a cron created after the first page moves none into the next", async () => {
    const { calls, client } = live(oldest150, (store, index) => { if (index === 0) store.push(stored(500, "t/1")); });
    expect(await client.crons.count({ threadId: null })).toBe(150);
    expect(calls.map((call) => call.body)).toEqual([
      { sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 0 }, { sortBy: "createdAt", sortOrder: "asc", limit: 100, offset: 100 }
    ]);
  });

  it.each([
    ["a search above 100", { limit: 300 }],
    ["an unbound search", { threadId: null, limit: 10 }]
  ] as Array<[string, Filter]>)("stops %s when a full page repeats only crons already read", async (_label, filter) => {
    // A server that ignores the offset and reports no total answers the same 100 crons every time.
    const { calls, client } = recorder(() => json(200, { crons: crons(0, 100) }));
    const result = await client.crons.search(filter);
    expect(ids(result)).toEqual(ids(crons(0, Math.min(100, filter.limit ?? 10)) as unknown as RemoteCron[]));
    expect(calls).toHaveLength(filter.threadId === null ? 1 : 2);
  });

  it("stops an unbound count when a full page repeats only crons already read", async () => {
    const { calls, client } = recorder(() => json(200, { crons: crons(0, 100) }));
    expect(await client.crons.count({ threadId: null })).toBe(100);
    expect(calls).toHaveLength(2);
  });

  it("counts each unbound cron once when an earlier-dated cron added after the first page repeats one on the next", async () => {
    const { client } = live(oldest150, (store, index) => { if (index === 0) store.push(stored(-1, null, "older")); });
    expect(await client.crons.count({ threadId: null })).toBe(150);
  });
});
