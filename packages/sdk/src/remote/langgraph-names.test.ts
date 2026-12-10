// The names a LangGraph JS client calls, on the remote client: `threads.search`, `assistants.getVersions` and
// `assistants.setLatest` (each one request to a `/studio/v1` route this client already uses), `threads.copy`, and a
// run stream joined again from the last event id it read. No server runs: a fake fetch records each request and
// answers it. Each case pins the exact request and how the names map, that options which are not valid are refused
// before any request, and that nothing is retried.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient, type RemoteStreamPart, type RemoteThreadSearchQuery } from "./index.js";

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

/**
 * The query a request sent, as name/value pairs, so no case depends on how a value is percent-encoded; `metadata` is
 * decoded, so a case compares the object and not its bytes.
 */
const sent = (call: Call): Record<string, unknown> => {
  const params: Record<string, unknown> = Object.fromEntries(new URL(call.url).searchParams);
  if (typeof params.metadata === "string") params.metadata = JSON.parse(params.metadata) as unknown;
  return params;
};

const version = (index: number) => ({ version: index, config: { model: `m${index}` }, createdAt: `2026-11-1${index}T10:00:00.000Z`, note: null });

/** An assistant as the server shows it, version 2 active; its versions come out of order, so no case relies on it. */
const ASSISTANT = {
  id: "as_1", entryId: "support", name: "Support", description: null, activeVersion: 2, latestVersion: 4, default: false,
  createdAt: "2026-11-11T10:00:00.000Z", updatedAt: "2026-11-14T10:00:00.000Z",
  versions: [version(2), version(4), version(1), version(3)]
};

const THREAD = {
  id: "thread_1", entryId: "support", name: "Ada", metadata: { team: "a" }, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-12T10:00:00.000Z", updatedAt: "2026-11-12T10:00:00.000Z"
};
const PAGE = { threads: [THREAD], total: 1, nextOffset: null };

function expectPlain(call: Call): void {
  const label = `${call.method} ${call.path}`;
  expect(call.headers.get("authorization"), label).toBe(`Bearer ${TOKEN}`);
  expect(call.headers.get("idempotency-key"), label).toBeNull();
  expect(call.headers.get("prefer"), label).toBeNull();
  expect(call.init?.credentials, label).toBe("omit");
  expect(call.init?.redirect, label).toBe("manual");
  expect(call.url, label).not.toContain(TOKEN);
}

