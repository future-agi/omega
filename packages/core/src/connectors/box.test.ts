import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as BoxModule from "./box.js";
import type { BoxFetch, BoxToolName, BoxToolsOptions } from "./box.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let box: typeof BoxModule;
beforeEach(async () => {
  box ??= await import("./box.js");
});

const TOKEN = "fixture-box-token";
const API = "https://api.box.com/2.0";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: BoxFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined && status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    const headers = Object.fromEntries(Object.entries(answer.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    return { status, ok: status >= 200 && status < 300, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<BoxToolsOptions> & { fetch: BoxFetch }): Map<string, ToolDefinition> {
  return new Map(box.createBoxTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: BoxToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: BoxToolName[] = ["box_search", "box_list_folder", "box_get_file", "box_get_file_text"];
const WRITE_TOOLS: BoxToolName[] = ["box_create_folder", "box_add_comment"];
const DELETE_TOOLS: BoxToolName[] = ["box_delete_file"];

describe("createBoxTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => box.createBoxTools({})).toThrow(TypeError);
    expect(() => box.createBoxTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => box.createBoxTools({ token: "" })).toThrow(TypeError);
    expect(() => box.createBoxTools(null as unknown as BoxToolsOptions)).toThrow(TypeError);
    for (const token of [`${TOKEN} x`, `${TOKEN}\u0000`, `${TOKEN}é`]) {
      try {
        box.createBoxTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    try {
      box.createBoxTools({ token: TOKEN, maxResults: 100000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const value of ["false", "true", 0, 1, null, {}, []]) {
      expect(() => box.createBoxTools({ token: TOKEN, readOnly: value as unknown as boolean }), `readOnly ${String(value)}`).toThrow(TypeError);
      expect(() => box.createBoxTools({ token: TOKEN, allowDelete: value as unknown as boolean }), `allowDelete ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => box.createBoxTools({ token: TOKEN, timeoutMs: value as unknown as number }), `timeoutMs ${String(value)}`).toThrow(TypeError);
    }
    expect(() => box.createBoxTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => box.createBoxTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    for (const value of [0, 1.5, box.BOX_MAX_RESULTS + 1, "5", null]) {
      expect(() => box.createBoxTools({ token: TOKEN, maxResults: value as unknown as number }), `maxResults ${String(value)}`).toThrow(TypeError);
    }
    expect(box.BOX_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { entries: [], total_count: 0 } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as BoxToolsOptions;
    expect(() => box.createBoxTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false }) as BoxToolsOptions, { token: TOKEN, fetch });
    const map = new Map(box.createBoxTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("box_create_folder")).toBe(true);
    expect(map.has("box_delete_file")).toBe(true);
    const input = Object.assign(Object.create({ query: "attacker", type: "folder" }) as JsonObject, {});
    await expect(run(map, "box_search", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "box_search", Object.assign(Object.create({ type: "folder" }) as JsonObject, { query: "plans" }));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get("query")).toBe("plans");
    expect(requests[0]!.url.searchParams.get("type")).toBeNull();
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.dataClasses, name).toEqual(expect.any(Array));
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    for (const name of WRITE_TOOLS) expect(map.get(name)!.annotations!.risk).toBe("high");
    expect(map.get("box_delete_file")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "1001", type: "file", name: "plan.txt" } }));
    const result = await run(tools({ fetch }), "box_get_file", { fileId: "1001" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe(`${API}/files/1001`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const map = new Map(box.createBoxTools({ getToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "box_get_file", { fileId: "1" });
    await run(map, "box_get_file", { fileId: "1" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-rotated-1", "Bearer fixture-rotated-2"]);
    const failing = new Map(box.createBoxTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "box_get_file", { fileId: "1" }).catch((e: unknown) => e) as BoxModule.BoxToolError;
    expect(error).toMatchObject({ name: "BoxToolError", code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("read tools project compact JSON", async () => {
    const FILE = {
      id: "1001", type: "file", name: "plan.txt", size: 120, modified_at: "2026-01-02T03:04:05-08:00", etag: "7", sha1: "abc", description: "x",
      parent: { id: "55", type: "folder", name: "Plans", etag: "1" },
      path_collection: { total_count: 2, entries: [{ id: "0", name: "All Files", type: "folder" }, { id: "55", name: "Plans", type: "folder" }] },
      shared_link: { url: "https://app.box.com/s/secretlink", access: "open" },
      created_by: { id: "9", name: "Ada", login: "ada@example.com" },
      file_version: { id: "v1", sha1: "abc" }
    };
    const replies: Record<string, unknown> = {
      "/2.0/files/1001": FILE,
      "/2.0/files/1002": { id: "1002", type: "file", name: "open.txt", size: 3, shared_link: null, parent: { id: "0", name: "All Files" }, path_collection: { entries: [] } },
      "/2.0/folders/55/items": { total_count: 1, limit: 25, entries: [{ id: "1001", type: "file", name: "plan.txt", size: 120, modified_at: "2026-01-02T03:04:05-08:00", etag: "7", sequence_id: "2", sha1: "abc" }] },
      "/2.0/search": { total_count: 1, offset: 0, limit: 25, entries: [{ id: "1001", type: "file", name: "plan.txt", size: 120, modified_at: "2026-01-02T03:04:05-08:00", parent: { id: "55", name: "Plans" }, item_status: "active", created_by: { login: "ada@example.com" } }] }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "box_get_file", { fileId: "1001" })).toEqual({
      id: "1001", type: "file", name: "plan.txt", size: 120, modifiedAt: "2026-01-02T03:04:05-08:00", parentId: "55", parentName: "Plans",
      path: ["All Files", "Plans"], hasSharedLink: true
    });
    const open = await run(map, "box_get_file", { fileId: "1002" });
    expect(open).toMatchObject({ hasSharedLink: false });
    expect(await run(map, "box_list_folder", { folderId: "55" })).toEqual({
      entries: [{ id: "1001", type: "file", name: "plan.txt", size: 120, modifiedAt: "2026-01-02T03:04:05-08:00" }], truncated: false
    });
    const found = await run(map, "box_search", { query: "plan" });
    expect(found).toEqual({
      entries: [{ id: "1001", type: "file", name: "plan.txt", size: 120, modifiedAt: "2026-01-02T03:04:05-08:00", parentId: "55" }], truncated: false
    });
    const text = JSON.stringify([await run(map, "box_get_file", { fileId: "1001" }), found]);
    for (const noise of ["secretlink", "ada@example.com", "etag", "sha1", "sequence", "created_by", "file_version"]) expect(text).not.toContain(noise);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "DELETE") return { status: 204, text: "" };
      return request.url.pathname.endsWith("/comments")
        ? { status: 201, json: { id: "c1", type: "comment", message: "Looks good", created_at: "2026-01-02T00:00:00Z", is_reply_comment: false } }
        : { status: 201, json: { id: "77", type: "folder", name: "Reports", parent: { id: "0", name: "All Files" }, etag: "0" } };
    });
    const map = tools({ fetch });
    expect(await run(map, "box_create_folder", { parentId: "0", name: "Reports" })).toEqual({ id: "77", type: "folder", name: "Reports", parentId: "0" });
    expect(await run(map, "box_add_comment", { fileId: "1001", message: "Looks good" })).toEqual({ id: "c1", message: "Looks good", createdAt: "2026-01-02T00:00:00Z" });
    expect(await run(map, "box_delete_file", { fileId: "1001" })).toEqual({ deleted: true, fileId: "1001" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /2.0/folders", "POST /2.0/comments", "DELETE /2.0/files/1001"]);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({ name: "Reports", parent: { id: "0" } });
    expect(requests[1]!.body).toEqual({ item: { type: "file", id: "1001" }, message: "Looks good" });
    expect(requests[2]!.body).toBeUndefined();
    expect(requests[2]!.headers["Content-Type"]).toBeUndefined();
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const entry = (id: number) => ({ id: String(id), type: "file", name: `f${id}` });
    const { fetch, requests } = fakeFetch((request, index) => ({
      json: { entries: [entry(index * 2 + 1), entry(index * 2 + 2)], limit: 2, next_marker: `m${index + 1}` }
    }));
    const map = tools({ fetch, maxResults: 5, maxPages: 10 });
    const result = await run(map, "box_list_folder", { folderId: "0" }) as { entries: JsonObject[]; truncated: boolean };
    expect(result.entries.map((e) => e.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.get("usemarker")).toBe("true");
    expect(requests[0]!.url.searchParams.get("marker")).toBeNull();
    expect(requests[1]!.url.searchParams.get("marker")).toBe("m1");
    expect(requests[2]!.url.searchParams.get("marker")).toBe("m2");
    expect(Number(requests[2]!.url.searchParams.get("limit"))).toBeLessThanOrEqual(5);

    const { fetch: two, requests: pages } = fakeFetch((_request, index) => ({
      json: { entries: [entry(index + 1)], next_marker: `m${index + 1}` }
    }));
    const limited = await run(tools({ fetch: two, maxResults: 50, maxPages: 2 }), "box_list_folder", { folderId: "0" }) as { entries: JsonObject[]; truncated: boolean };
    expect(pages).toHaveLength(2);
    expect(limited.entries).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const { fetch: last } = fakeFetch((_request, index) => ({ json: { entries: [entry(index + 1)], next_marker: index === 0 ? "m1" : "" } }));
    expect(await run(tools({ fetch: last }), "box_list_folder", { folderId: "0" })).toMatchObject({ truncated: false, entries: [{ id: "1" }, { id: "2" }] });

    const { fetch: search, requests: searched } = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      return { json: { total_count: 3, offset, entries: [entry(offset + 1)] } };
    });
    const found = await run(tools({ fetch: search }), "box_search", { query: "f" }) as { entries: JsonObject[]; truncated: boolean };
    expect(found.entries.map((e) => e.id)).toEqual(["1", "2", "3"]);
    expect(found.truncated).toBe(false);
    expect(searched.map((r) => r.url.searchParams.get("offset"))).toEqual(["0", "1", "2"]);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: {
        entries: [{ id: "1", type: "file", name: "a" }],
        next_marker: "https://attacker.example/2.0/folders/0/items?marker=x",
        next_link: "https://attacker.example/steal"
      }
    }));
    const error = await run(tools({ fetch }), "box_list_folder", { folderId: "0" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "BoxToolError", code: "invalid_response" });
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.box.com");
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(requests).toHaveLength(1);
    const { fetch: relative, requests: sent } = fakeFetch(() => ({ json: { entries: [{ id: "1", type: "file", name: "a" }], next_marker: "/../../files/1" } }));
    await expect(run(tools({ fetch: relative }), "box_list_folder", { folderId: "0" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(sent).toHaveLength(1);
  });

  it("caps the JSON result by whole records and marks truncated", async () => {
    const big = "x".repeat(2000);
    const { fetch } = fakeFetch(() => ({ json: { entries: Array.from({ length: 100 }, (_v, i) => ({ id: String(i + 1), type: "file", name: `${big}${i}` })) } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "box_list_folder", { folderId: "0" }) as { entries: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.entries.length).toBeGreaterThan(0);
    expect(result.entries.length).toBeLessThan(100);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(box.BOX_MAX_RESULT_BYTES);
    expect(result.entries.every((e) => typeof e.name === "string" && (e.name as string).startsWith(big))).toBe(true);
  });

  it("caps the JSON result by UTF-8 bytes, not characters", async () => {
    const wide = "漢".repeat(1000);
    const { fetch } = fakeFetch(() => ({ json: { entries: Array.from({ length: 30 }, (_v, i) => ({ id: String(i + 1), type: "file", name: `${wide}${i}` })) } }));
    const result = await run(tools({ fetch, maxResults: 30 }), "box_list_folder", { folderId: "0" }) as { entries: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.entries.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(box.BOX_MAX_RESULT_BYTES);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling Box", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const fileId of ["../folders/0", "1001/../../users/me", "10 01", "", "1001?fields=x", "1001#x", "%2e%2e", "abc", "1".repeat(200), "١٢٣"]) {
      await expect(run(map, "box_get_file", { fileId }), `fileId ${fileId}`).rejects.toMatchObject({ name: "BoxToolError", code: "invalid_input" });
      await expect(run(map, "box_delete_file", { fileId })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "box_get_file_text", { fileId })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "box_list_folder", { folderId: fileId })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "box_get_file", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_get_file", { fileId: 1001 })).rejects.toMatchObject({ code: "invalid_input" });
    for (const name of ["a/b", "a\\b", "..", ".", "", " lead", "trail ", "bad\u0000name", "n".repeat(256), "x\ny"]) {
      await expect(run(map, "box_create_folder", { parentId: "0", name }), `name ${JSON.stringify(name)}`).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "box_create_folder", { parentId: "../0", name: "ok" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_add_comment", { fileId: "1001", message: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_add_comment", { fileId: "1001", message: "m".repeat(10_001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_search", { query: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_search", { query: "q".repeat(1001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_search", { query: "q", type: "everything" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "box_search", { query: "q", ancestorFolderIds: ["0", "../1"] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("sends search filters as query parameters and the root folder as 0", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { entries: [], total_count: 0 } }));
    const map = tools({ fetch });
    await run(map, "box_search", { query: "q3 plan & budget", type: "file", ancestorFolderIds: ["55", "66"] });
    expect(requests[0]!.url.pathname).toBe("/2.0/search");
    expect(requests[0]!.url.searchParams.get("query")).toBe("q3 plan & budget");
    expect(requests[0]!.url.searchParams.get("type")).toBe("file");
    expect(requests[0]!.url.searchParams.get("ancestor_folder_ids")).toBe("55,66");
    await run(map, "box_list_folder", { folderId: "0" });
    expect(requests[1]!.url.pathname).toBe("/2.0/folders/0/items");
    expect(requests[1]!.url.searchParams.get("fields")).toBe("id,type,name,size,modified_at");
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 404,
      json: { type: "error", status: 404, code: "not_found", message: `Item missing for query secret-query token ${TOKEN}`, request_id: "abc" }
    }));
    const error = await run(tools({ fetch }), "box_search", { query: "secret-query" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(box.BoxToolError);
    expect(error).toMatchObject({ code: "not_found", status: 404, boxCode: "not_found" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const secret of [TOKEN, "secret-query", "Item missing"]) expect(text).not.toContain(secret);
    expect((error as Error).message).toBe("Box box_search failed: HTTP 404 (not_found).");

    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [409, "http_error"], [500, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch: failing } = fakeFetch(() => ({ status, json: { code: `bad ${TOKEN}`, message: TOKEN } }));
      const failed = await run(tools({ fetch: failing }), "box_get_file", { fileId: "1" }).catch((e: unknown) => e) as BoxModule.BoxToolError;
      expect(failed, String(status)).toMatchObject({ code, status });
      expect(failed.boxCode).toBeUndefined();
      expect(failed.message).toBe(`Box box_get_file failed: HTTP ${status}.`);
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "box_get_file", { fileId: "1" })).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: refused } = fakeFetch(() => ({ status: 302, headers: { location: "https://elsewhere.example/x" } }));
    await expect(run(tools({ fetch: refused }), "box_get_file", { fileId: "1" })).rejects.toMatchObject({ code: "http_error", status: 302 });
    const dropped: BoxFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const lost = await run(tools({ fetch: dropped }), "box_get_file", { fileId: "1" }).catch((e: unknown) => e) as BoxModule.BoxToolError;
    expect(lost).toMatchObject({ code: "http_error" });
    expect(lost.message).not.toContain(TOKEN);
    expect(lost.message).not.toContain("ECONNREFUSED");
  });

  it("times out a request that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const deaf: BoxFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "box_get_file", { fileId: "1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "box_get_file", { fileId: "1" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const slow: BoxFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: slow }), "box_get_file", { fileId: "1" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });
});

describe("box_get_file_text", () => {
  const CONTENT = `${API}/files/1001/content`;
  const DOWNLOAD = "https://dl.boxcloud.com/d/1/abc/download";

  it("get_file_text follows one redirect to boxcloud.com without the Authorization header and refuses any other redirect", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.href === CONTENT
      ? { status: 302, headers: { location: DOWNLOAD } }
      : { json: undefined, text: "Q3 plan: ship it.", headers: { "content-type": "text/plain; charset=utf-8", "content-length": String(Buffer.byteLength("Q3 plan: ship it.")) } });
    const result = await run(tools({ fetch }), "box_get_file_text", { fileId: "1001" });
    expect(result).toEqual({ fileId: "1001", contentType: "text/plain", text: "Q3 plan: ship it.", truncated: false });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[1]!.url.href).toBe(DOWNLOAD);
    expect(Object.keys(requests[1]!.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(JSON.stringify(requests[1]!.headers)).not.toContain(TOKEN);
    expect(requests[1]!.redirect).toBe("manual");

    const hostile = [
      "https://evil.example/d/1", "http://dl.boxcloud.com/d/1", "https://boxcloud.com.evil.example/d", "https://evilboxcloud.com/d",
      "https://user:pw@dl.boxcloud.com/d", "https://dl.boxcloud.com.evil.example/d", "ftp://dl.boxcloud.com/d", "/relative/path", "javascript:alert(1)"
    ];
    for (const location of hostile) {
      const { fetch: bad, requests: sent } = fakeFetch(() => ({ status: 302, headers: { location } }));
      await expect(run(tools({ fetch: bad }), "box_get_file_text", { fileId: "1001" }), location).rejects.toMatchObject({ code: "http_error" });
      expect(sent, location).toHaveLength(1);
    }
    const { fetch: missing } = fakeFetch(() => ({ status: 302 }));
    await expect(run(tools({ fetch: missing }), "box_get_file_text", { fileId: "1001" })).rejects.toMatchObject({ code: "http_error" });

    const { fetch: twice, requests: hops } = fakeFetch((request) => request.url.href === CONTENT
      ? { status: 302, headers: { location: DOWNLOAD } }
      : { status: 302, headers: { location: "https://dl.boxcloud.com/d/2" } });
    await expect(run(tools({ fetch: twice }), "box_get_file_text", { fileId: "1001" })).rejects.toMatchObject({ code: "http_error", status: 302 });
    expect(hops).toHaveLength(2);
  });

  it("returns text and JSON, caps the bytes and marks truncated, and returns unsupported for a binary type without the body", async () => {
    const body = (type: string, text: string, extra: Record<string, string> = {}) => fakeFetch((request) => request.url.href === CONTENT
      ? { status: 302, headers: { location: DOWNLOAD } }
      : { text, headers: { "content-type": type, "content-length": String(Buffer.byteLength(text)), ...extra } });
    const json = body("application/json", '{"a":1}');
    expect(await run(tools({ fetch: json.fetch }), "box_get_file_text", { fileId: "1001" })).toMatchObject({ contentType: "application/json", text: '{"a":1}', truncated: false });

    const partial = body("text/plain", "short", { "content-range": `bytes 0-4/${box.BOX_MAX_TEXT_BYTES * 10}` });
    expect(await run(tools({ fetch: partial.fetch }), "box_get_file_text", { fileId: "1001" })).toMatchObject({ text: "short", truncated: true });
    expect(partial.requests[1]!.headers.Range).toBe(`bytes=0-${box.BOX_MAX_TEXT_BYTES - 1}`);

    let bodyRead = false;
    const binary: BoxFetch = async (url) => url === CONTENT
      ? { status: 302, ok: false, headers: { get: (n) => (n.toLowerCase() === "location" ? DOWNLOAD : null) }, text: async () => "" }
      : { status: 200, ok: true, headers: { get: (n) => (n.toLowerCase() === "content-type" ? "application/pdf" : null) }, text: async () => { bodyRead = true; return "%PDF-1.7 secret"; } };
    const result = await run(tools({ fetch: binary }), "box_get_file_text", { fileId: "1001" });
    expect(result).toEqual({ fileId: "1001", contentType: "application/pdf", unsupported: true });
    expect(bodyRead).toBe(false);
    expect(JSON.stringify(result)).not.toContain("PDF-1.7");
  });

  it("does not read a download body whose length is not declared within the cap, or that is content-encoded", async () => {
    const answers: Array<Record<string, string>> = [
      { "content-type": "text/plain" },
      { "content-type": "text/plain", "content-length": String(box.BOX_MAX_TEXT_BYTES * 2) },
      { "content-type": "text/plain", "content-length": "" },
      { "content-type": "text/plain", "content-length": "12, 12" },
      { "content-type": "text/plain", "content-length": "12", "content-encoding": "gzip" }
    ];
    for (const extra of answers) {
      let bodyRead = false;
      const big: BoxFetch = async (url) => url === CONTENT
        ? { status: 302, ok: false, headers: { get: (n) => (n.toLowerCase() === "location" ? DOWNLOAD : null) }, text: async () => "" }
        : { status: 200, ok: true, headers: { get: (n) => extra[n.toLowerCase()] ?? null }, text: async () => { bodyRead = true; return "é".repeat(box.BOX_MAX_TEXT_BYTES); } };
      const result = await run(tools({ fetch: big }), "box_get_file_text", { fileId: "1001" });
      expect(result, JSON.stringify(extra)).toEqual({ fileId: "1001", contentType: "text/plain", truncated: true, tooLarge: true });
      expect(bodyRead, JSON.stringify(extra)).toBe(false);
    }
  });

  it("does not read the body of a 2xx answer to the first download request", async () => {
    let bodyRead = false;
    const direct: BoxFetch = async () => ({
      status: 200, ok: true, headers: { get: () => null }, text: async () => { bodyRead = true; return "x".repeat(box.BOX_MAX_TEXT_BYTES * 4); }
    });
    await expect(run(tools({ fetch: direct }), "box_get_file_text", { fileId: "1001" })).rejects.toMatchObject({ code: "http_error", status: 200 });
    expect(bodyRead).toBe(false);
  });

  it("drops a trailing replacement character from a cut text of exactly the cap", async () => {
    const text = `${"x".repeat(box.BOX_MAX_TEXT_BYTES - 3)}\uFFFD`;
    const { fetch } = fakeFetch((request) => request.url.href === CONTENT
      ? { status: 302, headers: { location: DOWNLOAD } }
      : { status: 206, text, headers: { "content-type": "text/plain", "content-length": String(Buffer.byteLength(text)), "content-range": `bytes 0-${box.BOX_MAX_TEXT_BYTES - 1}/${box.BOX_MAX_TEXT_BYTES * 3}` } });
    const result = await run(tools({ fetch }), "box_get_file_text", { fileId: "1001" }) as { text: string; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("x".repeat(box.BOX_MAX_TEXT_BYTES - 3));
  });

  it("refuses a download redirect to the bare boxcloud.com host", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 302, headers: { location: "https://boxcloud.com/d/1" } }));
    await expect(run(tools({ fetch }), "box_get_file_text", { fileId: "1001" })).rejects.toMatchObject({ code: "http_error" });
    expect(requests).toHaveLength(1);
  });
});

describe("in a run", () => {
  function deleteModel() {
    return scriptedModel({ id: "box-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "box_delete_file", arguments: { fileId: "1001" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Box is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const model = deleteModel();
    const output = await runAgent({ name: "Files", model: model.id, tools: box.createBoxTools({ token: TOKEN, fetch }) }, "Delete file 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "box_delete_file", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the delete's critical risk, and calls Box only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = deleteModel();
    const denied = await runAgent({ name: "Files", model: model.id, tools: box.createBoxTools({ token: TOKEN, fetch }) }, "Delete file 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "box_delete_file", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = deleteModel();
    const approved = await runAgent({ name: "Files", model: model.id, tools: box.createBoxTools({ token: TOKEN, fetch }) }, "Delete file 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { deleted: true, fileId: "1001" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("DELETE");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { entries: [{ id: "1", type: "file", name: "a.txt" }], total_count: 1 } }));
    const model = scriptedModel({ id: "box-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "box_search", arguments: { query: "a" } }] },
      "Found it."
    ] });
    const output = await runAgent({ name: "Files", model: model.id, tools: box.createBoxTools({ token: TOKEN, fetch, readOnly: true }) }, "Find a.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { entries: [{ id: "1", name: "a.txt" }] } });
    expect(requests).toHaveLength(1);
  });
});
