import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as DropboxModule from "./dropbox.js";
import type { DropboxFetch, DropboxToolName, DropboxToolsOptions } from "./dropbox.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let dropbox: typeof DropboxModule;
beforeEach(async () => {
  dropbox ??= await import("./dropbox.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-dropbox-token";
const API = "https://api.dropboxapi.com";
const CONTENT = "https://content.dropboxapi.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly rawBody: string | undefined;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; bytes?: Uint8Array; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: DropboxFetch = async (url, init) => {
    const raw = init.body;
    let body: unknown = raw;
    if (typeof raw === "string" && init.headers["Content-Type"] === "application/json") body = JSON.parse(raw);
    const request: Recorded = { method: init.method, url: new URL(url), headers: { ...init.headers }, body, rawBody: typeof raw === "string" ? raw : undefined, signal: init.signal };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const bytes = answer.bytes ?? new TextEncoder().encode(answer.text ?? (answer.json === undefined ? "{}" : JSON.stringify(answer.json)));
    const headers = answer.headers ?? {};
    return {
      status, ok: status >= 200 && status < 300,
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.slice().buffer,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<DropboxToolsOptions> & { fetch: DropboxFetch }): Map<string, ToolDefinition> {
  return new Map(dropbox.createDropboxTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: DropboxToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof DropboxModule.DropboxToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: DropboxToolName[] = ["dropbox_search", "dropbox_list_folder", "dropbox_get_metadata", "dropbox_download_text"];
const WRITE_TOOLS: DropboxToolName[] = ["dropbox_upload_text", "dropbox_create_folder", "dropbox_move", "dropbox_copy"];
const DELETE_TOOLS: DropboxToolName[] = ["dropbox_delete"];

const FILE = {
  ".tag": "file", name: "Plan.md", path_display: "/Notes/Plan.md", path_lower: "/notes/plan.md", id: "id:a4ayc_80_OEAAAAAAAAAXw",
  size: 120, server_modified: "2024-05-01T10:00:00Z", client_modified: "2024-05-01T09:00:00Z", rev: "015f5b6d8a1c0d0000000001",
  content_hash: "e3b0c442", sharing_info: { read_only: false }, property_groups: [{ template_id: "ptid:x" }]
};
const FOLDER = { ".tag": "folder", name: "Notes", path_display: "/Notes", path_lower: "/notes", id: "id:a4ayc_80_OEAAAAAAAAAXz" };

function entries(count: number, offset: number) {
  return Array.from({ length: count }, (_, i) => ({ ...FILE, name: `f${offset + i}.md`, path_display: `/Notes/f${offset + i}.md`, id: `id:file${offset + i}` }));
}

describe("createDropboxTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<DropboxToolsOptions> = {}) => dropbox.createDropboxTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => dropbox.createDropboxTools({ fetch, ...extra } as DropboxToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN })).not.toThrow();
    expect(() => create({ getToken: () => TOKEN })).not.toThrow();
    const bad = "bad token with spaces";
    const error = await failure(() => create({ token: bad }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", `${API}/2`, "https://user:pw@api.dropboxapi.com", `${API}?q=1`, "ftp://127.0.0.1"]) {
      const thrown = await failure(() => create({ token: TOKEN, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => create({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    for (const extra of [{ maxResults: 0 }, { maxResults: dropbox.DROPBOX_MAX_RESULTS + 1 }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { maxPages: 0 }, { maxPages: 101 }]) {
      expect(() => create({ token: TOKEN, ...extra })).toThrow(TypeError);
    }
  });

  it("refuses a readOnly or allowDelete that is not a boolean, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => dropbox.createDropboxTools({ token: TOKEN, fetch, ...extra } as DropboxToolsOptions);
    for (const [option, value] of [["readOnly", "true"], ["readOnly", 1], ["readOnly", null], ["allowDelete", "false"], ["allowDelete", 0], ["allowDelete", null]] as const) {
      const error = await failure(() => create({ [option]: value }));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(`createDropboxTools: ${option} must be true or false.`);
    }
    expect(create({ readOnly: undefined, allowDelete: undefined }).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
  });

  it("dropbox_search takes / for the root and sends no folder", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { matches: [], has_more: false } }));
    expect(await run(tools({ fetch }), "dropbox_search", { query: "plan", path: "/" })).toEqual({ matches: [], truncated: false });
    expect(requests[0]!.body).toEqual({ query: "plan", options: { max_results: dropbox.DROPBOX_DEFAULT_MAX_RESULTS, file_status: "active" } });
  });

  it("sends the token only in the documented header to the Dropbox API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE }));
    await run(tools({ fetch }), "dropbox_get_metadata", { path: "/Notes/Plan.md" });
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url.href).toBe(`${API}/2/files/get_metadata`);
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(requests[0]!.rawBody).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(dropbox.DROPBOX_API_BASE_URL).toBe(API);
    expect(dropbox.DROPBOX_CONTENT_BASE_URL).toBe(CONTENT);
    expect(dropbox.DROPBOX_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/2/files/download") return { text: "# Plan\nShip it.", headers: { "dropbox-api-result": JSON.stringify(FILE) } };
      if (path === "/2/files/search_v2") return { json: { matches: [{ metadata: { ".tag": "metadata", metadata: FILE } }], has_more: false } };
      if (path === "/2/files/list_folder") return { json: { entries: [FOLDER, FILE], has_more: false, cursor: "c1" } };
      if (path === "/2/files/upload") return { json: FILE };
      return { json: { metadata: path === "/2/files/create_folder_v2" ? FOLDER : FILE } };
    });
    const map = tools({ fetch });
    await run(map, "dropbox_search", { query: "plan", path: "/Notes", maxResults: 5 });
    expect(requests[0]!.url.href).toBe(`${API}/2/files/search_v2`);
    expect(requests[0]!.body).toEqual({ query: "plan", options: { path: "/Notes", max_results: 5, file_status: "active" } });
    await run(map, "dropbox_search", { query: "plan", path: "id:a4ayc_80_OEAAAAAAAAAXz" });
    expect(requests.at(-1)!.body).toMatchObject({ options: { path: "id:a4ayc_80_OEAAAAAAAAAXz" } });
    requests.pop();
    await run(map, "dropbox_list_folder", { path: "/", recursive: true });
    expect(requests[1]!.url.href).toBe(`${API}/2/files/list_folder`);
    expect(requests[1]!.body).toMatchObject({ path: "", recursive: true });
    await run(map, "dropbox_get_metadata", { path: "id:a4ayc_80_OEAAAAAAAAAXw" });
    expect(requests[2]!.body).toEqual({ path: "id:a4ayc_80_OEAAAAAAAAAXw" });

    expect(await run(map, "dropbox_download_text", { path: "/Notes/Plan.md" })).toMatchObject({ text: "# Plan\nShip it.", truncated: false, metadata: { name: "Plan.md" } });
    expect(requests[3]!.url.href).toBe(`${CONTENT}/2/files/download`);
    expect(JSON.parse(requests[3]!.headers["Dropbox-API-Arg"]!)).toEqual({ path: "/Notes/Plan.md" });
    expect(requests[3]!.rawBody).toBeUndefined();
    expect(requests[3]!.headers["Content-Type"]).toBeUndefined();

    await run(map, "dropbox_upload_text", { path: "/Notes/Plan.md", text: "new", mode: "overwrite" });
    expect(requests[4]!.url.href).toBe(`${CONTENT}/2/files/upload`);
    expect(requests[4]!.headers["Content-Type"]).toBe("application/octet-stream");
    expect(JSON.parse(requests[4]!.headers["Dropbox-API-Arg"]!)).toEqual({ path: "/Notes/Plan.md", mode: "overwrite", autorename: false, mute: false });
    expect(requests[4]!.rawBody).toBe("new");
    await run(map, "dropbox_create_folder", { path: "/Notes/Archive" });
    expect(requests[5]).toMatchObject({ body: { path: "/Notes/Archive", autorename: false } });
    expect(requests[5]!.url.pathname).toBe("/2/files/create_folder_v2");
    await run(map, "dropbox_move", { fromPath: "/Notes/Plan.md", toPath: "/Notes/Archive/Plan.md" });
    expect(requests[6]).toMatchObject({ body: { from_path: "/Notes/Plan.md", to_path: "/Notes/Archive/Plan.md", autorename: false } });
    expect(requests[6]!.url.pathname).toBe("/2/files/move_v2");
    await run(map, "dropbox_copy", { fromPath: "/Notes/Plan.md", toPath: "/Notes/Plan copy.md" });
    expect(requests[7]!.url.pathname).toBe("/2/files/copy_v2");
    expect(await run(map, "dropbox_delete", { path: "/Notes/Plan.md" })).toMatchObject({ deleted: true, metadata: { name: "Plan.md" } });
    expect(requests[8]).toMatchObject({ body: { path: "/Notes/Plan.md" } });
    expect(requests[8]!.url.pathname).toBe("/2/files/delete_v2");
    expect(requests.every((request) => request.method === "POST")).toBe(true);
  });

  it("returns whitelisted metadata, and a binary or long file as metadata or capped text", async () => {
    const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
    const long = "é".repeat(dropbox.DROPBOX_MAX_DOWNLOAD_BYTES);
    const { fetch, requests } = fakeFetch((request) => {
      const arg = JSON.parse(request.headers["Dropbox-API-Arg"] ?? "{}") as { path?: string };
      if (arg.path === "/image.png") return { bytes: binary, headers: { "dropbox-api-result": JSON.stringify({ ...FILE, name: "image.png" }) } };
      if (arg.path === "/long.txt") return { status: 206, text: long.slice(0, dropbox.DROPBOX_MAX_DOWNLOAD_BYTES / 2 + 1), headers: { "dropbox-api-result": JSON.stringify({ ...FILE, name: "long.txt", size: long.length * 2 }) } };
      return { json: FILE };
    });
    const map = tools({ fetch });
    expect(await run(map, "dropbox_get_metadata", { path: "/Notes/Plan.md" })).toEqual({
      type: "file", name: "Plan.md", path_display: "/Notes/Plan.md", id: "id:a4ayc_80_OEAAAAAAAAAXw", size: 120,
      server_modified: "2024-05-01T10:00:00Z", client_modified: "2024-05-01T09:00:00Z", rev: "015f5b6d8a1c0d0000000001", content_hash: "e3b0c442"
    });
    const image = await run(map, "dropbox_download_text", { path: "/image.png" }) as JsonObject;
    expect(image).toMatchObject({ binary: true, metadata: { name: "image.png" } });
    expect(image.text).toBeUndefined();
    const text = await run(map, "dropbox_download_text", { path: "/long.txt" }) as { text: string; truncated: boolean };
    expect(text.truncated).toBe(true);
    expect(new TextEncoder().encode(text.text).length).toBeLessThanOrEqual(dropbox.DROPBOX_MAX_DOWNLOAD_BYTES);
    expect(text.text.endsWith("é")).toBe(true);
    expect(requests[2]!.headers.Range).toBe(`bytes=0-${dropbox.DROPBOX_MAX_DOWNLOAD_BYTES}`);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = dropbox.createDropboxTools({ token: TOKEN, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as DropboxToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "dropbox" });
    }
    expect(all.find((tool) => tool.name === "dropbox_delete")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number) => ({ json: { entries: entries(2, index * 2), has_more: true, cursor: `cursor-${index}` } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "dropbox_list_folder", { path: "/Notes" }) as { entries: unknown[]; truncated: boolean };
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.pathname).toBe("/2/files/list_folder/continue");
    expect(pages.requests[1]!.body).toEqual({ cursor: "cursor-0" });
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "dropbox_list_folder", { path: "/Notes" }) as { entries: unknown[]; truncated: boolean };
    expect(result.entries).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(limited.requests[0]!.body).toMatchObject({ limit: 3 });

    const search = fakeFetch((_request, index) => ({ json: { matches: entries(1, index).map((metadata) => ({ metadata: { ".tag": "metadata", metadata } })), has_more: index === 0, cursor: "search-cursor" } }));
    expect(await run(tools({ fetch: search.fetch }), "dropbox_search", { query: "f" })).toMatchObject({ truncated: false });
    expect(search.requests.map((request) => request.url.pathname)).toEqual(["/2/files/search_v2", "/2/files/search/continue_v2"]);
    expect(search.requests[1]!.body).toEqual({ cursor: "search-cursor" });

    for (const cursor of [7, "", "x".repeat(5000), "bad cursor\n"]) {
      const bad = fakeFetch(() => ({ json: { entries: entries(1, 0), has_more: true, cursor } }));
      expect((await failure(run(tools({ fetch: bad.fetch }), "dropbox_list_folder", { path: "/Notes" }))).code).toBe("invalid_response");
      expect(bad.requests).toHaveLength(1);
    }
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badPaths: unknown[] = ["", "Notes/Plan.md", "/Notes//Plan.md", "/Notes/", "/a\u0000b", "/a\nb", `/${"x".repeat(1024)}`, "id:", "id:bad id", "rev:xyz", "ns:1/x", 7, null, {}];
    for (const path of badPaths) {
      for (const name of ["dropbox_get_metadata", "dropbox_download_text", "dropbox_delete", "dropbox_create_folder"] as const) {
        expect((await failure(run(map, name, { path: path as string }))).code, `${name} ${String(path)}`).toBe("invalid_input");
      }
      expect((await failure(run(map, "dropbox_move", { fromPath: path as string, toPath: "/b" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_copy", { fromPath: "/a", toPath: path as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_upload_text", { path: path as string, text: "x", mode: "add" }))).code).toBe("invalid_input");
    }
    for (const writeOnly of ["id:a4ayc_80_OEAAAAAAAAAXw", "rev:015f5b6d8a1c0d0000000001"]) {
      expect((await failure(run(map, "dropbox_upload_text", { path: writeOnly, text: "x", mode: "add" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_create_folder", { path: writeOnly }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_move", { fromPath: "/a", toPath: writeOnly }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "dropbox_search", { query: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_search", { query: "x".repeat(1001) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_search", { query: "x", maxResults: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_list_folder", { path: "/a", recursive: "yes" as unknown as boolean }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_upload_text", { path: "/a.txt", text: "x", mode: "update" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_upload_text", { path: "/a.txt", text: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_upload_text", { path: "/a.txt", text: 5 as unknown as string, mode: "add" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_upload_text", { path: "/a.txt", text: "x".repeat(dropbox.DROPBOX_MAX_UPLOAD_BYTES + 1), mode: "add" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("refuses a path with a dot-dot segment without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const path of ["/..", "/Notes/..", "/Notes/../Secrets", "/../etc", "/a/./b", "/."]) {
      expect((await failure(run(map, "dropbox_get_metadata", { path }))).code, path).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_list_folder", { path }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_search", { query: "x", path }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_move", { fromPath: "/a", toPath: path }))).code).toBe("invalid_input");
      expect((await failure(run(map, "dropbox_delete", { path }))).code).toBe("invalid_input");
    }
    await run(map, "dropbox_get_metadata", { path: "/Notes/..hidden/a..b" });
    expect(requests).toHaveLength(1);
  });

  it("escapes non-ASCII characters in the Dropbox-API-Arg header", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE, headers: { "dropbox-api-result": JSON.stringify(FILE) } }));
    const map = tools({ fetch });
    await run(map, "dropbox_upload_text", { path: "/Notizen/Größe 😀\u007f.txt", text: "Grüße", mode: "add" });
    const header = requests[0]!.headers["Dropbox-API-Arg"]!;
    for (let i = 0; i < header.length; i++) expect(header.charCodeAt(i), header).toBeLessThan(0x7f);
    expect(header).toContain("Gr\\u00f6\\u00dfe \\ud83d\\ude00\\u007f.txt");
    expect(JSON.parse(header)).toMatchObject({ path: "/Notizen/Größe 😀\u007f.txt" });
    expect(requests[0]!.rawBody).toBe("Grüße");
    await run(map, "dropbox_download_text", { path: "/Notizen/Größe.txt" });
    expect(requests[1]!.headers["Dropbox-API-Arg"]).toBe('{"path":"/Notizen/Gr\\u00f6\\u00dfe.txt"}');
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-path-Notes-Plan";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { error_summary: "invalid_access_token/...", error: { ".tag": "invalid_access_token" } }, "unauthorized", "invalid_access_token"],
      [403, { error_summary: "no_permission/...", user_message: { text: secret } }, "forbidden", "no_permission"],
      [409, { error_summary: "path/not_found/..", error: { ".tag": "path", path: { ".tag": "not_found" } }, user_message: { text: secret } }, "not_found", "path/not_found"],
      [409, { error_summary: "path/conflict/file/...", error: { ".tag": "path" } }, "conflict", "path/conflict/file"],
      [400, { error_summary: `Error in call to API function: ${secret}` }, "http_error", undefined],
      [500, { error_summary: secret }, "http_error", undefined]
    ];
    for (const [status, json, code, dropboxCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "dropbox_get_metadata", { path: "/Notes/Plan.md" }));
      expect(error).toBeInstanceOf(dropbox.DropboxToolError);
      expect(error).toMatchObject({ code, status, dropboxCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const plain = fakeFetch(() => ({ status: 400, text: `Error in call to API function "files/get_metadata": ${secret}` }));
    const plainError = await failure(run(tools({ fetch: plain.fetch }), "dropbox_get_metadata", { path: "/a" }));
    expect(plainError).toMatchObject({ code: "http_error", status: 400 });
    expect(plainError.message).not.toContain(secret);
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "dropbox_get_metadata", { path: "/a" }))).code).toBe("invalid_response");
    const dropped: DropboxFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "dropbox_get_metadata", { path: "/a" }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: FILE };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { error_summary: "too_many_requests/..", error: { retry_after: 2 } }, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "dropbox_get_metadata", { path: "/a" });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ name: "Plan.md" });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "dropbox_get_metadata", { path: "/a" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ name: "Plan.md" });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "dropbox_get_metadata", { path: "/a" }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "dropbox_create_folder", { path: "/x" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    for (const [name, input] of [["dropbox_delete", { path: "/x" }], ["dropbox_upload_text", { path: "/x.txt", text: "x", mode: "add" }], ["dropbox_move", { fromPath: "/x", toPath: "/y" }]] as const) {
      const broken = fakeFetch(() => ({ status: 503 }));
      expect(await failure(run(tools({ fetch: broken.fetch }), name, input))).toMatchObject({ code: "http_error", status: 503 });
      expect(broken.requests).toHaveLength(1);
    }
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: FILE }));
    let count = 0;
    const map = new Map(dropbox.createDropboxTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "dropbox_get_metadata", { path: "/a" });
    await run(map, "dropbox_get_metadata", { path: "/a" });
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const rejecting = new Map(dropbox.createDropboxTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "dropbox_get_metadata", { path: "/a" }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => dropbox.createDropboxTools(Object.create({ token: TOKEN, fetch }) as DropboxToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, fetch }) as DropboxToolsOptions;
    expect(dropbox.createDropboxTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "dropbox_get_metadata", Object.create({ path: "/a" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_delete", Object.create({ path: "/a" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "dropbox_upload_text", Object.assign(Object.create({ mode: "overwrite" }) as object, { path: "/a.txt", text: "x" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "dropbox-model", turns: [
      { toolCalls: [{ id: "call-1", name: "dropbox_create_folder", arguments: { path: "/Notes/Archive" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Dropbox is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { metadata: FOLDER } }));
    const model = createModel();
    const output = await runAgent({ name: "Files", model: model.id, tools: dropbox.createDropboxTools({ token: TOKEN, fetch }) }, "Archive.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "dropbox_create_folder", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Files", model: approvedModel.id, tools: dropbox.createDropboxTools({ token: TOKEN, fetch }) }, "Archive.", {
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
    const error = await failure(run(tools({ fetch }), "dropbox_get_metadata", { path: "/a" }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