describe("threads.search: LangGraph's thread search on GET /studio/v1/threads", () => {
  it("sends sortBy as sort and sortOrder as order, and metadata, status, limit and offset as they are", async () => {
    const { calls, fetch } = recorder(() => json(200, PAGE));
    const client = connect(BASE, { token: TOKEN, fetch });
    const page = await client.threads.search({
      metadata: { team: "a", tier: 2 }, status: "interrupted", sortBy: "createdAt", sortOrder: "asc", limit: 5, offset: 10
    });
    expect(page).toEqual(PAGE);
    // The client of connect() answers the page; LangGraph's list is the answer of the client from @omega/sdk/langgraph.
    expect(Array.isArray(page)).toBe(false);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.method, new URL(call.url).pathname, call.body]).toEqual(["GET", "/team/studio/v1/threads", undefined]);
    expect(sent(call)).toEqual({
      metadata: { team: "a", tier: 2 }, status: "interrupted", sort: "createdAt", order: "asc", limit: "5", offset: "10"
    });
    expectPlain(call);
  });

  it("sends limit=10&offset=0 unless given, and each sort and order this server has goes through", async () => {
    const { calls, fetch } = recorder(() => json(200, PAGE));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.threads.search();
    await client.threads.search({});
    await client.threads.search({ sortBy: "updatedAt", sortOrder: "desc" });
    await client.threads.search({ sortBy: "name" });
    await client.threads.search({ status: "busy" });
    await client.threads.search({ limit: 3 });
    await client.threads.search({ offset: 30 });
    expect(calls.map((call) => call.url)).toEqual([
      `${BASE}/studio/v1/threads?limit=10&offset=0`, `${BASE}/studio/v1/threads?limit=10&offset=0`,
      `${BASE}/studio/v1/threads?sort=updatedAt&order=desc&limit=10&offset=0`, `${BASE}/studio/v1/threads?sort=name&limit=10&offset=0`,
      `${BASE}/studio/v1/threads?status=busy&limit=10&offset=0`, `${BASE}/studio/v1/threads?limit=3&offset=0`,
      `${BASE}/studio/v1/threads?limit=10&offset=30`
    ]);
  });

  it("sends the same request as threads.list with the same filters under its own names", async () => {
    const { calls, fetch } = recorder(() => json(200, PAGE));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.threads.search({ metadata: { team: "a" }, status: "idle", sortBy: "name", sortOrder: "desc", limit: 20, offset: 40 });
    await client.threads.list({ metadata: { team: "a" }, status: "idle", sort: "name", order: "desc", limit: 20, offset: 40 });
    expect(calls).toHaveLength(2);
    expect(sent(calls[0]!)).toEqual(sent(calls[1]!));
    expect(new URL(calls[0]!.url).pathname).toBe(new URL(calls[1]!.url).pathname);
  });

  const unsupported: Array<[string, RemoteThreadSearchQuery]> = [
    ["LangGraph's updated_at", { sortBy: "updated_at" } as unknown as RemoteThreadSearchQuery],
    ["LangGraph's created_at", { sortBy: "created_at" } as unknown as RemoteThreadSearchQuery],
    ["LangGraph's thread_id", { sortBy: "thread_id" } as unknown as RemoteThreadSearchQuery],
    ["a status sort", { sortBy: "status" } as unknown as RemoteThreadSearchQuery],
    ["LangGraph's state_updated_at", { sortBy: "state_updated_at" } as unknown as RemoteThreadSearchQuery],
    ["an order in capitals", { sortOrder: "DESC" } as unknown as RemoteThreadSearchQuery],
    ["an order that is not a string", { sortOrder: 1 } as unknown as RemoteThreadSearchQuery]
  ];

  it.each(unsupported)("refuses %s with invalid_request before any request, without the value", async (_label, query) => {
    const { calls, fetch } = recorder(() => json(200, PAGE));
    const refused = await refusal(connect(BASE, { token: TOKEN, fetch }).threads.search(query));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(refused.message).toMatch(/sortBy|sortOrder/);
    const given = String(Object.values(query)[0]);
    expect(refused.message).not.toContain(given);
    expect(refused.details).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe("assistants.getVersions: an assistant's versions, newest first, from one read of the assistant", () => {
  it("reads GET /studio/v1/presets/{id} once and returns up to 10 versions, newest first by version number", async () => {
    const { calls, fetch } = recorder(() => json(200, ASSISTANT));
    const client = connect(BASE, { token: TOKEN, fetch });
    const versions = await client.assistants.getVersions("as 1/a");
    expect(versions.map((item) => item.version)).toEqual([4, 3, 2, 1]);
    expect(versions[0]).toEqual(version(4));
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([["GET", "/studio/v1/presets/as%201%2Fa", undefined]]);
    expectPlain(calls[0]!);
  });

  it("skips offset versions and returns up to limit, from the newest", async () => {
    const { calls, fetch } = recorder(() => json(200, ASSISTANT));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect((await client.assistants.getVersions("as_1", { limit: 2, offset: 1 })).map((item) => item.version)).toEqual([3, 2]);
    expect((await client.assistants.getVersions("as_1", { limit: 1 })).map((item) => item.version)).toEqual([4]);
    expect((await client.assistants.getVersions("as_1", { offset: 3, limit: 1000 })).map((item) => item.version)).toEqual([1]);
    expect(await client.assistants.getVersions("as_1", { offset: 4 })).toEqual([]);
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.path).toBe("/studio/v1/presets/as_1");
  });

  it("returns more than 10 versions only when limit asks for them", async () => {
    const order = [7, 1, 12, 3, 10, 5, 2, 11, 9, 4, 8, 6];
    const many = { ...ASSISTANT, latestVersion: 12, versions: order.map(version) };
    const { fetch } = recorder(() => json(200, many));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect((await client.assistants.getVersions("as_1")).map((item) => item.version)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(await client.assistants.getVersions("as_1", { limit: 12 })).toHaveLength(12);
  });

  it("passes the caller's signal to its one read", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(() => json(200, ASSISTANT));
    await connect(BASE, { token: TOKEN, fetch }).assistants.getVersions("as_1", { signal: controller.signal });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
  });

  it("an answer without a versions list, or with a version that has no number, is invalid_response, read once", async () => {
    const bare = Object.fromEntries(Object.entries(ASSISTANT).filter(([key]) => key !== "versions"));
    const unnumbered = [version(1), { config: {}, createdAt: "2026-11-12T10:00:00.000Z", note: null }];
    const answers = [
      bare, { ...ASSISTANT, versions: null }, { ...ASSISTANT, versions: "1,2" }, [ASSISTANT],
      { ...ASSISTANT, versions: unnumbered }, { ...ASSISTANT, versions: [version(1), { ...version(2), version: "2" }] }, { ...ASSISTANT, versions: [null] }
    ];
    for (const answer of answers) {
      const { calls, fetch } = recorder(() => json(200, answer));
      const refused = await refusal(connect(BASE, { token: TOKEN, fetch }).assistants.getVersions("as_1"));
      expect([refused.status, refused.code]).toEqual([null, "invalid_response"]);
      expect(calls).toHaveLength(1);
    }
  });

  describe("with a metadata filter (the server has no versions route that filters, so the one read is filtered here)", () => {
    const tagged = (index: number, metadata?: unknown) => ({ ...version(index), config: { model: `m${index}`, ...(metadata === undefined ? {} : { metadata }) } });
    const FILTERED = {
      ...ASSISTANT, latestVersion: 5,
      versions: [tagged(1, { team: "a", tier: 1 }), tagged(2, { team: "b" }), tagged(3, { team: "a", flags: { x: [1, 2], y: true } }), tagged(4), tagged(5, { team: "a", tier: "1" })]
    };

    it("keeps the versions whose config.metadata holds every key, equal as JSON, then pages them, in one GET", async () => {
      const { calls, fetch } = recorder(() => json(200, FILTERED));
      const client = connect(BASE, { token: TOKEN, fetch });
      const numbers = async (options: Record<string, unknown>) => (await client.assistants.getVersions("as_1", options as never)).map((item) => item.version);
      expect(await numbers({ metadata: { team: "a" } })).toEqual([5, 3, 1]);
      expect(await numbers({ metadata: { team: "a", tier: 1 } })).toEqual([1]);
      expect(await numbers({ metadata: { flags: { y: true, x: [1, 2] } } })).toEqual([3]);
      expect(await numbers({ metadata: { flags: { x: [2, 1] } } })).toEqual([]);
      expect(await numbers({ metadata: { team: "a" }, limit: 1, offset: 1 })).toEqual([3]);
      expect(await numbers({ metadata: {} })).toEqual([5, 4, 3, 2, 1]);
      expect(await numbers({ metadata: { toString: "x" } })).toEqual([]);
      expect(calls.map((call) => [call.method, call.path, call.body])).toEqual(Array(7).fill(["GET", "/studio/v1/presets/as_1", undefined]));
      for (const call of calls) expect(new URL(call.url).search).toBe("");
    });

    it.each([["null", null], ["an array", ["team"]], ["a string", "team"]])("refuses metadata given as %s before any request", async (_label, metadata) => {
      const { calls, fetch } = recorder(() => json(200, FILTERED));
      const refused = await refusal(connect(BASE, { token: TOKEN, fetch }).assistants.getVersions("as_1", { metadata } as never));
      expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
      expect(refused.message).toMatch(/metadata/);
      expect(calls).toHaveLength(0);
    });

    it.each([["a string", "stop"], ["a plain object", {}], ["a number", 1]])("refuses a signal given as %s before any request", async (_label, signal) => {
      const { calls, fetch } = recorder(() => json(200, FILTERED));
      const refused = await refusal(connect(BASE, { token: TOKEN, fetch }).assistants.getVersions("as_1", { signal } as never));
      expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
      expect(refused.message).toMatch(/signal/);
      expect(calls).toHaveLength(0);
    });

    it("passes an AbortSignal to its one request", async () => {
      const { calls, fetch } = recorder(() => json(200, FILTERED));
      const controller = new AbortController();
      await connect(BASE, { token: TOKEN, fetch }).assistants.getVersions("as_1", { signal: controller.signal });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init?.signal).toBe(controller.signal);
    });

    it("reads each option once, as an own field", async () => {
      const { calls, fetch } = recorder(() => json(200, FILTERED));
      const client = connect(BASE, { token: TOKEN, fetch });
      let reads = 0;
      const options = { get metadata() { reads += 1; return { team: "a" }; }, limit: 2 };
      expect((await client.assistants.getVersions("as_1", options)).map((item) => item.version)).toEqual([5, 3]);
      expect(reads).toBe(1);
      const inherited = Object.create({ metadata: { team: "zzz" }, limit: 1 });
      expect(await client.assistants.getVersions("as_1", inherited)).toHaveLength(5);
      expect(calls).toHaveLength(2);
    });
  });

  const invalidOptions: Array<[string, Record<string, unknown>]> = [
    ["a limit of 0", { limit: 0 }],
    ["a limit over 1000", { limit: 1001 }],
    ["a limit that is not whole", { limit: 1.5 }],
    ["a limit given as a string", { limit: "10" }],
    ["a negative offset", { offset: -1 }],
    ["an offset that is not whole", { offset: 0.5 }],
    ["an offset given as a string", { offset: "1" }]
  ];

  it.each(invalidOptions)("refuses %s with invalid_request before any request", async (_label, options) => {
    const { calls, fetch } = recorder(() => json(200, ASSISTANT));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(client.assistants.getVersions("as_1", options as never));
    expect([refused.status, refused.code]).toEqual([null, "invalid_request"]);
    expect(refused.message).toMatch(/limit|offset/);
    expect(calls).toHaveLength(0);
  });
});

