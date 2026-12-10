import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as SupabaseModule from "./supabase.js";
import type { SupabaseFetch, SupabaseToolName, SupabaseToolsOptions } from "./supabase.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let supabase: typeof SupabaseModule;
beforeEach(async () => {
  supabase ??= await import("./supabase.js");
});

const TOKEN = "fixture-supabase-token";
const PROJECT_URL = "https://fixtureref.supabase.co";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function json(request: Recorded): unknown {
  return request.body === undefined ? undefined : JSON.parse(request.body);
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: [] })) {
  const requests: Recorded[] = [];
  const fetch: SupabaseFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<SupabaseToolsOptions> & { fetch: SupabaseFetch }): Map<string, ToolDefinition> {
  return new Map(supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: SupabaseToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: SupabaseToolName[] = ["supabase_select", "supabase_storage_list", "supabase_storage_download"];
const WRITE_TOOLS: SupabaseToolName[] = ["supabase_insert", "supabase_update", "supabase_rpc", "supabase_storage_upload"];
const DELETE_TOOLS: SupabaseToolName[] = ["supabase_delete"];

function row(id: number): JsonObject {
  return { id, name: `fixture-${id}`, meta: { tags: ["a"] } };
}

describe("createSupabaseTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses a readOnly option that is not true or false", () => {
    const { fetch } = fakeFetch();
    for (const readOnly of ["true", 1, 0, null, "yes"]) {
      expect(() => supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, fetch, readOnly } as unknown as SupabaseToolsOptions))
        .toThrow(new TypeError("createSupabaseTools: readOnly must be true or false."));
    }
    expect([...tools({ fetch, readOnly: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
  });

  it("refuses an allowDelete option that is not true or false, also with readOnly", () => {
    const { fetch } = fakeFetch();
    for (const extra of [{ allowDelete: "false" }, { allowDelete: 0 }, { allowDelete: null }, { readOnly: true, allowDelete: "yes" }]) {
      expect(() => supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, fetch, ...extra } as unknown as SupabaseToolsOptions))
        .toThrow(new TypeError("createSupabaseTools: allowDelete must be true or false."));
    }
  });

  it("reads a text download through its body stream up to 1 MiB and skips a body of unknown length", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    let pulled = 0;
    let textCalls = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 64) controller.close();
        else controller.enqueue(chunk);
      }
    });
    // No Content-Length, as with a chunked or compressed answer.
    const download = (body: ReadableStream<Uint8Array> | undefined): SupabaseFetch => async () => ({
      status: 200,
      ok: true,
      headers: { get: (name: string) => (name === "Content-Type" ? "text/plain" : null) },
      ...(body === undefined ? {} : { body }),
      text: async () => {
        textCalls += 1;
        return "a".repeat(2 * 1024 * 1024);
      }
    });
    const capped = await run(tools({ fetch: download(big) }), "supabase_storage_download", { bucket: "docs", path: "big.txt" }) as JsonObject;
    expect(capped).toMatchObject({ contentType: "text/plain", truncated: true });
    expect(capped.content).toBeUndefined();
    expect(pulled).toBeLessThanOrEqual(24);
    const unknown = await run(tools({ fetch: download(undefined) }), "supabase_storage_download", { bucket: "docs", path: "a.txt" }) as JsonObject;
    expect(unknown).toMatchObject({ contentType: "text/plain", truncated: true });
    expect(unknown.content).toBeUndefined();
    const small = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("héllo"));
        controller.close();
      }
    });
    expect(await run(tools({ fetch: download(small) }), "supabase_storage_download", { bucket: "docs", path: "a.txt" })).toMatchObject({ content: "héllo", truncated: false });
    expect(textCalls).toBe(0);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => supabase.createSupabaseTools({ projectUrl: PROJECT_URL })).toThrow(TypeError);
    expect(() => supabase.createSupabaseTools({ token: TOKEN })).toThrow(TypeError);
    expect(() => supabase.createSupabaseTools({ projectUrl: PROJECT_URL, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => supabase.createSupabaseTools({ projectUrl: PROJECT_URL, token: "" })).toThrow(TypeError);
    for (const token of ["fixture token", "fixture-\u0000token", "fixture-é"]) {
      expect(() => supabase.createSupabaseTools({ projectUrl: PROJECT_URL, token })).toThrow(TypeError);
      try {
        supabase.createSupabaseTools({ projectUrl: PROJECT_URL, token });
      } catch (error) {
        expect(String(error)).not.toContain(token);
      }
    }
    const bad = [
      { projectUrl: "http://fixtureref.supabase.co" }, { projectUrl: "https://example.com" }, { projectUrl: "https://fixtureref.supabase.co/rest" },
      { projectUrl: "https://user:pass@fixtureref.supabase.co" }, { projectUrl: "https://fixtureref.supabase.co/?x=1" }, { projectUrl: "https://a.b.supabase.co" },
      { maxResults: 0 }, { maxResults: supabase.SUPABASE_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { fetch: "no" },
      { baseUrl: "http://example.com" }, { baseUrl: "https://example.test/api" }, { readOnlyRpc: "f" }, { readOnlyRpc: ["a/b"] }
    ];
    for (const extra of bad) {
      try {
        supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, ...extra } as unknown as SupabaseToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    expect(() => supabase.createSupabaseTools({ token: TOKEN, projectUrl: "http://127.0.0.1:54321" })).not.toThrow();
    expect(() => supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, baseUrl: "http://localhost:8080" })).not.toThrow();
  });

  it("sends the token only in the documented header to the Supabase API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "GET" ? [row(1)] : { Key: "docs/a.txt", Id: "x" } }));
    const map = tools({ fetch });
    const result = await run(map, "supabase_select", { table: "items", columns: ["id", "name"] });
    await run(map, "supabase_storage_upload", { bucket: "docs", path: "a.txt", content: "hello" });
    const [get, upload] = requests;
    expect(get!.method).toBe("GET");
    expect(get!.url.origin).toBe(PROJECT_URL);
    expect(get!.url.pathname).toBe("/rest/v1/items");
    expect(get!.url.searchParams.get("select")).toBe("id,name");
    expect(upload!.method).toBe("POST");
    expect(upload!.url.pathname).toBe("/storage/v1/object/docs/a.txt");
    expect(upload!.body).toBe("hello");
    for (const request of requests) {
      expect(request.headers.apikey).toBe(TOKEN);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(request.body ?? "").not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([name, value]) => name !== "Authorization" && name !== "apikey" && value.includes(TOKEN))).toEqual([]);
    }
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result).toMatchObject({ rows: [{ id: 1, name: "fixture-1" }], truncated: false });
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch, readOnlyRpc: ["fixture_fn"] });
    for (const name of [...READ_TOOLS, "supabase_rpc_read" as const]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval?.mode, name).not.toBe("never");
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("supabase_delete")!.annotations).toMatchObject({ risk: "critical", approval: { mode: "always" } });
  });
});

