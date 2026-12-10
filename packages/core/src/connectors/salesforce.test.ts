import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as SalesforceModule from "./salesforce.js";
import type { SalesforceFetch, SalesforceToolName, SalesforceToolsOptions } from "./salesforce.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let salesforce: typeof SalesforceModule;
beforeEach(async () => {
  salesforce ??= await import("./salesforce.js");
});

const TOKEN = "fixture-salesforce-token";
const INSTANCE = "https://example.my.salesforce.com";
const ACCOUNT_ID = "001000000000001AAA";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly raw: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: SalesforceFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      raw: url,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined && status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function build(options: Partial<SalesforceToolsOptions> & { fetch: SalesforceFetch }): ToolDefinition[] {
  return salesforce.createSalesforceTools({ instanceUrl: INSTANCE, token: TOKEN, ...options });
}

function tools(options: Partial<SalesforceToolsOptions> & { fetch: SalesforceFetch }): Map<string, ToolDefinition> {
  return new Map(build(options).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: SalesforceToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: SalesforceToolName[] = [
  "salesforce_query", "salesforce_search", "salesforce_list_objects", "salesforce_describe_object", "salesforce_get_record"
];
const WRITE_TOOLS: SalesforceToolName[] = ["salesforce_create_record", "salesforce_update_record"];

async function failure(work: Promise<unknown>): Promise<InstanceType<typeof SalesforceModule.SalesforceToolError>> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(salesforce.SalesforceToolError);
    return error as InstanceType<typeof SalesforceModule.SalesforceToolError>;
  }
  throw new Error("expected the call to fail");
}

