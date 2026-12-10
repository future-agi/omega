import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ZohoModule from "./zoho-crm.js";
import type { ZohoCrmFetch, ZohoCrmToolName, ZohoCrmToolsOptions } from "./zoho-crm.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let zoho: typeof ZohoModule;
beforeEach(async () => {
  zoho ??= await import("./zoho-crm.js");
});

const TOKEN = "fixture-zoho-crm-token";
const ID = "1000000000001";
const ID2 = "1000000000002";
const BASE = "https://www.zohoapis.com/crm/v8";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly rawBody: string | undefined;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded, index: number) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: ZohoCrmFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      rawBody: init.body,
      redirect: (init as { redirect?: string }).redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<ZohoCrmToolsOptions> & { fetch: ZohoCrmFetch }): Map<string, ToolDefinition> {
  return new Map(zoho.createZohoCrmTools({ accessToken: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ZohoCrmToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: ZohoCrmToolName[] = ["zoho_crm_list_records", "zoho_crm_search_records", "zoho_crm_get_record", "zoho_crm_list_notes"];
const WRITE_TOOLS: ZohoCrmToolName[] = ["zoho_crm_create_record", "zoho_crm_update_record", "zoho_crm_add_note"];
const DELETE_TOOLS: ZohoCrmToolName[] = ["zoho_crm_delete_record"];

const success = (details: Record<string, unknown>, status = 200) => ({ status, json: { data: [{ code: "SUCCESS", status: "success", message: "record added", details }] } });

describe("createZohoCrmTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => zoho.createZohoCrmTools({})).toThrow(TypeError);
    expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => zoho.createZohoCrmTools({ accessToken: "" })).toThrow(TypeError);
    for (const accessToken of ["bad token", "bad\u0000token", "café"]) expect(() => zoho.createZohoCrmTools({ accessToken })).toThrow(TypeError);
    expect(() => zoho.createZohoCrmTools({ getAccessToken: "nope" as unknown as () => string })).toThrow(TypeError);
    for (const dataCenter of ["sa", "COM", "eu.", "sandbox", "www.zohoapis.com", "", 1]) {
      expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, dataCenter: dataCenter as never })).toThrow(TypeError);
    }
    for (const dataCenter of ["com", "eu", "in", "com.au", "jp", "com.cn", "ca"] as const) {
      expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, dataCenter })).not.toThrow();
    }
    try {
      zoho.createZohoCrmTools({ accessToken: TOKEN, maxResults: 5000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
    expect(zoho.ZOHO_CRM_MAX_RESULTS).toBe(1000);
    expect(zoho.ZOHO_CRM_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const bad of ["false", 0, 1, null, "true"]) {
      expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, readOnly: bad as never })).toThrow(TypeError);
      expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, allowDelete: bad as never })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, timeoutMs: bad as never }), String(bad)).toThrow(TypeError);
    }
    expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => zoho.createZohoCrmTools({ accessToken: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const inherited = Object.create({ accessToken: TOKEN, readOnly: true }) as ZohoCrmToolsOptions;
    expect(() => zoho.createZohoCrmTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, dataCenter: "eu" }) as ZohoCrmToolsOptions, { accessToken: TOKEN, fetch });
    const map = new Map(zoho.createZohoCrmTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("zoho_crm_create_record")).toBe(true);
    expect(map.has("zoho_crm_delete_record")).toBe(true);
    const input = Object.assign(Object.create({ module: "Leads", email: "attacker@example.com", maxResults: 1 }) as JsonObject, { module: "Contacts", word: "ana" });
    await run(map, "zoho_crm_search_records", input);
    expect(requests[0]!.url.origin).toBe("https://www.zohoapis.com");
    expect(requests[0]!.url.pathname).toBe("/crm/v8/Contacts/search");
    expect(requests[0]!.url.searchParams.get("email")).toBeNull();
    expect(requests[0]!.url.searchParams.get("word")).toBe("ana");
    expect(requests[0]!.url.searchParams.get("per_page")).toBe("25");
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low", dataClasses: ["personal"] });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http" })]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true, dataClasses: ["personal"] });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    for (const name of WRITE_TOOLS) expect(map.get(name)!.annotations!.risk).toBe("high");
    expect(map.get("zoho_crm_delete_record")!.annotations!.risk).toBe("critical");
    expect(String(map.get("zoho_crm_search_records")!.description)).toMatch(/equals/);
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [{ id: ID, Last_Name: "Ng" }] } }));
    const result = await run(tools({ fetch }), "zoho_crm_get_record", { module: "Leads", recordId: ID });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.origin + request.url.pathname).toBe(`${BASE}/Leads/${ID}`);
    expect(request.headers.Authorization).toBe(`Zoho-oauthtoken ${TOKEN}`);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    for (const [dataCenter, host] of [["eu", "www.zohoapis.eu"], ["in", "www.zohoapis.in"], ["com.au", "www.zohoapis.com.au"], ["jp", "www.zohoapis.jp"], ["com.cn", "www.zohoapis.com.cn"], ["ca", "www.zohoapis.ca"]] as const) {
      const other = fakeFetch(() => ({ json: { data: [{ id: ID }] } }));
      await run(tools({ fetch: other.fetch, dataCenter }), "zoho_crm_get_record", { module: "Deals", recordId: ID });
      expect(other.requests[0]!.url.host).toBe(host);
      expect(other.requests[0]!.url.pathname).toBe(`/crm/v8/Deals/${ID}`);
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number) => ({ json: { data: [{ id: `${n}0000000000` }, { id: `${n}0000000001` }], info: { more_records: true, next_page_token: `tok${n}` } } });
    const { fetch, requests } = fakeFetch((_r, i) => page(i + 1));
    const map = tools({ fetch, maxPages: 2, maxResults: 100 });
    const limited = await run(map, "zoho_crm_list_records", { module: "Leads" }) as { records: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(limited.records).toHaveLength(4);
    expect(limited.truncated).toBe(true);

    const second = fakeFetch((_r, i) => page(i + 1));
    const capped = await run(tools({ fetch: second.fetch }), "zoho_crm_list_records", { module: "Leads", maxResults: 3 }) as { records: JsonObject[]; truncated: boolean };
    expect(second.requests).toHaveLength(2);
    expect(capped.records.map((r) => r.id)).toEqual(["10000000000", "10000000001", "20000000000"]);
    expect(capped.truncated).toBe(true);

    const done = fakeFetch(() => ({ json: { data: [{ id: ID }], info: { more_records: false, next_page_token: null } } }));
    const whole = await run(tools({ fetch: done.fetch }), "zoho_crm_list_records", { module: "Leads" });
    expect(done.requests).toHaveLength(1);
    expect(whole).toEqual({ records: [{ id: ID }], truncated: false });

    const empty = fakeFetch(() => ({ status: 204 }));
    expect(await run(tools({ fetch: empty.fetch }), "zoho_crm_list_records", { module: "Accounts" })).toEqual({ records: [], truncated: false });
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { data: [{ id: ID }], info: { more_records: true, next_page_token: "https://attacker.example/crm/v8/Leads?page_token=x" } }
    }));
    const result = await run(tools({ fetch }), "zoho_crm_list_records", { module: "Leads" }) as { records: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ records: [{ id: ID }], truncated: true });
    for (const token of ["a b", "a/b", "a?b", "", "x".repeat(2049), "tok\u0000"]) {
      const other = fakeFetch(() => ({ json: { data: [{ id: ID }], info: { more_records: true, next_page_token: token } } }));
      const answer = await run(tools({ fetch: other.fetch }), "zoho_crm_list_records", { module: "Leads" }) as { truncated: boolean };
      expect(other.requests, JSON.stringify(token)).toHaveLength(1);
      expect(answer.truncated).toBe(true);
    }
  });

  it("follows only info.next_page_token as page_token on the pinned zohoapis host with per_page and every other parameter unchanged, stopping at maxResults", async () => {
    const { fetch, requests } = fakeFetch((_r, i) => ({
      json: { data: [{ id: `${i + 1}000000000${i}` }, { id: `${i + 1}000000001${i}` }], info: { more_records: true, next_page_token: `tok-${i + 1}.A_b~c` } }
    }));
    const map = tools({ fetch, dataCenter: "eu", maxResults: 5 });
    const result = await run(map, "zoho_crm_list_records", { module: "Deals", sortBy: "Modified_Time", sortOrder: "desc", extraFields: ["Custom_Field"] }) as { records: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.url.host).toBe("www.zohoapis.eu");
      expect(request.url.pathname).toBe("/crm/v8/Deals");
      expect(request.url.searchParams.get("per_page")).toBe("5");
      expect(request.url.searchParams.has("page")).toBe(false);
    }
    const strip = (url: URL) => [...url.searchParams].filter(([key]) => key !== "page_token");
    expect(requests[0]!.url.searchParams.has("page_token")).toBe(false);
    expect(requests[1]!.url.searchParams.get("page_token")).toBe("tok-1.A_b~c");
    expect(requests[2]!.url.searchParams.get("page_token")).toBe("tok-2.A_b~c");
    expect(strip(requests[1]!.url)).toEqual(strip(requests[0]!.url));
    expect(strip(requests[2]!.url)).toEqual(strip(requests[0]!.url));
    expect(requests[0]!.url.searchParams.get("sort_by")).toBe("Modified_Time");
    expect(requests[0]!.url.searchParams.get("sort_order")).toBe("desc");
    expect(requests[0]!.url.searchParams.get("fields")!.split(",")).toContain("Custom_Field");
    expect(result.records).toHaveLength(5);
    expect(result.truncated).toBe(true);
    // per_page never exceeds 200, even when maxResults is larger.
    const big = fakeFetch(() => ({ json: { data: [], info: { more_records: false } } }));
    await run(tools({ fetch: big.fetch, maxResults: 1000 }), "zoho_crm_list_records", { module: "Leads" });
    expect(big.requests[0]!.url.searchParams.get("per_page")).toBe("200");
  });

  it("read tools project compact JSON", async () => {
    const lead = {
      id: ID, Owner: { id: "9000000000001", name: "Sam", email: "sam@example.com" }, Created_Time: "2024-01-01T10:00:00+00:00", Modified_Time: "2024-01-02T10:00:00+00:00",
      First_Name: "Ana", Last_Name: "Ng", Full_Name: "Ana Ng", Email: "ana@example.com", Phone: "555-0100", Company: "Acme", Lead_Status: "New", Lead_Source: "Web",
      Description: "private description", $approved: true, Layout: { id: "1", name: "Standard" }, Tag: [{ name: "vip" }], Custom_Field: "x".repeat(1500), Custom_Obj: { a: 1 }
    };
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path.endsWith("/Notes")) {
        return { json: { data: [{ id: "7000000000001", Note_Title: "Call", Note_Content: "c".repeat(2500), Owner: { id: "9000000000001", name: "Sam", email: "sam@example.com" }, Created_Time: "t1", Modified_Time: "t2", $is_shared_to_client: false, $attachments: [{ id: "a" }] }], info: { more_records: true } } };
      }
      if (path.endsWith("/search")) return { json: { data: [lead], info: { more_records: false } } };
      return { json: { data: [lead], info: { more_records: false } } };
    });
    const map = tools({ fetch });
    const expectedLead = {
      id: ID, Owner: { id: "9000000000001", name: "Sam" }, Created_Time: "2024-01-01T10:00:00+00:00", Modified_Time: "2024-01-02T10:00:00+00:00",
      First_Name: "Ana", Last_Name: "Ng", Full_Name: "Ana Ng", Email: "ana@example.com", Phone: "555-0100", Company: "Acme", Lead_Status: "New", Lead_Source: "Web",
      Custom_Field: "x".repeat(1000)
    };
    const listed = await run(map, "zoho_crm_list_records", { module: "Leads", extraFields: ["Custom_Field", "Custom_Obj"] });
    expect(listed).toEqual({ records: [expectedLead], truncated: false });
    expect(requests[0]!.url.searchParams.get("fields")).toBe(
      "id,Owner,Created_Time,Modified_Time,First_Name,Last_Name,Full_Name,Email,Phone,Company,Lead_Status,Lead_Source,Custom_Field,Custom_Obj"
    );
    expect(requests[0]!.url.searchParams.get("per_page")).toBe("25");
    const searched = await run(map, "zoho_crm_search_records", { module: "Leads", email: "ana@example.com", extraFields: ["Custom_Field"] });
    expect(searched).toEqual({ records: [{ ...expectedLead }], truncated: false });
    expect(JSON.stringify(searched)).not.toContain("sam@example.com");
    const got = await run(map, "zoho_crm_get_record", { module: "Leads", recordId: ID, extraFields: ["Custom_Field"] });
    expect(got).toEqual(expectedLead);
    const notes = await run(map, "zoho_crm_list_notes", { module: "Leads", recordId: ID });
    expect(notes).toEqual({
      notes: [{ id: "7000000000001", title: "Call", content: "c".repeat(2000), owner: { id: "9000000000001", name: "Sam" }, createdTime: "t1", modifiedTime: "t2" }],
      truncated: true
    });
    const noteRequest = requests.at(-1)!;
    expect(noteRequest.url.pathname).toBe(`/crm/v8/Leads/${ID}/Notes`);
    expect(noteRequest.url.searchParams.get("fields")).toBe("Note_Title,Note_Content,Owner,Created_Time,Modified_Time");
    expect(noteRequest.url.searchParams.get("per_page")).toBe("25");
    expect(JSON.stringify(notes)).not.toMatch(/attachments|shared_to_client|sam@example/);

    const contact = fakeFetch(() => ({ json: { data: [{ id: ID, Account_Name: { id: ID2, name: "Acme", extra: 1 }, Mobile: "1", Title: "CTO" }] } }));
    const contactResult = await run(tools({ fetch: contact.fetch }), "zoho_crm_get_record", { module: "Contacts", recordId: ID });
    expect(contactResult).toEqual({ id: ID, Account_Name: { id: ID2, name: "Acme" }, Mobile: "1", Title: "CTO" });
    expect(contact.requests[0]!.url.searchParams.get("fields")).toBe(
      "id,Owner,Created_Time,Modified_Time,First_Name,Last_Name,Full_Name,Email,Phone,Mobile,Title,Account_Name"
    );
    const deal = fakeFetch(() => ({ json: { data: [{ id: ID, Deal_Name: "D", Stage: "Won", Amount: 10, Closing_Date: "2025-01-01", Pipeline: "Std", Probability: 100, Account_Name: { id: ID2, name: "A" }, Contact_Name: { id: ID, name: "C" } }] } }));
    expect(await run(tools({ fetch: deal.fetch }), "zoho_crm_get_record", { module: "Deals", recordId: ID })).toMatchObject({ Amount: 10, Contact_Name: { id: ID, name: "C" } });
    expect(deal.requests[0]!.url.searchParams.get("fields")).toBe(
      "id,Owner,Created_Time,Modified_Time,Deal_Name,Stage,Amount,Closing_Date,Pipeline,Probability,Account_Name,Contact_Name"
    );
    const account = fakeFetch(() => ({ json: { data: [{ id: ID, Account_Name: "Acme", Website: "w", Billing_City: "Oslo" }] } }));
    expect(await run(tools({ fetch: account.fetch }), "zoho_crm_get_record", { module: "Accounts", recordId: ID })).toEqual({ id: ID, Account_Name: "Acme", Website: "w", Billing_City: "Oslo" });
    expect(account.requests[0]!.url.searchParams.get("fields")).toBe(
      "id,Owner,Created_Time,Modified_Time,Account_Name,Website,Phone,Industry,Account_Type,Billing_City,Billing_Country"
    );
    const missing = fakeFetch(() => ({ status: 204 }));
    await expect(run(tools({ fetch: missing.fetch }), "zoho_crm_get_record", { module: "Leads", recordId: ID })).rejects.toMatchObject({ code: "not_found" });
    const emptyData = fakeFetch(() => ({ json: { data: [] } }));
    await expect(run(tools({ fetch: emptyData.fetch }), "zoho_crm_get_record", { module: "Leads", recordId: ID })).rejects.toMatchObject({ code: "not_found" });
  });

  it("builds a criteria string from conditions and sends one search key", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], info: { more_records: false } } }));
    const map = tools({ fetch });
    await run(map, "zoho_crm_search_records", {
      module: "Deals",
      conditions: [{ field: "Stage", operator: "equals", value: "Closed Won" }, { field: "Amount", operator: "greater_than", value: 1000.5 }, { field: "Is_Open", operator: "not_equal", value: true }],
      maxResults: 500
    });
    const url = requests[0]!.url;
    expect(url.pathname).toBe("/crm/v8/Deals/search");
    expect(url.searchParams.get("criteria")).toBe("((Stage:equals:Closed Won)and(Amount:greater_than:1000.5)and(Is_Open:not_equal:true))");
    expect(url.searchParams.get("per_page")).toBe("200");
    expect(url.href).toContain("criteria=%28%28Stage%3Aequals%3AClosed%20Won%29");
    await run(map, "zoho_crm_search_records", { module: "Leads", phone: "+47 555-0100" });
    expect(requests[1]!.url.searchParams.get("phone")).toBe("+47 555-0100");
    await run(map, "zoho_crm_search_records", { module: "Leads", word: "Acme" });
    expect(requests[2]!.url.searchParams.get("word")).toBe("Acme");
    for (const input of [
      { module: "Leads" },
      { module: "Leads", email: "a@b.co", word: "abc" },
      { module: "Leads", conditions: [] },
      { module: "Leads", conditions: Array.from({ length: 11 }, () => ({ field: "A", operator: "equals", value: "xx" })) },
      { module: "Leads", conditions: [{ field: "A", operator: "in", value: "xx" }] },
      { module: "Leads", conditions: [{ field: "A", operator: "between", value: "xx" }] },
      { module: "Leads", conditions: [{ field: "A-B", operator: "equals", value: "xx" }] },
      { module: "Leads", conditions: [{ field: "A", operator: "equals", value: "x" }] },
      { module: "Leads", conditions: [{ field: "A", operator: "equals", value: "x".repeat(201) }] },
      { module: "Leads", conditions: [{ field: "A", operator: "equals", value: Number.POSITIVE_INFINITY }] },
      { module: "Leads", email: "no-at-sign" },
      { module: "Leads", email: "a@b@c.co" },
      { module: "Leads", email: "a b@c.co" },
      { module: "Leads", phone: "12" },
      { module: "Leads", phone: "555-abc" },
      { module: "Leads", word: "a" },
      { module: "Leads", word: "two words" },
      { module: "Leads", email: "a@b.co", maxResults: 0 }
    ]) {
      await expect(run(map, "zoho_crm_search_records", input as JsonObject), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(3);
  });

  it("refuses a search condition value holding ( ) , : or a backslash before any request is made", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const value of ["a(b", "a)b", "a,b", "a:b", "a\\b", "a&b", "a#b", "a\nb", "a\u0000b", "a\u007fb", "x) or (y"]) {
      await expect(run(map, "zoho_crm_search_records", { module: "Leads", conditions: [{ field: "Last_Name", operator: "equals", value }] }), JSON.stringify(value))
        .rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });

  it("refuses a numeric condition value that would be written with an exponent before any request is made", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], info: { more_records: false } } }));
    const map = tools({ fetch });
    for (const value of [1e21, 1e-7, -2.5e-8]) {
      await expect(run(map, "zoho_crm_search_records", { module: "Deals", conditions: [{ field: "Amount", operator: "greater_than", value }] }), String(value))
        .rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "zoho_crm_search_records", { module: "Deals", conditions: [{ field: "Amount", operator: "greater_than", value: 123456789.25 }] });
    expect(requests[0]!.url.searchParams.get("criteria")).toBe("((Amount:greater_than:123456789.25))");
  });

  it("cuts a list of 1000 large records to whole records within ZOHO_CRM_MAX_RESULT_BYTES, measuring each record once", async () => {
    const big = "x".repeat(1000);
    const recordId = (k: number) => String(1000000000000 + k);
    const page = (n: number) => ({
      json: { data: Array.from({ length: 200 }, (_, i) => ({ id: recordId(n * 200 + i), Last_Name: big })), info: { more_records: n < 4, next_page_token: `tok${n}` } }
    });
    const { fetch, requests } = fakeFetch((_r, i) => page(i));
    const map = tools({ fetch });
    const stringify = vi.spyOn(JSON, "stringify");
    let result: { records: JsonObject[]; truncated: boolean };
    let wholeListCalls: number;
    try {
      const listed = await run(map, "zoho_crm_list_records", { module: "Leads", maxResults: 1000 }) as { records: JsonObject[]; truncated: boolean };
      result = listed;
      wholeListCalls = stringify.mock.calls.filter(([value]) => value === listed.records).length;
    } finally {
      stringify.mockRestore();
    }
    expect(requests).toHaveLength(5);
    expect(wholeListCalls).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.records.length).toBeGreaterThan(0);
    expect(result.records.length).toBeLessThan(1000);
    expect(result.records.map((r) => r.id)).toEqual(Array.from({ length: result.records.length }, (_, k) => recordId(k)));
    expect(Buffer.byteLength(JSON.stringify(result.records), "utf8")).toBeLessThanOrEqual(zoho.ZOHO_CRM_MAX_RESULT_BYTES);
    const withNext = [...result.records, { id: recordId(result.records.length), Last_Name: big }];
    expect(Buffer.byteLength(JSON.stringify(withNext), "utf8")).toBeGreaterThan(zoho.ZOHO_CRM_MAX_RESULT_BYTES);
  }, 60_000);

  it("reports a create or note Zoho confirmed as SUCCESS as created when the answer names no id, so a retry does not repeat the write", async () => {
    const { fetch, requests } = fakeFetch(() => success({ Created_Time: "t1" }, 201));
    const map = tools({ fetch });
    expect(await run(map, "zoho_crm_create_record", { module: "Leads", fields: { Last_Name: "Ng" } })).toEqual({ created: true, createdTime: "t1" });
    expect(await run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID, content: "Called." })).toEqual({ created: true, createdTime: "t1" });
    expect(requests).toHaveLength(2);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "POST" && request.url.pathname.endsWith("/Notes")) return success({ id: "7000000000009", Created_Time: "t0" }, 201);
      if (request.method === "POST") return success({ id: ID, Created_Time: "t1", Modified_By: { id: "1" } }, 201);
      if (request.method === "PUT") return success({ id: ID, Modified_Time: "t2" });
      return { json: { data: [{ code: "SUCCESS", status: "success", details: { id: ID } }] } };
    });
    const map = tools({ fetch });
    const created = await run(map, "zoho_crm_create_record", { module: "Contacts", fields: { Last_Name: "Ng", Email: "ana@example.com", Age: 3, Vip: true, Note: null, Account_Name: { id: ID2 }, Tags: ["a", "b"] } });
    expect(created).toEqual({ id: ID, createdTime: "t1" });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.href).toBe(`${BASE}/Contacts`);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({
      data: [{ Last_Name: "Ng", Email: "ana@example.com", Age: 3, Vip: true, Note: null, Account_Name: { id: ID2 }, Tags: ["a", "b"] }],
      trigger: [], skip_feature_execution: [{ name: "cadences" }]
    });
    const updated = await run(map, "zoho_crm_update_record", { module: "Deals", recordId: ID, fields: { Stage: "Closed Won", Amount: 10 } });
    expect(updated).toEqual({ id: ID, modifiedTime: "t2" });
    expect(requests[1]).toMatchObject({ method: "PUT" });
    expect(requests[1]!.url.href).toBe(`${BASE}/Deals/${ID}`);
    expect(requests[1]!.body).toEqual({ data: [{ id: ID, Stage: "Closed Won", Amount: 10 }], trigger: [], skip_feature_execution: [{ name: "cadences" }] });
    const noted = await run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID, content: "Asked for pricing" });
    expect(noted).toEqual({ noteId: "7000000000009", createdTime: "t0" });
    expect(requests[2]!.url.href).toBe(`${BASE}/Leads/${ID}/Notes`);
    const deleted = await run(map, "zoho_crm_delete_record", { module: "Accounts", recordId: ID });
    expect(deleted).toEqual({ id: ID, deleted: true });
    expect(requests[3]).toMatchObject({ method: "DELETE" });
    expect(requests[3]!.url.pathname).toBe(`/crm/v8/Accounts/${ID}`);
    expect(requests[3]!.rawBody).toBeUndefined();
    for (const input of [
      { module: "Leads", fields: { Company: "Acme" } },
      { module: "Accounts", fields: { Website: "x" } },
      { module: "Deals", fields: { Deal_Name: "D" } },
      { module: "Leads", fields: {} },
      { module: "Leads", fields: { Last_Name: "N", id: ID } },
      { module: "Leads", fields: { Last_Name: "N", "$approved": true } },
      { module: "Leads", fields: { Last_Name: "N", "Bad-Name": 1 } },
      { module: "Leads", fields: { Last_Name: "x".repeat(2001) } },
      { module: "Leads", fields: { Last_Name: "N", Obj: { name: "x" } } },
      { module: "Leads", fields: { Last_Name: "N", Obj: { id: "12" } } },
      { module: "Leads", fields: { Last_Name: "N", Obj: { id: ID, extra: 1 } } },
      { module: "Leads", fields: { Last_Name: "N", N: Number.NaN } },
      { module: "Leads", fields: { Last_Name: "N", List: Array.from({ length: 21 }, () => "a") } },
      { module: "Leads", fields: { Last_Name: "N", List: [1] } },
      { module: "Leads", fields: Object.fromEntries(Array.from({ length: 31 }, (_v, i) => [`F${i}`, 1])) },
      { module: "Leads", fields: [] },
      { module: "Calls", fields: { Last_Name: "N" } },
      { module: "leads", fields: { Last_Name: "N" } }
    ]) {
      await expect(run(map, "zoho_crm_create_record", input as JsonObject), JSON.stringify(input).slice(0, 80)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "zoho_crm_update_record", { module: "Leads", recordId: ID, fields: { id: ID2 } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID, content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID, content: "x".repeat(5001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID, content: "x", title: "t".repeat(201) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(4);
  });

  it("sends trigger [] and skip_feature_execution cadences on create and update and wf_trigger=false on delete, and reports a 207 per-record error by its data[0].code only", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "DELETE") return success({ id: ID });
      return { status: 207, json: { data: [{ code: "MANDATORY_NOT_FOUND", status: "error", message: `required field ${TOKEN} missing`, details: { api_name: "Last_Name" } }] } };
    });
    const map = tools({ fetch });
    for (const [name, input] of [
      ["zoho_crm_create_record", { module: "Leads", fields: { Last_Name: "Ng" } }],
      ["zoho_crm_update_record", { module: "Leads", recordId: ID, fields: { Company: "x" } }]
    ] as const) {
      const error = await run(map, name, input as JsonObject).catch((e: unknown) => e) as ZohoModule.ZohoCrmToolError;
      expect(error).toBeInstanceOf(zoho.ZohoCrmToolError);
      expect(error).toMatchObject({ code: "http_error", status: 207, zohoCode: "MANDATORY_NOT_FOUND" });
      const text = `${String(error)} ${JSON.stringify(error)}`;
      expect(text).not.toMatch(/required field|api_name|Last_Name|missing/);
      expect(text).not.toContain(TOKEN);
    }
    const bodies = requests.map((r) => r.body as { trigger: unknown[]; skip_feature_execution: unknown[] });
    for (const body of bodies) {
      expect(body.trigger).toEqual([]);
      expect(body.skip_feature_execution).toEqual([{ name: "cadences" }]);
    }
    await run(map, "zoho_crm_delete_record", { module: "Leads", recordId: ID });
    expect(requests[2]!.url.searchParams.get("wf_trigger")).toBe("false");
    expect(requests[2]!.url.search).toBe("?wf_trigger=false");
    // A 200 that does not say success is not a success.
    const odd = fakeFetch(() => ({ json: { data: [{ code: "DUPLICATE_DATA", status: "error" }] } }));
    await expect(run(tools({ fetch: odd.fetch }), "zoho_crm_create_record", { module: "Leads", fields: { Last_Name: "Ng" } })).rejects.toMatchObject({ code: "http_error", status: 200, zohoCode: "DUPLICATE_DATA" });
    const locked = fakeFetch(() => ({ status: 400, json: { data: [{ code: "RECORD_LOCKED", status: "error" }] } }));
    await expect(run(tools({ fetch: locked.fetch }), "zoho_crm_delete_record", { module: "Leads", recordId: ID })).rejects.toMatchObject({ zohoCode: "RECORD_LOCKED", status: 400 });
    const half = fakeFetch(() => ({ json: { data: [{ code: "SUCCESS", status: "error" }] } }));
    await expect(run(tools({ fetch: half.fetch }), "zoho_crm_delete_record", { module: "Leads", recordId: ID })).rejects.toMatchObject({ code: "http_error" });
  });

  it("sends Parent_Id with the path's module and record id and $is_shared_to_client false in add_note's body", async () => {
    const { fetch, requests } = fakeFetch(() => success({ id: "7000000000009", Created_Time: "t0" }, 201));
    const map = tools({ fetch });
    await run(map, "zoho_crm_add_note", { module: "Deals", recordId: ID, title: "Call", content: "Asked for pricing; follow up Friday" });
    expect(requests[0]!.body).toEqual({
      data: [{ Note_Title: "Call", Note_Content: "Asked for pricing; follow up Friday", Parent_Id: { module: { api_name: "Deals" }, id: ID }, "$is_shared_to_client": false }]
    });
    await run(map, "zoho_crm_add_note", { module: "Leads", recordId: ID2, content: "No title" });
    const second = (requests[1]!.body as { data: JsonObject[] }).data[0]!;
    expect(Object.hasOwn(second, "Note_Title")).toBe(false);
    expect(second).toEqual({ Note_Content: "No title", Parent_Id: { module: { api_name: "Leads" }, id: ID2 }, "$is_shared_to_client": false });
    expect(Object.keys(requests[1]!.body as object)).toEqual(["data"]);
    expect(requests[1]!.url.pathname).toBe(`/crm/v8/Leads/${ID2}/Notes`);
  });

  it("refuses an id or name that could change the request path, without calling Zoho CRM", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds = ["../Leads", `${ID}/Notes`, "123", "012345678901", "1".repeat(20), "", `${ID}?x=1`, "10000000000a", " 1000000000001", "１０００００００００００１", "x".repeat(5000), 1000000000001, null];
    for (const recordId of badIds) {
      for (const name of ["zoho_crm_get_record", "zoho_crm_list_notes", "zoho_crm_delete_record"] as const) {
        await expect(run(map, name, { module: "Leads", recordId: recordId as never }), `${name} ${String(recordId).slice(0, 20)}`).rejects.toMatchObject({ name: "ZohoCrmToolError", code: "invalid_input" });
      }
      await expect(run(map, "zoho_crm_update_record", { module: "Leads", recordId: recordId as never, fields: { A: 1 } })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "zoho_crm_add_note", { module: "Leads", recordId: recordId as never, content: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const module of ["../Leads", "Leads/", "Notes", "Users", "coql", "leads", "Leads?x=1", "", 1]) {
      await expect(run(map, "zoho_crm_list_records", { module: module as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "zoho_crm_get_record", { module: module as never, recordId: ID })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const extraFields of [["a-b"], ["a b"], ["a,b"], ["x".repeat(101)], [""], Array.from({ length: 11 }, (_v, i) => `F${i}`), "Name"]) {
      await expect(run(map, "zoho_crm_list_records", { module: "Leads", extraFields: extraFields as never }), JSON.stringify(extraFields).slice(0, 40)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "zoho_crm_list_records", { module: "Leads", sortBy: "Name" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "zoho_crm_list_records", { module: "Leads", sortBy: "id", sortOrder: "up" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "zoho_crm_list_records", { module: "Leads", sortOrder: "asc" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    const ok = fakeFetch(() => ({ json: { data: [{ id: "9999999999999999999" }] } }));
    await run(tools({ fetch: ok.fetch }), "zoho_crm_get_record", { module: "Leads", recordId: "9999999999999999999" });
    expect(ok.requests[0]!.url.pathname).toBe("/crm/v8/Leads/9999999999999999999");
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 400,
      json: { code: "INVALID_DATA", details: { api_name: "Email", secret: TOKEN }, message: `invalid data for ${TOKEN} ana@example.com`, status: "error" }
    }));
    const error = await run(tools({ fetch }), "zoho_crm_search_records", { module: "Leads", email: "ana@example.com" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(zoho.ZohoCrmToolError);
    expect(error).toMatchObject({ code: "http_error", status: 400, zohoCode: "INVALID_DATA" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const leak of [TOKEN, "ana@example.com", "invalid data", "api_name", "Email"]) expect(text).not.toContain(leak);

    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { code: "INVALID_TOKEN", message: "m", status: "error" }, "unauthorized", "INVALID_TOKEN"],
      [403, { code: "NO_PERMISSION", status: "error" }, "forbidden", "NO_PERMISSION"],
      [404, { code: "INVALID_URL_PATTERN", status: "error" }, "not_found", "INVALID_URL_PATTERN"],
      [429, { code: "TOO_MANY_REQUESTS", status: "error" }, "rate_limited", "TOO_MANY_REQUESTS"],
      [500, { code: "lower case", status: "error" }, "http_error", "vendor_error"],
      [500, { code: `X${"A".repeat(64)}` }, "http_error", "vendor_error"],
      [502, { message: "bad gateway" }, "http_error", undefined],
      [302, {}, "http_error", undefined]
    ];
    for (const [status, json, code, zohoCode] of cases) {
      const other = fakeFetch(() => ({ status, json }));
      const failure = await run(tools({ fetch: other.fetch }), "zoho_crm_get_record", { module: "Leads", recordId: ID }).catch((e: unknown) => e) as ZohoModule.ZohoCrmToolError;
      expect(failure, String(status)).toMatchObject({ code, status });
      expect(failure.zohoCode, String(status)).toBe(zohoCode);
      expect(other.requests, "no retry").toHaveLength(1);
    }
    const html = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "zoho_crm_get_record", { module: "Leads", recordId: ID })).rejects.toMatchObject({ code: "invalid_response" });
    const down: ZohoCrmFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} ${TOKEN}`); };
    const lost = await run(tools({ fetch: down }), "zoho_crm_list_records", { module: "Leads" }).catch((e: unknown) => e) as ZohoModule.ZohoCrmToolError;
    expect(lost.message).not.toMatch(/ECONNREFUSED|fixture-zoho/);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    let n = 0;
    const map = new Map(zoho.createZohoCrmTools({ getAccessToken: async () => `fixture-rotated-${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "zoho_crm_list_records", { module: "Leads" });
    await run(map, "zoho_crm_list_records", { module: "Leads" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Zoho-oauthtoken fixture-rotated-1", "Zoho-oauthtoken fixture-rotated-2"]);
    const failing = fakeFetch();
    const broken = new Map(zoho.createZohoCrmTools({ getAccessToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch: failing.fetch }).map((tool) => [tool.name, tool]));
    const error = await run(broken, "zoho_crm_list_records", { module: "Leads" }).catch((e: unknown) => e) as ZohoModule.ZohoCrmToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(String(error)).not.toContain(TOKEN);
    const badToken = new Map(zoho.createZohoCrmTools({ getAccessToken: () => "has space", fetch: failing.fetch }).map((tool) => [tool.name, tool]));
    await expect(run(badToken, "zoho_crm_list_records", { module: "Leads" })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(failing.requests).toHaveLength(0);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "zoho_crm_list_records", { module: "Leads" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: ZohoCrmFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "zoho_crm_list_records", { module: "Leads" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });

  it("times out a request, a credential getter or a body that never answers", async () => {
    vi.useFakeTimers();
    try {
      const deaf: ZohoCrmFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "zoho_crm_list_records", { module: "Leads" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
      const { fetch, requests } = fakeFetch();
      const slowKey = new Map(zoho.createZohoCrmTools({ getAccessToken: () => new Promise<string>(() => {}), fetch, timeoutMs: 50 }).map((tool) => [tool.name, tool]));
      const keyPending = run(slowKey, "zoho_crm_list_records", { module: "Leads" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await keyPending).toMatchObject({ code: "timeout" });
      expect(requests).toHaveLength(0);
      const slowBody: ZohoCrmFetch = async () => ({ status: 200, ok: true, text: () => new Promise<string>(() => {}) });
      const bodyPending = run(tools({ fetch: slowBody, timeoutMs: 50 }), "zoho_crm_list_records", { module: "Leads" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await bodyPending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in a run", () => {
  function noteModel() {
    return scriptedModel({ id: "zoho-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "zoho_crm_add_note", arguments: { module: "Leads", recordId: ID, content: "Asked for pricing" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Zoho CRM is never called", async () => {
    const { fetch, requests } = fakeFetch(() => success({ id: "7000000000009", Created_Time: "t0" }, 201));
    const model = noteModel();
    const output = await runAgent({ name: "Sales", model: model.id, tools: zoho.createZohoCrmTools({ accessToken: TOKEN, fetch }) }, "Note the call.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "zoho_crm_add_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = noteModel();
    const approve = vi.fn(() => ({ approved: true }));
    const approved = await runAgent({ name: "Sales", model: approvedModel.id, tools: zoho.createZohoCrmTools({ accessToken: TOKEN, fetch }) }, "Note the call.", {
      providers: [approvedModel], autoTracing: false, approveTool: approve
    });
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolName: "zoho_crm_add_note", risk: "high" });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { noteId: "7000000000009" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("asks approval for a delete at critical risk and runs a read tool without a handler", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? success({ id: ID }) : { json: { data: [{ id: ID }], info: { more_records: false } } });
    const deleteModel = scriptedModel({ id: "zoho-delete-model", turns: [
      { toolCalls: [{ id: "call-1", name: "zoho_crm_delete_record", arguments: { module: "Leads", recordId: ID } }] }, "Done."
    ] });
    const denied = vi.fn(() => ({ approved: false, reason: "no" }));
    await runAgent({ name: "Sales", model: deleteModel.id, tools: zoho.createZohoCrmTools({ accessToken: TOKEN, fetch }) }, "Delete it.", {
      providers: [deleteModel], autoTracing: false, approveTool: denied
    });
    expect(denied.mock.calls[0]![0]).toMatchObject({ toolName: "zoho_crm_delete_record", risk: "critical" });
    expect(requests).toHaveLength(0);
    const readModel = scriptedModel({ id: "zoho-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "zoho_crm_list_records", arguments: { module: "Leads" } }] }, "Listed."
    ] });
    const output = await runAgent({ name: "Sales", model: readModel.id, tools: zoho.createZohoCrmTools({ accessToken: TOKEN, fetch, readOnly: true }) }, "List.", {
      providers: [readModel], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { records: [{ id: ID }] } });
  });
});

describe("package root", () => {
  it("exports the Zoho CRM connector from @omega/core", async () => {
    const root: Record<string, unknown> = { ...(await import("../index.js")) };
    for (const name of ["createZohoCrmTools", "ZohoCrmToolError"]) {
      expect(Object.hasOwn(root, name), name).toBe(true);
      expect(typeof root[name], name).toBe("function");
    }
    for (const name of ["ZOHO_CRM_DEFAULT_TIMEOUT_MS", "ZOHO_CRM_MAX_RESULTS", "ZOHO_CRM_MAX_RESULT_BYTES", "ZOHO_CRM_DEFAULT_MAX_RESULTS"]) {
      expect(Object.hasOwn(root, name), name).toBe(true);
      expect(typeof root[name], name).toBe("number");
    }
    expect(root.createZohoCrmTools).toBe(zoho.createZohoCrmTools);
  }, 60_000);
});