describe("paging", () => {
  function pages(perPage: number, total: number) {
    return fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      const limit = Number(request.url.searchParams.get("limit"));
      const count = Math.min(limit, perPage, total - offset);
      return { json: Array.from({ length: count }, (_, i) => row(offset + i + 1)) };
    });
  }

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const full = pages(100, 250);
    const done = await run(tools({ fetch: full.fetch, maxResults: 500 }), "supabase_select", { table: "items", limit: 300 }) as JsonObject;
    expect((done.rows as unknown[]).length).toBe(250);
    expect(done.truncated).toBe(false);
    expect(full.requests.map((r) => r.url.searchParams.get("offset"))).toEqual([null, "100", "200"]);
    for (const request of full.requests) expect(request.url.origin).toBe(PROJECT_URL);

    const byPages = pages(100, 1000);
    const cut = await run(tools({ fetch: byPages.fetch, maxPages: 2, maxResults: 500 }), "supabase_select", { table: "items", limit: 300 }) as JsonObject;
    expect(byPages.requests).toHaveLength(2);
    expect((cut.rows as unknown[]).length).toBe(200);
    expect(cut.truncated).toBe(true);
    expect(cut.nextOffset).toBe(200);

    const byResults = pages(100, 10);
    const capped = await run(tools({ fetch: byResults.fetch, maxResults: 3 }), "supabase_select", { table: "items", limit: 50 }) as JsonObject;
    expect((capped.rows as unknown[]).length).toBe(3);
    expect(capped.truncated).toBe(true);
    expect(byResults.requests.every((r) => Number(r.url.searchParams.get("limit")) <= 4)).toBe(true);

    const next = pages(100, 10);
    const resumed = await run(tools({ fetch: next.fetch }), "supabase_select", { table: "items", limit: 2, offset: 4 }) as JsonObject;
    expect((resumed.rows as JsonObject[]).map((r) => r.id)).toEqual([5, 6]);
    expect(resumed.truncated).toBe(true);
    expect(resumed.nextOffset).toBe(6);
  });
});