describe("assistants.setLatest: LangGraph's name for activate", () => {
  it("sends POST /studio/v1/presets/{id}/activate with the version, the same request as activate", async () => {
    const active = { ...ASSISTANT, activeVersion: 3 };
    const { calls, fetch } = recorder(() => json(200, active));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.assistants.setLatest("as 1/a", 3)).toEqual(active);
    await client.assistants.activate("as 1/a", 3);
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/studio/v1/presets/as%201%2Fa/activate", { version: 3 }],
      ["POST", "/studio/v1/presets/as%201%2Fa/activate", { version: 3 }]
    ]);
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expectPlain(calls[0]!);
  });
});

describe("threads.copy: already LangGraph's name", () => {
  it("sends POST /studio/v1/threads/{id}/copy, with an empty body or the copy's name", async () => {
    const copied = { ...THREAD, id: "thread_2" };
    const { calls, fetch } = recorder(() => json(201, copied));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.threads.copy("t 1/a")).toEqual(copied);
    await client.threads.copy("thread_1", { name: "Ada (copy)" });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/studio/v1/threads/t%201%2Fa/copy", {}],
      ["POST", "/studio/v1/threads/thread_1/copy", { name: "Ada (copy)" }]
    ]);
    for (const call of calls) expectPlain(call);
  });
});

