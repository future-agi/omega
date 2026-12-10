import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as SmartsheetModule from "./smartsheet.js";
import type { SmartsheetFetch, SmartsheetToolName, SmartsheetToolsOptions } from "./smartsheet.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let smartsheet: typeof SmartsheetModule;
beforeEach(async () => {
  smartsheet ??= await import("./smartsheet.js");
});

const TOKEN = "fixture-smartsheet-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: SmartsheetFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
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

function tools(options: Partial<SmartsheetToolsOptions> & { fetch: SmartsheetFetch }): Map<string, ToolDefinition> {
  return new Map(smartsheet.createSmartsheetTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: SmartsheetToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: SmartsheetToolName[] = [
  "smartsheet_list_sheets", "smartsheet_get_sheet", "smartsheet_get_row", "smartsheet_list_columns", "smartsheet_list_discussions"
];
const WRITE_TOOLS: SmartsheetToolName[] = ["smartsheet_add_rows", "smartsheet_update_rows", "smartsheet_add_comment"];
const DELETE_TOOLS: SmartsheetToolName[] = ["smartsheet_delete_rows"];

const SHEET = {
  id: 1001, name: "Launch tracker", totalRowCount: 3,
  columns: [
    { id: 2001, index: 0, title: "Task", type: "TEXT_NUMBER", primary: true, width: 150, systemColumnType: "AUTO_NUMBER" },
    { id: 2002, index: 1, title: "Status", type: "PICKLIST", options: ["Open", "Blocked"] }
  ],
  rows: [
    {
      id: 3001, rowNumber: 1, parentId: 3000, modifiedAt: "2026-01-02T00:00:00Z", createdBy: { email: "ada@example.com" },
      cells: [
        { columnId: 2001, value: "Write docs", displayValue: "Write docs", formula: "=1+1" },
        { columnId: 2002, value: { objectType: "MULTI_PICKLIST", values: ["a"] }, displayValue: "a" }
      ]
    }
  ]
};

describe("createSmartsheetTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", async () => {
    expect(() => smartsheet.createSmartsheetTools({})).toThrow(TypeError);
    expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => smartsheet.createSmartsheetTools({ token: "" })).toThrow(TypeError);
    for (const token of ["fixture token", "fixture-\u0000token", "fixture-é"]) {
      try {
        smartsheet.createSmartsheetTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      smartsheet.createSmartsheetTools({ token: TOKEN, maxResults: 5000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    const { fetch, requests } = fakeFetch();
    const map = new Map(smartsheet.createSmartsheetTools({ getToken: () => "bad token", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(map, "smartsheet_list_sheets")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toEqual([]);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const value of ["false", 0, 1, null, "true", {}]) {
      expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, readOnly: value } as unknown as SmartsheetToolsOptions), `readOnly ${String(value)}`).toThrow(TypeError);
      expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, allowDelete: value } as unknown as SmartsheetToolsOptions), `allowDelete ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "30", null]) {
      expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, timeoutMs: value } as unknown as SmartsheetToolsOptions), `timeoutMs ${String(value)}`).toThrow(TypeError);
    }
    expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], pageNumber: 1, totalPages: 1 } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true, region: "eu" }) as SmartsheetToolsOptions;
    expect(() => smartsheet.createSmartsheetTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, region: "eu" }) as SmartsheetToolsOptions, { token: TOKEN, fetch });
    const map = new Map(smartsheet.createSmartsheetTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("smartsheet_add_rows")).toBe(true);
    expect(map.has("smartsheet_delete_rows")).toBe(true);
    await run(map, "smartsheet_list_sheets", Object.assign(Object.create({ page: 7, pageSize: 3 }) as JsonObject, {}));
    expect(requests[0]!.url.hostname).toBe("api.smartsheet.com");
    expect(requests[0]!.url.searchParams.get("page")).toBe("1");
    expect(requests[0]!.url.searchParams.get("pageSize")).not.toBe("3");
    await expect(run(map, "smartsheet_get_row", Object.assign(Object.create({ sheetId: "1001", rowId: "3001" }) as JsonObject, {})))
      .rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("refuses a token longer than 4096 characters, from the options or from getToken, before any request", async () => {
    const long = "t".repeat(4097);
    expect(() => smartsheet.createSmartsheetTools({ token: long })).toThrow(TypeError);
    expect(() => smartsheet.createSmartsheetTools({ token: "t".repeat(4096) })).not.toThrow();
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], pageNumber: 1, totalPages: 1 } }));
    const map = new Map(smartsheet.createSmartsheetTools({ getToken: () => long, fetch }).map((tool) => [tool.name, tool]));
    await expect(run(map, "smartsheet_list_sheets")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toEqual([]);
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
    expect(map.get("smartsheet_delete_rows")!.annotations!.risk).toBe("critical");
    expect(map.get("smartsheet_add_comment")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({
      json: request.method === "GET" ? { data: [], pageNumber: 1, totalPages: 1 } : { result: [{ id: 3001, rowNumber: 1 }] }
    }));
    const map = tools({ fetch });
    await run(map, "smartsheet_list_sheets");
    await run(map, "smartsheet_add_rows", { sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "x" }] }] });
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.headers.Accept).toBe("application/json");
    expect(requests[0]!.headers["Content-Type"]).toBeUndefined();
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.smartsheet.com");
      expect(request.url.pathname.startsWith("/2.0/")).toBe(true);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.redirect).toBe("manual");
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, name: `Sheet ${i}`, accessLevel: "OWNER" }));
    const { fetch, requests } = fakeFetch((request) => {
      const size = Number(request.url.searchParams.get("pageSize"));
      return { json: { pageNumber: Number(request.url.searchParams.get("page")), pageSize: size, totalPages: 4, totalCount: 40, data: rows.slice(0, size) } };
    });
    const result = await run(tools({ fetch, maxResults: 4 }), "smartsheet_list_sheets", { pageSize: 100 }) as { data: unknown[]; nextPage: number | null; truncated?: boolean };
    expect(requests[0]!.url.searchParams.get("pageSize")).toBe("4");
    expect(result.data).toHaveLength(4);
    expect(result.nextPage).toBe(2);
    // A vendor that ignores pageSize cannot push more than maxResults records out, and the cut is marked.
    const loud = fakeFetch(() => ({ json: { pageNumber: 1, totalPages: 1, data: rows } }));
    const cut = await run(tools({ fetch: loud.fetch, maxResults: 4 }), "smartsheet_list_sheets") as { data: unknown[]; truncated?: boolean };
    expect(cut.data).toHaveLength(4);
    expect(cut.truncated).toBe(true);
    // The last page ends the cursor: the vendor repeats it past the end.
    const last = fakeFetch(() => ({ json: { pageNumber: 4, totalPages: 4, data: [] } }));
    expect(await run(tools({ fetch: last.fetch }), "smartsheet_list_sheets", { page: 4 })).toMatchObject({ nextPage: null });
    expect(last.requests[0]!.url.searchParams.get("page")).toBe("4");
    // get_sheet pages by totalRowCount, and a rowIds read is one fixed page.
    const sheet = fakeFetch(() => ({ json: { ...SHEET, totalRowCount: 250 } }));
    expect(await run(tools({ fetch: sheet.fetch, maxResults: 100 }), "smartsheet_get_sheet", { sheetId: "1001", pageSize: 100 })).toMatchObject({ nextPage: 2 });
    expect(await run(tools({ fetch: sheet.fetch, maxResults: 100 }), "smartsheet_get_sheet", { sheetId: "1001", pageSize: 100, page: 3 })).toMatchObject({ nextPage: null });
    expect(await run(tools({ fetch: sheet.fetch }), "smartsheet_get_sheet", { sheetId: "1001", rowIds: ["3001"] })).toMatchObject({ nextPage: null });
    const byRows = sheet.requests.at(-1)!;
    expect(byRows.url.searchParams.get("page")).toBe("1");
    expect(byRows.url.searchParams.get("pageSize")).toBe("100");
    expect(byRows.url.searchParams.get("rowIds")).toBe("3001");
    await expect(run(tools({ fetch: sheet.fetch }), "smartsheet_get_sheet", { sheetId: "1001", rowIds: ["3001"], page: 2 })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { pageNumber: 1, totalPages: 3, data: [{ id: 1, name: "A" }], nextPage: "https://attacker.example/2.0/sheets?page=2", next: "https://attacker.example/x" }
    }));
    const result = await run(tools({ fetch }), "smartsheet_list_sheets") as JsonObject;
    expect(result.nextPage).toBe(2);
    expect(JSON.stringify(result)).not.toContain("attacker");
    await run(tools({ fetch }), "smartsheet_list_sheets", { page: 2 });
    for (const request of requests) expect(request.url.origin).toBe("https://api.smartsheet.com");
    await expect(run(tools({ fetch }), "smartsheet_list_sheets", { page: "https://attacker.example" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(2);
  });

  it("smartsheet region label outside com/eu/au/gov is refused and the token appears only in the Authorization header", async () => {
    const hosts = { com: "api.smartsheet.com", eu: "api.smartsheet.eu", au: "api.smartsheet.au", gov: "api.smartsheetgov.com" } as const;
    for (const [region, host] of Object.entries(hosts)) {
      const { fetch, requests } = fakeFetch(() => ({ json: { data: [], pageNumber: 1, totalPages: 1 } }));
      await run(tools({ fetch, region }), "smartsheet_list_sheets");
      expect(requests[0]!.url.origin).toBe(`https://${host}`);
      expect(requests[0]!.url.pathname).toBe("/2.0/sheets");
      expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(requests[0]!.url.href).not.toContain(TOKEN);
    }
    const { fetch, requests } = fakeFetch();
    for (const region of ["us", "COM", "eu ", "api.smartsheet.com", "attacker.example/", "", 1, null, "eu@attacker.example"]) {
      expect(() => smartsheet.createSmartsheetTools({ token: TOKEN, fetch, region } as unknown as SmartsheetToolsOptions), `region ${String(region)}`).toThrow(TypeError);
    }
    expect(requests).toEqual([]);
  });
});

