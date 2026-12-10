import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as RedditModule from "./reddit.js";
import type { RedditFetch, RedditToolName, RedditToolsOptions } from "./reddit.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let reddit: typeof RedditModule;
beforeEach(async () => {
  reddit ??= await import("./reddit.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-reddit-token";
const USER_AGENT = "node:fixture-app:1.0.0 (by /u/fixture_user)";
const ORIGIN = "https://oauth.reddit.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly form: URLSearchParams | undefined;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: RedditFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method, url: new URL(url), headers: { ...init.headers },
      form: init.body === undefined ? undefined : new URLSearchParams(init.body), signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "{}" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<RedditToolsOptions> & { fetch: RedditFetch }): Map<string, ToolDefinition> {
  return new Map(reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: RedditToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof RedditModule.RedditToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: RedditToolName[] = ["reddit_search", "reddit_subreddit_posts", "reddit_get_post", "reddit_user_overview"];
const WRITE_TOOLS: RedditToolName[] = ["reddit_submit_post", "reddit_comment"];
const DELETE_TOOLS: RedditToolName[] = ["reddit_delete"];

const POST = {
  id: "abc123", name: "t3_abc123", subreddit: "typescript", title: "Fixture post", author: "fixture_user", selftext: "Body text.",
  url: "https://www.reddit.com/r/typescript/comments/abc123/fixture_post/", permalink: "/r/typescript/comments/abc123/fixture_post/",
  score: 42, upvote_ratio: 0.97, num_comments: 3, created_utc: 1714557600, over_18: false, is_self: true, locked: false, stickied: false,
  link_flair_text: "Discussion", preview: { images: [] }, all_awardings: [{ id: "x" }]
};

function listing(children: Array<{ kind: string; data: object }>, after: string | null = null) {
  return { kind: "Listing", data: { after, before: null, children } };
}

function postPage(index: number, after: string | null) {
  return listing([
    { kind: "t3", data: { ...POST, id: `p${index}a`, name: `t3_p${index}a` } },
    { kind: "t3", data: { ...POST, id: `p${index}b`, name: `t3_p${index}b` } }
  ], after);
}

describe("createRedditTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<RedditToolsOptions> = {}) => reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, fetch, ...extra } as RedditToolsOptions);
    const cases: Array<[string, unknown]> = [
      ["readOnly", "true"], ["readOnly", 1], ["readOnly", null], ["allowDelete", "false"], ["allowDelete", 0], ["allowDelete", null]
    ];
    for (const [option, value] of cases) {
      const error = await failure(() => create({ [option]: value }));
      expect(error, `${option}: ${String(value)}`).toBeInstanceOf(TypeError);
      expect(error.message).toBe(`createRedditTools: ${option} must be true or false.`);
    }
    expect(() => create({ readOnly: undefined, allowDelete: undefined })).not.toThrow();
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => reddit.createRedditTools({ userAgent: USER_AGENT, fetch, ...extra } as RedditToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN })).not.toThrow();
    expect(() => create({ getToken: () => TOKEN })).not.toThrow();
    const bad = "bad token with spaces";
    const error = await failure(() => create({ token: bad }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", `${ORIGIN}/api`, "https://user:pw@oauth.reddit.com", `${ORIGIN}?q=1`, "ftp://127.0.0.1"]) {
      const thrown = await failure(() => create({ token: TOKEN, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => create({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    for (const extra of [{ maxResults: 0 }, { maxResults: reddit.REDDIT_MAX_RESULTS + 1 }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { maxPages: 0 }, { maxPages: 101 }]) {
      expect(() => create({ token: TOKEN, ...extra })).toThrow(TypeError);
    }
  });

  it("sends the token only in the documented header to the Reddit API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: listing([]) }));
    await run(tools({ fetch }), "reddit_subreddit_posts", { subreddit: "typescript", listing: "hot" });
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.pathname).toBe("/r/typescript/hot");
    expect(requests[0]!.headers.Authorization).toBe(`bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(reddit.REDDIT_API_BASE_URL).toBe(ORIGIN);
    expect(reddit.REDDIT_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("requires a userAgent option and sends it as the User-Agent header", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: listing([]) }));
    expect(() => reddit.createRedditTools({ token: TOKEN, fetch } as RedditToolsOptions)).toThrow(TypeError);
    for (const userAgent of ["", "curl/8.0", "node:app:1.0", "node:app:1.0 (by fixture_user)", "node:app:1.0 (by /u/x)", "no colons (by /u/fixture_user)",
      `node:app:1.0 (by /u/fixture_user)\r\nX-Injected: 1`, `node:${"a".repeat(300)}:1.0 (by /u/fixture_user)`, 7]) {
      expect(() => reddit.createRedditTools({ token: TOKEN, fetch, userAgent } as RedditToolsOptions), String(userAgent)).toThrow(TypeError);
    }
    await run(tools({ fetch }), "reddit_search", { q: "vitest" });
    expect(requests[0]!.headers["User-Agent"]).toBe(USER_AGENT);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/api/submit") return { json: { json: { errors: [], data: { id: "new1", name: "t3_new1", url: "https://www.reddit.com/r/typescript/comments/new1/x/" } } } };
      if (request.url.pathname === "/api/comment") return { json: { json: { errors: [], data: { things: [{ kind: "t1", data: { id: "c9", name: "t1_c9", body: "Thanks", parent_id: "t3_abc123", author: "fixture_user" } }] } } } };
      if (request.url.pathname === "/api/del") return { json: {} };
      if (request.url.pathname.startsWith("/comments/")) return { json: [listing([{ kind: "t3", data: POST }]), listing([])] };
      return { json: listing([]) };
    });
    const map = tools({ fetch });
    await run(map, "reddit_search", { q: "type guards", subreddit: "typescript", sort: "top", time: "week", limit: 5 });
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.pathname).toBe("/r/typescript/search");
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toMatchObject({ q: "type guards", restrict_sr: "true", sort: "top", t: "week", limit: "5", raw_json: "1" });
    await run(map, "reddit_search", { q: "type guards" });
    expect(requests[1]!.url.pathname).toBe("/search");
    expect(requests[1]!.url.searchParams.get("restrict_sr")).toBeNull();
    await run(map, "reddit_subreddit_posts", { subreddit: "typescript", listing: "top", limit: 3 });
    expect(requests[2]!.url.pathname).toBe("/r/typescript/top");
    await run(map, "reddit_get_post", { id: "abc123", commentLimit: 10 });
    expect(requests[3]!.url.pathname).toBe("/comments/abc123");
    expect(Object.fromEntries(requests[3]!.url.searchParams)).toMatchObject({ limit: "10", depth: "2", raw_json: "1" });
    await run(map, "reddit_get_post", { id: "t3_abc123" });
    expect(requests[4]!.url.pathname).toBe("/comments/abc123");
    await run(map, "reddit_user_overview", { username: "fixture_user" });
    expect(requests[5]!.url.pathname).toBe("/user/fixture_user/overview");

    expect(await run(map, "reddit_submit_post", { subreddit: "typescript", title: "Hello", text: "Body" })).toMatchObject({ id: "new1", name: "t3_new1" });
    expect(requests[6]!.method).toBe("POST");
    expect(requests[6]!.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(requests[6]!.form!)).toEqual({ api_type: "json", sr: "typescript", title: "Hello", kind: "self", text: "Body" });
    await run(map, "reddit_submit_post", { subreddit: "typescript", title: "A link", url: "https://example.com/page" });
    expect(Object.fromEntries(requests[7]!.form!)).toEqual({ api_type: "json", sr: "typescript", title: "A link", kind: "link", url: "https://example.com/page" });
    expect(await run(map, "reddit_comment", { parentFullname: "t3_abc123", text: "Thanks" })).toMatchObject({ id: "c9", name: "t1_c9", body: "Thanks" });
    expect(requests[8]!.url.pathname).toBe("/api/comment");
    expect(Object.fromEntries(requests[8]!.form!)).toEqual({ api_type: "json", thing_id: "t3_abc123", text: "Thanks" });
    expect(await run(map, "reddit_delete", { fullname: "t1_c9" })).toEqual({ fullname: "t1_c9", deleted: true });
    expect(requests[9]!.method).toBe("POST");
    expect(requests[9]!.url.pathname).toBe("/api/del");
    expect(Object.fromEntries(requests[9]!.form!)).toEqual({ id: "t1_c9" });
  });

  it("returns whitelisted projections and keeps comments to depth 2", async () => {
    const deep = { kind: "t1", data: { id: "c3", name: "t1_c3", body: "third level", author: "z", replies: "" } };
    const reply = { kind: "t1", data: { id: "c2", name: "t1_c2", body: "a reply", author: "y", score: 1, parent_id: "t1_c1", replies: listing([deep]) } };
    const top = { kind: "t1", data: { id: "c1", name: "t1_c1", body: "x".repeat(5000), author: "x", score: 5, created_utc: 1, parent_id: "t3_abc123", author_flair_text: "secret flair", replies: listing([reply, { kind: "more", data: { count: 9, children: ["c7"] } }]) } };
    const { fetch } = fakeFetch((request) => request.url.pathname.startsWith("/comments/")
      ? { json: [listing([{ kind: "t3", data: POST }]), listing([top, { kind: "more", data: { count: 40, children: ["c8"] } }])] }
      : { json: listing([{ kind: "t3", data: POST }, { kind: "t1", data: { id: "c5", name: "t1_c5", body: "my comment", subreddit: "typescript", link_id: "t3_abc123", score: 2 } }]) });
    const map = tools({ fetch });
    const result = await run(map, "reddit_get_post", { id: "abc123" }) as {
      post: JsonObject; comments: Array<{ body: string; replies?: Array<{ id: string; replies?: unknown }> }>; truncated: boolean;
    };
    expect(result.post).toEqual({
      id: "abc123", name: "t3_abc123", subreddit: "typescript", title: "Fixture post", author: "fixture_user", selftext: "Body text.",
      url: "https://www.reddit.com/r/typescript/comments/abc123/fixture_post/", permalink: "/r/typescript/comments/abc123/fixture_post/",
      score: 42, upvote_ratio: 0.97, num_comments: 3, created_utc: 1714557600, over_18: false, is_self: true, locked: false, stickied: false,
      link_flair_text: "Discussion"
    });
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]!.body.length).toBeLessThanOrEqual(4000);
    expect(result.comments[0]!.replies!.map((r) => r.id)).toEqual(["c2"]);
    expect(result.comments[0]!.replies![0]!.replies).toBeUndefined();
    expect(result.truncated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret flair");
    expect(JSON.stringify(result)).not.toContain("third level");
    const overview = await run(map, "reddit_user_overview", { username: "fixture_user" }) as { items: Array<{ kind: string; id: string }>; truncated: boolean };
    expect(overview.items.map((item) => [item.kind, item.id])).toEqual([["post", "abc123"], ["comment", "c5"]]);
    expect(overview.truncated).toBe(false);
    expect(JSON.stringify(overview)).not.toContain("all_awardings");
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as RedditToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "reddit" });
    }
    expect(all.find((tool) => tool.name === "reddit_delete")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const pages = fakeFetch((_request, index) => ({ json: postPage(index, `t3_next${index}`) }));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "reddit_search", { q: "x" }) as { posts: unknown[]; truncated: boolean };
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("after")).toBe("t3_next0");
    expect(capped.truncated).toBe(true);
    expect(capped.posts).toHaveLength(4);

    const limited = fakeFetch((_request, index) => ({ json: postPage(index, `t3_next${index}`) }));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "reddit_subreddit_posts", { subreddit: "typescript", listing: "new" }) as { posts: unknown[]; truncated: boolean };
    expect(result.posts).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(limited.requests[0]!.url.searchParams.get("limit")).toBe("3");

    const done = fakeFetch((_request, index) => ({ json: postPage(index, index === 0 ? "t3_next0" : null) }));
    expect(await run(tools({ fetch: done.fetch }), "reddit_search", { q: "x" })).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);
  });

  it("paging follows only the after token", async () => {
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: { kind: "Listing", data: { after: index === 0 ? "t3_next0" : null, before: "t3_before", next: "https://evil.example.com/steal", children: [{ kind: "t3", data: POST }] } }
    }));
    await run(tools({ fetch }), "reddit_search", { q: "x" });
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.url.origin === ORIGIN && request.url.pathname === "/search")).toBe(true);
    expect(requests[1]!.url.searchParams.get("after")).toBe("t3_next0");
    expect(requests[1]!.url.searchParams.get("before")).toBeNull();
    const overview = fakeFetch((_request, index) => ({ json: listing([{ kind: "t1", data: { id: `c${index}` } }], index === 0 ? "t1_c0" : null) }));
    await run(tools({ fetch: overview.fetch }), "reddit_user_overview", { username: "fixture_user" });
    expect(overview.requests[1]!.url.searchParams.get("after")).toBe("t1_c0");
    for (const after of ["https://evil.example.com/r/x", "/r/other/hot", "t3_abc&q=1", "t9_abc", "t5_2qh1i", "t1_abc", "t3_", 7, "t3_" + "a".repeat(40)]) {
      const bad = fakeFetch(() => ({ json: { kind: "Listing", data: { after, children: [{ kind: "t3", data: POST }] } } }));
      const error = await failure(run(tools({ fetch: bad.fetch }), "reddit_search", { q: "x" }));
      expect(error.code, String(after)).toBe("invalid_response");
      expect(bad.requests).toHaveLength(1);
    }
  });

  it("never follows a redirect, and a subreddit Reddit redirects is not_found", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 302, text: "", headers: { location: "https://oauth.reddit.com/subreddits/search?q=nosuchsub" } }));
    const error = await failure(run(tools({ fetch }), "reddit_subreddit_posts", { subreddit: "nosuchsub", listing: "hot" }));
    expect(error).toMatchObject({ code: "not_found", status: 302 });
    expect(requests).toHaveLength(1);
    const seen: string[] = [];
    const spy: RedditFetch = async (url, init) => { seen.push(init.redirect); return fetch(url, init); };
    await failure(run(tools({ fetch: spy }), "reddit_search", { q: "x" }));
    await failure(run(tools({ fetch: spy }), "reddit_comment", { parentFullname: "t3_abc", text: "x" }));
    expect(seen).toEqual(["manual", "manual"]);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const subreddit of ["", "ab", "a".repeat(22), "type/script", "../api", "type script", "typescript?x=1", "r/typescript", 7]) {
      expect((await failure(run(map, "reddit_subreddit_posts", { subreddit: subreddit as string, listing: "hot" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "reddit_search", { q: "x", subreddit: subreddit as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "reddit_submit_post", { subreddit: subreddit as string, title: "t", text: "b" }))).code).toBe("invalid_input");
    }
    for (const username of ["", "ab", "a".repeat(21), "a/b", "../x", "a b", "u/x", null]) {
      expect((await failure(run(map, "reddit_user_overview", { username: username as string }))).code).toBe("invalid_input");
    }
    for (const id of ["", "ABC", "abc/../def", "t1_abc", "a".repeat(14), "abc?x", 123]) {
      expect((await failure(run(map, "reddit_get_post", { id: id as string }))).code).toBe("invalid_input");
    }
    for (const fullname of ["abc", "t2_abc", "t5_abc", "t3_", "t3_ABC", "t3_abc/x", "t1_" + "a".repeat(14), 5]) {
      expect((await failure(run(map, "reddit_delete", { fullname: fullname as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "reddit_comment", { parentFullname: fullname as string, text: "x" }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "reddit_subreddit_posts", { subreddit: "typescript", listing: "rising" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_search", { q: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_search", { q: "x".repeat(513) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_search", { q: "x", sort: "best" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_search", { q: "x", time: "decade" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_search", { q: "x", limit: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_get_post", { id: "abc", commentLimit: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", { subreddit: "typescript", title: "t" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", { subreddit: "typescript", title: "t", text: "b", url: "https://example.com" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", { subreddit: "typescript", title: "t", url: "javascript:alert(1)" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", { subreddit: "typescript", title: "", text: "b" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", { subreddit: "typescript", title: "x".repeat(301), text: "b" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_comment", { parentFullname: "t3_abc", text: "" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-fixture-post";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { message: "Unauthorized", error: 401, explanation: secret }, "unauthorized", undefined],
      [403, { reason: "private", message: secret, error: 403 }, "forbidden", "private"],
      [404, { message: secret, error: 404 }, "not_found", undefined],
      [409, { reason: "conflict", message: secret }, "conflict", "conflict"],
      [400, { reason: "x ".repeat(50) + secret }, "http_error", undefined],
      [500, { message: secret }, "http_error", undefined]
    ];
    for (const [status, json, code, redditCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "reddit_user_overview", { username: "fixture_user" }));
      expect(error).toBeInstanceOf(reddit.RedditToolError);
      expect(error).toMatchObject({ code, status, redditCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const refused = fakeFetch(() => ({ json: { json: { errors: [["SUBREDDIT_NOEXIST", secret, "sr"]] } } }));
    const submitError = await failure(run(tools({ fetch: refused.fetch }), "reddit_submit_post", { subreddit: "typescript", title: "t", text: "b" }));
    expect(submitError).toMatchObject({ code: "http_error", status: 200, redditCode: "SUBREDDIT_NOEXIST" });
    expect(submitError.message).not.toContain(secret);
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "reddit_search", { q: "x" }))).code).toBe("invalid_response");
    const dropped: RedditFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "reddit_search", { q: "x" }))).message).not.toContain(TOKEN);
  });

  it("a posting rate limit Reddit reports in a 200 answer fails with code rate_limited and is not retried", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { json: { errors: [["RATELIMIT", "you are doing that too much", "ratelimit"]] } } }));
    const error = await failure(run(tools({ fetch }), "reddit_comment", { parentFullname: "t3_abc123", text: "Thanks." }));
    expect(error).toBeInstanceOf(reddit.RedditToolError);
    expect(error).toMatchObject({ code: "rate_limited", status: 200, redditCode: "RATELIMIT" });
    expect(error.message).not.toContain("too much");
    expect(requests).toHaveLength(1);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: listing([{ kind: "t3", data: POST }]) };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "reddit_search", { q: "x" });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ truncated: false });
    expect(limited.requests).toHaveLength(2);

    const reset = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "x-ratelimit-reset": "3" } } : ok);
    const viaReset = run(tools({ fetch: reset.fetch }), "reddit_search", { q: "x" });
    await vi.advanceTimersByTimeAsync(2900);
    expect(reset.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(viaReset).resolves.toMatchObject({ truncated: false });

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "reddit_search", { q: "x" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ truncated: false });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "reddit_search", { q: "x" }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "reddit_comment", { parentFullname: "t3_abc", text: "x" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "reddit_delete", { fullname: "t3_abc" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
    const brokenSubmit = fakeFetch(() => ({ status: 502 }));
    expect(await failure(run(tools({ fetch: brokenSubmit.fetch }), "reddit_submit_post", { subreddit: "typescript", title: "t", text: "b" }))).toMatchObject({ code: "http_error", status: 502 });
    expect(brokenSubmit.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: listing([]) }));
    let count = 0;
    const map = new Map(reddit.createRedditTools({ userAgent: USER_AGENT, getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "reddit_search", { q: "x" });
    await run(map, "reddit_search", { q: "x" });
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["bearer fixture-token-1", "bearer fixture-token-2"]);
    const rejecting = new Map(reddit.createRedditTools({ userAgent: USER_AGENT, getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "reddit_search", { q: "x" }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => reddit.createRedditTools(Object.create({ token: TOKEN, userAgent: USER_AGENT, fetch }) as RedditToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, userAgent: USER_AGENT, fetch }) as RedditToolsOptions;
    expect(reddit.createRedditTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "reddit_search", Object.create({ q: "x" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_comment", Object.create({ parentFullname: "t3_abc", text: "x" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "reddit_submit_post", Object.assign(Object.create({ text: "b" }) as object, { subreddit: "typescript", title: "t" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "reddit-model", turns: [
      { toolCalls: [{ id: "call-1", name: "reddit_comment", arguments: { parentFullname: "t3_abc123", text: "Thanks for the write-up." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Reddit is never called", async () => {
    const answer = { json: { json: { errors: [], data: { things: [{ kind: "t1", data: { id: "c9", name: "t1_c9", body: "Thanks for the write-up." } }] } } } };
    const { fetch, requests } = fakeFetch(() => answer);
    const model = createModel();
    const output = await runAgent({ name: "Community", model: model.id, tools: reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, fetch }) }, "Reply.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "reddit_comment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Community", model: approvedModel.id, tools: reddit.createRedditTools({ token: TOKEN, userAgent: USER_AGENT, fetch }) }, "Reply.", {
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
    const error = await failure(run(tools({ fetch }), "reddit_search", { q: "x" }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
