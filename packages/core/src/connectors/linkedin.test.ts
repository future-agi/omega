import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as LinkedInModule from "./linkedin.js";
import type { LinkedInFetch, LinkedInToolName, LinkedInToolsOptions } from "./linkedin.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let linkedin: typeof LinkedInModule;
beforeEach(async () => {
  linkedin ??= await import("./linkedin.js");
});

const TOKEN = "fixture-linkedin-token";
const BASE = "https://api.linkedin.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: JsonObject | undefined;
  readonly signal: AbortSignal;
  readonly redirect: string;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: LinkedInFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as JsonObject),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const held = Object.fromEntries(Object.entries(answer.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { status, ok: status >= 200 && status < 300, headers: { get: (name: string) => held[name.toLowerCase()] ?? null }, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<LinkedInToolsOptions> & { fetch: LinkedInFetch }): Map<string, ToolDefinition> {
  return new Map(linkedin.createLinkedInTools({ accessToken: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: LinkedInToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: LinkedInToolName[] = ["linkedin_get_me", "linkedin_list_organization_posts", "linkedin_get_post", "linkedin_list_comments"];
const WRITE_TOOLS: LinkedInToolName[] = ["linkedin_create_post", "linkedin_comment_on_post"];
const DELETE_TOOLS: LinkedInToolName[] = ["linkedin_delete_post"];

const POST = {
  id: "urn:li:share:7001",
  author: "urn:li:organization:2001",
  commentary: "We shipped it.",
  visibility: "PUBLIC",
  lifecycleState: "PUBLISHED",
  createdAt: 1700000000000,
  publishedAt: 1700000100000,
  distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
  isReshareDisabledByAuthor: false,
  lastModifiedAt: 1700000200000,
  contentCertificationRecord: "x"
};

function pageOf(ids: string[], next?: string): { json: unknown } {
  return {
    json: {
      paging: { start: 0, count: ids.length, links: next === undefined ? [] : [{ rel: "next", type: "application/json", href: next }] },
      elements: ids.map((id) => ({ ...POST, id }))
    }
  };
}

describe("createLinkedInTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => linkedin.createLinkedInTools({})).toThrow(TypeError);
    expect(() => linkedin.createLinkedInTools(null as never)).toThrow(TypeError);
    expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => linkedin.createLinkedInTools({ accessToken: "" })).toThrow(TypeError);
    expect(() => linkedin.createLinkedInTools({ getAccessToken: "nope" as never })).toThrow(TypeError);
    for (const accessToken of ["fixture \u0000token", "fixture token", "fixture-é", "fixture\ttoken"]) {
      expect(() => linkedin.createLinkedInTools({ accessToken })).toThrow(TypeError);
      try {
        linkedin.createLinkedInTools({ accessToken });
      } catch (error) {
        expect(String(error)).not.toContain(accessToken);
      }
    }
    try {
      linkedin.createLinkedInTools({ accessToken: TOKEN, maxResults: 5000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete", "includeEmail"] as const) {
      for (const value of ["false", "true", 0, 1, null, {}]) {
        expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, [key]: value } as never), `${key}=${String(value)}`).toThrow(TypeError);
      }
      expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, [key]: true })).not.toThrow();
      expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, [key]: false })).not.toThrow();
    }
    for (const timeoutMs of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, timeoutMs } as never), `timeoutMs=${String(timeoutMs)}`).toThrow(TypeError);
    }
    expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, timeoutMs: 1 })).not.toThrow();
    for (const key of ["maxResults", "maxPages"] as const) {
      for (const value of [0, -1, 1.5, 1000, "5"]) {
        expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, [key]: value } as never), `${key}=${String(value)}`).toThrow(TypeError);
      }
    }
    expect(linkedin.LINKEDIN_DEFAULT_TIMEOUT_MS).toBe(30_000);
    expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, maxResults: linkedin.LINKEDIN_MAX_RESULTS })).not.toThrow();
    expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, maxResults: linkedin.LINKEDIN_MAX_RESULTS + 1 })).toThrow(TypeError);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sub: "abc", name: "Ada", email: "ada@example.com" } }));
    const inherited = Object.create({ accessToken: TOKEN, readOnly: true }) as LinkedInToolsOptions;
    expect(() => linkedin.createLinkedInTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, includeEmail: true, version: "199901" }) as LinkedInToolsOptions, { accessToken: TOKEN, fetch });
    const map = new Map(linkedin.createLinkedInTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("linkedin_create_post")).toBe(true);
    expect(map.has("linkedin_delete_post")).toBe(true);
    const me = await run(map, "linkedin_get_me");
    expect(me).not.toHaveProperty("email");
    const postsReply = fakeFetch(() => pageOf([]));
    const second = tools({ fetch: postsReply.fetch });
    const input = Object.assign(Object.create({ organizationId: "2001" }) as JsonObject, {});
    await expect(run(second, "linkedin_list_organization_posts", input)).rejects.toMatchObject({ code: "invalid_input" });
    expect(postsReply.requests).toHaveLength(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe(BASE);
    const poisoned = Object.prototype as Record<string, unknown>;
    poisoned.readOnly = true;
    poisoned.includeEmail = true;
    try {
      const plain = fakeFetch(() => ({ json: { sub: "abc", name: "Ada", email: "ada@example.com" } }));
      const map2 = tools({ fetch: plain.fetch });
      expect(map2.has("linkedin_create_post")).toBe(true);
      expect(await run(map2, "linkedin_get_me")).not.toHaveProperty("email");
    } finally {
      delete poisoned.readOnly;
      delete poisoned.includeEmail;
    }
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.dataClasses, name).toContain("personal");
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    expect(map.get("linkedin_create_post")!.annotations!.risk).toBe("critical");
    expect(map.get("linkedin_comment_on_post")!.annotations!.risk).toBe("high");
    expect(map.get("linkedin_delete_post")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => (request.url.pathname === "/v2/userinfo" ? { json: { sub: "abc", name: "Ada" } } : pageOf(["urn:li:share:7001"])));
    const map = tools({ fetch });
    const me = await run(map, "linkedin_get_me");
    const posts = await run(map, "linkedin_list_organization_posts", { organizationId: "2001" });
    for (const request of requests) {
      expect(request.url.origin).toBe(BASE);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(request.redirect).toBe("manual");
      expect(JSON.stringify(request.body ?? {})).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([key]) => key)).toEqual(["Authorization"]);
    }
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.pathname).toBe("/v2/userinfo");
    expect(JSON.stringify([me, posts])).not.toContain(TOKEN);
  });

  it("sends LinkedIn-Version and X-Restli-Protocol-Version on every REST call, and refuses a version that is not 6 digits", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/v2/userinfo") return { json: { sub: "abc" } };
      if (request.method === "POST") return { status: 201, text: "", headers: { "x-restli-id": "urn:li:share:7002" } };
      if (request.method === "DELETE") return { status: 204, text: "" };
      return { json: { elements: [], paging: {} } };
    });
    const calls: Array<[LinkedInToolName, JsonObject]> = [
      ["linkedin_list_organization_posts", { organizationId: "2001" }],
      ["linkedin_get_post", { postUrn: "urn:li:share:7001" }],
      ["linkedin_list_comments", { postUrn: "urn:li:share:7001" }],
      ["linkedin_create_post", { author: "organization", organizationId: "2001", text: "Hello" }],
      ["linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Nice", as: "organization", organizationId: "2001" }],
      ["linkedin_delete_post", { postUrn: "urn:li:share:7001" }]
    ];
    const map = tools({ fetch });
    for (const [name, input] of calls) await run(map, name, input).catch(() => undefined);
    expect(requests).toHaveLength(calls.length);
    for (const request of requests) {
      expect(request.url.pathname.startsWith("/rest/")).toBe(true);
      expect(request.headers["LinkedIn-Version"]).toBe(linkedin.LINKEDIN_DEFAULT_VERSION);
      expect(request.headers["X-Restli-Protocol-Version"]).toBe("2.0.0");
    }
    const custom = fakeFetch(() => ({ json: { elements: [], paging: {} } }));
    await run(tools({ fetch: custom.fetch, version: "202601" }), "linkedin_get_post", { postUrn: "urn:li:share:7001" }).catch(() => undefined);
    expect(custom.requests[0]!.headers["LinkedIn-Version"]).toBe("202601");
    for (const version of ["20251", "2025101", "20251a", "2025-10", "", " 20251", 202510, null]) {
      expect(() => linkedin.createLinkedInTools({ accessToken: TOKEN, version } as never), `version=${String(version)}`).toThrow(TypeError);
    }
  });

  it("defaults LinkedIn-Version to 202610, a version LinkedIn still serves", async () => {
    expect(linkedin.LINKEDIN_DEFAULT_VERSION).toBe("202610");
    const { fetch, requests } = fakeFetch(() => ({ json: POST }));
    await run(tools({ fetch }), "linkedin_get_post", { postUrn: "urn:li:share:7001" });
    expect(requests[0]!.headers["LinkedIn-Version"]).toBe("202610");
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sub: "abc" } }));
    let n = 0;
    const map = new Map(linkedin.createLinkedInTools({ getAccessToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "linkedin_get_me");
    await run(map, "linkedin_get_me");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
  });

  it("reports a credential getter that fails or returns an unusable value without its message, and before any request", async () => {
    const { fetch, requests } = fakeFetch();
    for (const getAccessToken of [
      () => { throw new Error(`vault said ${TOKEN}`); },
      async () => { throw new Error(`vault said ${TOKEN}`); },
      () => "fixture \u0000token",
      () => 5 as never
    ]) {
      const map = new Map(linkedin.createLinkedInTools({ getAccessToken, fetch }).map((tool) => [tool.name, tool]));
      const error = await run(map, "linkedin_get_me").catch((e: unknown) => e) as LinkedInModule.LinkedInToolError;
      expect(error).toBeInstanceOf(linkedin.LinkedInToolError);
      expect(error).toMatchObject({ code: "credential_unavailable" });
      expect(`${error.message} ${error.stack ?? ""}`).not.toContain(TOKEN);
    }
    expect(requests).toHaveLength(0);
  });
});

