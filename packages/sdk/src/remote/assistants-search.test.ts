// The client's assistant search and count (`client.assistants.search` and `.count`). Both use the server's routes
// `POST /studio/v1/presets/search` and `POST /studio/v1/presets/count`. No server runs: a recording fake fetch answers
// each request. Each case pins the exact requests (method, path, query, headers, body), the result mapping, that
// options are checked before any request, the paging of a limit above 100, the answer checks, that the caller's
// signal goes with every request, and that nothing is retried.
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const SEARCH = "/studio/v1/presets/search";
const COUNT = "/studio/v1/presets/count";

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`, a fresh Response each time. */
function recorder(answer: (call: Call, index: number) => Response | Promise<Response>) {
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
    return answer(call, calls.length - 1);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const preset = (id: string) => ({
  id, entryId: "support", name: `Assistant ${id}`, description: null, activeVersion: 1, latestVersion: 1, default: false,
  createdAt: "2026-11-12T10:00:00.000Z", updatedAt: "2026-11-12T10:00:00.000Z", versions: []
});

/** A server holding `total` presets p0, p1, ...: the search route pages them by the body's limit and offset. */
function server(total: number) {
  return recorder((call) => {
    if (call.path === COUNT) return json(200, { count: total });
    const body = call.body as { limit: number; offset: number };
    const presets = Array.from({ length: Math.max(0, Math.min(body.limit, total - body.offset)) }, (_, i) => preset(`p${body.offset + i}`));
    return json(200, { presets, total });
  });
}

const ids = (found: ReadonlyArray<{ readonly id: string }>): string[] => found.map((item) => item.id);
const connectTo = (fetch: (input: string, init?: RequestInit) => Promise<Response>) => connect(BASE, { token: TOKEN, fetch });

describe("assistants.search: the request", () => {
  it("makes one POST with the default page and nothing else, and returns the presets as sent", async () => {
    const { calls, fetch } = server(3);
    const found = await connectTo(fetch).assistants.search();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${BASE}${SEARCH}`);
    expect(calls[0]!.body).toEqual({ limit: 10, offset: 0 });
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.headers.get("accept")).toBe("application/json");
    expect(ids(found)).toEqual(["p0", "p1", "p2"]);
    expect(found[0]).toEqual(preset("p0"));
  });

  it("sends entry as entryId, name as given, metadata, limit and offset", async () => {
    const { calls, fetch } = server(50);
    const found = await connectTo(fetch).assistants.search({ entry: "triage ops", name: "sup", metadata: { tier: "gold", tags: ["a"] }, limit: 5, offset: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ entryId: "triage ops", name: "sup", metadata: { tier: "gold", tags: ["a"] }, limit: 5, offset: 20 });
    expect(ids(found)).toEqual(["p20", "p21", "p22", "p23", "p24"]);
  });

  it("sends an empty name as given and leaves out an undefined name or metadata", async () => {
    const { calls, fetch } = server(1);
    const client = connectTo(fetch);
    await client.assistants.search({ name: "" });
    await client.assistants.search({ name: undefined, metadata: undefined, entry: undefined });
    expect(calls.map((call) => call.body)).toEqual([{ name: "", limit: 10, offset: 0 }, { limit: 10, offset: 0 }]);
  });

  it("takes options set to undefined as their defaults", async () => {
    const { calls, fetch } = server(1);
    await connectTo(fetch).assistants.search({ limit: undefined, offset: undefined, sortBy: undefined, sortOrder: undefined });
    expect(calls[0]!.body).toEqual({ limit: 10, offset: 0 });
  });

  it("accepts the largest limit, 1000, and the offset 0", async () => {
    const { calls, fetch } = server(5000);
    const found = await connectTo(fetch).assistants.search({ limit: 1000 });
    expect(found).toHaveLength(1000);
    expect(calls).toHaveLength(10);
  });
});

