import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as AirtableModule from "./airtable.js";
import type { AirtableFetch, AirtableToolName, AirtableToolsOptions } from "./airtable.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let airtable: typeof AirtableModule;
beforeEach(async () => {
  airtable ??= await import("./airtable.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-airtable-token";
const BASE = "app12345678901234";
const TBL = "tbl12345678901234";
const REC = "rec12345678901234";
const REC2 = "recabcdefghijklmn";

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
  const fetch: AirtableFetch = async (url, init) => {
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

function tools(options: Partial<AirtableToolsOptions> & { fetch: AirtableFetch }): Map<string, ToolDefinition> {
  return new Map(airtable.createAirtableTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: AirtableToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof AirtableModule.AirtableToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: AirtableToolName[] = ["airtable_list_bases", "airtable_get_base_schema", "airtable_list_records", "airtable_get_record"];
const WRITE_TOOLS: AirtableToolName[] = ["airtable_create_records", "airtable_update_records"];

const RECORD = { id: REC, createdTime: "2024-01-01T00:00:00.000Z", fields: { Name: "Ada", Age: 36 }, internal: "dropped" };

describe("createAirtableTools", () => {
  it("returns the read tools and the write tools, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<AirtableToolsOptions> = {}) => airtable.createAirtableTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "airtable_delete_records"]);
    expect(names({ allowDelete: true })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "airtable_delete_records"]);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("returns airtable_delete_records by default, behind approval, and drops it only with allowDelete: false", () => {
    const { fetch } = fakeFetch();
    const byDefault = airtable.createAirtableTools({ token: TOKEN, fetch });
    const remove = byDefault.find((tool) => tool.name === "airtable_delete_records");
    expect(remove).toBeDefined();
    expect(remove!.annotations).toMatchObject({ destructive: true, risk: "critical" });
    expect(remove!.annotations?.approval?.mode).not.toBe("never");
    expect(airtable.createAirtableTools({ token: TOKEN, fetch, allowDelete: false }).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(airtable.createAirtableTools({ token: TOKEN, fetch, readOnly: false }).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "airtable_delete_records"]);
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", async () => {
    const { fetch, requests } = fakeFetch();
    for (const option of ["readOnly", "allowDelete"] as const) {
      for (const value of ["true", "false", 1, 0, null, "distinctive-flag-value", {}]) {
        const options = { token: TOKEN, fetch, [option]: value } as unknown as AirtableToolsOptions;
        const error = await failure(() => airtable.createAirtableTools(options));
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe(`createAirtableTools: ${option} must be true or false.`);
      }
    }
    const withBadDelete = { token: TOKEN, fetch, readOnly: true, allowDelete: "yes" } as unknown as AirtableToolsOptions;
    expect(() => airtable.createAirtableTools(withBadDelete)).toThrow("createAirtableTools: allowDelete must be true or false.");
    expect(requests).toHaveLength(0);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    expect(() => airtable.createAirtableTools({ fetch })).toThrow(TypeError);
    expect(() => airtable.createAirtableTools({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => airtable.createAirtableTools({ token: bad, fetch }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", "https://api.airtable.com/v0", "https://user:pw@api.airtable.com", "https://api.airtable.com?x=1", "ftp://127.0.0.1"]) {
      const thrown = await failure(() => airtable.createAirtableTools({ token: TOKEN, fetch, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
      expect(thrown.message).not.toContain(TOKEN);
    }
    expect(() => airtable.createAirtableTools({ token: TOKEN, fetch, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(() => airtable.createAirtableTools({ token: TOKEN, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => airtable.createAirtableTools({ token: TOKEN, fetch, maxResults: airtable.AIRTABLE_MAX_RECORDS + 1 })).toThrow(TypeError);
    expect(() => airtable.createAirtableTools({ token: TOKEN, fetch, timeoutMs: 0 })).toThrow(TypeError);
  });

  it("sends the token only in the documented header to the Airtable API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { bases: [] } }));
    await run(tools({ fetch }), "airtable_list_bases");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe("https://api.airtable.com");
    expect(requests[0]!.url.pathname).toBe("/v0/meta/bases");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(airtable.AIRTABLE_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE"
      ? { json: { records: [{ id: REC, deleted: true }] } }
      : { json: { records: [RECORD], id: REC, fields: { Name: "Ada" } } });
    const map = tools({ fetch, allowDelete: true });
    await run(map, "airtable_list_records", { baseId: BASE, table: "My Table", fields: ["Name"], view: "Grid", filterByFormula: "{Age}>3", sort: [{ field: "Name", direction: "desc" }] });
    const list = requests[0]!;
    expect(list.method).toBe("GET");
    expect(list.url.pathname).toBe(`/v0/${BASE}/My%20Table`);
    expect(list.url.searchParams.getAll("fields[]")).toEqual(["Name"]);
    expect(list.url.searchParams.get("view")).toBe("Grid");
    expect(list.url.searchParams.get("filterByFormula")).toBe("{Age}>3");
    expect(list.url.searchParams.get("sort[0][field]")).toBe("Name");
    expect(list.url.searchParams.get("sort[0][direction]")).toBe("desc");
    await run(map, "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC });
    expect(requests[1]!.url.pathname).toBe(`/v0/${BASE}/${TBL}/${REC}`);
    await run(map, "airtable_create_records", { baseId: BASE, table: TBL, records: [{ fields: { Name: "Grace" } }] });
    expect(requests[2]).toMatchObject({ method: "POST", body: { records: [{ fields: { Name: "Grace" } }] } });
    expect(requests[2]!.headers["Content-Type"]).toBe("application/json");
    await run(map, "airtable_update_records", { baseId: BASE, table: TBL, records: [{ id: REC, fields: { Age: 37 } }] });
    expect(requests[3]).toMatchObject({ method: "PATCH", body: { records: [{ id: REC, fields: { Age: 37 } }] } });
    await run(map, "airtable_delete_records", { baseId: BASE, table: TBL, recordIds: [REC, REC2] });
    expect(requests[4]!.method).toBe("DELETE");
    expect(requests[4]!.url.searchParams.getAll("records[]")).toEqual([REC, REC2]);
  });

  it("returns whitelisted projections of bases, schemas and records", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/meta/bases")
      ? { json: { bases: [{ id: BASE, name: "CRM", permissionLevel: "create", extra: "x" }] } }
      : request.url.pathname.endsWith("/tables")
        ? { json: { tables: [{ id: TBL, name: "People", primaryFieldId: "fld1", secret: "x", fields: [{ id: "fld1", name: "Name", type: "singleLineText", options: { hidden: 1 } }], views: [{ id: "viw1", name: "Grid", type: "grid" }] }] } }
        : { json: { records: [RECORD] } });
    const map = tools({ fetch });
    expect(await run(map, "airtable_list_bases")).toEqual({ bases: [{ id: BASE, name: "CRM", permissionLevel: "create" }], truncated: false });
    expect(await run(map, "airtable_get_base_schema", { baseId: BASE })).toEqual({
      tables: [{ id: TBL, name: "People", primaryFieldId: "fld1", fields: [{ id: "fld1", name: "Name", type: "singleLineText" }], views: [{ id: "viw1", name: "Grid", type: "grid" }] }],
      truncated: false
    });
    const listed = await run(map, "airtable_list_records", { baseId: BASE, table: TBL });
    expect(listed).toEqual({ records: [{ id: REC, createdTime: RECORD.createdTime, fields: { Name: "Ada", Age: 36 } }], truncated: false });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = airtable.createAirtableTools({ token: TOKEN, fetch, allowDelete: true });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as AirtableToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
        expect(tool.annotations?.destructive).not.toBe(true);
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "airtable" });
    }
    expect(all.find((tool) => tool.name === "airtable_delete_records")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const pages = fakeFetch((_request, index) => ({ json: { records: [{ id: REC, fields: {} }, { id: REC2, fields: {} }], offset: `itr${index}/recX` } }));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "airtable_list_records", { baseId: BASE, table: TBL });
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("offset")).toBe("itr0/recX");
    expect(capped).toMatchObject({ truncated: true });
    expect((capped as { records: unknown[] }).records).toHaveLength(4);

    const limited = fakeFetch((_request, index) => ({ json: { records: [{ id: REC, fields: {} }, { id: REC2, fields: {} }], offset: `itr${index}/recX` } }));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "airtable_list_records", { baseId: BASE, table: TBL });
    expect((result as { records: unknown[] }).records).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });
    expect(limited.requests.length).toBeLessThanOrEqual(3);

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { records: [{ id: REC, fields: {} }], offset: "itr0/recX" } }
      : { json: { records: [{ id: REC2, fields: {} }] } });
    const complete = await run(tools({ fetch: done.fetch }), "airtable_list_records", { baseId: BASE, table: TBL });
    expect(done.requests).toHaveLength(2);
    expect(complete).toMatchObject({ truncated: false });
    expect((complete as { records: unknown[] }).records).toHaveLength(2);

    const hostile = fakeFetch(() => ({ json: { records: [], offset: "https://evil.example.com/steal?x=1" } }));
    const error = await failure(run(tools({ fetch: hostile.fetch }), "airtable_list_records", { baseId: BASE, table: TBL }));
    expect(error.code).toBe("invalid_response");
    expect(hostile.requests).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badBases = ["", "app/../x", `${BASE}x`, "app1234567890123", "tbl12345678901234", `${"a".repeat(5000)}`, "app12345678901?4"];
    for (const baseId of badBases) {
      expect((await failure(run(map, "airtable_get_base_schema", { baseId }))).code).toBe("invalid_input");
    }
    const badTables = ["", "..", ".", "a/b", "a\\b", "a?b", "a#b", "a%2Fb", "a\nb", "x".repeat(256)];
    for (const table of badTables) {
      expect((await failure(run(map, "airtable_list_records", { baseId: BASE, table }))).code).toBe("invalid_input");
    }
    const badRecords = ["", "rec/..", `${REC}/x`, "recshort", "tbl12345678901234", "rec12345678901?34"];
    for (const recordId of badRecords) {
      expect((await failure(run(map, "airtable_get_record", { baseId: BASE, table: TBL, recordId }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "airtable_delete_records", { baseId: BASE, table: TBL, recordIds: ["rec/.."] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_list_records", { baseId: BASE, table: TBL, view: "x".repeat(300) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_list_records", { baseId: BASE, table: TBL, filterByFormula: "x".repeat(5000) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_list_records", { baseId: BASE, table: TBL, sort: [{ field: "a", direction: "sideways" }] }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-row-Ada";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { error: { type: "AUTHENTICATION_REQUIRED", message: secret } }, "unauthorized", "AUTHENTICATION_REQUIRED"],
      [403, { error: { type: "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", message: secret } }, "forbidden", "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND"],
      [404, { error: "NOT_FOUND" }, "not_found", "NOT_FOUND"],
      [409, { error: { type: "CONFLICT", message: secret } }, "conflict", "CONFLICT"],
      [422, { error: { type: "INVALID_REQUEST_UNKNOWN", message: secret } }, "http_error", "INVALID_REQUEST_UNKNOWN"],
      [500, { error: { type: "bad type with spaces", message: secret } }, "http_error", undefined]
    ];
    for (const [status, json, code, airtableCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch, maxPages: 1 }), "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC }));
      expect(error).toBeInstanceOf(airtable.AirtableToolError);
      expect(error).toMatchObject({ code, status, airtableCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC }))).code).toBe("invalid_response");
    const dropped: AirtableFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    const network = await failure(run(tools({ fetch: dropped }), "airtable_list_bases"));
    expect(network.message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { error: { type: "RATE_LIMIT_REACHED" } }, headers: { "retry-after": "2" } } : { json: { id: REC, fields: {} } });
    const first = run(tools({ fetch: limited.fetch }), "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ id: REC });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : { json: { id: REC, fields: {} } });
    const second = run(tools({ fetch: huge.fetch }), "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ id: REC });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "airtable_get_record", { baseId: BASE, table: TBL, recordId: REC }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "airtable_create_records", { baseId: BASE, table: TBL, records: [{ fields: { a: 1 } }] }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "airtable_update_records", { baseId: BASE, table: TBL, records: [{ id: REC, fields: { a: 1 } }] }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { bases: [] } }));
    let count = 0;
    const map = new Map(airtable.createAirtableTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "airtable_list_bases");
    await run(map, "airtable_list_bases");
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const rejecting = new Map(airtable.createAirtableTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "airtable_list_bases"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => airtable.createAirtableTools(Object.create({ token: TOKEN, fetch }) as AirtableToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, fetch }) as AirtableToolsOptions;
    const names = airtable.createAirtableTools(inherited).map((tool) => tool.name);
    expect(names).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "airtable_delete_records"]);
    const map = tools({ fetch });
    const input = Object.create({ baseId: BASE, table: TBL }) as JsonObject;
    expect((await failure(run(map, "airtable_list_records", input))).code).toBe("invalid_input");
    const record = Object.create({ fields: { a: 1 } }) as JsonObject;
    expect((await failure(run(map, "airtable_create_records", { baseId: BASE, table: TBL, records: [record] }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "airtable-model", turns: [
      { toolCalls: [{ id: "call-1", name: "airtable_create_records", arguments: { baseId: BASE, table: TBL, records: [{ fields: { Name: "Grace" } }] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Airtable is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { records: [RECORD] } }));
    const model = createModel();
    const output = await runAgent({ name: "Ops", model: model.id, tools: airtable.createAirtableTools({ token: TOKEN, fetch }) }, "Add Grace.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "airtable_create_records", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = createModel();
    const approved = await runAgent({ name: "Ops", model: approvedModel.id, tools: airtable.createAirtableTools({ token: TOKEN, fetch }) }, "Add Grace.", {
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
    const error = await failure(run(tools({ fetch }), "airtable_list_bases", {}, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });

  it("create_records refuses more than ten records without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const eleven = Array.from({ length: 11 }, () => ({ fields: { a: 1 } }));
    expect((await failure(run(map, "airtable_create_records", { baseId: BASE, table: TBL, records: eleven }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_create_records", { baseId: BASE, table: TBL, records: [] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_update_records", { baseId: BASE, table: TBL, records: eleven.map(() => ({ id: REC, fields: { a: 1 } })) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_delete_records", { baseId: BASE, table: TBL, recordIds: eleven.map(() => REC) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "airtable_create_records", { baseId: BASE, table: TBL, records: [{ fields: { a: "x".repeat(200_000) } }] }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });
});

describe("loadAirtableRecords", () => {
  it("loadAirtableRecords returns one document per record with source and ids", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { records: [
      { id: REC, createdTime: "2024-01-01T00:00:00.000Z", fields: { Name: "Ada", Age: 36, Tags: ["a", "b"] } },
      { id: REC2, createdTime: "2024-01-02T00:00:00.000Z", fields: { Name: "Grace" } }
    ] } }));
    const documents = await airtable.loadAirtableRecords({ token: TOKEN, fetch, baseId: BASE, table: TBL, fields: ["Name", "Age"] });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.getAll("fields[]")).toEqual(["Name", "Age"]);
    expect(documents).toHaveLength(2);
    expect(documents[0]).toEqual({
      pageContent: "Name: Ada\nAge: 36",
      metadata: { source: `https://airtable.com/${BASE}/${TBL}/${REC}`, baseId: BASE, tableId: TBL, recordId: REC }
    });
    expect(documents[1]!.pageContent).toBe("Name: Grace");

    const byName = fakeFetch((request) => request.url.pathname.endsWith("/tables")
      ? { json: { tables: [{ id: TBL, name: "People", fields: [], views: [] }] } }
      : { json: { records: [{ id: REC, fields: { Name: "Ada" } }] } });
    const named = await airtable.loadAirtableRecords({ token: TOKEN, fetch: byName.fetch, baseId: BASE, table: "People" });
    expect(named[0]!.metadata).toMatchObject({ tableId: TBL, recordId: REC });
    expect(JSON.stringify(named)).not.toContain(TOKEN);
  });

  it("loadAirtableRecords throws truncated when the table holds more records than one load returns", async () => {
    const more = () => fakeFetch(() => ({ json: { records: [{ id: REC, fields: { Name: "Ada" } }, { id: REC2, fields: { Name: "Grace" } }], offset: "itr1/recX" } }));
    const cut = more();
    const error = await failure(airtable.loadAirtableRecords({ token: TOKEN, fetch: cut.fetch, baseId: BASE, table: TBL, maxResults: 2 }));
    expect(error).toBeInstanceOf(airtable.AirtableToolError);
    expect(error.code).toBe("truncated");
    expect(error.message).not.toContain(TOKEN);

    const short = more();
    expect((await failure(airtable.loadAirtableRecords({ token: TOKEN, fetch: short.fetch, baseId: BASE, table: TBL, maxResults: 2, maxRecords: 5 }))).code).toBe("truncated");

    const asked = more();
    const documents = await airtable.loadAirtableRecords({ token: TOKEN, fetch: asked.fetch, baseId: BASE, table: TBL, maxResults: 2, maxRecords: 2 });
    expect(documents.map((document) => document.metadata.recordId)).toEqual([REC, REC2]);
  });
});