describe("paging", () => {
  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const next1 = "/rest/posts?q=author&author=urn%3Ali%3Aorganization%3A2001&count=2&start=2";
    const next2 = "/rest/posts?q=author&author=urn%3Ali%3Aorganization%3A2001&count=2&start=4";
    const replies: Record<string, ReturnType<typeof pageOf>> = {
      "0": pageOf(["urn:li:share:1", "urn:li:share:2"], next1),
      "2": pageOf(["urn:li:share:3", "urn:li:share:4"], next2),
      "4": pageOf(["urn:li:share:5"])
    };
    const reply = (request: Recorded) => replies[request.url.searchParams.get("start") ?? "0"]!;

    const all = fakeFetch(reply);
    const full = await run(tools({ fetch: all.fetch, maxResults: 10 }), "linkedin_list_organization_posts", { organizationId: "2001" }) as { posts: JsonObject[]; truncated: boolean };
    expect(full.posts.map((p) => p.id)).toEqual(["urn:li:share:1", "urn:li:share:2", "urn:li:share:3", "urn:li:share:4", "urn:li:share:5"]);
    expect(full.truncated).toBe(false);
    expect(all.requests.map((r) => r.url.pathname + r.url.search)).toEqual([
      "/rest/posts?q=author&author=urn%3Ali%3Aorganization%3A2001&count=10&start=0", next1, next2
    ]);
    expect(all.requests.every((r) => r.headers["LinkedIn-Version"] === linkedin.LINKEDIN_DEFAULT_VERSION && r.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);

    const byResults = fakeFetch(reply);
    const three = await run(tools({ fetch: byResults.fetch, maxResults: 3 }), "linkedin_list_organization_posts", { organizationId: "2001" }) as { posts: JsonObject[]; truncated: boolean };
    expect(three.posts).toHaveLength(3);
    expect(three.truncated).toBe(true);
    expect(byResults.requests).toHaveLength(2);

    const byPages = fakeFetch(reply);
    const one = await run(tools({ fetch: byPages.fetch, maxResults: 10, maxPages: 1 }), "linkedin_list_organization_posts", { organizationId: "2001" }) as { posts: JsonObject[]; truncated: boolean };
    expect(one.posts).toHaveLength(2);
    expect(one.truncated).toBe(true);
    expect(byPages.requests).toHaveLength(1);

    const comments = fakeFetch(() => ({ json: { elements: [{ id: "c1", actor: "urn:li:person:abc", message: { text: "Hi" } }], paging: { links: [{ rel: "next", href: "/rest/socialActions/urn%3Ali%3Ashare%3A7001/comments?start=1" }] } } }));
    const listed = await run(tools({ fetch: comments.fetch, maxPages: 2, maxResults: 50 }), "linkedin_list_comments", { postUrn: "urn:li:share:7001" }) as { comments: JsonObject[]; truncated: boolean };
    expect(comments.requests).toHaveLength(2);
    expect(listed.comments).toHaveLength(2);
    expect(listed.truncated).toBe(true);
  });

  it("refuses a next page link on another origin", async () => {
    const links = [
      "https://evil.example/rest/posts?start=2",
      "//evil.example/rest/posts?start=2",
      "https://api.linkedin.com.evil.example/rest/posts?start=2",
      "https://api.linkedin.com@evil.example/rest/posts?start=2",
      "http://api.linkedin.com/rest/posts?start=2",
      "https://api.linkedin.com:8443/rest/posts?start=2",
      "/v2/userinfo",
      "/rest",
      "/restricted/posts",
      "https://api.linkedin.com/v2/userinfo"
    ];
    for (const href of links) {
      const { fetch, requests } = fakeFetch(() => pageOf(["urn:li:share:1"], href));
      const result = await run(tools({ fetch }), "linkedin_list_organization_posts", { organizationId: "2001" }) as { posts: JsonObject[]; truncated: boolean };
      expect(requests, href).toHaveLength(1);
      expect(result.posts, href).toHaveLength(1);
      expect(result.truncated, href).toBe(true);
    }
    // A link on the pinned origin under /rest/ is followed.
    const followed =fakeFetch((request) => (request.url.searchParams.has("start") && request.url.searchParams.get("start") === "1" ? pageOf(["urn:li:share:2"]) : pageOf(["urn:li:share:1"], "https://api.linkedin.com/rest/posts?start=1")));
    await run(tools({ fetch: followed.fetch }), "linkedin_list_organization_posts", { organizationId: "2001" });
    expect(followed.requests.map((r) => r.url.origin)).toEqual([BASE, BASE]);
  });
});