describe("read tools", () => {
  it("read tools project compact JSON", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/2.0/sheets") {
        return { json: { pageNumber: 1, pageSize: 50, totalPages: 1, totalCount: 1, data: [
          { id: 1001, name: "x".repeat(300), accessLevel: "OWNER", permalink: "https://app.smartsheet.com/sheets/abc", createdAt: "c", modifiedAt: "m", owner: "ada@example.com", version: 4 }
        ] } };
      }
      if (path === "/2.0/sheets/1001") return { json: SHEET };
      if (path === "/2.0/sheets/1001/rows/3001") return { json: { ...SHEET.rows[0], createdAt: "2026-01-01T00:00:00Z" } };
      if (path === "/2.0/sheets/1001/columns") {
        return { json: { pageNumber: 1, totalPages: 1, data: [{ ...SHEET.columns[1], hidden: false, primary: false, width: 90, tags: ["a"], options: Array.from({ length: 60 }, (_, i) => `o${i}`.padEnd(120, "z")) }] } };
      }
      return { json: { pageNumber: 1, totalPages: 1, data: [{
        id: 5001, title: "Why?", parentType: "ROW", parentId: 3001, commentCount: 1, lastCommentedAt: "t", accessLevel: "ADMIN",
        comments: [{ id: 6001, text: "hello", createdBy: { name: "Ada", email: "ada@example.com" }, createdAt: "t0", modifiedAt: "t1" }]
      }] } };
    });
    const map = tools({ fetch });
    const sheets = await run(map, "smartsheet_list_sheets") as { data: Array<Record<string, unknown>>; nextPage: unknown };
    expect(sheets.data[0]).toEqual({
      id: "1001", name: "x".repeat(200), accessLevel: "OWNER", permalink: "https://app.smartsheet.com/sheets/abc", createdAt: "c", modifiedAt: "m"
    });
    expect(sheets.nextPage).toBeNull();
    const sheet = await run(map, "smartsheet_get_sheet", { sheetId: "1001" }) as JsonObject;
    expect(sheet).toMatchObject({ id: "1001", name: "Launch tracker", totalRowCount: 3 });
    expect((sheet.columns as unknown[])[0]).toEqual({ id: "2001", index: 0, title: "Task", type: "TEXT_NUMBER", primary: true });
    const row0 = (sheet.rows as Array<Record<string, unknown>>)[0]!;
    expect(row0).toEqual({
      id: "3001", rowNumber: 1, parentId: "3000", modifiedAt: "2026-01-02T00:00:00Z",
      cells: [
        { columnId: "2001", value: "Write docs", displayValue: "Write docs" },
        { columnId: "2002", value: null, displayValue: "a" }
      ]
    });
    expect(JSON.stringify(sheet)).not.toContain("ada@example.com");
    const row = await run(map, "smartsheet_get_row", { sheetId: "1001", rowId: "3001" });
    expect(row).toMatchObject({ id: "3001", rowNumber: 1, parentId: "3000", createdAt: "2026-01-01T00:00:00Z" });
    const columns = await run(map, "smartsheet_list_columns", { sheetId: "1001" }) as { data: Array<{ options: string[] }> };
    expect(columns.data[0]!.options).toHaveLength(50);
    expect(columns.data[0]!.options[0]!.length).toBe(100);
    expect(columns.data[0]).toMatchObject({ id: "2002", index: 1, title: "Status", type: "PICKLIST", primary: false, hidden: false });
    expect(JSON.stringify(columns)).not.toContain("tags");
    const discussions = await run(map, "smartsheet_list_discussions", { sheetId: "1001", rowId: "3001" }) as { data: unknown[] };
    expect(discussions.data[0]).toEqual({
      id: "5001", title: "Why?", parentType: "ROW", parentId: "3001", commentCount: 1, lastCommentedAt: "t",
      comments: [{ id: "6001", text: "hello", createdBy: { name: "Ada" }, createdAt: "t0" }]
    });
    expect(JSON.stringify(discussions)).not.toContain("ada@example.com");
    const paths = requests.map((request) => `${request.method} ${request.url.pathname}${request.url.search}`);
    expect(paths[0]).toBe("GET /2.0/sheets?page=1&pageSize=25");
    expect(paths[1]).toBe("GET /2.0/sheets/1001?page=1&pageSize=25");
    expect(paths[2]).toBe("GET /2.0/sheets/1001/rows/3001");
    expect(paths[3]).toBe("GET /2.0/sheets/1001/columns?page=1&pageSize=25");
    expect(paths[4]).toBe("GET /2.0/sheets/1001/rows/3001/discussions?include=comments&page=1&pageSize=25");
  });

  it("refuses a response id that is not a safe integer", async () => {
    const { fetch } = fakeFetch(() => ({ text: '{"pageNumber":1,"totalPages":1,"data":[{"id":9007199254740993,"name":"A"}]}' }));
    await expect(run(tools({ fetch }), "smartsheet_list_sheets")).rejects.toThrow(/smartsheet_unsafe_id/);
  });

  it("a page cut to fit the size cap gives a continueWith that starts at the first dropped record, on any page", async () => {
    type Page = { rows?: Array<{ id: string }>; data?: Array<{ id: string }>; nextPage: number | null; truncated?: boolean; continueWith?: { page: number; pageSize: number } };
    const wideRow = (id: number) => ({
      id, rowNumber: id - 3000, cells: Array.from({ length: 50 }, (_, i) => ({ columnId: 2001 + i, value: "v".repeat(500), displayValue: "d".repeat(500) }))
    });
    const sheet = fakeFetch((request) => {
      const size = Number(request.url.searchParams.get("pageSize"));
      const start = (Number(request.url.searchParams.get("page")) - 1) * size;
      // 51 columns: the column cut does not move the row offset, so the continuation still holds.
      const columns = Array.from({ length: 51 }, (_, i) => ({ id: 2001 + i, index: i, title: `C${i}`, type: "TEXT_NUMBER" }));
      return { json: { ...SHEET, columns, totalRowCount: 250, rows: Array.from({ length: Math.max(0, Math.min(size, 250 - start)) }, (_, i) => wideRow(3001 + start + i)) } };
    });
    const map = tools({ fetch: sheet.fetch, maxResults: 100 });
    const second = await run(map, "smartsheet_get_sheet", { sheetId: "1001", page: 2, pageSize: 100 }) as Page;
    expect(second.truncated).toBe(true);
    expect(second.nextPage).toBeNull();
    expect(second.continueWith).toBeDefined();
    const kept = second.rows!.length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(100);
    const next = second.continueWith!;
    expect((next.page - 1) * next.pageSize).toBe(100 + kept);
    expect(new TextEncoder().encode(JSON.stringify(second)).length).toBeLessThanOrEqual(200_000);
    const after = await run(map, "smartsheet_get_sheet", { sheetId: "1001", page: next.page, pageSize: next.pageSize }) as Page;
    expect(sheet.requests[1]!.url.searchParams.get("page")).toBe(String(next.page));
    expect(sheet.requests[1]!.url.searchParams.get("pageSize")).toBe(String(next.pageSize));
    expect(after.rows![0]!.id).toBe(String(3001 + 100 + kept));
    // The same holds for discussions, whose comments make each record wide.
    const discussion = (id: number) => ({ id, title: "t", comments: Array.from({ length: 20 }, (_, i) => ({ id: id * 100 + i, text: "c".repeat(2000) })) });
    const talk = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page"));
      const size = Number(request.url.searchParams.get("pageSize"));
      const start = (page - 1) * size;
      return { json: { pageNumber: page, totalPages: Math.ceil(50 / size), data: Array.from({ length: Math.max(0, Math.min(size, 50 - start)) }, (_, i) => discussion(5001 + start + i)) } };
    });
    const talkMap = tools({ fetch: talk.fetch });
    const first = await run(talkMap, "smartsheet_list_discussions", { sheetId: "1001" }) as Page;
    expect(first.truncated).toBe(true);
    expect(first.nextPage).toBeNull();
    expect(first.continueWith).toBeDefined();
    const firstKept = first.data!.length;
    expect(firstKept).toBeGreaterThan(0);
    expect(firstKept).toBeLessThan(25);
    const more = first.continueWith!;
    expect((more.page - 1) * more.pageSize).toBe(firstKept);
    const rest = await run(talkMap, "smartsheet_list_discussions", { sheetId: "1001", page: more.page, pageSize: more.pageSize }) as Page;
    expect(rest.data![0]!.id).toBe(String(5001 + firstKept));
  });

  it("measures the size cap in UTF-8 bytes, not characters", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: 3001 + i, rowNumber: i + 1, cells: [2001, 2002, 2003].map((columnId) => ({ columnId, value: "\u754c".repeat(500) }))
    }));
    const { fetch } = fakeFetch(() => ({ json: { ...SHEET, totalRowCount: 100, rows } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "smartsheet_get_sheet", { sheetId: "1001", pageSize: 100 }) as { rows: unknown[]; truncated?: boolean };
    expect(result.truncated).toBe(true);
    expect(result.rows.length).toBeLessThan(100);
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(200_000);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (request.method === "DELETE") return { json: { message: "SUCCESS", resultCode: 0, result: [3001, 3002, 3003] } };
      if (path.endsWith("/comments")) return { json: { message: "SUCCESS", resultCode: 0, result: { id: 6002, discussionId: 5001, text: "t", createdAt: "ts", createdBy: { email: "a@b.c" } } } };
      if (path.endsWith("/discussions")) return { json: { message: "SUCCESS", resultCode: 0, result: { id: 5002, title: "t", comments: [{ id: 6003, createdAt: "ts2" }] } } };
      if (request.method === "PUT") return { json: { message: "SUCCESS", resultCode: 0, result: [{ id: 3001, rowNumber: 1, modifiedAt: "m", cells: [{ value: "leak" }] }] } };
      return { json: { message: "SUCCESS", resultCode: 0, result: [{ id: 3010, rowNumber: 4, cells: [{ value: "leak" }] }, { id: 3011, rowNumber: 5 }] } };
    });
    const map = tools({ fetch });
    const added = await run(map, "smartsheet_add_rows", {
      sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "Ship" }, { columnId: "2002", value: "Blocked" }] }, { cells: [{ columnId: "2001", value: 5 }, { columnId: "2002", value: true }] }]
    });
    expect(added).toEqual({ rows: [{ id: "3010", rowNumber: 4 }, { id: "3011", rowNumber: 5 }] });
    await run(map, "smartsheet_add_rows", { sheetId: "1001", toTop: true, rows: [{ cells: [{ columnId: "2001", value: "First" }] }] });
    const updated = await run(map, "smartsheet_update_rows", { sheetId: "1001", rows: [{ rowId: "3001", cells: [{ columnId: "2002", value: "Open" }] }] });
    expect(updated).toEqual({ rows: [{ id: "3001", rowNumber: 1, modifiedAt: "m" }] });
    expect(await run(map, "smartsheet_add_comment", { sheetId: "1001", discussionId: "5001", text: "Reply" })).toEqual({ discussionId: "5001", commentId: "6002", createdAt: "ts" });
    expect(await run(map, "smartsheet_add_comment", { sheetId: "1001", rowId: "3001", text: "New on row" })).toEqual({ discussionId: "5002", commentId: "6003", createdAt: "ts2" });
    await run(map, "smartsheet_add_comment", { sheetId: "1001", text: "On sheet" });
    expect(await run(map, "smartsheet_delete_rows", { sheetId: "1001", rowIds: ["3001", "3002"] })).toEqual({ deletedRowIds: ["3001", "3002", "3003"] });
    const seen = requests.map((request) => `${request.method} ${request.url.pathname}${request.url.search}`);
    expect(seen).toEqual([
      "POST /2.0/sheets/1001/rows",
      "POST /2.0/sheets/1001/rows",
      "PUT /2.0/sheets/1001/rows",
      "POST /2.0/sheets/1001/discussions/5001/comments",
      "POST /2.0/sheets/1001/rows/3001/discussions",
      "POST /2.0/sheets/1001/discussions",
      "DELETE /2.0/sheets/1001/rows?ids=3001%2C3002&ignoreRowsNotFound=false"
    ]);
    expect(requests[0]!.body).toEqual([
      { toBottom: true, cells: [{ columnId: 2001, value: "Ship" }, { columnId: 2002, value: "Blocked" }] },
      { toBottom: true, cells: [{ columnId: 2001, value: 5 }, { columnId: 2002, value: true }] }
    ]);
    expect(requests[1]!.body).toEqual([{ toTop: true, cells: [{ columnId: 2001, value: "First" }] }]);
    expect(requests[2]!.body).toEqual([{ id: 3001, cells: [{ columnId: 2002, value: "Open" }] }]);
    expect(requests[3]!.body).toEqual({ text: "Reply" });
    expect(requests[4]!.body).toEqual({ comment: { text: "New on row" } });
    expect(requests[5]!.body).toEqual({ comment: { text: "On sheet" } });
    expect(requests[6]!.body).toBeUndefined();
    expect(requests[6]!.headers["Content-Type"]).toBeUndefined();
    const everything = JSON.stringify(requests.map((request) => request.url.search + JSON.stringify(request.body ?? null)));
    for (const never of ["allowPartialSuccess", "overrideValidation", "overrideFormat", "strict", "formula", "includeAll"]) expect(everything).not.toContain(never);
  });

  it("smartsheet delete_rows joins hand-checked row ids into ids= and is absent when allowDelete is false", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: [3001, 3002] } }));
    expect(tools({ fetch, allowDelete: false }).has("smartsheet_delete_rows")).toBe(false);
    const map = tools({ fetch });
    await run(map, "smartsheet_delete_rows", { sheetId: "1001", rowIds: ["3001", "3002", "3001"] });
    expect(requests[0]!.url.searchParams.get("ids")).toBe("3001,3002");
    expect(requests[0]!.url.searchParams.get("ignoreRowsNotFound")).toBe("false");
    for (const rowIds of [[], ["3001,3002"], ["03001"], ["3001", ""], Array.from({ length: 26 }, (_, i) => String(3000 + i)), "3001", [3001]]) {
      await expect(run(map, "smartsheet_delete_rows", { sheetId: "1001", rowIds } as unknown as JsonObject), JSON.stringify(rowIds)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(1);
  });

  it("refuses cell values and rows the connector does not send, without calling Smartsheet", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const cell = (extra: JsonObject): JsonObject => ({ sheetId: "1001", rows: [{ cells: [{ columnId: "2001", ...extra }] }] });
    for (const bad of [
      cell({ value: "=SUM(1)" }), cell({ value: "" }), cell({ value: "x".repeat(4001) }), cell({ value: Number.POSITIVE_INFINITY }),
      cell({ value: null }), cell({ value: { a: 1 } }), cell({}), cell({ value: "x", formula: "=1" }), cell({ value: "x", hyperlink: { url: "https://a.example" } }),
      cell({ value: "x", objectValue: "y" }), cell({ value: "x", format: ",,,," }),
      { sheetId: "1001", rows: [] },
      { sheetId: "1001", rows: Array.from({ length: 26 }, () => ({ cells: [{ columnId: "2001", value: "x" }] })) },
      { sheetId: "1001", rows: [{ cells: Array.from({ length: 51 }, (_, i) => ({ columnId: String(2000 + i + 1), value: "x" })) }] },
      { sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "a" }, { columnId: "2001", value: "b" }] }] },
      { sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "a" }], parentId: "1" }] },
      { sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "a" }], locked: true }] },
      { sheetId: "1001", rows: [{ cells: [] }] }
    ] as JsonObject[]) {
      await expect(run(map, "smartsheet_add_rows", bad), JSON.stringify(bad).slice(0, 80)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of [
      { sheetId: "1001", rows: [{ rowId: "3001", cells: [{ columnId: "2001", value: "x" }] }, { rowId: "3001", cells: [{ columnId: "2001", value: "y" }] }] },
      { sheetId: "1001", rows: [{ cells: [{ columnId: "2001", value: "x" }] }] },
      { sheetId: "1001", rows: [{ rowId: "3001", cells: [{ columnId: "2001", value: "x" }], indent: 1 }] }
    ] as JsonObject[]) {
      await expect(run(map, "smartsheet_update_rows", bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of [
      { sheetId: "1001", text: "" }, { sheetId: "1001", text: "x".repeat(4001) },
      { sheetId: "1001", text: "hi", rowId: "3001", discussionId: "5001" }
    ] as JsonObject[]) {
      await expect(run(map, "smartsheet_add_comment", bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
  });
});

describe("input validation", () => {
  it("refuses an id or name that could change the request path, without calling Smartsheet", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const id of ["../2", "10/01", "1001?x=1", "1001#", "1001%2F", "1e3", "1001 ", " 1001", "-1", "+1", "0x10", "١٢٣", "", "1001\n", "1001/../rows"]) {
      await expect(run(map, "smartsheet_get_sheet", { sheetId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "smartsheet_get_row", { sheetId: "1001", rowId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "smartsheet_list_columns", { sheetId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "smartsheet_list_discussions", { sheetId: "1001", rowId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "smartsheet_add_comment", { sheetId: "1001", text: "x", discussionId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const bad of [1001, null, true, {}, ["1001"]]) {
      await expect(run(map, "smartsheet_get_sheet", { sheetId: bad } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "smartsheet_get_sheet", { sheetId: "1001", columnIds: ["2001", "2,2"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "smartsheet_get_sheet", { sheetId: "1001", columnIds: Array.from({ length: 21 }, (_, i) => String(2001 + i)) })).rejects.toMatchObject({ code: "invalid_input" });
    for (const bad of [{ page: 0 }, { page: 1001 }, { page: 1.5 }, { page: "1" }, { pageSize: 0 }, { pageSize: 101 }, { pageSize: 1.5 }]) {
      await expect(run(map, "smartsheet_list_sheets", bad as JsonObject), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "smartsheet_list_discussions", { sheetId: "1001", pageSize: 51 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
  });

  it("refuses an empty columnIds or rowIds list before any request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: SHEET }));
    const map = tools({ fetch });
    await expect(run(map, "smartsheet_get_sheet", { sheetId: "1001", rowIds: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "smartsheet_get_sheet", { sheetId: "1001", columnIds: [] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
    const schema = map.get("smartsheet_get_sheet")!.inputSchema as unknown as { properties: Record<string, { minItems?: number }> };
    expect(schema.properties.rowIds!.minItems).toBe(1);
    expect(schema.properties.columnIds!.minItems).toBe(1);
  });

  it("smartsheet refuses a sheetId with a comma, a leading zero or more than 16 digits before any fetch", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const sheetId of ["1,2", "01001", "0", "12345678901234567", "9007199254740992", "99999999999999999999999999999999", "9".repeat(5000)]) {
      await expect(run(map, "smartsheet_get_sheet", { sheetId }), sheetId.slice(0, 20)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "smartsheet_add_rows", { sheetId, rows: [{ cells: [{ columnId: "2001", value: "x" }] }] })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
    const ok = fakeFetch(() => ({ json: SHEET }));
    await run(tools({ fetch: ok.fetch }), "smartsheet_get_sheet", { sheetId: "9007199254740991" });
    expect(ok.requests[0]!.url.pathname).toBe("/2.0/sheets/9007199254740991");
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases = [
      { status: 401, errorCode: 1002, code: "unauthorized" },
      { status: 403, errorCode: 1004, code: "forbidden" },
      { status: 404, errorCode: 1006, code: "not_found" },
      { status: 429, errorCode: 4003, code: "rate_limited" },
      { status: 500, errorCode: 4002, code: "http_error" }
    ];
    for (const item of cases) {
      const { fetch, requests } = fakeFetch(() => ({
        status: item.status,
        json: { errorCode: item.errorCode, message: `secret message ${TOKEN} Launch tracker`, refId: "ref-abc", detail: { why: "private" } }
      }));
      const error = await run(tools({ fetch }), "smartsheet_get_sheet", { sheetId: "1001" }).catch((e: unknown) => e) as SmartsheetModule.SmartsheetToolError;
      expect(error).toBeInstanceOf(smartsheet.SmartsheetToolError);
      expect(error).toMatchObject({ code: item.code, status: item.status, errorCode: item.errorCode });
      expect(error.message).toContain(`smartsheet_http_${item.status}`);
      expect(error.message).toContain(String(item.errorCode));
      for (const leak of ["secret message", TOKEN, "ref-abc", "private", "Launch tracker", "1001"]) expect(error.message).not.toContain(leak);
      expect(requests).toHaveLength(1);
    }
    const odd = fakeFetch(() => ({ status: 400, json: { errorCode: "1006; drop table", message: "m" } }));
    const error = await run(tools({ fetch: odd.fetch }), "smartsheet_list_sheets").catch((e: unknown) => e) as SmartsheetModule.SmartsheetToolError;
    expect(error).toMatchObject({ code: "http_error", status: 400, errorCode: undefined });
    expect(error.message).not.toContain("drop table");
    const html = fakeFetch(() => ({ status: 502, text: "<html>bad gateway</html>" }));
    expect(await run(tools({ fetch: html.fetch }), "smartsheet_list_sheets").catch((e: unknown) => e)).toMatchObject({ code: "http_error", status: 502 });
    const redirect = fakeFetch(() => ({ status: 302, text: "" }));
    expect(await run(tools({ fetch: redirect.fetch }), "smartsheet_list_sheets").catch((e: unknown) => e)).toMatchObject({ code: "http_error", status: 302 });
    expect(redirect.requests).toHaveLength(1);
    const garbled = fakeFetch(() => ({ text: "not json" }));
    expect(await run(tools({ fetch: garbled.fetch }), "smartsheet_list_sheets").catch((e: unknown) => e)).toMatchObject({ code: "invalid_response" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], pageNumber: 1, totalPages: 1 } }));
    let n = 0;
    const getToken = vi.fn(() => `fixture-token-${++n}`);
    const map = new Map(smartsheet.createSmartsheetTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "smartsheet_list_sheets");
    await run(map, "smartsheet_list_sheets");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(smartsheet.createSmartsheetTools({ getToken: async () => { throw new Error(`vault says no ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "smartsheet_list_sheets").catch((e: unknown) => e) as SmartsheetModule.SmartsheetToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const map = tools({ fetch });
    await expect(run(map, "smartsheet_list_sheets", {}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    await expect(run(map, "smartsheet_add_comment", { sheetId: "1001", text: "x" }, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toEqual([]);
  });

  it("times out a request that never answers", async () => {
    const hang: SmartsheetFetch = () => new Promise(() => undefined);
    const map = new Map(smartsheet.createSmartsheetTools({ token: TOKEN, fetch: hang, timeoutMs: 20 }).map((tool) => [tool.name, tool]));
    await expect(run(map, "smartsheet_list_sheets")).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("in a run", () => {
  function commentModel() {
    return scriptedModel({ id: "smartsheet-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "smartsheet_add_comment", arguments: { sheetId: "1001", rowId: "3001", text: "Blocked on legal." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Smartsheet is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: { id: 5002, comments: [{ id: 6003, createdAt: "t" }] } } }));
    const model = commentModel();
    const output = await runAgent({ name: "Tracker", model: model.id, tools: smartsheet.createSmartsheetTools({ token: TOKEN, fetch }) }, "Comment on row 3001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "smartsheet_add_comment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the comment's critical risk, and calls Smartsheet only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { result: { id: 5002, comments: [{ id: 6003, createdAt: "t" }] } } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = commentModel();
    const denied = await runAgent({ name: "Tracker", model: model.id, tools: smartsheet.createSmartsheetTools({ token: TOKEN, fetch }) }, "Comment on row 3001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "smartsheet_add_comment", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    model = commentModel();
    const approved = await runAgent({ name: "Tracker", model: model.id, tools: smartsheet.createSmartsheetTools({ token: TOKEN, fetch }) }, "Comment on row 3001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { discussionId: "5002", commentId: "6003" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { pageNumber: 1, totalPages: 1, data: [{ id: 1001, name: "Launch tracker" }] } }));
    const model = scriptedModel({ id: "smartsheet-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "smartsheet_list_sheets", arguments: {} }] },
      "Listed."
    ] });
    const output = await runAgent({ name: "Tracker", model: model.id, tools: smartsheet.createSmartsheetTools({ token: TOKEN, fetch, readOnly: true }) }, "List sheets.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { data: [{ id: "1001", name: "Launch tracker" }] } });
    expect(requests).toHaveLength(1);
  });
});