describe("runs.joinStream: joining a run in progress again from the last event id", () => {
  const body = "id: 8\nevent: workflow.completed\ndata: {\"kind\":\"workflow.completed\"}\n\nevent: studio.end\ndata: {}\n\n";

  it("sends lastEventId as Last-Event-ID, so the stream resumes after it, and none without it", async () => {
    const { calls, fetch } = recorder(() => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const first = client.runs.joinStream("r 1");
    expect((await drain(first)).map((part) => part.event)).toEqual(["workflow.completed", "studio.end"]);
    expect(first.lastEventId()).toBe("8");
    const resumed = client.runs.joinStream("r 1", { lastEventId: "5", streamMode: ["values", "updates"] });
    await drain(resumed);
    expect(resumed.lastEventId()).toBe("8");
    expect(calls.map((call) => [call.method, call.url, call.headers.get("last-event-id")])).toEqual([
      ["GET", `${BASE}/studio/v1/runs/r%201/stream`, null],
      ["GET", `${BASE}/studio/v1/runs/r%201/stream?streamMode=values,updates`, "5"]
    ]);
    for (const call of calls) {
      expect(call.headers.get("accept")).toBe("text/event-stream");
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.init?.credentials).toBe("omit");
    }
  });
});

describe("no retries", () => {
  const operations: Array<[string, (client: RemoteAgentClient) => Promise<unknown>]> = [
    ["threads.search", (client) => client.threads.search({ sortBy: "createdAt" })],
    ["assistants.getVersions", (client) => client.assistants.getVersions("as_1")],
    ["assistants.setLatest", (client) => client.assistants.setLatest("as_1", 2)],
    ["threads.copy", (client) => client.threads.copy("thread_1")]
  ];

  it.each(operations)("%s: a proxy's 503 is refused once, not retried", async (_label, call) => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const refused = await refusal(call(connect(BASE, { token: TOKEN, fetch })));
    expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s: the server's refusal keeps its status, code and details, sent once", async (_label, call) => {
    const error = { code: "not_found", message: "Nothing has that id on this deployment.", details: { id: "x" } };
    const { calls, fetch } = recorder(() => json(404, { error }));
    const refused = await refusal(call(connect(BASE, { token: TOKEN, fetch })));
    expect([refused.status, refused.code, refused.details]).toEqual([404, "not_found", { id: "x" }]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s: a server that cannot be reached is a network_error, sent once", async (_label, call) => {
    let tries = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { tries += 1; throw new TypeError("fetch failed"); } });
    const offline = await refusal(call(client));
    expect([offline.status, offline.code]).toEqual([null, "network_error"]);
    expect(tries).toBe(1);
  });
});