describe("assistants.search: a limit above 100 pages 100 at a time", () => {
  it("limit 250 makes three requests of 100, 100 and 50 at offsets 0, 100 and 200", async () => {
    const { calls, fetch } = server(1000);
    const found = await connectTo(fetch).assistants.search({ limit: 250, name: "x" });
    expect(calls.map((call) => call.body)).toEqual([
      { name: "x", limit: 100, offset: 0 },
      { name: "x", limit: 100, offset: 100 },
      { name: "x", limit: 50, offset: 200 }
    ]);
    expect(found).toHaveLength(250);
    expect(found[0]!.id).toBe("p0");
    expect(found[249]!.id).toBe("p249");
  });

  it("starts at the caller's offset and adds what it has collected", async () => {
    const { calls, fetch } = server(1000);
    await connectTo(fetch).assistants.search({ limit: 150, offset: 7 });
    expect(calls.map((call) => call.body)).toEqual([{ limit: 100, offset: 7 }, { limit: 50, offset: 107 }]);
  });

  it("limit 100 and below make one request", async () => {
    const { calls, fetch } = server(1000);
    await connectTo(fetch).assistants.search({ limit: 100 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ limit: 100, offset: 0 });
  });

  it("stops early on a page shorter than asked", async () => {
    const { calls, fetch } = recorder((call) => {
      const body = call.body as { offset: number };
      // The first page is full; the second holds 30 of the 100 asked, though the total claims more.
      return json(200, { presets: Array.from({ length: body.offset === 0 ? 100 : 30 }, (_, i) => preset(`q${body.offset + i}`)), total: 900 });
    });
    const found = await connectTo(fetch).assistants.search({ limit: 250 });
    expect(calls).toHaveLength(2);
    expect(found).toHaveLength(130);
  });

  it("stops when the offset plus what it has collected reaches the total", async () => {
    const { calls, fetch } = server(180);
    const found = await connectTo(fetch).assistants.search({ limit: 250 });
    // The second page of 80 is short, so this also covers the short-page rule; use an exact multiple next.
    expect(calls).toHaveLength(2);
    expect(found).toHaveLength(180);
    const exact = server(200);
    const all = await connectTo(exact.fetch).assistants.search({ limit: 250 });
    expect(exact.calls).toHaveLength(2);
    expect(all).toHaveLength(200);
  });

  it("an empty first page ends the call with an empty list", async () => {
    const { calls, fetch } = server(0);
    expect(await connectTo(fetch).assistants.search({ limit: 500 })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("rejects when a later page is refused, without retrying", async () => {
    const { calls, fetch } = recorder((_call, index) => index === 0
      ? json(200, { presets: Array.from({ length: 100 }, (_, i) => preset(`r${i}`)), total: 500 })
      : json(403, { error: { code: "forbidden", message: "presets cannot be scoped" } }));
    const error = await refusal(connectTo(fetch).assistants.search({ limit: 250 }));
    expect(error.status).toBe(403);
    expect(error.code).toBe("forbidden");
    expect(calls).toHaveLength(2);
  });
});

describe("assistants.count: the request", () => {
  it("makes one POST with an empty body when no filter is given, and returns the count", async () => {
    const { calls, fetch } = server(42);
    expect(await connectTo(fetch).assistants.count()).toBe(42);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${BASE}${COUNT}`);
    expect(calls[0]!.body).toEqual({});
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
  });

  it("sends entry as entryId, name and metadata, and no sort, limit or offset key", async () => {
    const { calls, fetch } = server(3);
    await connectTo(fetch).assistants.count({ entry: "support", name: "Sup", metadata: { tier: "gold" } });
    expect(calls[0]!.body).toEqual({ entryId: "support", name: "Sup", metadata: { tier: "gold" } });
    expect(Object.keys(calls[0]!.body as object).sort()).toEqual(["entryId", "metadata", "name"]);
  });

  it("does not forward search-only options, even when given", async () => {
    const { calls, fetch } = server(3);
    await connectTo(fetch).assistants.count({ sortBy: "name", sortOrder: "desc", limit: 5, offset: 2 } as unknown as Parameters<ReturnType<typeof connectTo>["assistants"]["count"]>[0]);
    expect(calls[0]!.body).toEqual({});
  });

  it("answers 0 for a count of zero", async () => {
    const { fetch } = server(0);
    expect(await connectTo(fetch).assistants.count()).toBe(0);
  });
});

describe("assistants.search and count: options are checked before any request", () => {
  const searchRefusals: Array<[string, unknown]> = [
    ["a non-string name", { name: 5 }],
    ["a non-object metadata", { metadata: "gold" }],
    ["an array metadata", { metadata: ["a"] }],
    ["a null metadata", { metadata: null }],
    ["an empty entry", { entry: "" }],
    ["a non-string entry", { entry: 3 }],
    ["an empty graphId", { graphId: "" }],
    ["a non-string graphId", { graphId: 3 }],
    ["disagreeing entry and graphId", { entry: "a", graphId: "b" }],
    ["limit 0", { limit: 0 }],
    ["limit 1001", { limit: 1001 }],
    ["a fractional limit", { limit: 1.5 }],
    ["a string limit", { limit: "5" }],
    ["NaN limit", { limit: Number.NaN }],
    ["a negative offset", { offset: -1 }],
    ["a fractional offset", { offset: 0.5 }],
    ["a string offset", { offset: "0" }],
    ["an unknown sortOrder", { sortOrder: "up" }],
    ["an unknown sortBy", { sortBy: "size" }],
    ["a non-string sortBy", { sortBy: 4 }]
  ];
  for (const [label, options] of searchRefusals) {
    it(`search refuses ${label} with invalid_request and makes no request`, async () => {
      const { calls, fetch } = server(1);
      const error = await refusal(connectTo(fetch).assistants.search(options as never));
      expect(error.code).toBe("invalid_request");
      expect(error.status).toBeNull();
      expect(calls).toHaveLength(0);
    });
  }

  const countRefusals: Array<[string, unknown]> = [
    ["a non-string name", { name: 5 }],
    ["a non-object metadata", { metadata: 1 }],
    ["an array metadata", { metadata: [] }],
    ["an empty entry", { entry: "" }],
    ["a non-string entry", { entry: {} }]
  ];
  for (const [label, options] of countRefusals) {
    it(`count refuses ${label} with invalid_request and makes no request`, async () => {
      const { calls, fetch } = server(1);
      const error = await refusal(connectTo(fetch).assistants.count(options as never));
      expect(error.code).toBe("invalid_request");
      expect(calls).toHaveLength(0);
    });
  }
});

describe("assistants.search and count: the answer is checked", () => {
  const badSearch: Array<[string, unknown]> = [
    ["presets that is not a list", { presets: {}, total: 1 }],
    ["no presets", { total: 1 }],
    ["no total", { presets: [] }],
    ["a negative total", { presets: [], total: -1 }],
    ["a fractional total", { presets: [], total: 1.5 }],
    ["a string total", { presets: [], total: "1" }],
    ["a body that is not an object", []],
    ["null", null]
  ];
  for (const [label, answer] of badSearch) {
    it(`search answered with ${label} is invalid_response`, async () => {
      const { calls, fetch } = recorder(() => json(200, answer));
      const error = await refusal(connectTo(fetch).assistants.search());
      expect(error.code).toBe("invalid_response");
      expect(calls).toHaveLength(1);
    });
  }

  it("a presets list inherited from Object.prototype is not read", async () => {
    Object.defineProperty(Object.prototype, "presets", { value: [], configurable: true });
    try {
      const { fetch } = recorder(() => json(200, { total: 0 }));
      expect((await refusal(connectTo(fetch).assistants.search())).code).toBe("invalid_response");
    } finally {
      delete (Object.prototype as Record<string, unknown>)["presets"];
    }
  });

  const badCount: Array<[string, unknown]> = [
    ["no count", {}],
    ["a negative count", { count: -2 }],
    ["a fractional count", { count: 0.5 }],
    ["a string count", { count: "3" }],
    ["null", null]
  ];
  for (const [label, answer] of badCount) {
    it(`count answered with ${label} is invalid_response`, async () => {
      const { fetch } = recorder(() => json(200, answer));
      const error = await refusal(connectTo(fetch).assistants.count());
      expect(error.code).toBe("invalid_response");
    });
  }
});

describe("assistants.search and count: refusals", () => {
  it("a 403 from an auth allow with a filter surfaces as the normal error, sent once", async () => {
    const { calls, fetch } = recorder(() => json(403, { error: { code: "forbidden", message: "presets cannot be scoped" } }));
    const client = connectTo(fetch);
    const searched = await refusal(client.assistants.search());
    expect(searched.status).toBe(403);
    expect(searched.code).toBe("forbidden");
    const counted = await refusal(client.assistants.count());
    expect(counted.status).toBe(403);
    expect(calls.map((call) => call.path)).toEqual([SEARCH, COUNT]);
  });

  it("a 400 names the server's field", async () => {
    const { fetch } = recorder(() => json(400, { error: { code: "invalid_request", message: "bad", details: { field: "name" } } }));
    const error = await refusal(connectTo(fetch).assistants.search({ name: "x" }));
    expect(error.status).toBe(400);
    expect(error.details).toEqual({ field: "name" });
  });

  it("a proxy's 503 is refused, not retried", async () => {
    const { calls, fetch } = recorder(() => json(503, { error: { code: "unavailable", message: "later" } }));
    expect((await refusal(connectTo(fetch).assistants.search())).status).toBe(503);
    expect(calls).toHaveLength(1);
  });

  it("a server that cannot be reached is a network_error with no status, sent once", async () => {
    const calls: string[] = [];
    const fetch = async (input: string): Promise<Response> => { calls.push(input); throw new TypeError("connect refused"); };
    const error = await refusal(connectTo(fetch).assistants.count());
    expect(error.code).toBe("network_error");
    expect(error.status).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("no refusal carries the token", async () => {
    const { fetch } = recorder(() => json(500, { error: { code: `bad-${TOKEN}`, message: `leaked ${TOKEN}` } }));
    for (const run of [() => connectTo(fetch).assistants.search(), () => connectTo(fetch).assistants.count()]) {
      const error = await refusal(run());
      expect(isRemoteAgentError(error)).toBe(true);
      expect(JSON.stringify([error.code, error.message, error.details])).not.toContain(TOKEN);
    }
  });
});

describe("assistants.search and count: the caller's signal", () => {
  it("goes with every request, including each page", async () => {
    const { calls, fetch } = server(1000);
    const signal = new AbortController().signal;
    await connectTo(fetch).assistants.search({ limit: 250, signal });
    await connectTo(fetch).assistants.count({ signal });
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.init?.signal).toBe(signal);
  });

  it("stopped before the request, the call rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop now");
    controller.abort(reason);
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted === true) throw init.signal.reason;
      return json(200, { presets: [], total: 0 });
    };
    await expect(connectTo(fetch).assistants.search({ signal: controller.signal })).rejects.toBe(reason);
  });

  it("stopped while a later page is in flight, no further page is requested", async () => {
    const controller = new AbortController();
    const reason = new Error("halt");
    const { calls, fetch } = recorder((call) => {
      if (calls.length === 2) controller.abort(reason);
      return call.init?.signal?.aborted === true
        ? Promise.reject(reason)
        : json(200, { presets: Array.from({ length: 100 }, (_, i) => preset(`s${i}`)), total: 900 });
    });
    await expect(connectTo(fetch).assistants.search({ limit: 500, signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(2);
  });

  it("without a signal, no request carries one", async () => {
    const { calls, fetch } = server(1);
    await connectTo(fetch).assistants.search();
    await connectTo(fetch).assistants.count();
    for (const call of calls) expect(call.init?.signal).toBeUndefined();
  });
});

describe("assistants.search and count: own fields only", () => {
  it("does not read options Object.prototype holds", async () => {
    const keys = ["name", "entry", "graphId", "metadata", "sortBy", "sortOrder", "limit", "offset"];
    for (const key of keys) Object.defineProperty(Object.prototype, key, { value: key === "metadata" ? { x: 1 } : key === "limit" || key === "offset" ? 3 : "zz", configurable: true });
    try {
      const { calls, fetch } = server(10);
      await connectTo(fetch).assistants.search();
      await connectTo(fetch).assistants.count();
      expect(calls.map((call) => call.body)).toEqual([{ limit: 10, offset: 0 }, {}]);
    } finally {
      for (const key of keys) delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it("reads each option once", async () => {
    const reads: string[] = [];
    const options: Record<string, unknown> = {};
    for (const [key, value] of Object.entries({ name: "n", limit: 4, offset: 1, sortBy: "name", sortOrder: "desc", metadata: { a: 1 } })) {
      Object.defineProperty(options, key, { enumerable: true, get() { reads.push(key); return value; } });
    }
    // Options are read through own data or accessor properties exactly once per call.
    const { calls, fetch } = server(10);
    await connectTo(fetch).assistants.search(options as never);
    expect(calls[0]!.body).toEqual({ name: "n", metadata: { a: 1 }, sortBy: "name", sortOrder: "desc", limit: 4, offset: 1 });
    for (const key of ["name", "limit", "offset", "sortBy", "sortOrder", "metadata"]) expect(reads.filter((read) => read === key), key).toHaveLength(1);
  });
});