describe("read tools", () => {
  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/v2/userinfo": { sub: "abc_123", name: "Ada Lovelace", given_name: "Ada", family_name: "Lovelace", email: "ada@example.com", email_verified: true, picture: "https://media.example/p.jpg", locale: { country: "US", language: "en" } },
      "/rest/posts": { paging: { start: 0, count: 1, links: [] }, elements: [POST] },
      "/rest/posts/urn%3Ali%3Ashare%3A7001": POST,
      "/rest/socialActions/urn%3Ali%3Ashare%3A7001/comments": {
        paging: { start: 0, count: 1, links: [] },
        elements: [{ $URN: "urn:li:comment:(urn:li:share:7001,555)", id: "555", actor: "urn:li:person:abc_123", object: "urn:li:share:7001", message: { text: "Congrats!", attributes: [] }, created: { time: 1700000300000, actor: "urn:li:person:abc_123" }, likesSummary: { totalLikes: 3 } }]
      }
    };
    const { fetch, requests } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "linkedin_get_me")).toEqual({ urn: "urn:li:person:abc_123", name: "Ada Lovelace", locale: "en_US" });
    const withEmail = tools({ fetch, includeEmail: true });
    expect(await run(withEmail, "linkedin_get_me")).toEqual({ urn: "urn:li:person:abc_123", name: "Ada Lovelace", locale: "en_US", email: "ada@example.com" });
    const posts = await run(map, "linkedin_list_organization_posts", { organizationId: "2001" });
    const compact = { id: "urn:li:share:7001", author: "urn:li:organization:2001", commentary: "We shipped it.", visibility: "PUBLIC", lifecycleState: "PUBLISHED", createdAt: 1700000000000, publishedAt: 1700000100000 };
    expect(posts).toEqual({ posts: [compact], truncated: false });
    expect(requests[2]!.url.searchParams.get("q")).toBe("author");
    expect(requests[2]!.url.searchParams.get("author")).toBe("urn:li:organization:2001");
    expect(requests[2]!.url.searchParams.get("start")).toBe("0");
    expect(await run(map, "linkedin_get_post", { postUrn: "urn:li:share:7001" })).toEqual(compact);
    expect(await run(map, "linkedin_list_comments", { postUrn: "urn:li:share:7001" })).toEqual({
      comments: [{ id: "555", actor: "urn:li:person:abc_123", text: "Congrats!", createdAt: 1700000300000 }],
      truncated: false
    });
    const text = JSON.stringify(await run(map, "linkedin_get_me"));
    for (const dropped of ["given_name", "picture", "ada@example.com", "email_verified"]) expect(text).not.toContain(dropped);
  });

  it("caps long commentary and comment text, and keeps the result under the byte cap with whole records only", async () => {
    const long = "x".repeat(10_000);
    const many = Array.from({ length: 100 }, (_v, i) => ({ ...POST, id: `urn:li:share:${i + 1}`, commentary: long }));
    const { fetch } = fakeFetch(() => ({ json: { elements: many, paging: {} } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "linkedin_list_organization_posts", { organizationId: "2001" }) as { posts: Array<{ commentary: string }>; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.posts.length).toBeGreaterThan(0);
    expect(result.posts.length).toBeLessThan(100);
    expect(result.posts.every((p) => p.commentary.length <= 3000)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(linkedin.LINKEDIN_MAX_RESULT_BYTES);
    const one = fakeFetch(() => ({ json: { ...POST, commentary: long } }));
    const post = await run(tools({ fetch: one.fetch }), "linkedin_get_post", { postUrn: "urn:li:share:7001" }) as { commentary: string };
    expect(post.commentary).toHaveLength(3000);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "DELETE") return { status: 204, text: "" };
      if (request.url.pathname.endsWith("/comments")) {
        return { status: 201, json: { $URN: "urn:li:comment:(urn:li:share:7001,556)", id: "556", actor: "urn:li:organization:2001", message: { text: "Thanks" }, created: { time: 1700000400000 } }, headers: { "x-restli-id": "556" } };
      }
      return { status: 201, text: "", headers: { "x-restli-id": "urn:li:share:7003" } };
    });
    const map = tools({ fetch });
    const created = await run(map, "linkedin_create_post", { author: "organization", organizationId: "2001", text: "Launch day", visibility: "CONNECTIONS" });
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url.pathname).toBe("/rest/posts");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({
      author: "urn:li:organization:2001",
      commentary: "Launch day",
      visibility: "CONNECTIONS",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false
    });
    expect(created).toMatchObject({ id: "urn:li:share:7003", author: "urn:li:organization:2001" });

    await run(map, "linkedin_create_post", { author: "organization", organizationId: "2001", text: "Default visibility" });
    expect(requests[1]!.body).toMatchObject({ visibility: "PUBLIC" });

    const commented = await run(map, "linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Thanks", as: "organization", organizationId: "2001" });
    expect(requests[2]!.method).toBe("POST");
    expect(requests[2]!.url.pathname).toBe("/rest/socialActions/urn%3Ali%3Ashare%3A7001/comments");
    expect(requests[2]!.body).toEqual({ actor: "urn:li:organization:2001", object: "urn:li:share:7001", message: { text: "Thanks" } });
    expect(commented).toMatchObject({ id: "556", actor: "urn:li:organization:2001", text: "Thanks" });

    const deleted = await run(map, "linkedin_delete_post", { postUrn: "urn:li:ugcPost:7009" });
    expect(requests[3]!.method).toBe("DELETE");
    expect(requests[3]!.url.pathname).toBe("/rest/posts/urn%3Ali%3AugcPost%3A7009");
    expect(requests[3]!.body).toBeUndefined();
    expect(deleted).toEqual({ deleted: true, postUrn: "urn:li:ugcPost:7009" });
    expect(requests).toHaveLength(4);
  });

  it("create_post as me resolves the member URN first and returns the new post URN from x-restli-id", async () => {
    const { fetch, requests } = fakeFetch((request) => (request.url.pathname === "/v2/userinfo"
      ? { json: { sub: "abc_123", name: "Ada" } }
      : { status: 201, text: "", headers: { "X-RestLi-Id": "urn:li:share:7004" } }));
    const map = tools({ fetch });
    const result = await run(map, "linkedin_create_post", { author: "me", text: "Hello (world) from me" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["GET /v2/userinfo", "POST /rest/posts"]);
    expect(requests[1]!.body).toMatchObject({ author: "urn:li:person:abc_123", visibility: "PUBLIC", lifecycleState: "PUBLISHED" });
    expect(requests[1]!.body!.commentary).toBe("Hello \\(world\\) from me");
    expect(result).toMatchObject({ id: "urn:li:share:7004", author: "urn:li:person:abc_123" });

    const comment = await run(tools({ fetch: fakeFetch((request) => (request.url.pathname === "/v2/userinfo" ? { json: { sub: "abc_123" } } : { status: 201, json: { id: "9" } })).fetch }), "linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Hi", as: "me" });
    expect(comment).toMatchObject({ id: "9" });

    const bad = fakeFetch(() => ({ json: { sub: "abc/../def" } }));
    await expect(run(tools({ fetch: bad.fetch }), "linkedin_create_post", { author: "me", text: "Hi" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(bad.requests).toHaveLength(1);
  });

  it("refuses write inputs that are out of range, without calling LinkedIn", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad: Array<[LinkedInToolName, JsonObject]> = [
      ["linkedin_create_post", { author: "me", text: "" }],
      ["linkedin_create_post", { author: "me", text: "x".repeat(3001) }],
      ["linkedin_create_post", { author: "me" }],
      ["linkedin_create_post", { author: "everyone", text: "Hi" }],
      ["linkedin_create_post", { author: "organization", text: "Hi" }],
      ["linkedin_create_post", { author: "me", organizationId: "2001", text: "Hi" }],
      ["linkedin_create_post", { author: "me", text: "Hi", visibility: "LOGGED_IN" }],
      ["linkedin_create_post", { author: "me", text: 5 }],
      ["linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "", as: "me" }],
      ["linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "x".repeat(1251), as: "me" }],
      ["linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Hi", as: "organization" }],
      ["linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Hi" }]
    ];
    for (const [name, input] of bad) {
      await expect(run(map, name, input), `${name} ${JSON.stringify(input).slice(0, 60)}`).rejects.toMatchObject({ name: "LinkedInToolError", code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    const edge = fakeFetch(() => ({ status: 201, text: "", headers: { "x-restli-id": "urn:li:share:1" } }));
    await run(tools({ fetch: edge.fetch }), "linkedin_create_post", { author: "organization", organizationId: "2001", text: "x".repeat(3000) });
    await run(tools({ fetch: edge.fetch }), "linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "x".repeat(1250), as: "organization", organizationId: "2001" });
    expect(edge.requests).toHaveLength(2);
  });

  it("refuses a null visibility instead of publishing to everyone, without calling LinkedIn", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, text: "", headers: { "x-restli-id": "urn:li:share:1" } }));
    const map = tools({ fetch });
    await expect(run(map, "linkedin_create_post", { author: "organization", organizationId: "2001", text: "Hi", visibility: null })).rejects.toMatchObject({ name: "LinkedInToolError", code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });
});

describe("package root", () => {
  it("exports createLinkedInTools, LinkedInToolError and the limits from the package root", async () => {
    const core: Record<string, unknown> = { ...(await import("../index.js")) };
    expect(core.createLinkedInTools).toBe(linkedin.createLinkedInTools);
    expect(core.LinkedInToolError).toBe(linkedin.LinkedInToolError);
    expect(core.LINKEDIN_DEFAULT_VERSION).toBe(linkedin.LINKEDIN_DEFAULT_VERSION);
    expect(core.LINKEDIN_DEFAULT_TIMEOUT_MS).toBe(linkedin.LINKEDIN_DEFAULT_TIMEOUT_MS);
    expect(core.LINKEDIN_MAX_RESULTS).toBe(linkedin.LINKEDIN_MAX_RESULTS);
    expect(core.LINKEDIN_MAX_RESULT_BYTES).toBe(linkedin.LINKEDIN_MAX_RESULT_BYTES);
  }, 60_000);
});

describe("input validation", () => {
  it("refuses an id or name that could change the request path, without calling LinkedIn", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const organizationId of ["", "../me", "2001/../x", "20 01", "2001?x=1", "2001#", "abc", "1".repeat(21), "-1", "2001%2F", "urn:li:organization:2001", 2001 as never]) {
      await expect(run(map, "linkedin_list_organization_posts", { organizationId }), String(organizationId)).rejects.toMatchObject({ name: "LinkedInToolError", code: "invalid_input" });
    }
    await expect(run(map, "linkedin_list_organization_posts", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "linkedin_create_post", { author: "organization", organizationId: "2001/../x", text: "Hi" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "linkedin_comment_on_post", { postUrn: "urn:li:share:7001", text: "Hi", as: "organization", organizationId: "20?01" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    expect((await run(tools({ fetch: fakeFetch(() => pageOf([])).fetch }), "linkedin_list_organization_posts", { organizationId: "1".repeat(20) }) as { posts: unknown[] }).posts).toEqual([]);
  });

  it("refuses a URN of another type or with a path-changing character, without calling LinkedIn", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const urns = [
      "", "urn:li:person:abc", "urn:li:organization:2001", "urn:li:comment:(urn:li:share:1,2)", "urn:li:activity:1", "urn:li:share:", "urn:li:share:abc",
      "urn:li:share:1/../2", "urn:li:share:1?x=1", "urn:li:share:1#x", "urn:li:share:1 2", "urn:li:share:1%2F2", "urn:li:share:1\n", "urn:li:Share:1",
      "URN:li:share:1", "urn:li:ugcPost:", "urn:li:ugcPost:1/2", "urn:li:ugcPost:1a", `urn:li:share:${"1".repeat(21)}`, "urn:li:share:1:2", " urn:li:share:1",
      "https://api.linkedin.com/rest/posts/1", "urn:li:share:١", 7001 as never
    ];
    for (const postUrn of urns) {
      for (const name of ["linkedin_get_post", "linkedin_list_comments", "linkedin_delete_post"] as const) {
        await expect(run(map, name, { postUrn }), `${name} ${String(postUrn)}`).rejects.toMatchObject({ name: "LinkedInToolError", code: "invalid_input" });
      }
      await expect(run(map, "linkedin_comment_on_post", { postUrn, text: "Hi", as: "organization", organizationId: "2001" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    const ok = fakeFetch(() => ({ json: { elements: [], paging: {} } }));
    for (const postUrn of ["urn:li:share:1", "urn:li:ugcPost:99", `urn:li:share:${"9".repeat(20)}`]) {
      await run(tools({ fetch: ok.fetch }), "linkedin_list_comments", { postUrn });
    }
    expect(ok.requests.map((r) => r.url.pathname)).toEqual([
      "/rest/socialActions/urn%3Ali%3Ashare%3A1/comments",
      "/rest/socialActions/urn%3Ali%3AugcPost%3A99/comments",
      `/rest/socialActions/urn%3Ali%3Ashare%3A${"9".repeat(20)}/comments`
    ]);
  });

  it("accepts a member URN of 1 to 64 letters, digits, dashes and underscores only, from the member lookup", async () => {
    const created = (sub: string) => fakeFetch((request) => (request.url.pathname === "/v2/userinfo"
      ? { json: { sub } }
      : { status: 201, text: "", headers: { "x-restli-id": "urn:li:share:1" } }));
    for (const sub of ["a", "A-b_9", "x".repeat(64)]) {
      const { fetch, requests } = created(sub);
      await run(tools({ fetch }), "linkedin_create_post", { author: "me", text: "Hi" });
      expect(requests[1]!.body!.author).toBe(`urn:li:person:${sub}`);
    }
    for (const sub of ["", "x".repeat(65), "a b", "a/b", "a:b", "a?b", "é"]) {
      const { fetch, requests } = created(sub);
      await expect(run(tools({ fetch }), "linkedin_create_post", { author: "me", text: "Hi" }), sub).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests).toHaveLength(1);
    }
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 403,
      json: { status: 403, serviceErrorCode: 100, code: "ACCESS_DENIED", message: `Not enough permissions. token=${TOKEN} query=secret-query` }
    }));
    const error = await run(tools({ fetch }), "linkedin_get_me").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(linkedin.LinkedInToolError);
    expect(error).toMatchObject({ code: "forbidden", status: 403, vendorCode: "ACCESS_DENIED", message: "LinkedIn linkedin_get_me failed: HTTP 403 (ACCESS_DENIED)." });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const secret of [TOKEN, "Not enough permissions", "secret-query"]) expect(text).not.toContain(secret);

    const byService = fakeFetch(() => ({ status: 400, json: { status: 400, serviceErrorCode: 65600, message: `bad ${TOKEN}` } }));
    const second = await run(tools({ fetch: byService.fetch }), "linkedin_get_post", { postUrn: "urn:li:share:1" }).catch((e: unknown) => e) as LinkedInModule.LinkedInToolError;
    expect(second).toMatchObject({ code: "http_error", status: 400, vendorCode: "65600" });
    expect(second.message).not.toContain(TOKEN);

    const noisy = fakeFetch(() => ({ status: 400, json: { code: `bad ${TOKEN} code` } }));
    const third = await run(tools({ fetch: noisy.fetch }), "linkedin_get_me").catch((e: unknown) => e) as LinkedInModule.LinkedInToolError;
    expect(third.vendorCode).toBeUndefined();
    expect(third.message).toBe("LinkedIn linkedin_get_me failed: HTTP 400.");
  });

  it("maps statuses to codes, treats a redirect as an error, and reports bad bodies and network failures without their text", async () => {
    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"], [400, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch } = fakeFetch(() => ({ status, json: {} }));
      await expect(run(tools({ fetch }), "linkedin_get_me"), String(status)).rejects.toMatchObject({ code, status });
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "linkedin_get_me")).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: list } = fakeFetch(() => ({ json: { elements: "nope" } }));
    await expect(run(tools({ fetch: list }), "linkedin_list_organization_posts", { organizationId: "2001" })).rejects.toMatchObject({ code: "invalid_response" });
    const dropped: LinkedInFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const error = await run(tools({ fetch: dropped }), "linkedin_get_me").catch((e: unknown) => e) as LinkedInModule.LinkedInToolError;
    expect(error).toMatchObject({ code: "http_error" });
    expect(`${error.message} ${error.stack ?? ""}`).not.toContain(TOKEN);
    expect(error.message).not.toContain("ECONNREFUSED");
  });

  it("times out a request, a credential getter or a body that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const { fetch, requests } = fakeFetch();
      const slowKey = new Map(linkedin.createLinkedInTools({ getAccessToken: () => new Promise<string>(() => {}), fetch, timeoutMs: 50 }).map((tool) => [tool.name, tool]));
      const keyPending = run(slowKey, "linkedin_get_me").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await keyPending).toMatchObject({ code: "timeout" });
      expect(requests).toHaveLength(0);

      const deaf: LinkedInFetch = () => new Promise(() => {});
      const fetchPending = run(tools({ fetch: deaf, timeoutMs: 50 }), "linkedin_get_me").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await fetchPending).toMatchObject({ code: "timeout" });

      const slowBody: LinkedInFetch = async () => ({ status: 200, ok: true, text: () => new Promise<string>(() => {}) });
      const bodyPending = run(tools({ fetch: slowBody, timeoutMs: 50 }), "linkedin_get_me").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await bodyPending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("abort", () => {
  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const aborted = { signal: AbortSignal.abort() } as unknown as ToolExecutionContext;
    const map = tools({ fetch });
    await expect(run(map, "linkedin_get_me", {}, aborted)).rejects.toMatchObject({ code: "aborted" });
    await expect(run(map, "linkedin_create_post", { author: "me", text: "Hi" }, aborted)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: LinkedInFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "linkedin_get_me", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });

  it("stops a post between resolving the member and publishing when the run aborts", async () => {
    const controller = new AbortController();
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/v2/userinfo") controller.abort();
      return { json: { sub: "abc" } };
    });
    const error = await run(tools({ fetch }), "linkedin_create_post", { author: "me", text: "Hi" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/v2/userinfo"]);
  });
});