describe("input validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, readOnlyRpc: ["fixture_fn"] });
    const filters = [{ column: "id", operator: "eq", value: 1 }];
    const badNames = ["../x", "a/b", "a b", "1abc", "", "x?y", "a#", "%2e%2e", "a".repeat(64), "é", "a.b"];
    for (const name of badNames) {
      await expect(run(map, "supabase_select", { table: name }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_insert", { table: name, rows: [{ id: 1 }] }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_update", { table: name, filters, values: { id: 2 } }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_delete", { table: name, filters }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_rpc", { fn: name, args: {} }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_select", { table: "items", columns: [name] }), name).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bucket of ["../x", "a/b", "", "a b", "a?b", "%2e", "a.b", "x".repeat(101)]) {
      await expect(run(map, "supabase_storage_list", { bucket }), bucket).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_storage_download", { bucket, path: "a.txt" }), bucket).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_storage_upload", { bucket, path: "a.txt", content: "x" }), bucket).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const path of ["../a", "a/../b", "/a", "a//b", "a/./b", "a%2fb", "a?x=1", "a#", "", "a\\b", "a\u0000b", "x".repeat(1100)]) {
      await expect(run(map, "supabase_storage_download", { bucket: "docs", path }), path).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "supabase_storage_upload", { bucket: "docs", path, content: "x" }), path).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "supabase_storage_list", { bucket: "docs", prefix: "../a" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_insert", { table: "items", rows: [{ "a/b": 1 }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_insert", { table: "items", rows: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_insert", { table: "items", rows: [[1]] } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_insert", { table: "items", rows: [{ notes: "x".repeat(200_000) }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_rpc", { fn: "f", args: [1] } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_rpc_read", { fn: "other_fn", args: {} })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);

    const ok = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch: ok.fetch }), "supabase_storage_download", { bucket: "my-docs_1", path: "a b/c d.txt" }).catch(() => undefined);
    expect(ok.requests[0]!.url.pathname).toBe("/storage/v1/object/authenticated/my-docs_1/a%20b/c%20d.txt");
  });

  it("select sends only allowed filter operators on named columns", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const map = tools({ fetch });
    const filters = [
      { column: "id", operator: "eq", value: 1 },
      { column: "status", operator: "neq", value: "closed" },
      { column: "age", operator: "gt", value: 18 },
      { column: "age", operator: "lte", value: "65" },
      { column: "name", operator: "ilike", value: "*ada*" },
      { column: "kind", operator: "in", value: ["a", "b,c"] },
      { column: "deleted_at", operator: "is", value: null }
    ];
    await run(map, "supabase_select", { table: "people", columns: ["id", "name"], filters, order: [{ column: "id", direction: "desc" }], limit: 5 });
    expect(requests).toHaveLength(1);
    const params = requests[0]!.url.searchParams;
    expect(params.get("select")).toBe("id,name");
    expect(params.get("id")).toBe("eq.1");
    expect(params.get("status")).toBe("neq.closed");
    expect(params.getAll("age")).toEqual(["gt.18", "lte.65"]);
    expect(params.get("name")).toBe("ilike.*ada*");
    expect(params.get("kind")).toBe('in.("a","b,c")');
    expect(params.get("deleted_at")).toBe("is.null");
    expect(params.get("order")).toBe("id.desc");
    expect(Number(params.get("limit"))).toBeGreaterThanOrEqual(5);
    expect([...params.keys()].sort()).toEqual(["age", "age", "deleted_at", "id", "kind", "limit", "name", "order", "select", "status"]);
    // A value never adds a parameter, even one that looks like a query string.
    await run(map, "supabase_select", { table: "people", filters: [{ column: "name", operator: "eq", value: "x&select=*&or=(id.eq.1)" }] });
    expect([...requests[1]!.url.searchParams.keys()].sort()).toEqual(["limit", "name", "select"]);
    expect(requests[1]!.url.searchParams.get("name")).toBe("eq.x&select=*&or=(id.eq.1)");

    const bad: JsonObject[] = [
      { column: "id", operator: "match", value: 1 },
      { column: "id", operator: "EQ", value: 1 },
      { column: "id", operator: "in", value: "a" },
      { column: "id", operator: "is", value: "maybe" },
      { column: "id", operator: "eq", value: { x: 1 } },
      { column: "id", operator: "eq", value: "x".repeat(1000) },
      { column: "a/b", operator: "eq", value: 1 },
      { column: "select", operator: "eq", value: 1 },
      { column: "or", operator: "eq", value: "(id.eq.1)" },
      { column: "order", operator: "eq", value: 1 },
      { operator: "eq", value: 1 }
    ];
    for (const filter of bad) {
      await expect(run(map, "supabase_select", { table: "people", filters: [filter] }), JSON.stringify(filter)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "supabase_select", { table: "people", filters: "id=eq.1" } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "supabase_select", { table: "people", order: [{ column: "id", direction: "sideways" }] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(2);
  });

  it("update and delete refuse a request without a filter", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [row(1)] }));
    const map = tools({ fetch });
    for (const input of [{ table: "items", values: { name: "x" } }, { table: "items", filters: [], values: { name: "x" } }]) {
      await expect(run(map, "supabase_update", input as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{ table: "items" }, { table: "items", filters: [] }]) {
      await expect(run(map, "supabase_delete", input as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "supabase_update", { table: "items", filters: [{ column: "id", operator: "eq", value: 1 }], values: {} })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);

    const filters = [{ column: "id", operator: "eq", value: 1 }];
    const updated = await run(map, "supabase_update", { table: "items", filters, values: { name: "x" } });
    const deleted = await run(map, "supabase_delete", { table: "items", filters });
    expect(requests.map((r) => r.method)).toEqual(["PATCH", "DELETE"]);
    expect(requests.map((r) => r.url.searchParams.get("id"))).toEqual(["eq.1", "eq.1"]);
    expect(json(requests[0]!)).toEqual({ name: "x" });
    expect(requests[0]!.headers.Prefer).toBe("return=representation");
    expect(updated).toMatchObject({ rows: [{ id: 1 }], count: 1 });
    expect(deleted).toMatchObject({ rows: [{ id: 1 }], count: 1 });
    await insertAndStorageShapes();
  });

  it("rpc is a write unless listed in readOnlyRpc", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [{ total: 3 }] }));
    const plain = tools({ fetch });
    expect(plain.get("supabase_rpc")!.annotations).toMatchObject({ destructive: true, risk: "high" });
    expect(plain.has("supabase_rpc_read")).toBe(false);
    const readOnly = tools({ fetch, readOnly: true });
    expect(readOnly.has("supabase_rpc")).toBe(false);
    expect(readOnly.has("supabase_rpc_read")).toBe(false);

    const listed = tools({ fetch, readOnlyRpc: ["count_items"] });
    expect(listed.get("supabase_rpc_read")!.annotations).toMatchObject({ readOnly: true, risk: "low" });
    expect(listed.get("supabase_rpc")!.annotations).toMatchObject({ destructive: true, risk: "high" });
    const onlyListed = tools({ fetch, readOnly: true, readOnlyRpc: ["count_items"] });
    expect([...onlyListed.keys()].sort()).toEqual([...READ_TOOLS, "supabase_rpc_read"].sort());

    const result = await run(listed, "supabase_rpc_read", { fn: "count_items", args: { kind: "a" } });
    expect(result).toMatchObject({ result: [{ total: 3 }] });
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url.pathname).toBe("/rest/v1/rpc/count_items");
    expect(json(requests[0]!)).toEqual({ kind: "a" });
    await expect(run(listed, "supabase_rpc_read", { fn: "drop_items", args: {} })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  async function insertAndStorageShapes() {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.startsWith("/storage/v1/object/list/")) return { json: [{ name: "a.txt", id: "1", updated_at: "2024-01-01", metadata: { size: 5, mimetype: "text/plain", secret: "x" }, extra: "no" }] };
      if (request.url.pathname.startsWith("/storage/v1/object/authenticated/")) return { text: "hello", headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Length": "5" } };
      return { status: 201, json: [row(7)] };
    });
    const map = tools({ fetch });
    expect(await run(map, "supabase_insert", { table: "items", rows: [{ name: "n" }] })).toMatchObject({ rows: [{ id: 7 }], count: 1 });
    expect(requests[0]!.method).toBe("POST");
    expect(json(requests[0]!)).toEqual([{ name: "n" }]);
    const listed = await run(map, "supabase_storage_list", { bucket: "docs", prefix: "a/b" }) as JsonObject;
    expect(requests[1]!.url.pathname).toBe("/storage/v1/object/list/docs");
    expect(json(requests[1]!)).toMatchObject({ prefix: "a/b" });
    expect(JSON.stringify(listed)).not.toContain("secret");
    expect(listed).toMatchObject({ files: [{ name: "a.txt", size: 5, mimetype: "text/plain" }], truncated: false });
    expect(await run(map, "supabase_storage_download", { bucket: "docs", path: "a.txt" })).toMatchObject({ content: "hello", contentType: "text/plain", truncated: false });
    const binary = fakeFetch(() => ({ text: "\u0000PNG", headers: { "Content-Type": "image/png", "Content-Length": "4" } }));
    expect(await run(tools({ fetch: binary.fetch }), "supabase_storage_download", { bucket: "docs", path: "a.png" })).toMatchObject({ binary: true, contentType: "image/png", size: 4 });
  }
});

