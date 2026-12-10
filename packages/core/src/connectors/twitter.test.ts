import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as TwitterModule from "./twitter.js";
import type { XFetch, XToolName, XToolsOptions } from "./twitter.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let twitter: typeof TwitterModule;
beforeEach(async () => {
  twitter ??= await import("./twitter.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-twitter-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { data: {} } })) {
  const requests: Recorded[] = [];
  const fetch: XFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<XToolsOptions> & { fetch: XFetch }): Map<string, ToolDefinition> {
  return new Map(twitter.createXTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: XToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof TwitterModule.XToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: XToolName[] = ["x_search_recent", "x_get_posts", "x_get_user", "x_user_posts", "x_user_mentions"];
const WRITE_TOOLS: XToolName[] = ["x_create_post"];

const POST = {
  id: "1001", text: "hello", author_id: "42", created_at: "2024-05-01T10:00:00.000Z", conversation_id: "1001",
  public_metrics: { like_count: 3, retweet_count: 1, reply_count: 0, quote_count: 0, impression_count: 90, secret: 5 },
  referenced_tweets: [{ type: "replied_to", id: "999", extra: "x" }], edit_history_tweet_ids: ["1001"], geo: { x: 1 }
};
const PROJECTED = {
  id: "1001", text: "hello", author_id: "42", created_at: "2024-05-01T10:00:00.000Z", conversation_id: "1001",
  public_metrics: { like_count: 3, retweet_count: 1, reply_count: 0, quote_count: 0, impression_count: 90 },
  referenced_posts: [{ type: "replied_to", id: "999" }]
};

describe("createXTools", () => {
  it("returns the read tools and the write tools, delete unless allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<XToolsOptions> = {}) => twitter.createXTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "x_delete_post"]);
    expect(names({ allowDelete: true })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "x_delete_post"]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    expect(() => twitter.createXTools({ fetch })).toThrow(TypeError);
    expect(() => twitter.createXTools({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => twitter.createXTools({ token: bad, fetch }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", "https://api.x.com/2", "https://user:pw@api.x.com", "https://api.x.com?q=1", "ftp://127.0.0.1"]) {
      const thrown = await failure(() => twitter.createXTools({ token: TOKEN, fetch, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => twitter.createXTools({ token: TOKEN, fetch, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(() => twitter.createXTools({ token: TOKEN, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => twitter.createXTools({ token: TOKEN, fetch, maxResults: twitter.X_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => twitter.createXTools({ token: TOKEN, fetch, timeoutMs: 0 })).toThrow(TypeError);
    expect(() => twitter.createXTools({ token: TOKEN, fetch, maxPostLength: 0 })).toThrow(TypeError);
    expect(() => twitter.createXTools({ token: TOKEN, fetch, maxPostLength: 25_001 })).toThrow(TypeError);
  });

  it("returns x_delete_post by default, so nothing is off unless the caller turns it off", () => {
    const { fetch } = fakeFetch();
    const names = twitter.createXTools({ token: TOKEN, fetch }).map((tool) => tool.name);
    expect(names).toContain("x_delete_post");
    expect(names).toContain("x_create_post");
  });

  it("rejects a readOnly or allowDelete that is not true or false, without echoing the value", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["sentinel-x", "true", 1, 0, null, {}] as unknown[]) {
        const option: Partial<XToolsOptions> = key === "readOnly" ? { readOnly: value as boolean } : { allowDelete: value as boolean };
        const build = () => twitter.createXTools({ token: TOKEN, fetch, ...option });
        expect(build).toThrow(TypeError);
        expect(build).toThrow(`createXTools: ${key} must be true or false.`);
        try {
          build();
        } catch (error) {
          expect((error as Error).message).not.toContain("sentinel-x");
        }
      }
    }
    expect(() => twitter.createXTools({ token: TOKEN, fetch, readOnly: true, allowDelete: "false" as unknown as boolean })).toThrow("createXTools: allowDelete must be true or false.");
    expect(() => twitter.createXTools({ token: TOKEN, fetch, readOnly: false, allowDelete: false })).not.toThrow();
  });

  it("sends the token only in the documented header to the X (Twitter) API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { id: "42", username: "ada", name: "Ada" } } }));
    await run(tools({ fetch }), "x_get_user", { username: "ada" });
    expect(requests[0]!.url.origin).toBe("https://api.x.com");
    expect(requests[0]!.url.pathname).toBe("/2/users/by/username/ada");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(twitter.X_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE"
      ? { json: { data: { deleted: true } } }
      : request.method === "POST" ? { json: { data: { id: "2002", text: "hi" } } }
        : request.url.pathname === "/2/tweets" ? { json: { data: [POST] } }
          : request.url.pathname.startsWith("/2/users/") && !request.url.pathname.endsWith("/tweets") && !request.url.pathname.endsWith("/mentions")
            ? { json: { data: { id: "42", username: "ada", name: "Ada" } } }
            : { json: { data: [POST], meta: { result_count: 1 } } });
    const map = tools({ fetch, allowDelete: true });
    await run(map, "x_search_recent", { query: "omega -is:retweet", maxResults: 20, startTime: "2024-05-01T00:00:00Z", endTime: "2024-05-02T00:00:00Z" });
    const search = requests[0]!;
    expect(search.method).toBe("GET");
    expect(search.url.pathname).toBe("/2/tweets/search/recent");
    expect(search.url.searchParams.get("query")).toBe("omega -is:retweet");
    expect(search.url.searchParams.get("max_results")).toBe("20");
    expect(search.url.searchParams.get("start_time")).toBe("2024-05-01T00:00:00Z");
    expect(search.url.searchParams.get("tweet.fields")).toBe("id,text,author_id,created_at,public_metrics,conversation_id,referenced_tweets");
    await run(map, "x_get_posts", { ids: ["1001", "1002"] });
    expect(requests[1]!.url.pathname).toBe("/2/tweets");
    expect(requests[1]!.url.searchParams.get("ids")).toBe("1001,1002");
    await run(map, "x_get_user", { id: "42" });
    expect(requests[2]!.url.pathname).toBe("/2/users/42");
    await run(map, "x_user_posts", { userId: "42", exclude: ["retweets", "replies"] });
    expect(requests[3]!.url.pathname).toBe("/2/users/42/tweets");
    expect(requests[3]!.url.searchParams.get("exclude")).toBe("retweets,replies");
    await run(map, "x_user_mentions", { userId: "42" });
    expect(requests[4]!.url.pathname).toBe("/2/users/42/mentions");
    await run(map, "x_create_post", { text: "hi", replyToId: "1001", quotePostId: "1002" });
    expect(requests[5]).toMatchObject({ method: "POST", body: { text: "hi", reply: { in_reply_to_tweet_id: "1001" }, quote_tweet_id: "1002" } });
    expect(requests[5]!.url.pathname).toBe("/2/tweets");
    expect(requests[5]!.headers["Content-Type"]).toBe("application/json");
    await run(map, "x_delete_post", { id: "2002" });
    expect(requests[6]).toMatchObject({ method: "DELETE" });
    expect(requests[6]!.url.pathname).toBe("/2/tweets/2002");
  });

  it("returns whitelisted projections", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.startsWith("/2/users/by")
      ? { json: { data: { id: "42", name: "Ada", username: "ada", created_at: "2020-01-01T00:00:00.000Z", description: "d", verified: true, email: "x@example.com", public_metrics: { followers_count: 5, secret: 1 } } } }
      : request.url.pathname === "/2/tweets" ? { json: { data: [POST] } }
        : { json: { data: [POST], meta: { result_count: 1 } } });
    const map = tools({ fetch });
    expect(await run(map, "x_get_user", { username: "ada" })).toEqual({
      id: "42", name: "Ada", username: "ada", created_at: "2020-01-01T00:00:00.000Z", description: "d", verified: true, public_metrics: { followers_count: 5 }
    });
    expect(await run(map, "x_get_posts", { ids: ["1001"] })).toEqual({ posts: [PROJECTED] });
    expect(await run(map, "x_search_recent", { query: "omega" })).toEqual({ posts: [PROJECTED], truncated: false });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = twitter.createXTools({ token: TOKEN, fetch, allowDelete: true });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as XToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "x" });
    }
    expect(all.find((tool) => tool.name === "x_delete_post")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number) => ({ json: { data: [{ id: String(index * 2 + 1), text: "a" }, { id: String(index * 2 + 2), text: "b" }], meta: { result_count: 2, next_token: `tok${index}` } } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "x_search_recent", { query: "omega" });
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("next_token")).toBe("tok0");
    expect(capped).toMatchObject({ truncated: true, nextToken: "tok1" });
    expect((capped as { posts: unknown[] }).posts).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "x_search_recent", { query: "omega" });
    expect((result as { posts: unknown[] }).posts).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });
    expect(limited.requests.length).toBeLessThanOrEqual(3);

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { data: [{ id: "1", text: "a" }], meta: { next_token: "t0" } } }
      : { json: { data: [{ id: "2", text: "b" }], meta: { result_count: 1 } } });
    const complete = await run(tools({ fetch: done.fetch }), "x_user_posts", { userId: "42" });
    expect(done.requests).toHaveLength(2);
    expect(complete).toMatchObject({ truncated: false });

    const exact = fakeFetch((_request, index) => page(index));
    const atBoundary = await run(tools({ fetch: exact.fetch, maxResults: 4, maxPages: 5 }), "x_user_posts", { userId: "42" });
    expect(atBoundary).toMatchObject({ truncated: true, nextToken: "tok1" });

    const empty = fakeFetch(() => ({ json: { meta: { result_count: 0 } } }));
    expect(await run(tools({ fetch: empty.fetch }), "x_search_recent", { query: "nothing" })).toEqual({ posts: [], truncated: false });

    const hostile = fakeFetch(() => ({ json: { data: [], meta: { next_token: "https://evil.example.com/x?y=1" } } }));
    const error = await failure(run(tools({ fetch: hostile.fetch }), "x_search_recent", { query: "omega" }));
    expect(error.code).toBe("invalid_response");
    expect(hostile.requests).toHaveLength(1);
  });

  it("does not hand out the next page's cursor when maxResults cuts a page mid-way", async () => {
    const tenPosts = Array.from({ length: 10 }, (_, index) => ({ id: String(index + 1), text: `post ${index + 1}` }));
    const { fetch, requests } = fakeFetch(() => ({ json: { data: tenPosts, meta: { result_count: 10, next_token: "T" } } }));
    const result = await run(tools({ fetch }), "x_search_recent", { query: "omega", maxResults: 3 });
    expect(requests).toHaveLength(1);
    expect((result as { posts: unknown[] }).posts).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });
    expect(result).not.toHaveProperty("nextToken");
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badIds: unknown[] = ["", "12/../3", "abc", "-1", "1".repeat(20), "1 2", 7, null, {}, "1?x=1"];
    for (const id of badIds) {
      expect((await failure(run(map, "x_get_user", { id: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "x_user_posts", { userId: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "x_user_mentions", { userId: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "x_delete_post", { id: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "x_get_posts", { ids: [id as string] }))).code).toBe("invalid_input");
    }
    for (const username of ["", "ada/../x", "a".repeat(16), "ada lovelace", "ada?x=1", "ada.l", "ád"]) {
      expect((await failure(run(map, "x_get_user", { username }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "x_get_user", {}))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_get_user", { id: "1", username: "ada" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_get_posts", { ids: [] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_get_posts", { ids: Array.from({ length: 101 }, () => "1") }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_user_posts", { userId: "1", exclude: ["everything"] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_search_recent", { query: "ok", startTime: "yesterday" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_create_post", { text: "ok", replyToId: "1/../2" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_create_post", { text: "ok", quotePostId: "abc" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-post-Ada";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { title: "Unauthorized", detail: secret, type: "about:blank", status: 401 }, "unauthorized", "Unauthorized"],
      [403, { title: "Forbidden", detail: secret }, "forbidden", "Forbidden"],
      [404, { title: "Not Found Error", detail: secret }, "not_found", "Not Found Error"],
      [409, { title: "Conflict", detail: secret }, "conflict", "Conflict"],
      [400, { title: `Invalid Request: ${secret} with a long explanation that is not a short category at all`, detail: secret }, "http_error", undefined],
      [500, { errors: [{ message: secret, code: 131 }] }, "http_error", undefined]
    ];
    for (const [status, json, code, xCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "x_get_user", { id: "42" }));
      expect(error).toBeInstanceOf(twitter.XToolError);
      expect(error).toMatchObject({ code, status, xCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "x_get_user", { id: "42" }))).code).toBe("invalid_response");
    const dropped: XFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "x_get_user", { id: "42" }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2024-05-01T10:00:00Z"));
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    const ok = { json: { data: { id: "42", username: "ada", name: "Ada" } } };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { title: "Too Many Requests" }, headers: { "x-rate-limit-reset": String(nowSeconds() + 2) } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "x_get_user", { id: "42" });
    await vi.advanceTimersByTimeAsync(1500);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(first).resolves.toMatchObject({ id: "42" });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "x-rate-limit-reset": String(nowSeconds() + 3600) } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "x_get_user", { id: "42" });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ id: "42" });

    const reset = nowSeconds() + 1;
    const always = fakeFetch(() => ({ status: 429, headers: { "x-rate-limit-reset": String(reset) } }));
    const third = failure(run(tools({ fetch: always.fetch }), "x_get_user", { id: "42" }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "x-rate-limit-reset": String(nowSeconds() + 1) } }));
    const refused = await failure(run(tools({ fetch: write.fetch }), "x_create_post", { text: "hi" }));
    expect(refused).toMatchObject({ code: "rate_limited" });
    expect(typeof refused.rateLimitReset).toBe("number");
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "x_create_post", { text: "hi" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { id: "42", username: "ada", name: "Ada" } } }));
    let count = 0;
    const map = new Map(twitter.createXTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "x_get_user", { id: "42" });
    await run(map, "x_get_user", { id: "42" });
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const rejecting = new Map(twitter.createXTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "x_get_user", { id: "42" }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => twitter.createXTools(Object.create({ token: TOKEN, fetch }) as XToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, fetch }) as XToolsOptions;
    expect(twitter.createXTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "x_delete_post"]);
    const map = tools({ fetch });
    expect((await failure(run(map, "x_get_user", Object.create({ id: "42" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_create_post", Object.create({ text: "inherited" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "x-model", turns: [
      { toolCalls: [{ id: "call-1", name: "x_create_post", arguments: { text: "Hello from the agent" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and X (Twitter) is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { id: "2002", text: "Hello from the agent" } } }));
    const model = createModel();
    const output = await runAgent({ name: "Social", model: model.id, tools: twitter.createXTools({ token: TOKEN, fetch }) }, "Post hello.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "x_create_post", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = createModel();
    const approved = await runAgent({ name: "Social", model: approvedModel.id, tools: twitter.createXTools({ token: TOKEN, fetch }) }, "Post hello.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(run(tools({ fetch }), "x_get_user", { id: "42" }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });

  it("search refuses a query over 512 characters without calling the API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "x_search_recent", { query: "x".repeat(513) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_search_recent", { query: "" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "x_search_recent", { query: "x".repeat(512) });
    expect(requests).toHaveLength(1);
  });

  it("create_post refuses text over the limit and sends reply settings only when given", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { id: "2002", text: "hi" } } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "x_create_post", { text: "x".repeat(281) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "x_create_post", { text: "" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "x_create_post", { text: "x".repeat(280) });
    expect(requests[0]!.body).toEqual({ text: "x".repeat(280) });
    const longer = tools({ fetch, maxPostLength: 1000 });
    await run(longer, "x_create_post", { text: "y".repeat(1000), replyToId: "55" });
    expect(requests[1]!.body).toEqual({ text: "y".repeat(1000), reply: { in_reply_to_tweet_id: "55" } });
    expect((await failure(run(longer, "x_create_post", { text: "y".repeat(1001) }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(2);
  });
});