describe("createSalesforceTools", () => {
  it("returns five read tools and three write tools by default, two without delete when allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect(build({ fetch }).map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "salesforce_delete_record"].sort());
    expect(build({ fetch, allowDelete: false }).map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect(build({ fetch, readOnly: true, allowDelete: true }).map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    const { fetch } = fakeFetch();
    expect(() => salesforce.createSalesforceTools({ instanceUrl: INSTANCE, fetch })).toThrow(TypeError);
    expect(() => salesforce.createSalesforceTools({ instanceUrl: INSTANCE, fetch, token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    let message = "";
    try {
      salesforce.createSalesforceTools({ instanceUrl: INSTANCE, fetch, token: `${TOKEN} bad`, apiVersion: "v1" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe("");
    expect(message).not.toContain(TOKEN);
    expect(() => build({ fetch, apiVersion: "62" })).toThrow(TypeError);
    expect(() => build({ fetch, apiVersion: "v62.0/../x" })).toThrow(TypeError);
    expect(() => build({ fetch, maxRecords: 0 })).toThrow(TypeError);
    expect(() => build({ fetch, maxRecords: 2001 })).toThrow(TypeError);
    expect(() => build({ fetch, maxPages: 0 })).toThrow(TypeError);
    expect(() => build({ fetch, timeoutMs: -1 })).toThrow(TypeError);
    expect(() => build({ fetch, apiVersion: salesforce.SALESFORCE_DEFAULT_API_VERSION })).not.toThrow();
    expect(salesforce.SALESFORCE_DEFAULT_API_VERSION).toMatch(/^v\d+\.\d$/);
    expect(salesforce.SALESFORCE_MAX_RECORDS).toBe(2000);
    expect(salesforce.SALESFORCE_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("refuses an instanceUrl that is not an https origin", () => {
    const { fetch } = fakeFetch();
    for (const instanceUrl of [
      "http://example.my.salesforce.com", "https://example.my.salesforce.com/path", "https://example.my.salesforce.com/?a=1",
      "https://user:pass@example.my.salesforce.com", "example.my.salesforce.com", "", "https://example.my.salesforce.com#frag", "ftp://example.my.salesforce.com"
    ]) {
      expect(() => salesforce.createSalesforceTools({ instanceUrl, token: TOKEN, fetch }), instanceUrl).toThrow(TypeError);
    }
    expect(() => salesforce.createSalesforceTools({ instanceUrl: `${INSTANCE}/`, token: TOKEN, fetch })).not.toThrow();
    expect(() => salesforce.createSalesforceTools({ token: TOKEN, fetch } as unknown as SalesforceToolsOptions)).toThrow(TypeError);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    for (const tool of build({ fetch, allowDelete: true })) {
      const a = tool.annotations!;
      if (READ_TOOLS.includes(tool.name as SalesforceToolName)) {
        expect(a).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(a.destructive).toBe(true);
        expect(a.openWorld).toBe(true);
        expect(["high", "critical"]).toContain(a.risk);
        expect(a.readOnly).not.toBe(true);
        expect(a.approval?.mode).not.toBe("never");
      }
      expect(a.auth?.length).toBeGreaterThan(0);
      expect(a.dataClasses?.length).toBeGreaterThan(0);
    }
    expect(build({ fetch, allowDelete: true }).find((t) => t.name === "salesforce_delete_record")!.annotations!.risk).toBe("critical");
  });
});

describe("read tools", () => {
  it("query sends the token only in the Authorization header to the pinned API version path", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { totalSize: 1, done: true, records: [{ attributes: { type: "Account", url: "/x" }, Id: ACCOUNT_ID, Name: "Acme" }] } }));
    const result = await run(tools({ fetch }), "salesforce_query", { soql: "SELECT Id, Name FROM Account WHERE Name = 'A&B'" });
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin).toBe(INSTANCE);
    expect(request.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/query`);
    expect(request.url.searchParams.get("q")).toBe("SELECT Id, Name FROM Account WHERE Name = 'A&B'");
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.raw).not.toContain(TOKEN);
    expect(JSON.stringify(Object.entries(request.headers).filter(([k]) => k !== "Authorization"))).not.toContain(TOKEN);
    expect(result).toEqual({ totalSize: 1, done: true, truncated: false, records: [{ attributes: { type: "Account" }, Id: ACCOUNT_ID, Name: "Acme" }] });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    await run(tools({ fetch, apiVersion: "v59.0", instanceUrl: `${INSTANCE}/` }), "salesforce_query", { soql: "SELECT Id FROM Account" });
    expect(requests[1]!.url.pathname).toBe("/services/data/v59.0/query");
  });

  it("query follows same-origin nextRecordsUrl up to maxPages and maxRecords and marks truncated", async () => {
    const rec = (n: number) => ({ attributes: { type: "Contact" }, Id: `003${String(n).padStart(12, "0")}AAA` });
    const pages = new Map<string, unknown>([
      ["/query", { totalSize: 7, done: false, nextRecordsUrl: "/services/data/v62.0/query/01gXX-2000", records: [rec(1), rec(2), rec(3)] }],
      ["/query/01gXX-2000", { totalSize: 7, done: false, nextRecordsUrl: "/services/data/v62.0/query/01gXX-4000", records: [rec(4), rec(5), rec(6)] }],
      ["/query/01gXX-4000", { totalSize: 7, done: true, records: [rec(7)] }]
    ]);
    const answer = (request: Recorded) => ({ json: pages.get(request.url.pathname.replace(/^\/services\/data\/v\d+\.\d/, "")) });
    const all = fakeFetch(answer);
    const full = (await run(tools({ fetch: all.fetch }), "salesforce_query", { soql: "SELECT Id FROM Contact" })) as { records: unknown[]; truncated: boolean; done: boolean; totalSize: number };
    expect(all.requests).toHaveLength(3);
    expect(all.requests[1]!.url.pathname).toBe("/services/data/v62.0/query/01gXX-2000");
    expect(all.requests[1]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(full).toMatchObject({ totalSize: 7, done: true, truncated: false });
    expect(full.records).toHaveLength(7);

    const byPages = fakeFetch(answer);
    const two = (await run(tools({ fetch: byPages.fetch, maxPages: 2 }), "salesforce_query", { soql: "SELECT Id FROM Contact" })) as typeof full;
    expect(byPages.requests).toHaveLength(2);
    expect(two.records).toHaveLength(6);
    expect(two).toMatchObject({ done: false, truncated: true });

    const byRecords = fakeFetch(answer);
    const four = (await run(tools({ fetch: byRecords.fetch }), "salesforce_query", { soql: "SELECT Id FROM Contact", maxRecords: 4 })) as typeof full;
    expect(four.records).toHaveLength(4);
    expect(four.truncated).toBe(true);
    const capped = fakeFetch(answer);
    const three = (await run(tools({ fetch: capped.fetch, maxRecords: 3 }), "salesforce_query", { soql: "SELECT Id FROM Contact", maxRecords: 500 })) as typeof full;
    expect(three.records).toHaveLength(3);
    expect(three.truncated).toBe(true);
  });

  it("query refuses a nextRecordsUrl on another origin or outside /services/data/", async () => {
    for (const next of [
      "https://evil.example.com/services/data/v62.0/query/01g-2000", "//evil.example.com/services/data/v62.0/query/x",
      "/other/path", "/services/data/../../secret", "services/data/v62.0/query/x", `${INSTANCE}.evil.example.com/services/data/v62.0/query/x`,
      "/services/data/v62.0/query/%2e%2e/x", "/services/dataX/v62.0/query/x"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { totalSize: 5, done: false, nextRecordsUrl: next, records: [{ Id: ACCOUNT_ID }] } }));
      const error = await failure(run(tools({ fetch }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
      expect(error.code, next).toBe("invalid_response");
      expect(requests, next).toHaveLength(1);
      expect(error.message).not.toContain("evil");
    }
  });

  it("search, list_objects and describe_object project compact JSON without attributes", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/search")) return { json: { searchRecords: [{ attributes: { type: "Account", url: "/u" }, Id: ACCOUNT_ID, Name: "Acme" }] } };
      if (request.url.pathname.endsWith("/sobjects")) {
        return { json: { encoding: "UTF-8", maxBatchSize: 200, sobjects: [
          { name: "Account", label: "Account", custom: false, queryable: true, createable: true, updateable: true, deletable: true, urls: { x: "y" }, keyPrefix: "001" },
          { name: "Thing__c", label: "Thing", custom: true, queryable: true, createable: false, updateable: false, deletable: false }
        ] } };
      }
      return { json: { name: "Account", label: "Account", custom: false, urls: { a: "b" }, childRelationships: [{ x: 1 }], fields: [
        { name: "Id", label: "Account ID", type: "id", nillable: false, createable: false, updateable: false, length: 18, referenceTo: [], picklistValues: [], extra: "x" },
        { name: "Type", label: "Type", type: "picklist", nillable: true, createable: true, updateable: true, length: 40, referenceTo: [], picklistValues: [{ value: "Customer", label: "Customer", active: true, validFor: null }] },
        { name: "OwnerId", label: "Owner", type: "reference", nillable: false, createable: true, updateable: true, length: 18, referenceTo: ["User"], picklistValues: [] }
      ] } };
    });
    const map = tools({ fetch });
    const found = await run(map, "salesforce_search", { sosl: "FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)" });
    expect(requests[0]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/search`);
    expect(requests[0]!.url.searchParams.get("q")).toBe("FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)");
    expect(found).toEqual({ records: [{ attributes: { type: "Account" }, Id: ACCOUNT_ID, Name: "Acme" }], truncated: false });

    const objects = (await run(map, "salesforce_list_objects")) as { sobjects: unknown[]; truncated: boolean };
    expect(requests[1]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects`);
    expect(objects.truncated).toBe(false);
    expect(objects.sobjects).toEqual([
      { name: "Account", label: "Account", custom: false, queryable: true, createable: true, updateable: true, deletable: true },
      { name: "Thing__c", label: "Thing", custom: true, queryable: true, createable: false, updateable: false, deletable: false }
    ]);

    const described = (await run(map, "salesforce_describe_object", { sobject: "Account" })) as { name: string; fields: JsonObject[]; truncated: boolean };
    expect(requests[2]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects/Account/describe`);
    expect(described.name).toBe("Account");
    expect(described.truncated).toBe(false);
    expect(described.fields).toHaveLength(3);
    expect(described.fields[1]).toMatchObject({ name: "Type", type: "picklist", nillable: true, picklistValues: ["Customer"] });
    expect(described.fields[2]).toMatchObject({ name: "OwnerId", referenceTo: ["User"] });
    const text = JSON.stringify([found, objects, described]);
    expect(text).not.toContain("urls");
    expect(text).not.toContain("childRelationships");
    expect(text).not.toContain("keyPrefix");
    expect(text).not.toContain("/u");
  });

  it("get_record encodes the path and passes the fields list", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { attributes: { type: "Custom__c", url: "/z" }, Id: ACCOUNT_ID, Name: "Acme", Owner: { attributes: { type: "User", url: "/q" }, Name: "Ann" } } }));
    const result = await run(tools({ fetch }), "salesforce_get_record", { sobject: "Custom__c", id: ACCOUNT_ID, fields: ["Id", "Name", "Owner.Name"] });
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects/Custom__c/${ACCOUNT_ID}`);
    expect(requests[0]!.url.searchParams.get("fields")).toBe("Id,Name,Owner.Name");
    expect(result).toEqual({ attributes: { type: "Custom__c" }, Id: ACCOUNT_ID, Name: "Acme", Owner: { attributes: { type: "User" }, Name: "Ann" } });
    await run(tools({ fetch }), "salesforce_get_record", { sobject: "Account", id: ACCOUNT_ID });
    expect(requests[1]!.url.search).toBe("");
  });
});

describe("write tools", () => {
  it("create, update and delete send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "POST") return { status: 201, json: { id: ACCOUNT_ID, success: true, errors: [] } };
      return { status: 204 };
    });
    const map = tools({ fetch, allowDelete: true });
    const created = await run(map, "salesforce_create_record", { sobject: "Account", fields: { Name: "Acme", NumberOfEmployees: 5, Active__c: true, Notes__c: null, Tags__c: ["a", "b"] } });
    expect(created).toEqual({ id: ACCOUNT_ID, success: true });
    expect(requests[0]).toMatchObject({ method: "POST", body: { Name: "Acme", NumberOfEmployees: 5, Active__c: true, Notes__c: null, Tags__c: ["a", "b"] } });
    expect(requests[0]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects/Account`);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);

    const updated = await run(map, "salesforce_update_record", { sobject: "Account", id: ACCOUNT_ID, fields: { Name: "Acme 2" } });
    expect(updated).toEqual({ updated: true });
    expect(requests[1]).toMatchObject({ method: "PATCH", body: { Name: "Acme 2" } });
    expect(requests[1]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects/Account/${ACCOUNT_ID}`);

    const deleted = await run(map, "salesforce_delete_record", { sobject: "Account", id: ACCOUNT_ID });
    expect(deleted).toEqual({ deleted: true });
    expect(requests[2]).toMatchObject({ method: "DELETE", body: undefined });
    expect(requests[2]!.url.pathname).toBe(`/services/data/${salesforce.SALESFORCE_DEFAULT_API_VERSION}/sobjects/Account/${ACCOUNT_ID}`);
  });
});

describe("validation", () => {
  it("refuses an sObject name, record id or field name that could change the request path, without calling Salesforce", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badNames = ["", "../Account", "Account/describe", "Account?x=1", "1Account", "Acc ount", "Account%2f", "Accé", "A".repeat(81), "Account#", "Account\n"];
    for (const sobject of badNames) {
      await failure(run(map, "salesforce_describe_object", { sobject }));
      await failure(run(map, "salesforce_get_record", { sobject, id: ACCOUNT_ID }));
      await failure(run(map, "salesforce_create_record", { sobject, fields: { Name: "x" } }));
    }
    for (const id of ["", "001", "../x", `${ACCOUNT_ID}/../x`, "001000000000001AA", "001000000000001AAAA", "001 00000000001AAA", "001000000000001A?A", "0".repeat(10_000)]) {
      await failure(run(map, "salesforce_get_record", { sobject: "Account", id }));
      await failure(run(map, "salesforce_update_record", { sobject: "Account", id, fields: { Name: "x" } }));
      await failure(run(map, "salesforce_delete_record", { sobject: "Account", id }));
    }
    for (const fields of [["Id", "../x"], ["Id,Name"], ["1Id"], [5], "Id", ["A".repeat(81)]]) {
      await failure(run(map, "salesforce_get_record", { sobject: "Account", id: ACCOUNT_ID, fields: fields as never }));
    }
    for (const fields of [{ "Bad Name": "x" }, { "../x": 1 }, { Name: { nested: 1 } }, { Name: [{ a: 1 }] }, [], "x", null, { Name: undefined as never }]) {
      await failure(run(map, "salesforce_create_record", { sobject: "Account", fields: fields as never }));
    }
    const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`F${i}__c`, i]));
    await failure(run(map, "salesforce_update_record", { sobject: "Account", id: ACCOUNT_ID, fields: tooMany }));
    await failure(run(map, "salesforce_query", { soql: "" }));
    await failure(run(map, "salesforce_query", { soql: "x".repeat(20_001) }));
    await failure(run(map, "salesforce_query", { soql: 5 as never }));
    await failure(run(map, "salesforce_search", { sosl: "x".repeat(20_001) }));
    await failure(run(map, "salesforce_query", { soql: "SELECT Id FROM Account", maxRecords: 0 }));
    expect(requests).toHaveLength(0);
    const error = await failure(run(map, "salesforce_describe_object", { sobject: "../secret" }));
    expect(error.code).toBe("invalid_input");
  });
});

describe("errors and credentials", () => {
  it("errors carry status and errorCode only, never the message, SOQL or token", async () => {
    const secretSoql = "SELECT Secret__c FROM Account WHERE Name = 'leaky-needle'";
    const body = [{ message: `unexpected token near ${secretSoql} ${TOKEN}`, errorCode: "MALFORMED_QUERY", fields: ["Secret__c"] }];
    const { fetch } = fakeFetch(() => ({ status: 400, json: body }));
    const error = await failure(run(tools({ fetch }), "salesforce_query", { soql: secretSoql }));
    expect(error).toMatchObject({ code: "http_error", status: 400, salesforceCode: "MALFORMED_QUERY" });
    expect(error.message).toContain("400");
    expect(error.message).toContain("MALFORMED_QUERY");
    for (const needle of [TOKEN, "leaky-needle", "Secret__c", "unexpected token"]) expect(error.message).not.toContain(needle);

    const cases: Array<[number, string, string]> = [
      [401, "INVALID_SESSION_ID", "unauthorized"],
      [403, "INSUFFICIENT_ACCESS", "forbidden"],
      [403, "REQUEST_LIMIT_EXCEEDED", "rate_limited"],
      [404, "NOT_FOUND", "not_found"],
      [500, "UNKNOWN_EXCEPTION", "http_error"]
    ];
    for (const [status, errorCode, code] of cases) {
      const f = fakeFetch(() => ({ status, json: [{ message: TOKEN, errorCode }] }));
      const e = await failure(run(tools({ fetch: f.fetch }), "salesforce_get_record", { sobject: "Account", id: ACCOUNT_ID }));
      expect(e.code, `${status} ${errorCode}`).toBe(code);
      expect(e.status).toBe(status);
      expect(e.message).not.toContain(TOKEN);
    }
    const garbled = fakeFetch(() => ({ status: 502, text: `<html>${TOKEN}</html>` }));
    const g = await failure(run(tools({ fetch: garbled.fetch }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(g.code).toBe("http_error");
    expect(g.message).not.toContain(TOKEN);
    const notJson = fakeFetch(() => ({ text: `not json ${TOKEN}` }));
    const n = await failure(run(tools({ fetch: notJson.fetch }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(n.code).toBe("invalid_response");
    expect(n.message).not.toContain(TOKEN);
    const weird = fakeFetch(() => ({ status: 400, json: [{ errorCode: "bad code with spaces and the " + TOKEN }] }));
    const w = await failure(run(tools({ fetch: weird.fetch }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(w.message).not.toContain(TOKEN);
    expect(w.salesforceCode).toBeUndefined();
    const thrown = await failure(run(tools({ fetch: async () => { throw new Error(`boom ${TOKEN}`); } }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(thrown.message).not.toContain(TOKEN);
    expect(thrown.message).not.toContain("boom");
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { totalSize: 0, done: true, records: [] } }));
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const map = new Map(salesforce.createSalesforceTools({ instanceUrl: INSTANCE, getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "salesforce_query", { soql: "SELECT Id FROM Account" });
    await run(map, "salesforce_query", { soql: "SELECT Id FROM Account" });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const failing = new Map(salesforce.createSalesforceTools({
      instanceUrl: INSTANCE, fetch, getToken: async () => { throw new Error(`vault says ${TOKEN}`); }
    }).map((tool) => [tool.name, tool]));
    const error = await failure(run(failing, "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("vault");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { totalSize: 0, done: true, records: [] } }));
    const inheritedOptions = Object.create({ token: TOKEN, readOnly: true, allowDelete: true, maxRecords: 1 }) as SalesforceToolsOptions;
    Object.assign(inheritedOptions, { instanceUrl: INSTANCE, fetch });
    expect(() => salesforce.createSalesforceTools(inheritedOptions)).toThrow(TypeError);

    const own = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxRecords: 1 }), { instanceUrl: INSTANCE, fetch, token: TOKEN }) as SalesforceToolsOptions;
    const created = salesforce.createSalesforceTools(own);
    expect(created.map((t) => t.name)).toContain("salesforce_create_record");
    expect(created.map((t) => t.name)).toContain("salesforce_delete_record");

    const map = new Map(created.map((t) => [t.name, t]));
    await failure(run(map, "salesforce_query", Object.create({ soql: "SELECT Id FROM Account" })));
    await failure(run(map, "salesforce_get_record", Object.assign(Object.create({ id: ACCOUNT_ID }), { sobject: "Account" })));
    await failure(run(map, "salesforce_create_record", Object.assign(Object.create({ fields: { Name: "x" } }), { sobject: "Account" })));
    const fieldsFromProto = Object.create({ Name: "inherited" }) as JsonObject;
    fieldsFromProto.Phone = "123";
    await run(map, "salesforce_create_record", { sobject: "Account", fields: fieldsFromProto }).catch(() => undefined);
    for (const request of requests) expect(request.body === undefined || !JSON.stringify(request.body).includes("inherited")).toBe(true);
    expect(requests.filter((r) => r.method === "POST").every((r) => !JSON.stringify(r.body).includes("inherited"))).toBe(true);
    expect(requests.some((r) => r.url.pathname.endsWith("/query"))).toBe(false);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const getToken = vi.fn(() => TOKEN);
    const map = new Map(salesforce.createSalesforceTools({ instanceUrl: INSTANCE, getToken, fetch, allowDelete: true }).map((tool) => [tool.name, tool]));
    const context = { signal: controller.signal } as unknown as ToolExecutionContext;
    const error = await failure(run(map, "salesforce_query", { soql: "SELECT Id FROM Account" }, context));
    expect(error.code).toBe("aborted");
    const write = await failure(run(map, "salesforce_delete_record", { sobject: "Account", id: ACCOUNT_ID }, context));
    expect(write.code).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(getToken).not.toHaveBeenCalled();
  });

  it("times out a request that never answers", async () => {
    const hang: SalesforceFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error(TOKEN))); });
    const error = await failure(run(tools({ fetch: hang, timeoutMs: 20 }), "salesforce_query", { soql: "SELECT Id FROM Account" }));
    expect(error.code).toBe("timeout");
    expect(error.message).not.toContain(TOKEN);
  });
});

describe("in a run", () => {
  function updateModel() {
    return scriptedModel({ id: "salesforce-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "salesforce_update_record", arguments: { sobject: "Account", id: ACCOUNT_ID, fields: { Name: "Acme 2" } } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Salesforce is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const model = updateModel();
    const output = await runAgent({ name: "CRM", model: model.id, tools: salesforce.createSalesforceTools({ instanceUrl: INSTANCE, token: TOKEN, fetch }) }, "Rename the account.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "salesforce_update_record", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool and calls Salesforce only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = updateModel();
    const denied = await runAgent({ name: "CRM", model: model.id, tools: salesforce.createSalesforceTools({ instanceUrl: INSTANCE, token: TOKEN, fetch }) }, "Rename the account.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "salesforce_update_record", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = updateModel();
    const approved = await runAgent({ name: "CRM", model: model.id, tools: salesforce.createSalesforceTools({ instanceUrl: INSTANCE, token: TOKEN, fetch }) }, "Rename the account.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { updated: true } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});

describe("createSalesforceTools: switches take booleans only", () => {
  it("refuses a non-boolean allowDelete or readOnly such as \"false\", \"off\" or \"true\", so a string cannot leave writes on", () => {
    const { fetch } = fakeFetch();
    for (const value of ["false", "off", "FALSE", " 0", 0, null]) {
      expect(() => build({ fetch, allowDelete: value as never }), `allowDelete ${String(value)}`).toThrow(TypeError);
    }
    for (const value of ["true", "on", "TRUE", 1, null]) {
      expect(() => build({ fetch, readOnly: value as never }), `readOnly ${String(value)}`).toThrow(TypeError);
    }
  });
});
