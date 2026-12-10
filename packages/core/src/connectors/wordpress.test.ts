import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as WordPressModule from "./wordpress.js";
import type { WordPressFetch, WordPressToolName, WordPressToolsOptions } from "./wordpress.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let wordpress: typeof WordPressModule;
beforeEach(async () => {
  wordpress ??= await import("./wordpress.js");
});

const SITE = "https://blog.example.com";
const BASE = "https://blog.example.com/wp-json/wp/v2";
const USERNAME = "editor";
const APP_PASSWORD = "fixture-wordpress-app-password";
const BASIC = "Basic ZWRpdG9yOmZpeHR1cmUtd29yZHByZXNzLWFwcC1wYXNzd29yZA==";
const TOKEN = "fixture-wordpress-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly init: Record<string, unknown>;
}

interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: [] })) {
  const requests: Recorded[] = [];
  const fetch: WordPressFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      init: { ...init }
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? []);
    const headers = new Map(Object.entries(answer.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<WordPressToolsOptions> & { fetch: WordPressFetch }): Map<string, ToolDefinition> {
  return new Map(wordpress.createWordPressTools({ siteUrl: SITE, username: USERNAME, applicationPassword: APP_PASSWORD, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: WordPressToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: WordPressToolName[] = ["wordpress_search_posts", "wordpress_get_post", "wordpress_list_pages", "wordpress_list_categories"];
const WRITE_TOOLS: WordPressToolName[] = ["wordpress_create_post", "wordpress_update_post", "wordpress_publish_post"];
const DELETE_TOOLS: WordPressToolName[] = ["wordpress_trash_post"];

const POST = {
  id: 1001, date: "2026-11-19T09:00:00", date_gmt: "2026-11-19T09:00:00", status: "publish", slug: "hello-world", type: "post", author: 3,
  link: "https://blog.example.com/hello-world/", guid: { rendered: "https://blog.example.com/?p=1001" },
  title: { rendered: "Hello &amp; <em>welcome</em>" },
  excerpt: { rendered: "<p>A short note.</p>\n", protected: false },
  content: { rendered: "<p>First <strong>paragraph</strong> &#8217;s text.</p>\n<p>Second&nbsp;one &lt;3</p>", protected: false },
  categories: [5, 6], tags: [7], meta: { secret_meta: "x" }, _links: { self: [{ href: "https://blog.example.com/wp-json/wp/v2/posts/1001" }] }
};

describe("createWordPressTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => wordpress.createWordPressTools({ siteUrl: SITE, fetch, ...extra } as WordPressToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ username: USERNAME })).toThrow(TypeError);
    expect(() => create({ applicationPassword: APP_PASSWORD })).toThrow(TypeError);
    expect(() => create({ username: USERNAME, applicationPassword: APP_PASSWORD, token: TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ username: USERNAME, applicationPassword: APP_PASSWORD, getCredentials: () => ({ username: USERNAME, applicationPassword: APP_PASSWORD }) })).toThrow(TypeError);
    expect(() => create({ token: "" })).toThrow(TypeError);
    expect(() => create({ token: "has space" })).toThrow(TypeError);
    expect(() => create({ token: 7 })).toThrow(TypeError);
    expect(() => create({ getToken: "no" })).toThrow(TypeError);
    expect(() => create({ getCredentials: "no" })).toThrow(TypeError);
    expect(() => create({ username: "", applicationPassword: APP_PASSWORD })).toThrow(TypeError);
    expect(() => create({ username: "a:b", applicationPassword: APP_PASSWORD })).toThrow(TypeError);
    expect(() => create({ username: USERNAME, applicationPassword: "" })).toThrow(TypeError);
    expect(() => create({ username: USERNAME, applicationPassword: 5 })).toThrow(TypeError);
    expect(() => wordpress.createWordPressTools(null as unknown as WordPressToolsOptions)).toThrow(TypeError);
    expect(() => create({ username: USERNAME, applicationPassword: APP_PASSWORD })).not.toThrow();
    expect(() => create({ token: TOKEN })).not.toThrow();
    expect(() => create({ getToken: () => TOKEN })).not.toThrow();
    expect(() => create({ getCredentials: () => ({ username: USERNAME, applicationPassword: APP_PASSWORD }) })).not.toThrow();
    for (const bad of [{ token: "bad token value" }, { token: TOKEN, getToken: () => TOKEN }, { username: USERNAME, applicationPassword: `${APP_PASSWORD}\n` }]) {
      try {
        create(bad);
      } catch (error) {
        for (const leak of ["bad token value", TOKEN, APP_PASSWORD]) expect(String(error)).not.toContain(leak);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => wordpress.createWordPressTools({ siteUrl: SITE, token: TOKEN, fetch, ...extra } as WordPressToolsOptions);
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) expect(() => create({ [key]: bad })).toThrow(TypeError);
      expect(() => create({ [key]: false })).not.toThrow();
      expect(() => create({ [key]: true })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) expect(() => create({ timeoutMs: bad })).toThrow(TypeError);
    expect(() => create({ timeoutMs: 1 })).not.toThrow();
    expect(() => create({ timeoutMs: 2_147_483_647 })).not.toThrow();
    for (const bad of [0, 1.5, wordpress.WORDPRESS_MAX_RESULTS + 1, "5", null]) expect(() => create({ maxResults: bad })).toThrow(TypeError);
    for (const bad of [0, 1.5, "5", null]) expect(() => create({ maxPages: bad })).toThrow(TypeError);
    expect(() => create({ maxResults: wordpress.WORDPRESS_MAX_RESULTS })).not.toThrow();
    expect(wordpress.WORDPRESS_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("refuses a siteUrl that is not https or carries credentials or a query", () => {
    const { fetch } = fakeFetch();
    const create = (siteUrl: unknown) => wordpress.createWordPressTools({ siteUrl, token: TOKEN, fetch } as unknown as WordPressToolsOptions);
    for (const bad of [
      undefined, null, 5, "", "blog.example.com", "http://blog.example.com", "ftp://blog.example.com", "https://", "https://user@blog.example.com",
      "https://user:pw@blog.example.com", "https://blog.example.com?x=1", "https://blog.example.com/?x=1", "https://blog.example.com#top",
      "https://blog.example.com/blog#top", "https://blog.example.com/a b", "https://blog.example.com/%2e%2e", "https://blog.example.com/../x",
      "https://blog.example.com//x", "https://blog.example.com/blog\\x", `https://blog.example.com/${"a".repeat(2_100)}`, "https://exa mple.com"
    ]) {
      expect(() => create(bad), String(bad)).toThrow(TypeError);
    }
    for (const good of ["https://blog.example.com", "https://blog.example.com/", "https://blog.example.com/blog", "https://blog.example.com/blog/", "https://blog.example.com:8443/site"]) {
      expect(() => create(good), good).not.toThrow();
    }
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).not.toBe(true);
    }
    expect(map.get("wordpress_trash_post")!.annotations?.risk).toBe("critical");
    for (const tool of map.values()) {
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "basic" });
      expect(tool.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const tool of tools({ fetch, token: TOKEN, username: undefined, applicationPassword: undefined }).values()) {
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer" });
    }
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await run(map, "wordpress_search_posts", { search: "welcome", status: "draft", categories: [5, 6] });
    await run(map, "wordpress_list_pages");
    await run(map, "wordpress_list_categories");
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://blog.example.com");
      expect(request.url.href.startsWith(`${BASE}/`)).toBe(true);
      expect(request.headers.Authorization).toBe(BASIC);
      expect(request.url.href).not.toContain(APP_PASSWORD);
      expect(request.url.href).not.toContain(USERNAME);
      expect(JSON.stringify(request.body ?? null)).not.toContain(APP_PASSWORD);
      expect(request.init.redirect).toBe("manual");
    }
    expect(requests[0]!.url.pathname).toBe("/wp-json/wp/v2/posts");
    expect(requests[0]!.url.searchParams.get("search")).toBe("welcome");
    expect(requests[0]!.url.searchParams.get("status")).toBe("draft");
    expect(requests[0]!.url.searchParams.get("categories")).toBe("5,6");
    expect(requests[1]!.url.pathname).toBe("/wp-json/wp/v2/pages");
    expect(requests[2]!.url.pathname).toBe("/wp-json/wp/v2/categories");

    const bearer = fakeFetch();
    await run(tools({ fetch: bearer.fetch, token: TOKEN, username: undefined, applicationPassword: undefined }), "wordpress_list_pages");
    expect(bearer.requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(bearer.requests[0]!.url.href).not.toContain(TOKEN);

    const prefixed = fakeFetch();
    await run(tools({ fetch: prefixed.fetch, siteUrl: "https://example.com/blog/" }), "wordpress_list_pages");
    expect(prefixed.requests[0]!.url.href.startsWith("https://example.com/blog/wp-json/wp/v2/pages?")).toBe(true);

    const spaced = fakeFetch();
    await run(tools({ fetch: spaced.fetch, applicationPassword: "app pass word" }), "wordpress_list_pages");
    expect(spaced.requests[0]!.headers.Authorization).toBe("Basic ZWRpdG9yOmFwcCBwYXNzIHdvcmQ=");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pageOf = (start: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: start + i, slug: `post-${start + i}`, status: "publish" }));
    const totalPages = (n: number) => ({ "X-WP-TotalPages": String(n), "X-WP-Total": String(n * 3) });
    let pages = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      return { json: pageOf(page * 3 - 2, 3), headers: totalPages(3) };
    });
    let result = await run(tools({ fetch: pages.fetch }), "wordpress_search_posts") as { results: JsonObject[]; truncated: boolean };
    expect(pages.requests.map((r) => r.url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
    expect(pages.requests.every((r) => r.url.searchParams.get("per_page") === "25")).toBe(true);
    expect(result.results.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(result.truncated).toBe(false);

    pages = fakeFetch((request) => ({ json: pageOf(Number(request.url.searchParams.get("page")) * 3 - 2, 3), headers: totalPages(9) }));
    result = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "wordpress_search_posts") as typeof result;
    expect(pages.requests).toHaveLength(2);
    expect(result.results).toHaveLength(6);
    expect(result.truncated).toBe(true);

    pages = fakeFetch(() => ({ json: pageOf(1, 3), headers: totalPages(9) }));
    result = await run(tools({ fetch: pages.fetch, maxResults: 2 }), "wordpress_search_posts") as typeof result;
    expect(result.results).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(pages.requests).toHaveLength(1);
    expect(pages.requests[0]!.url.searchParams.get("per_page")).toBe("2");

    // The Link header names the next page too, and is followed the same way.
    pages = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      return page === 1
        ? { json: pageOf(1, 3), headers: { Link: `<${BASE}/posts?page=2&per_page=25>; rel="next"` } }
        : { json: pageOf(4, 3) };
    });
    result = await run(tools({ fetch: pages.fetch }), "wordpress_search_posts") as typeof result;
    expect(pages.requests).toHaveLength(2);
    expect(result.results).toHaveLength(6);
    expect(result.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    for (const link of [
      '<https://evil.example/wp-json/wp/v2/posts?page=2>; rel="next"',
      '<//evil.example/wp-json/wp/v2/posts?page=2>; rel="next"',
      '<https://blog.example.com.evil.example/wp-json/wp/v2/posts?page=2>; rel="next"',
      '<https://blog.example.com/other/path?page=2>; rel="next"',
      '<http://blog.example.com/wp-json/wp/v2/posts?page=2>; rel="next"'
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: [{ id: 1 }], headers: { Link: link, "X-WP-TotalPages": "3" } }));
      await expect(run(tools({ fetch }), "wordpress_search_posts"), link).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests).toHaveLength(1);
    }
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/pages")) return { json: [{ id: 2001, slug: "about", status: "publish", link: "https://blog.example.com/about/", title: { rendered: "About" }, parent: 0, menu_order: 1, template: "x" }] };
      if (request.url.pathname.endsWith("/categories")) return { json: [{ id: 5, name: "News &amp; Notes", slug: "news", count: 12, parent: 0, description: "d", taxonomy: "category", meta: [] }] };
      if (request.url.pathname.endsWith("/posts/1001")) return { json: POST };
      return { json: [POST] };
    });
    const map = tools({ fetch });
    const search = await run(map, "wordpress_search_posts", { search: "hello" }) as { results: JsonObject[]; truncated: boolean };
    expect(search.truncated).toBe(false);
    expect(search.results[0]).toEqual({
      id: 1001, date: "2026-11-19T09:00:00", status: "publish", slug: "hello-world", title: "Hello & welcome", excerpt: "A short note.", link: "https://blog.example.com/hello-world/"
    });
    const post = await run(map, "wordpress_get_post", { postId: "1001" }) as JsonObject;
    expect(post).toEqual({
      id: 1001, date: "2026-11-19T09:00:00", status: "publish", slug: "hello-world", title: "Hello & welcome", excerpt: "A short note.", link: "https://blog.example.com/hello-world/",
      content: "First paragraph ’s text. Second one <3", categories: [5, 6], tags: [7]
    });
    const pages = await run(map, "wordpress_list_pages") as { results: JsonObject[] };
    expect(pages.results[0]).toEqual({ id: 2001, slug: "about", status: "publish", title: "About", link: "https://blog.example.com/about/" });
    const categories = await run(map, "wordpress_list_categories") as { results: JsonObject[] };
    expect(categories.results[0]).toEqual({ id: 5, name: "News & Notes", slug: "news", count: 12, parent: 0 });
    const text = JSON.stringify([search, post, pages, categories]);
    for (const noise of ["secret_meta", "_links", "guid", "date_gmt", "author", "<p>", "<strong>"]) expect(text).not.toContain(noise);

    const long = fakeFetch(() => ({ json: { ...POST, content: { rendered: `<p>${"c".repeat(80_000)}</p>` } } }));
    const capped = await run(tools({ fetch: long.fetch }), "wordpress_get_post", { postId: 1001 as unknown as string }).catch((e: unknown) => e);
    expect(capped).toMatchObject({ code: "invalid_input" });
    const cappedOk = await run(tools({ fetch: long.fetch }), "wordpress_get_post", { postId: "1001" }) as { content: string };
    expect(cappedOk.content.length).toBeLessThanOrEqual(10_000);
    const markup = fakeFetch(() => ({ json: { ...POST, content: { rendered: `${"<".repeat(5_000)}a${"<div".repeat(5_000)}` } } }));
    const unclosed = await run(tools({ fetch: markup.fetch }), "wordpress_get_post", { postId: "1001" }) as { content: string };
    expect(unclosed.content).not.toContain("<");

    const many = fakeFetch(() => ({ json: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, slug: "s", title: { rendered: "t".repeat(400) }, excerpt: { rendered: "e".repeat(4_000) } })) }));
    const big = await run(tools({ fetch: many.fetch, maxResults: 100 }), "wordpress_search_posts") as { results: JsonObject[]; truncated: boolean };
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(wordpress.WORDPRESS_MAX_RESULT_BYTES);
    expect(big.truncated).toBe(true);
  });

  it("looks for an entity semicolon in a bounded window so a long run of ampersands stays linear", async () => {
    const { fetch } = fakeFetch(() => ({ json: { ...POST, content: { rendered: "&".repeat(50_000) } } }));
    const map = tools({ fetch });
    // Counts the characters every search for ';' could read. A bounded look-ahead reads at most a few per '&';
    // an open-ended search reads to the end of the text for each one.
    const original = String.prototype.indexOf;
    let scanned = 0;
    String.prototype.indexOf = function (this: string, search: string, position?: number): number {
      if (search === ";") scanned += Math.max(0, this.length - (position ?? 0));
      return original.call(this, search, position);
    };
    let content = "";
    try {
      content = (await run(map, "wordpress_get_post", { postId: "1001" }) as { content: string }).content;
    } finally {
      String.prototype.indexOf = original;
    }
    expect(content).toBe("&".repeat(10_000));
    expect(scanned).toBeLessThan(1_000_000);
  });

  it("is exported from the package root with its error class and limits", async () => {
    // A plain copy: the namespace from a vitest dynamic import can expose its exports as getters.
    const root: Record<string, unknown> = { ...(await import("../index.js")) };
    const value = (key: string): unknown => Object.getOwnPropertyDescriptor(root, key)?.value;
    expect(value("createWordPressTools")).toBe(wordpress.createWordPressTools);
    expect(value("WordPressToolError")).toBe(wordpress.WordPressToolError);
    expect(value("WORDPRESS_MAX_RESULTS")).toBe(wordpress.WORDPRESS_MAX_RESULTS);
  }, 60_000); // a cold import of the whole package root can pass 5 s on a loaded runner

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "GET" ? { json: [] } : { json: { ...POST, id: 1002 } });
    const map = tools({ fetch });
    const created = await run(map, "wordpress_create_post", { title: "New post", content: "<p>Body</p>", status: "pending" }) as JsonObject;
    expect(created.id).toBe(1002);
    await run(map, "wordpress_update_post", { postId: "1001", fields: { title: "Better", content: "More", excerpt: "Short", status: "draft", categories: [5], tags: [] } });
    const published = await run(map, "wordpress_publish_post", { postId: "1001" }) as JsonObject;
    expect(published.id).toBe(1002);
    const trashed = await run(map, "wordpress_trash_post", { postId: "1001" }) as JsonObject;
    expect(trashed).toMatchObject({ postId: "1001", trashed: true });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /wp-json/wp/v2/posts", "POST /wp-json/wp/v2/posts/1001", "POST /wp-json/wp/v2/posts/1001", "DELETE /wp-json/wp/v2/posts/1001"
    ]);
    expect(requests[0]!.body).toEqual({ title: "New post", content: "<p>Body</p>", status: "pending" });
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.body).toEqual({ title: "Better", content: "More", excerpt: "Short", status: "draft", categories: [5], tags: [] });
    expect(requests[2]!.body).toEqual({ status: "publish" });
    expect(requests[3]!.body).toBeUndefined();
    expect(requests[3]!.url.search).toBe("");
    expect(requests[3]!.url.searchParams.has("force")).toBe(false);
  });

  it("create_post defaults to a draft", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ...POST, status: "draft" } }));
    await run(tools({ fetch }), "wordpress_create_post", { title: "Idea", content: "Later" });
    expect(requests[0]!.body).toEqual({ title: "Idea", content: "Later", status: "draft" });
    for (const bad of ["publish", "trash", "future", "Draft", ""]) {
      await expect(run(tools({ fetch }), "wordpress_create_post", { title: "Idea", content: "Later", status: bad })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(tools({ fetch }), "wordpress_update_post", { postId: "1001", fields: { status: "publish" } })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling WordPress", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../users", "1001/revisions", "1001?force=true", "1001#a", "a b", "", "%2e%2e", "1001\n", "1".repeat(21), "..", "١٢", "1001%2F", "-1", "1.5", "abc", "0x10"];
    for (const id of bad) {
      for (const name of ["wordpress_get_post", "wordpress_publish_post", "wordpress_trash_post"] as const) {
        await expect(run(map, name, { postId: id }), `${name} ${id}`).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(run(map, "wordpress_update_post", { postId: id, fields: { title: "x" } })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "wordpress_get_post", { postId: 1001 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_search_posts", { search: "x".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_search_posts", { status: "everything" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_search_posts", { categories: ["5/6"] as unknown as number[] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_search_posts", { categories: [-1] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_search_posts", { categories: Array.from({ length: 21 }, (_, i) => i + 1) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_create_post", { title: "", content: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_create_post", { title: "x".repeat(501), content: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_create_post", { title: "x", content: "x".repeat(100_001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_create_post", { title: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", { postId: "1001", fields: {} })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", { postId: "1001", fields: { author: 2 } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", { postId: "1001", fields: { categories: ["a"] } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", { postId: "1001", fields: { excerpt: "x".repeat(2_001) } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", { postId: "1001", fields: [] as unknown as JsonObject })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const reply = (status: number) => ({ status, json: { code: "rest_forbidden", message: `Secret detail ${APP_PASSWORD} about search`, data: { status, params: { search: "private" } } } });
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => reply(status));
      const error = await run(tools({ fetch }), "wordpress_search_posts", { search: "secret query text" }).catch((e: unknown) => e) as InstanceType<typeof wordpress.WordPressToolError>;
      expect(error).toBeInstanceOf(wordpress.WordPressToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.wordpressCode).toBe("rest_forbidden");
      expect(error.message).toContain(String(status));
      for (const leak of [APP_PASSWORD, USERNAME, "Secret detail", "secret query", "private"]) expect(error.message).not.toContain(leak);
    }
    const noisy = fakeFetch(() => ({ status: 400, json: { code: "Not A Code! with spaces and a very long tail that goes on and on and on and on and on", message: "m" } }));
    const odd = await run(tools({ fetch: noisy.fetch }), "wordpress_list_pages").catch((e: unknown) => e) as InstanceType<typeof wordpress.WordPressToolError>;
    expect(odd.wordpressCode).toBeUndefined();
    const garbled = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbled.fetch }), "wordpress_list_pages")).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ json: { not: "a list" } }));
    await expect(run(tools({ fetch: wrongShape.fetch }), "wordpress_list_pages")).rejects.toMatchObject({ code: "invalid_response" });
    const listForPost = fakeFetch(() => ({ json: [1, 2] }));
    await expect(run(tools({ fetch: listForPost.fetch }), "wordpress_get_post", { postId: "1001" })).rejects.toMatchObject({ code: "invalid_response" });
    const rejecting = tools({ fetch: (async () => { throw new Error(`boom ${APP_PASSWORD}`); }) as WordPressFetch });
    const failure = await run(rejecting, "wordpress_list_pages").catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(APP_PASSWORD);
    expect(failure.message).not.toContain("boom");
    const slow = tools({ fetch: (() => new Promise(() => {})) as WordPressFetch, timeoutMs: 20 });
    await expect(run(slow, "wordpress_list_pages")).rejects.toMatchObject({ code: "timeout" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const make = (options: object) => new Map(wordpress.createWordPressTools({ siteUrl: SITE, fetch, ...options } as WordPressToolsOptions).map((tool) => [tool.name, tool]));
    const bearer = make({ getToken: () => `fixture-token-${++n}` });
    await run(bearer, "wordpress_list_pages");
    await run(bearer, "wordpress_list_pages");
    expect(n).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    let m = 0;
    const basic = make({ getCredentials: () => ({ username: USERNAME, applicationPassword: m++ === 0 ? APP_PASSWORD : "app pass word" }) });
    await run(basic, "wordpress_list_pages");
    await run(basic, "wordpress_list_pages");
    expect(m).toBe(2);
    expect(requests.slice(2).map((r) => r.headers.Authorization)).toEqual([BASIC, "Basic ZWRpdG9yOmFwcCBwYXNzIHdvcmQ="]);

    for (const failing of [
      make({ getToken: async () => { throw new Error(`vault says ${TOKEN}`); } }),
      make({ getCredentials: async () => { throw new Error(`vault says ${APP_PASSWORD}`); } })
    ]) {
      const error = await run(failing, "wordpress_list_pages").catch((e: unknown) => e) as Error & { code: string };
      expect(error.code).toBe("credential_unavailable");
      expect(error.message).not.toContain("vault");
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain(APP_PASSWORD);
    }
    for (const unusable of [
      make({ getToken: () => "has a space" }),
      make({ getCredentials: () => ({ username: "", applicationPassword: APP_PASSWORD }) }),
      make({ getCredentials: () => ({ username: "a:b", applicationPassword: APP_PASSWORD }) }),
      make({ getCredentials: () => null })
    ]) {
      await expect(run(unusable, "wordpress_list_pages")).rejects.toMatchObject({ code: "credential_unavailable" });
    }
    expect(requests).toHaveLength(4);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => wordpress.createWordPressTools(Object.create({ siteUrl: SITE, token: TOKEN, fetch }) as WordPressToolsOptions)).toThrow(TypeError);
    const inheritedFlags = wordpress.createWordPressTools(Object.assign(Object.create({ readOnly: true, allowDelete: false, timeoutMs: -5, maxResults: 0 }), { siteUrl: SITE, token: TOKEN, fetch }) as WordPressToolsOptions);
    expect(inheritedFlags.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect(() => wordpress.createWordPressTools(Object.assign(Object.create({ siteUrl: SITE }), { token: TOKEN, fetch }) as WordPressToolsOptions)).toThrow(TypeError);
    const map = tools({ fetch });
    await expect(run(map, "wordpress_get_post", Object.create({ postId: "1001" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_create_post", Object.create({ title: "inherited", content: "x" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", Object.assign(Object.create({ fields: { title: "x" } }), { postId: "1001" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "wordpress_update_post", Object.assign(Object.create({ title: "x" }), { postId: "1001", fields: Object.create({ title: "inherited" }) }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "wordpress_search_posts", Object.create({ search: "inherited", status: "draft" }) as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.has("search")).toBe(false);
    expect(requests[0]!.url.searchParams.has("status")).toBe(false);
    const getter = fakeFetch();
    const inheritedGetter = new Map(wordpress.createWordPressTools(Object.assign(Object.create({ getToken: () => TOKEN }), { siteUrl: SITE, username: USERNAME, applicationPassword: APP_PASSWORD, fetch: getter.fetch }) as WordPressToolsOptions).map((tool) => [tool.name, tool]));
    await run(inheritedGetter, "wordpress_list_pages");
    expect(getter.requests[0]!.headers.Authorization).toBe(BASIC);
    // An accessor is never invoked.
    let invoked = false;
    const accessor = {} as JsonObject;
    Object.defineProperty(accessor, "postId", { enumerable: true, get() { invoked = true; return "1001"; } });
    await expect(run(map, "wordpress_get_post", accessor)).rejects.toMatchObject({ code: "invalid_input" });
    expect(invoked).toBe(false);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "wordpress_list_pages", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: WordPressFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "wordpress_list_pages", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("in a run", () => {
  function publishModel() {
    return scriptedModel({ id: "wordpress-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "wordpress_publish_post", arguments: { postId: "1001" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and WordPress is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: POST }));
    const model = publishModel();
    const output = await runAgent({ name: "Editor", model: model.id, tools: wordpress.createWordPressTools({ siteUrl: SITE, token: TOKEN, fetch }) }, "Publish post 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "wordpress_publish_post", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool and calls WordPress only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: POST }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = publishModel();
    const denied = await runAgent({ name: "Editor", model: model.id, tools: wordpress.createWordPressTools({ siteUrl: SITE, token: TOKEN, fetch }) }, "Publish post 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "wordpress_publish_post", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = publishModel();
    const approved = await runAgent({ name: "Editor", model: model.id, tools: wordpress.createWordPressTools({ siteUrl: SITE, token: TOKEN, fetch }) }, "Publish post 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /wp-json/wp/v2/posts/1001"]);
    expect(requests[0]!.body).toEqual({ status: "publish" });
  });
});