describe("in a run", () => {
  function postModel() {
    return scriptedModel({ id: "linkedin-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "linkedin_create_post", arguments: { author: "me", text: "We launched." } }] },
      "Published."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and LinkedIn is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sub: "abc" } }));
    const model = postModel();
    const output = await runAgent({ name: "Social", model: model.id, tools: linkedin.createLinkedInTools({ accessToken: TOKEN, fetch }) }, "Post about the launch.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "linkedin_create_post", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the post's critical risk, and calls LinkedIn only once approved", async () => {
    const { fetch, requests } = fakeFetch((request) => (request.url.pathname === "/v2/userinfo"
      ? { json: { sub: "abc" } }
      : { status: 201, text: "", headers: { "x-restli-id": "urn:li:share:7005" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = postModel();
    const denied = await runAgent({ name: "Social", model: model.id, tools: linkedin.createLinkedInTools({ accessToken: TOKEN, fetch }) }, "Post about the launch.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "linkedin_create_post", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = postModel();
    const approved = await runAgent({ name: "Social", model: model.id, tools: linkedin.createLinkedInTools({ accessToken: TOKEN, fetch }) }, "Post about the launch.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "urn:li:share:7005" } });
    expect(requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("refuses an approved delete when allowDelete is false, because the tool is absent", async () => {
    const { fetch, requests } = fakeFetch();
    const model = scriptedModel({ id: "linkedin-delete-model", turns: [
      { toolCalls: [{ id: "call-1", name: "linkedin_delete_post", arguments: { postUrn: "urn:li:share:1" } }] },
      "Done."
    ] });
    const output = await runAgent({ name: "Social", model: model.id, tools: linkedin.createLinkedInTools({ accessToken: TOKEN, fetch, allowDelete: false }) }, "Delete it.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(output.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sub: "abc", name: "Ada" } }));
    const model = scriptedModel({ id: "linkedin-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "linkedin_get_me", arguments: {} }] },
      "Hello Ada."
    ] });
    const output = await runAgent({ name: "Social", model: model.id, tools: linkedin.createLinkedInTools({ accessToken: TOKEN, fetch, readOnly: true }) }, "Who am I?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { urn: "urn:li:person:abc", name: "Ada" } });
    expect(requests).toHaveLength(1);
  });
});
