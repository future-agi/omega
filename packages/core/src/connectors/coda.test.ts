import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as CodaModule from "./coda.js";
import type { CodaFetch, CodaToolName, CodaToolsOptions } from "./coda.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let coda: typeof CodaModule;
beforeEach(async () => {
  coda ??= await import("./coda.js");
});

const TOKEN = "fixture-coda-token";
const BASE = "https://coda.io/apis/v1";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly init: Record<string, unknown>;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: CodaFetch = async (url, init) => {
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
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<CodaToolsOptions> & { fetch: CodaFetch }): Map<string, ToolDefinition> {
  return new Map(coda.createCodaTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: CodaToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: CodaToolName[] = ["coda_list_docs", "coda_list_tables", "coda_list_rows", "coda_get_page"];
const WRITE_TOOLS: CodaToolName[] = ["coda_upsert_rows", "coda_update_row"];
const DELETE_TOOLS: CodaToolName[] = ["coda_delete_row"];

const ROW = {
  id: "i-row1", type: "row", name: "Fix login", index: 3, browserLink: "https://coda.io/d/_dDOC1#_tuTB1/_rui-row1",
  createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-02T10:00:00.000Z",
  values: { Task: "Fix login", Status: "Open", Points: 3, Done: false, Tags: ["a", "b"], Owner: { name: "nested object" } }
};

describe("createCodaTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => coda.createCodaTools({ fetch } as CodaToolsOptions)).toThrow(TypeError);
    expect(() => coda.createCodaTools({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    expect(() => coda.createCodaTools({ token: "", fetch })).toThrow(TypeError);
    expect(() => coda.createCodaTools({ token: "has space", fetch })).toThrow(TypeError);
    expect(() => coda.createCodaTools({ token: 7 as unknown as string, fetch })).toThrow(TypeError);
    expect(() => coda.createCodaTools({ getToken: "no" as unknown as () => string, fetch })).toThrow(TypeError);
    expect(() => coda.createCodaTools(null as unknown as CodaToolsOptions)).toThrow(TypeError);
    for (const bad of [{ token: "bad token value" }, { token: TOKEN, getToken: () => TOKEN }]) {
      try {
        coda.createCodaTools({ ...bad, fetch } as CodaToolsOptions);
      } catch (error) {
        expect(String(error)).not.toContain("bad token value");
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) {
        expect(() => coda.createCodaTools({ token: TOKEN, fetch, [key]: bad } as unknown as CodaToolsOptions)).toThrow(TypeError);
      }
      expect(() => coda.createCodaTools({ token: TOKEN, fetch, [key]: false })).not.toThrow();
      expect(() => coda.createCodaTools({ token: TOKEN, fetch, [key]: true })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => coda.createCodaTools({ token: TOKEN, fetch, timeoutMs: bad } as unknown as CodaToolsOptions)).toThrow(TypeError);
    }
    expect(() => coda.createCodaTools({ token: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => coda.createCodaTools({ token: TOKEN, fetch, timeoutMs: 2_147_483_647 })).not.toThrow();
    for (const bad of [0, 1.5, coda.CODA_MAX_RESULTS + 1, "5", null]) {
      expect(() => coda.createCodaTools({ token: TOKEN, fetch, maxResults: bad } as unknown as CodaToolsOptions)).toThrow(TypeError);
    }
    for (const bad of [0, 1.5, "5", null]) {
      expect(() => coda.createCodaTools({ token: TOKEN, fetch, maxPages: bad } as unknown as CodaToolsOptions)).toThrow(TypeError);
    }
    expect(coda.CODA_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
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
    expect(map.get("coda_delete_row")!.annotations?.risk).toBe("critical");
    for (const tool of map.values()) {
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer" });
      expect(tool.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [] } }));
    const map = tools({ fetch });
    await run(map, "coda_list_docs", { query: "roadmap" });
    await run(map, "coda_list_tables", { docId: "DOC1" });
    await run(map, "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc", query: "Status:\"Open\"" });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://coda.io");
      expect(request.url.href.startsWith(`${BASE}/`)).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.init.redirect).toBe("manual");
    }
    expect(requests[0]!.url.pathname).toBe("/apis/v1/docs");
    expect(requests[0]!.url.searchParams.get("query")).toBe("roadmap");
    expect(requests[1]!.url.pathname).toBe("/apis/v1/docs/DOC1/tables");
    expect(requests[2]!.url.pathname).toBe("/apis/v1/docs/DOC1/tables/grid-abc/rows");
    expect(requests[2]!.url.searchParams.get("useColumnNames")).toBe("true");
    expect(requests[2]!.url.searchParams.get("valueFormat")).toBe("simple");
    expect(requests[2]!.url.searchParams.get("query")).toBe("Status:\"Open\"");
    expect(coda.CODA_API_BASE_URL).toBe(BASE);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pageOf = (start: number, count: number, next: string | null) => ({
      items: Array.from({ length: count }, (_, i) => ({ id: `d${start + i}`, name: `Doc ${start + i}` })),
      ...(next === null ? {} : { nextPageToken: next })
    });
    let pages = fakeFetch((request) => {
      const token = request.url.searchParams.get("pageToken");
      if (token === null) return { json: pageOf(1, 3, "tok-2") };
      if (token === "tok-2") return { json: pageOf(4, 3, "tok-3") };
      return { json: pageOf(7, 3, null) };
    });
    let result = await run(tools({ fetch: pages.fetch }), "coda_list_docs") as { results: JsonObject[]; truncated: boolean };
    expect(pages.requests.map((r) => r.url.searchParams.get("pageToken"))).toEqual([null, "tok-2", "tok-3"]);
    expect(result.results.map((r) => r.id)).toEqual(["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"]);
    expect(result.truncated).toBe(false);

    pages = fakeFetch((request) => ({ json: pageOf(request.url.searchParams.get("pageToken") === null ? 1 : 4, 3, "tok-next") }));
    result = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "coda_list_docs") as typeof result;
    expect(pages.requests).toHaveLength(2);
    expect(result.results).toHaveLength(6);
    expect(result.truncated).toBe(true);

    pages = fakeFetch(() => ({ json: pageOf(1, 3, "tok-next") }));
    result = await run(tools({ fetch: pages.fetch, maxResults: 2 }), "coda_list_docs") as typeof result;
    expect(result.results).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(pages.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { items: [{ id: "d1", name: "a" }], nextPageToken: "https://evil.example/apis/v1/docs?pageToken=x" }
    }));
    await expect(run(tools({ fetch }), "coda_list_docs")).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    const other = fakeFetch(() => ({ json: { items: [], nextPageToken: "//evil.example/x" } }));
    await expect(run(tools({ fetch: other.fetch }), "coda_list_docs")).rejects.toMatchObject({ code: "invalid_response" });
    expect(other.requests).toHaveLength(1);
    const sameOrigin = fakeFetch((request) => request.url.searchParams.get("pageToken") === null
      ? { json: { items: [{ id: "d1" }], nextPageToken: `${BASE}/docs?pageToken=tok-9` } }
      : { json: { items: [{ id: "d2" }] } });
    const result = await run(tools({ fetch: sameOrigin.fetch }), "coda_list_docs") as { results: JsonObject[] };
    expect(sameOrigin.requests[1]!.url.searchParams.get("pageToken")).toBe("tok-9");
    expect(result.results).toHaveLength(2);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname === "/apis/v1/docs") return { json: { items: [{ id: "DOC1", type: "doc", name: "Roadmap", owner: "a@example.com", browserLink: "https://coda.io/d/_dDOC1", createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-02T10:00:00.000Z", href: "https://coda.io/apis/v1/docs/DOC1", workspace: { id: "ws-1" }, secret: "x" }] } };
      if (request.url.pathname.endsWith("/tables")) return { json: { items: [{ id: "grid-abc", type: "table", tableType: "table", name: "Tasks", href: "https://coda.io/apis/v1/x", browserLink: "https://coda.io/d/_dDOC1#_tugrid-abc", parent: { id: "canvas-1" } }] } };
      if (request.url.pathname.endsWith("/rows")) return { json: { items: [ROW] } };
      return { json: { id: "canvas-1", type: "page", name: "Home", subtitle: "Start here", contentType: "canvas", browserLink: "https://coda.io/d/_dDOC1/_su1", isHidden: false, children: [{ id: "x" }], authors: [{ name: "n" }] } };
    });
    const map = tools({ fetch });
    const docs = await run(map, "coda_list_docs") as { results: JsonObject[] };
    expect(docs.results[0]).toEqual({ id: "DOC1", name: "Roadmap", owner: "a@example.com", browserLink: "https://coda.io/d/_dDOC1", createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-02T10:00:00.000Z" });
    const tables = await run(map, "coda_list_tables", { docId: "DOC1" }) as { results: JsonObject[] };
    expect(tables.results[0]).toEqual({ id: "grid-abc", name: "Tasks", tableType: "table", browserLink: "https://coda.io/d/_dDOC1#_tugrid-abc" });
    const rows = await run(map, "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc" }) as { results: JsonObject[] };
    expect(rows.results[0]).toEqual({
      id: "i-row1", name: "Fix login", index: 3, updatedAt: "2026-11-02T10:00:00.000Z",
      values: { Task: "Fix login", Status: "Open", Points: 3, Done: false, Tags: ["a", "b"] }
    });
    const page = await run(map, "coda_get_page", { docId: "DOC1", pageIdOrName: "canvas-1" }) as JsonObject;
    expect(page).toEqual({ id: "canvas-1", name: "Home", subtitle: "Start here", contentType: "canvas", browserLink: "https://coda.io/d/_dDOC1/_su1" });
    const long = fakeFetch(() => ({ json: { items: [{ id: "i-1", name: "n", values: { Notes: "d".repeat(50_000) } }] } }));
    const capped = await run(tools({ fetch: long.fetch }), "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc" }) as { results: Array<{ values: { Notes: string } }> };
    expect(capped.results[0]!.values.Notes.length).toBeLessThan(2_000);
    const many = fakeFetch(() => ({ json: { items: Array.from({ length: 100 }, (_, i) => ({ id: `i-${i}`, name: "n", values: Object.fromEntries(Array.from({ length: 20 }, (_v, c) => [`Col${c}`, "v".repeat(400)])) })) } }));
    const big = await run(tools({ fetch: many.fetch, maxResults: 100 }), "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc" }) as { results: JsonObject[]; truncated: boolean };
    expect(JSON.stringify(big).length).toBeLessThanOrEqual(coda.CODA_MAX_RESULT_BYTES);
    expect(big.truncated).toBe(true);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "POST") return { status: 202, json: { requestId: "mutate:1", addedRowIds: ["i-new"] } };
      return { status: 202, json: { requestId: "mutate:2", id: "i-row1" } };
    });
    const map = tools({ fetch });
    const upserted = await run(map, "coda_upsert_rows", {
      docId: "DOC1", tableIdOrName: "Open Tasks",
      rows: [{ cells: [{ column: "Task", value: "Ship it" }, { column: "Points", value: 5 }, { column: "Done", value: false }] }],
      keyColumns: ["Task"]
    }) as JsonObject;
    expect(upserted).toMatchObject({ requestId: "mutate:1", addedRowIds: ["i-new"] });
    const updated = await run(map, "coda_update_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1", cells: [{ column: "Status", value: "Done" }] }) as JsonObject;
    expect(updated).toMatchObject({ requestId: "mutate:2", id: "i-row1" });
    const deleted = await run(map, "coda_delete_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1" }) as JsonObject;
    expect(deleted).toMatchObject({ requestId: "mutate:2" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /apis/v1/docs/DOC1/tables/Open%20Tasks/rows",
      "PUT /apis/v1/docs/DOC1/tables/grid-abc/rows/i-row1",
      "DELETE /apis/v1/docs/DOC1/tables/grid-abc/rows/i-row1"
    ]);
    expect(requests[0]!.body).toEqual({
      rows: [{ cells: [{ column: "Task", value: "Ship it" }, { column: "Points", value: 5 }, { column: "Done", value: false }] }],
      keyColumns: ["Task"]
    });
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[1]!.body).toEqual({ row: { cells: [{ column: "Status", value: "Done" }] } });
    expect(requests[2]!.body).toBeUndefined();
    const noKey = fakeFetch(() => ({ status: 202, json: { requestId: "mutate:3" } }));
    await run(tools({ fetch: noKey.fetch }), "coda_upsert_rows", { docId: "DOC1", tableIdOrName: "grid-abc", rows: [{ cells: [{ column: "Task", value: "x" }] }] });
    expect(noKey.requests[0]!.body).toEqual({ rows: [{ cells: [{ column: "Task", value: "x" }] }] });
  });

  it("refuses an id or name that could change the request path, without calling Coda", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../docs", "DOC1/tables", "DOC1?x=1", "DOC1#a", "", "%2e%2e", "DOC1\n", "x".repeat(129), "..", ".", "é", "DOC1%2F", "a\\b"];
    const cells = [{ column: "Task", value: "x" }];
    for (const id of bad) {
      await expect(run(map, "coda_list_tables", { docId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_list_rows", { docId: id, tableIdOrName: "grid-abc" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_list_rows", { docId: "DOC1", tableIdOrName: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_get_page", { docId: id, pageIdOrName: "canvas-1" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_get_page", { docId: "DOC1", pageIdOrName: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_upsert_rows", { docId: id, tableIdOrName: "grid-abc", rows: [{ cells }] })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_upsert_rows", { docId: "DOC1", tableIdOrName: id, rows: [{ cells }] })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_update_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: id, cells })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_update_row", { docId: id, tableIdOrName: "grid-abc", rowIdOrName: "i-row1", cells })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_delete_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "coda_delete_row", { docId: "DOC1", tableIdOrName: id, rowIdOrName: "i-row1" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "coda_list_tables", { docId: 1001 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_list_docs", { query: "x".repeat(257) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc", query: "x".repeat(513) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_list_docs", { query: 5 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_update_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1", cells: [] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const reply = (status: number) => ({ status, json: { statusCode: status, statusMessage: "Detail", message: `Secret detail ${TOKEN} about query roadmap`, code: "coda_failure_32", extra: { note: "private" } } });
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => reply(status));
      const error = await run(tools({ fetch }), "coda_list_docs", { query: "secret query text" }).catch((e: unknown) => e) as InstanceType<typeof coda.CodaToolError>;
      expect(error).toBeInstanceOf(coda.CodaToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.codaCode).toBe("coda_failure_32");
      expect(error.message).toContain(String(status));
      for (const leak of [TOKEN, "Secret detail", "secret query", "private"]) expect(error.message).not.toContain(leak);
    }
    const garbled = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbled.fetch }), "coda_list_docs")).rejects.toMatchObject({ code: "invalid_response" });
    const array = fakeFetch(() => ({ json: [1, 2] }));
    await expect(run(tools({ fetch: array.fetch }), "coda_list_docs")).rejects.toMatchObject({ code: "invalid_response" });
    const rejecting = tools({ fetch: (async () => { throw new Error(`boom ${TOKEN}`); }) as CodaFetch });
    const failure = await run(rejecting, "coda_list_docs").catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(TOKEN);
    expect(failure.message).not.toContain("boom");
    const slow = tools({ fetch: (() => new Promise(() => {})) as CodaFetch, timeoutMs: 20 });
    await expect(run(slow, "coda_list_docs")).rejects.toMatchObject({ code: "timeout" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [] } }));
    let n = 0;
    const map = new Map(coda.createCodaTools({ getToken: () => `fixture-token-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "coda_list_docs");
    await run(map, "coda_list_docs");
    expect(n).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(coda.createCodaTools({ getToken: async () => { throw new Error(`vault says ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "coda_list_docs").catch((e: unknown) => e) as Error & { code: string };
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(TOKEN);
    const badValue = new Map(coda.createCodaTools({ getToken: () => "has a space", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(badValue, "coda_list_docs")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [] } }));
    expect(() => coda.createCodaTools(Object.create({ token: TOKEN, fetch }) as CodaToolsOptions)).toThrow(TypeError);
    const inheritedFlags = coda.createCodaTools(Object.assign(Object.create({ readOnly: true, allowDelete: false, timeoutMs: -5, maxResults: 0 }), { token: TOKEN, fetch }) as CodaToolsOptions);
    expect(inheritedFlags.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    const map = tools({ fetch });
    await expect(run(map, "coda_list_tables", Object.create({ docId: "DOC1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_update_row", Object.assign(Object.create({ cells: [{ column: "a", value: "b" }] }), { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "coda_upsert_rows", Object.assign(Object.create({ rows: [{ cells: [{ column: "a", value: "b" }] }] }), { docId: "DOC1", tableIdOrName: "grid-abc" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "coda_list_docs", Object.create({ query: "inherited" }) as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.has("query")).toBe(false);
    const inheritedCell = Object.create({ value: "inherited" }) as JsonObject;
    Object.assign(inheritedCell, { column: "Task" });
    await expect(run(map, "coda_update_row", { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1", cells: [inheritedCell] })).rejects.toMatchObject({ code: "invalid_input" });
    // An accessor is never invoked.
    let invoked = false;
    const accessor = {} as JsonObject;
    Object.defineProperty(accessor, "docId", { enumerable: true, get() { invoked = true; return "DOC1"; } });
    await expect(run(map, "coda_list_tables", accessor)).rejects.toMatchObject({ code: "invalid_input" });
    expect(invoked).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "coda_list_docs", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: CodaFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "coda_list_docs", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });

  it("upsert_rows caps the row and cell counts and refuses non-scalar cell values", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { requestId: "mutate:1" } }));
    const map = tools({ fetch });
    const base = { docId: "DOC1", tableIdOrName: "grid-abc" };
    const cell = { column: "Task", value: "x" };
    const upsert = (input: unknown) => run(map, "coda_upsert_rows", { ...base, ...(input as JsonObject) });
    await expect(upsert({ rows: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: Array.from({ length: 101 }, () => ({ cells: [cell] })) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: Array.from({ length: 101 }, () => cell) }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: "no" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: { nested: true } }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: ["a"] }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: null }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: Number.POSITIVE_INFINITY }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: "x".repeat(10_001) }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "", value: "x" }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "c".repeat(129), value: "x" }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [{ column: "Task", value: "x", extra: 1 }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [cell], extra: 1 }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [cell] }], keyColumns: "Task" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(upsert({ rows: [{ cells: [cell] }], keyColumns: Array.from({ length: 11 }, () => "Task") })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    await upsert({ rows: Array.from({ length: 100 }, () => ({ cells: Array.from({ length: 100 }, () => cell) })) });
    expect(requests).toHaveLength(1);
    expect((requests[0]!.body as { rows: unknown[] }).rows).toHaveLength(100);
  });

  it("clips one maximal row to its values byte budget so the row is still returned", async () => {
    const wide = Object.fromEntries(Array.from({ length: 50 }, (_v, c) => [`Col${c}`, Array.from({ length: 10 }, () => "é".repeat(500))]));
    const { fetch } = fakeFetch(() => ({ json: { items: [{ id: "i-1", name: "n", values: wide }, { id: "i-2", name: "m", values: { Task: "x" } }] } }));
    const result = await run(tools({ fetch }), "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc" }) as { results: Array<{ id: string; clipped?: boolean; values: JsonObject }>; truncated: boolean };
    expect(result.results.map((row) => row.id)).toEqual(["i-1", "i-2"]);
    expect(result.results[0]!.clipped).toBe(true);
    expect(Object.keys(result.results[0]!.values).length).toBeGreaterThan(0);
    expect(result.results[1]!.clipped).toBeUndefined();
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(coda.CODA_MAX_RESULT_BYTES);
    expect(result.truncated).toBe(false);
  });

  it("keeps a column named __proto__ as an own key of the row values", async () => {
    const { fetch } = fakeFetch(() => ({ text: "{\"items\":[{\"id\":\"i-1\",\"values\":{\"__proto__\":\"x\",\"Task\":\"a\"}}]}" }));
    const result = await run(tools({ fetch }), "coda_list_rows", { docId: "DOC1", tableIdOrName: "grid-abc" }) as { results: Array<{ values: JsonObject }> };
    const values = result.results[0]!.values;
    expect(Object.keys(values)).toEqual(["__proto__", "Task"]);
    expect(Object.hasOwn(values, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(values)).toBe(Object.prototype);
  });

  it("returns the records it has when maxPages stops the list before an unusable next page token", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [{ id: "d1", name: "a" }], nextPageToken: "https://evil.example/apis/v1/docs?pageToken=x" } }));
    const result = await run(tools({ fetch, maxPages: 1 }), "coda_list_docs") as { results: JsonObject[]; truncated: boolean };
    expect(result.results.map((r) => r.id)).toEqual(["d1"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(1);
  });
});

describe("in a run", () => {
  function deleteModel() {
    return scriptedModel({ id: "coda-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "coda_delete_row", arguments: { docId: "DOC1", tableIdOrName: "grid-abc", rowIdOrName: "i-row1" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Coda is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { requestId: "mutate:1" } }));
    const model = deleteModel();
    const output = await runAgent({ name: "Planner", model: model.id, tools: coda.createCodaTools({ token: TOKEN, fetch }) }, "Delete row i-row1.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "coda_delete_row", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool and calls Coda only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { requestId: "mutate:1", id: "i-row1" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = deleteModel();
    const denied = await runAgent({ name: "Planner", model: model.id, tools: coda.createCodaTools({ token: TOKEN, fetch }) }, "Delete row i-row1.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "coda_delete_row", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = deleteModel();
    const approved = await runAgent({ name: "Planner", model: model.id, tools: coda.createCodaTools({ token: TOKEN, fetch }) }, "Delete row i-row1.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["DELETE /apis/v1/docs/DOC1/tables/grid-abc/rows/i-row1"]);
  });
});