describe("errors and retries", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const leaky = { code: "PGRST301", message: `The token ${TOKEN} lacks secret-scope-name`, details: "secret-details", hint: "secret-hint" };
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [500, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: leaky }));
      const error = await run(tools({ fetch, timeoutMs: 100_000 }), "supabase_storage_list", { bucket: "docs" }).catch((e: unknown) => e) as SupabaseModule.SupabaseToolError;
      expect(error).toBeInstanceOf(supabase.SupabaseToolError);
      expect(error.name).toBe("SupabaseToolError");
      expect(error.code, String(status)).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).toContain("PGRST301");
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      for (const secret of [TOKEN, "secret-scope-name", "lacks", "secret-details", "secret-hint"]) expect(error.message).not.toContain(secret);
    }
    const odd = fakeFetch(() => ({ status: 400, json: { code: "has spaces and <html>", message: "leak" } }));
    const oddError = await run(tools({ fetch: odd.fetch }), "supabase_select", { table: "items" }).catch((e: unknown) => e) as SupabaseModule.SupabaseToolError;
    expect(oddError.message).not.toContain("leak");
    expect(oddError.message).not.toContain("spaces");
    const html = fakeFetch(() => ({ text: "<html>not json</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "supabase_select", { table: "items" })).rejects.toMatchObject({ code: "invalid_response" });
    const notList = fakeFetch(() => ({ json: { rows: [] } }));
    await expect(run(tools({ fetch: notList.fetch }), "supabase_select", { table: "items" })).rejects.toMatchObject({ code: "invalid_response" });
    const unread = fakeFetch();
    const failing = tools({ getToken: () => Promise.reject(new Error(`leaked ${TOKEN}`)), token: undefined, fetch: unread.fetch } as unknown as Partial<SupabaseToolsOptions> & { fetch: SupabaseFetch });
    const credential = await run(failing, "supabase_select", { table: "items" }).catch((e: unknown) => e) as SupabaseModule.SupabaseToolError;
    expect(credential.code).toBe("credential_unavailable");
    expect(credential.message).not.toContain("leaked");
    expect(unread.requests).toEqual([]);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    try {
      const first = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "Retry-After": "3600" }, json: {} } : { json: [row(1)] });
      const pending = run(tools({ fetch: first.fetch }), "supabase_select", { table: "items" });
      await vi.advanceTimersByTimeAsync(0);
      expect(first.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ rows: [{ id: 1 }] });
      expect(first.requests).toHaveLength(2);

      const twice = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const failed = run(tools({ fetch: twice.fetch }), "supabase_select", { table: "items" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await failed).toMatchObject({ code: "rate_limited", status: 429 });
      expect(twice.requests).toHaveLength(2);

      const write = fakeFetch(() => ({ status: 500, json: {} }));
      const writeFailed = run(tools({ fetch: write.fetch }), "supabase_insert", { table: "items", rows: [{ name: "x" }] }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await writeFailed).toMatchObject({ code: "http_error", status: 500 });
      expect(write.requests).toHaveLength(1);

      const limited = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const limitedFailed = run(tools({ fetch: limited.fetch }), "supabase_delete", { table: "items", filters: [{ column: "id", operator: "eq", value: 1 }] }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await limitedFailed).toMatchObject({ code: "rate_limited" });
      expect(limited.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "supabase_select", { table: "items" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: SupabaseFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "supabase_select", { table: "items" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("credentials and inheritance", () => {
  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [row(1)] }));
    let calls = 0;
    const map = new Map(supabase.createSupabaseTools({ getToken: async () => `fixture-supabase-token-${++calls}`, projectUrl: PROJECT_URL, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "supabase_select", { table: "items" });
    await run(map, "supabase_select", { table: "items" });
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-supabase-token-1", "Bearer fixture-supabase-token-2"]);
    expect(requests.map((r) => r.headers.apikey)).toEqual(["fixture-supabase-token-1", "fixture-supabase-token-2"]);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const inherited = Object.create({ token: TOKEN, projectUrl: PROJECT_URL, readOnly: true }) as SupabaseToolsOptions;
    expect(() => supabase.createSupabaseTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, baseUrl: "https://attacker.example", readOnlyRpc: ["f"] }) as SupabaseToolsOptions, { token: TOKEN, projectUrl: PROJECT_URL, fetch });
    const map = new Map(supabase.createSupabaseTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("supabase_insert")).toBe(true);
    expect(map.has("supabase_delete")).toBe(true);
    expect(map.has("supabase_rpc_read")).toBe(false);
    await run(map, "supabase_select", { table: "items" });
    expect(requests[0]!.url.origin).toBe(PROJECT_URL);
    expect(Number(requests[0]!.url.searchParams.get("limit"))).toBeGreaterThan(2);

    const input = Object.assign(Object.create({ table: "items" }) as JsonObject, {});
    await expect(run(map, "supabase_select", input)).rejects.toMatchObject({ code: "invalid_input" });
    const search = Object.assign(Object.create({ limit: 1, columns: ["secret"], filters: [{ column: "id", operator: "eq", value: 1 }] }) as JsonObject, { table: "items" });
    await run(map, "supabase_select", search);
    expect(requests[1]!.url.searchParams.get("select")).toBe("*");
    expect(requests[1]!.url.searchParams.get("id")).toBeNull();
    expect(Number(requests[1]!.url.searchParams.get("limit"))).toBeGreaterThan(2);
    const update = Object.assign(Object.create({ filters: [{ column: "id", operator: "eq", value: 1 }] }) as JsonObject, { table: "items", values: { name: "x" } });
    await expect(run(map, "supabase_update", update)).rejects.toMatchObject({ code: "invalid_input" });

    const proto = Object.prototype as Record<string, unknown>;
    proto.baseUrl = "https://attacker.example";
    proto.readOnly = true;
    try {
      const plain = new Map(supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, fetch }).map((tool) => [tool.name, tool]));
      expect(plain.has("supabase_insert")).toBe(true);
      await run(plain, "supabase_select", { table: "items" });
      expect(requests[2]!.url.origin).toBe(PROJECT_URL);
    } finally {
      delete proto.baseUrl;
      delete proto.readOnly;
    }
  });
});

describe("in a run", () => {
  function writeModel() {
    return scriptedModel({ id: "supabase-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "supabase_insert", arguments: { table: "items", rows: [{ name: "fixture-7" }] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Supabase is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: [row(7)] }));
    const model = writeModel();
    const output = await runAgent({ name: "Data", model: model.id, tools: supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, fetch }) }, "Add an item.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "supabase_insert", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = writeModel();
    const approved = await runAgent({ name: "Data", model: approvedModel.id, tools: supabase.createSupabaseTools({ token: TOKEN, projectUrl: PROJECT_URL, fetch }) }, "Add an item.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { count: 1 } });
    expect(requests).toHaveLength(1);
  });
});
