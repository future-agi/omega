import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as FigmaModule from "./figma.js";
import type { FigmaFetch, FigmaToolName, FigmaToolsOptions } from "./figma.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let figma: typeof FigmaModule;
beforeEach(async () => {
  figma ??= await import("./figma.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-figma-token";
const ORIGIN = "https://api.figma.com";
const KEY = "FixtureFileKey0001";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: FigmaFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method, url: new URL(url), headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body), signal: init.signal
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

function tools(options: Partial<FigmaToolsOptions> & { fetch: FigmaFetch }): Map<string, ToolDefinition> {
  return new Map(figma.createFigmaTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: FigmaToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof FigmaModule.FigmaToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: FigmaToolName[] = [
  "figma_get_file", "figma_get_nodes", "figma_render_images", "figma_list_comments", "figma_list_versions", "figma_list_team_projects", "figma_list_project_files"
];
const WRITE_TOOLS: FigmaToolName[] = ["figma_post_comment"];
const DELETE_TOOLS: FigmaToolName[] = ["figma_delete_comment"];

function frame(id: string, children: unknown[] = []) {
  return { id, name: `Frame ${id}`, type: "FRAME", children, fills: [{ type: "SOLID" }], absoluteBoundingBox: { x: 0, y: 0 }, exportSettings: [] };
}

const FILE = {
  name: "Fixture design", lastModified: "2024-05-01T10:00:00Z", version: "123", thumbnailUrl: "https://example.com/thumb.png", role: "owner",
  document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [{ id: "0:1", name: "Page 1", type: "CANVAS", children: [frame("1:2", [frame("1:3")])] }] },
  components: { "1:9": { key: "secret-component-key" } }
};

const COMMENT = {
  id: "1001", message: "Looks good", file_key: KEY, parent_id: "", user: { handle: "ada", img_url: "https://example.com/a.png", id: "42", email: "ada@example.com" },
  created_at: "2024-05-01T10:00:00Z", resolved_at: null, order_id: "1", client_meta: { node_id: "1:2", node_offset: { x: 0, y: 0 } }, reactions: []
};

describe("createFigmaTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<FigmaToolsOptions> = {}) => figma.createFigmaTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => figma.createFigmaTools({ token: TOKEN, fetch, ...extra } as FigmaToolsOptions);
    for (const value of ["true", "false", 0, 1, null]) {
      for (const [name, extra] of [["readOnly", { readOnly: value }], ["allowDelete", { allowDelete: value }], ["allowDelete", { readOnly: true, allowDelete: value }]] as const) {
        const error = await failure(() => create(extra));
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe(`createFigmaTools: ${name} must be true or false.`);
      }
    }
    expect(create({ readOnly: false, allowDelete: false }).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
  });

  it("refuses null for an option that has a default instead of using the default", () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => figma.createFigmaTools({ token: TOKEN, fetch, ...extra } as FigmaToolsOptions);
    for (const extra of [{ tokenType: null }, { timeoutMs: null }, { maxResults: null }, { maxPages: null }]) {
      expect(() => create(extra)).toThrow(TypeError);
    }
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => figma.createFigmaTools({ fetch, ...extra } as FigmaToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN })).not.toThrow();
    expect(() => create({ getToken: () => TOKEN, tokenType: "oauth" })).not.toThrow();
    expect(() => create({ token: TOKEN, tokenType: "both" })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => create({ token: bad }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", `${ORIGIN}/v1`, "https://user:pw@api.figma.com", `${ORIGIN}?q=1`, "ftp://127.0.0.1"]) {
      const thrown = await failure(() => create({ token: TOKEN, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => create({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    for (const extra of [{ maxResults: 0 }, { maxResults: figma.FIGMA_MAX_RESULTS + 1 }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { maxPages: 0 }, { maxPages: 101 }]) {
      expect(() => create({ token: TOKEN, ...extra })).toThrow(TypeError);
    }
  });

  it("sends the token only in the documented header to the Figma API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE }));
    await run(tools({ fetch }), "figma_get_file", { fileKey: KEY });
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.pathname).toBe(`/v1/files/${KEY}`);
    expect(requests[0]!.headers["X-Figma-Token"]).toBe(TOKEN);
    expect(requests[0]!.headers.Authorization).toBeUndefined();
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, "X-Figma-Token": "" })).not.toContain(TOKEN);
    const oauth = fakeFetch(() => ({ json: FILE }));
    await run(tools({ fetch: oauth.fetch, tokenType: "oauth" }), "figma_get_file", { fileKey: KEY });
    expect(oauth.requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(oauth.requests[0]!.headers["X-Figma-Token"]).toBeUndefined();
    expect(figma.FIGMA_API_BASE_URL).toBe(ORIGIN);
    expect(figma.FIGMA_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path.endsWith("/nodes")) return { json: { name: "Fixture design", nodes: { "1:2": { document: frame("1:2") }, "1:3": null } } };
      if (path.startsWith("/v1/images/")) return { json: { err: null, images: { "1:2": "https://figma-alpha.example.com/img/1.png" } } };
      if (path.endsWith("/comments") && request.method === "GET") return { json: { comments: [COMMENT] } };
      if (path.endsWith("/comments")) return { json: { ...COMMENT, id: "1002", message: "Please align" } };
      if (path.includes("/comments/")) return { json: { status: 200, error: false } };
      if (path.endsWith("/versions")) return { json: { versions: [{ id: "77", created_at: "t", label: "v1", description: "d", user: { handle: "ada", id: "42" } }], pagination: {} } };
      if (path.endsWith("/projects")) return { json: { name: "Team", projects: [{ id: "55", name: "Website" }] } };
      if (path.endsWith("/files")) return { json: { name: "Website", files: [{ key: KEY, name: "Fixture design", thumbnail_url: "https://example.com/t.png", last_modified: "t" }] } };
      return { json: FILE };
    });
    const map = tools({ fetch });
    await run(map, "figma_get_file", { fileKey: KEY, depth: 3 });
    expect(requests[0]!.url.searchParams.get("depth")).toBe("3");
    await run(map, "figma_get_nodes", { fileKey: KEY, ids: ["1:2", "I1:3;4:5"] });
    expect(requests[1]!.url.pathname).toBe(`/v1/files/${KEY}/nodes`);
    expect(requests[1]!.url.searchParams.get("ids")).toBe("1:2,I1:3;4:5");
    await run(map, "figma_render_images", { fileKey: KEY, ids: ["1:2"], format: "svg", scale: 2 });
    expect(requests[2]!.url.pathname).toBe(`/v1/images/${KEY}`);
    expect(Object.fromEntries(requests[2]!.url.searchParams)).toEqual({ ids: "1:2", format: "svg", scale: "2" });
    await run(map, "figma_list_comments", { fileKey: KEY });
    expect(requests[3]!.url.pathname).toBe(`/v1/files/${KEY}/comments`);
    await run(map, "figma_list_versions", { fileKey: KEY });
    expect(requests[4]!.url.pathname).toBe(`/v1/files/${KEY}/versions`);
    await run(map, "figma_list_team_projects", { teamId: "1234567890" });
    expect(requests[5]!.url.pathname).toBe("/v1/teams/1234567890/projects");
    await run(map, "figma_list_project_files", { projectId: "55" });
    expect(requests[6]!.url.pathname).toBe("/v1/projects/55/files");

    expect(await run(map, "figma_post_comment", { fileKey: KEY, message: "Please align", nodeId: "1:2" })).toMatchObject({ id: "1002", message: "Please align" });
    expect(requests[7]).toMatchObject({ method: "POST", body: { message: "Please align", client_meta: { node_id: "1:2", node_offset: { x: 0, y: 0 } } } });
    expect(requests[7]!.headers["Content-Type"]).toBe("application/json");
    await run(map, "figma_post_comment", { fileKey: KEY, message: "General note" });
    expect(requests[8]!.body).toEqual({ message: "General note" });
    expect(await run(map, "figma_delete_comment", { fileKey: KEY, commentId: "1002" })).toEqual({ commentId: "1002", deleted: true });
    expect(requests[9]!.method).toBe("DELETE");
    expect(requests[9]!.url.pathname).toBe(`/v1/files/${KEY}/comments/1002`);
  });

  it("returns whitelisted projections", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/comments")
      ? { json: { comments: [COMMENT] } }
      : request.url.pathname.endsWith("/nodes") ? { json: { name: "Fixture design", nodes: { "1:2": { document: frame("1:2"), components: { x: 1 } }, "1:3": null } } } : { json: FILE });
    const map = tools({ fetch });
    const file = await run(map, "figma_get_file", { fileKey: KEY, depth: 4 }) as JsonObject;
    expect(file).toMatchObject({ name: "Fixture design", lastModified: "2024-05-01T10:00:00Z", version: "123", truncated: false });
    expect((file.document as { children: Array<{ name: string }> }).children[0]!.name).toBe("Page 1");
    expect(JSON.stringify(file)).not.toContain("secret-component-key");
    expect(JSON.stringify(file)).not.toContain("fills");
    expect(await run(map, "figma_list_comments", { fileKey: KEY })).toEqual({
      comments: [{ id: "1001", message: "Looks good", parent_id: "", created_at: "2024-05-01T10:00:00Z", resolved_at: null, user: "ada", node_id: "1:2" }], truncated: false
    });
    const nodes = await run(map, "figma_get_nodes", { fileKey: KEY, ids: ["1:2", "1:3"] }) as { nodes: Record<string, unknown> };
    expect(nodes.nodes["1:2"]).toMatchObject({ id: "1:2", type: "FRAME" });
    expect(nodes.nodes["1:3"]).toBeNull();
  });

  it("get_file caps the projected node count and marks truncation", async () => {
    const wide = Array.from({ length: figma.FIGMA_MAX_NODES + 50 }, (_, i) => ({ id: `2:${i}`, name: `n${i}`, type: "RECTANGLE" }));
    const { fetch } = fakeFetch(() => ({ json: { ...FILE, document: { id: "0:0", name: "Document", type: "DOCUMENT", children: [{ id: "0:1", name: "Page", type: "CANVAS", children: wide }] } } }));
    const result = await run(tools({ fetch }), "figma_get_file", { fileKey: KEY, depth: 4 }) as JsonObject;
    let count = 0;
    const walk = (node: unknown) => {
      count++;
      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) children.forEach(walk);
    };
    walk(result.document);
    expect(count).toBeLessThanOrEqual(figma.FIGMA_MAX_NODES);
    expect(result.truncated).toBe(true);
    const deep = fakeFetch(() => ({ json: FILE }));
    const shallow = await run(tools({ fetch: deep.fetch }), "figma_get_file", { fileKey: KEY, depth: 1 }) as { document: { children: Array<{ children?: unknown }> }; truncated: boolean };
    expect(deep.requests[0]!.url.searchParams.get("depth")).toBe("1");
    expect(shallow.document.children[0]!.children).toBeUndefined();
    expect(shallow.truncated).toBe(true);
    const small = fakeFetch(() => ({ json: FILE }));
    expect(await run(tools({ fetch: small.fetch }), "figma_get_file", { fileKey: KEY, depth: 4 })).toMatchObject({ truncated: false });
  });

  it("render_images returns URLs only and never downloads", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { err: null, images: { "1:2": "https://figma-alpha.example.com/img/1.png", "1:3": null, "1:4": "javascript:alert(1)", "1:5": 7 } } }));
    const result = await run(tools({ fetch }), "figma_render_images", { fileKey: KEY, ids: ["1:2", "1:3", "1:4", "1:5"], format: "png" });
    expect(result).toEqual({ images: { "1:2": "https://figma-alpha.example.com/img/1.png", "1:3": null, "1:4": null, "1:5": null } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe(`/v1/images/${KEY}`);
    expect(requests[0]!.url.searchParams.get("scale")).toBeNull();
    expect(figma.createFigmaTools({ token: TOKEN, fetch }).find((tool) => tool.name === "figma_render_images")!.annotations).toMatchObject({ readOnly: true });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = figma.createFigmaTools({ token: TOKEN, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as FigmaToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "apiKey", name: "figma" });
    }
    expect(all.find((tool) => tool.name === "figma_delete_comment")!.annotations?.risk).toBe("critical");
    const oauth = figma.createFigmaTools({ token: TOKEN, fetch, tokenType: "oauth" });
    expect(oauth[0]!.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "figma" });
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const version = (id: number) => ({ id: String(id), created_at: "t", label: `v${id}`, user: { handle: "ada" } });
    const page = (index: number) => ({ json: {
      versions: [version(100 - index * 2), version(99 - index * 2)],
      pagination: { next_page: `${ORIGIN}/v1/files/${KEY}/versions?page_size=2&before=${99 - index * 2}` }
    } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "figma_list_versions", { fileKey: KEY }) as { versions: unknown[]; truncated: boolean };
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.pathname).toBe(`/v1/files/${KEY}/versions`);
    expect(pages.requests[1]!.url.searchParams.get("before")).toBe("99");
    expect(capped.truncated).toBe(true);
    expect(capped.versions).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "figma_list_versions", { fileKey: KEY }) as { versions: unknown[]; truncated: boolean };
    expect(result.versions).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(limited.requests[0]!.url.searchParams.get("page_size")).toBe("3");

    const done = fakeFetch((_request, index) => index === 0 ? page(0) : { json: { versions: [version(1)], pagination: {} } });
    expect(await run(tools({ fetch: done.fetch }), "figma_list_versions", { fileKey: KEY })).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);

    for (const next of [
      `https://evil.example.com/v1/files/${KEY}/versions?before=1`, `${ORIGIN}/v1/files/OtherFileKey0001/versions?before=1`, `${ORIGIN}/v1/me?before=1`,
      `${ORIGIN}/v1/files/${KEY}/versions?before=abc`, `${ORIGIN}/v1/files/${KEY}/versions`, `https://user:pw@api.figma.com/v1/files/${KEY}/versions?before=1`, "not a url", 7
    ]) {
      const bad = fakeFetch(() => ({ json: { versions: [version(1)], pagination: { next_page: next } } }));
      expect((await failure(run(tools({ fetch: bad.fetch }), "figma_list_versions", { fileKey: KEY }))).code, String(next)).toBe("invalid_response");
      expect(bad.requests).toHaveLength(1);
    }

    const many = fakeFetch(() => ({ json: { comments: Array.from({ length: 10 }, (_, i) => ({ ...COMMENT, id: String(i + 1) })) } }));
    expect(await run(tools({ fetch: many.fetch, maxResults: 4 }), "figma_list_comments", { fileKey: KEY })).toMatchObject({ truncated: true });
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const fileKey of ["", "short", "a".repeat(65), "Fixture/../me0001", "FixtureFileKey 01", "FixtureFileKey-01", "FixtureFileKey?01", 7]) {
      for (const name of ["figma_get_file", "figma_list_comments", "figma_list_versions"] as const) {
        expect((await failure(run(map, name, { fileKey: fileKey as string }))).code).toBe("invalid_input");
      }
      expect((await failure(run(map, "figma_post_comment", { fileKey: fileKey as string, message: "x" }))).code).toBe("invalid_input");
    }
    for (const id of ["", "1", "1:", ":2", "a:b", "1:2,3:4", "1:2/3", "I1:2;", "1-2", "1:2&x=1", 12]) {
      expect((await failure(run(map, "figma_get_nodes", { fileKey: KEY, ids: [id as string] }))).code, String(id)).toBe("invalid_input");
      expect((await failure(run(map, "figma_render_images", { fileKey: KEY, ids: [id as string], format: "png" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "figma_post_comment", { fileKey: KEY, message: "x", nodeId: id as string }))).code).toBe("invalid_input");
    }
    for (const numeric of ["", "abc", "12/34", "1".repeat(25), "-1", 5]) {
      expect((await failure(run(map, "figma_list_team_projects", { teamId: numeric as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "figma_list_project_files", { projectId: numeric as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "figma_delete_comment", { fileKey: KEY, commentId: numeric as string }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "figma_get_nodes", { fileKey: KEY, ids: [] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_get_nodes", { fileKey: KEY, ids: Array.from({ length: figma.FIGMA_MAX_IDS + 1 }, (_, i) => `1:${i}`) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_get_file", { fileKey: KEY, depth: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_get_file", { fileKey: KEY, depth: 5 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_render_images", { fileKey: KEY, ids: ["1:2"], format: "gif" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_render_images", { fileKey: KEY, ids: ["1:2"], format: "png", scale: 5 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_render_images", { fileKey: KEY, ids: ["1:2"], format: "png", scale: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_post_comment", { fileKey: KEY, message: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_post_comment", { fileKey: KEY, message: "x".repeat(5001) }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-fixture-design";
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [500, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { status, err: secret } }));
      const error = await failure(run(tools({ fetch }), "figma_get_file", { fileKey: KEY }));
      expect(error).toBeInstanceOf(figma.FigmaToolError);
      expect(error).toMatchObject({ code, status });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const imageError = fakeFetch(() => ({ json: { err: secret, images: {} } }));
    const rendered = await failure(run(tools({ fetch: imageError.fetch }), "figma_render_images", { fileKey: KEY, ids: ["1:2"], format: "png" }));
    expect(rendered).toMatchObject({ code: "invalid_response" });
    expect(rendered.message).not.toContain(secret);
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "figma_get_file", { fileKey: KEY }))).code).toBe("invalid_response");
    const dropped: FigmaFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "figma_get_file", { fileKey: KEY }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: FILE };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "figma_get_file", { fileKey: KEY });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ name: "Fixture design" });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "figma_get_file", { fileKey: KEY });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ name: "Fixture design" });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "figma_get_file", { fileKey: KEY }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "figma_post_comment", { fileKey: KEY, message: "x" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "figma_delete_comment", { fileKey: KEY, commentId: "1" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE }));
    let count = 0;
    const map = new Map(figma.createFigmaTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "figma_get_file", { fileKey: KEY });
    await run(map, "figma_get_file", { fileKey: KEY });
    expect(requests.map((request) => request.headers["X-Figma-Token"])).toEqual(["fixture-token-1", "fixture-token-2"]);
    const rejecting = new Map(figma.createFigmaTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "figma_get_file", { fileKey: KEY }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE }));
    expect(() => figma.createFigmaTools(Object.create({ token: TOKEN, fetch }) as FigmaToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, tokenType: "oauth" }) as object, { token: TOKEN, fetch }) as FigmaToolsOptions;
    const all = figma.createFigmaTools(inherited);
    expect(all.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "figma_get_file", Object.create({ fileKey: KEY }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "figma_post_comment", Object.create({ fileKey: KEY, message: "x" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(new Map(all.map((tool) => [tool.name, tool])), "figma_get_file", { fileKey: KEY });
    expect(requests[0]!.headers["X-Figma-Token"]).toBe(TOKEN);
  });

  function createModel() {
    return scriptedModel({ id: "figma-model", turns: [
      { toolCalls: [{ id: "call-1", name: "figma_post_comment", arguments: { fileKey: KEY, message: "Please align the header.", nodeId: "1:2" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Figma is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ...COMMENT, id: "1002" } }));
    const model = createModel();
    const output = await runAgent({ name: "Design", model: model.id, tools: figma.createFigmaTools({ token: TOKEN, fetch }) }, "Review.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "figma_post_comment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Design", model: approvedModel.id, tools: figma.createFigmaTools({ token: TOKEN, fetch }) }, "Review.", {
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
    const error = await failure(run(tools({ fetch }), "figma_get_file", { fileKey: KEY }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
