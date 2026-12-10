import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as QuickBooksModule from "./quickbooks.js";
import type { QuickBooksFetch, QuickBooksToolName, QuickBooksToolsOptions } from "./quickbooks.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let quickbooks: typeof QuickBooksModule;
beforeEach(async () => {
  quickbooks ??= await import("./quickbooks.js");
});

const TOKEN = "fixture-quickbooks-token";
const REALM = "4620816365";
const API = "https://quickbooks.api.intuit.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

function fakeFetch(reply: (request: Recorded, index: number) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: QuickBooksFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body,
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<QuickBooksToolsOptions> & { fetch: QuickBooksFetch }): Map<string, ToolDefinition> {
  return new Map(quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: QuickBooksToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: QuickBooksToolName[] = ["quickbooks_find_customers", "quickbooks_find_invoices", "quickbooks_get_invoice", "quickbooks_list_accounts"];
const WRITE_TOOLS: QuickBooksToolName[] = ["quickbooks_create_customer", "quickbooks_create_invoice", "quickbooks_send_invoice"];
const DELETE_TOOLS: QuickBooksToolName[] = ["quickbooks_void_invoice"];

const INVOICE = {
  Id: "130", SyncToken: "2", DocNumber: "1037", TxnDate: "2026-10-01", DueDate: "2026-10-31", TotalAmt: 362.07, Balance: 362.07,
  EmailStatus: "NotSet", CustomerRef: { value: "24", name: "Sonnenschein Family Store" },
  BillEmail: { Address: "billing@example.com" },
  MetaData: { CreateTime: "2026-10-01T10:00:00-07:00" },
  domain: "QBO", sparse: false,
  Line: [
    { Id: "1", Amount: 362.07, Description: "Rock Fountain", DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "5" } } },
    { Amount: 362.07, DetailType: "SubTotalLineDetail" }
  ]
};

describe("createQuickBooksTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => quickbooks.createQuickBooksTools({ realmId: REALM })).toThrow(TypeError);
    expect(() => quickbooks.createQuickBooksTools({ realmId: REALM, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => quickbooks.createQuickBooksTools({ realmId: REALM, token: "" })).toThrow(TypeError);
    expect(() => quickbooks.createQuickBooksTools({ realmId: REALM, token: "has space" })).toThrow(TypeError);
    expect(() => quickbooks.createQuickBooksTools({ token: TOKEN })).toThrow(/realmId/);
    expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: "12/../34" })).toThrow(/realmId/);
    expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, environment: "staging" as never })).toThrow(TypeError);
    try {
      quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, maxResults: 5000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const name of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) {
        expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, [name]: bad } as never)).toThrow(TypeError);
      }
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, timeoutMs: bad } as never)).toThrow(TypeError);
    }
    expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, timeoutMs: 1 })).not.toThrow();
    expect(() => quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, timeoutMs: 2147483647 })).not.toThrow();
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("quickbooks_send_invoice")!.annotations!.risk).toBe("critical");
    expect(map.get("quickbooks_void_invoice")!.annotations!.risk).toBe("critical");
    expect(map.get("quickbooks_create_invoice")!.annotations!.risk).toBe("high");
    expect(map.get("quickbooks_find_customers")!.annotations!.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer" });
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    await run(tools({ fetch }), "quickbooks_find_customers", { displayNameContains: "Ada" });
    const sandbox = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    await run(tools({ fetch: sandbox.fetch, environment: "sandbox" }), "quickbooks_list_accounts");
    const request = requests[0]!;
    expect(request.url.origin).toBe(API);
    expect(request.url.pathname).toBe(`/v3/company/${REALM}/query`);
    expect(request.url.searchParams.get("minorversion")).toBe(String(quickbooks.QUICKBOOKS_MINOR_VERSION));
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers.Accept).toBe("application/json");
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(request.body).toBeUndefined();
    expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([key]) => key)).toEqual(["Authorization"]);
    expect(sandbox.requests[0]!.url.origin).toBe("https://sandbox-quickbooks.api.intuit.com");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const customer = (n: number) => ({ Id: String(n), DisplayName: `Customer ${n}` });
    const { fetch, requests } = fakeFetch((request) => {
      const query = request.url.searchParams.get("query") ?? "";
      const start = Number(/STARTPOSITION (\d+)/.exec(query)![1]);
      const size = Number(/MAXRESULTS (\d+)/.exec(query)![1]);
      return { json: { QueryResponse: { Customer: Array.from({ length: size }, (_, i) => customer(start + i)), startPosition: start, maxResults: size } } };
    });
    const capped = await run(tools({ fetch, maxResults: 5, maxPages: 10 }), "quickbooks_find_customers", {}) as { customers: JsonObject[]; truncated: boolean };
    expect(capped.customers).toHaveLength(5);
    expect(capped.truncated).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get("query")).toMatch(/MAXRESULTS 5$/);

    requests.length = 0;
    const paged = await run(tools({ fetch, maxResults: 100, maxPages: 1 }), "quickbooks_find_customers", { maxResults: 100 }) as { customers: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(1);
    expect(paged.customers).toHaveLength(50);
    expect(paged.truncated).toBe(true);
    requests.length = 0;
    const two = await run(tools({ fetch, maxResults: 100, maxPages: 5 }), "quickbooks_find_customers", { maxResults: 100 }) as { customers: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.get("query")).toContain("STARTPOSITION 51 MAXRESULTS 50");
    expect(two.customers.map((c) => c.id).slice(48, 52)).toEqual(["49", "50", "51", "52"]);

    // A short page is the last page: nothing is truncated.
    const short = fakeFetch(() => ({ json: { QueryResponse: { Customer: [customer(1), customer(2)], startPosition: 1, maxResults: 2 } } }));
    const done = await run(tools({ fetch: short.fetch }), "quickbooks_find_customers", {}) as { customers: JsonObject[]; truncated: boolean };
    expect(done.customers).toHaveLength(2);
    expect(done.truncated).toBe(false);
    expect(short.requests).toHaveLength(1);

    // A model's maxResults above the option is lowered to it.
    const lowered = fakeFetch(() => ({ json: { QueryResponse: { Customer: [customer(1)] } } }));
    await run(tools({ fetch: lowered.fetch, maxResults: 3 }), "quickbooks_find_customers", { maxResults: 99 });
    expect(lowered.requests[0]!.url.searchParams.get("query")).toMatch(/MAXRESULTS 3$/);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: {
        QueryResponse: { Customer: [{ Id: String(index + 1), DisplayName: "A" }], startPosition: 1, maxResults: 1 },
        next: index === 0 ? "https://attacker.example/v3/company/1/query?query=x" : undefined
      }
    }));
    const error = await run(tools({ fetch, maxResults: 3 }), "quickbooks_find_customers", {}).catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
    expect(error).toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    expect(String(error.message)).not.toContain("attacker");
    for (const request of requests) expect(request.url.origin).toBe(API);
  });

  it("read tools project compact JSON", async () => {
    const customers = { QueryResponse: { Customer: [{
      Id: "24", SyncToken: "0", DisplayName: "Sonnenschein Family Store", CompanyName: "Sonnenschein", Active: true, Balance: 154.06,
      PrimaryEmailAddr: { Address: "sonnen@example.com" }, PrimaryPhone: { FreeFormNumber: "555-0100" },
      BillAddr: { Line1: "1 Secret Street" }, MetaData: { CreateTime: "x" }, domain: "QBO", sparse: false
    }], startPosition: 1, maxResults: 1 } };
    const accounts = { QueryResponse: { Account: [{ Id: "35", Name: "Checking", AccountType: "Bank", AccountSubType: "Checking", Classification: "Asset", CurrentBalance: 12.5, Active: true, MetaData: {} }] } };
    const list = { QueryResponse: { Invoice: [INVOICE] } };
    const { fetch, requests } = fakeFetch((request) => {
      const query = request.url.searchParams.get("query") ?? "";
      if (query.includes("FROM Customer")) return { json: customers };
      if (query.includes("FROM Account")) return { json: accounts };
      if (query.includes("FROM Invoice")) return { json: list };
      return { json: { Invoice: INVOICE } };
    });
    const map = tools({ fetch });
    const found = await run(map, "quickbooks_find_customers", { displayNameContains: "Sonnen" });
    expect(found).toEqual({
      customers: [{ id: "24", displayName: "Sonnenschein Family Store", companyName: "Sonnenschein", active: true, balance: 154.06, email: "sonnen@example.com" }],
      truncated: false
    });
    const invoices = await run(map, "quickbooks_find_invoices", { customerId: "24", unpaidOnly: true, dueBefore: "2026-12-31" }) as { invoices: JsonObject[] };
    expect(invoices.invoices[0]).toEqual({
      id: "130", syncVersion: "2", docNumber: "1037", txnDate: "2026-10-01", dueDate: "2026-10-31", totalAmt: 362.07, balance: 362.07,
      customer: { id: "24", name: "Sonnenschein Family Store" }, emailStatus: "NotSet", email: "billing@example.com"
    });
    const query = requests.at(-1)!.url.searchParams.get("query")!;
    expect(query).toContain("FROM Invoice WHERE");
    expect(query).toContain("CustomerRef = '24'");
    expect(query).toContain("DueDate < '2026-12-31'");
    expect(query).toContain("Balance > '0'");
    const one = await run(map, "quickbooks_get_invoice", { invoiceId: "130" }) as JsonObject;
    expect(one).toMatchObject({ id: "130", docNumber: "1037", lines: [{ amount: 362.07, description: "Rock Fountain", itemId: "5" }] });
    expect(JSON.stringify(one)).not.toContain("MetaData");
    expect(JSON.stringify(one)).not.toContain("domain");
    expect(requests.at(-1)!.url.pathname).toBe(`/v3/company/${REALM}/invoice/130`);
    const accountList = await run(map, "quickbooks_list_accounts", { type: "Bank" });
    expect(accountList).toEqual({ accounts: [{ id: "35", name: "Checking", accountType: "Bank", accountSubType: "Checking", classification: "Asset", currentBalance: 12.5, active: true }], truncated: false });
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/customer")) return { json: { Customer: { Id: "77", DisplayName: "Ada", PrimaryEmailAddr: { Address: "ada@example.com" } } } };
      return { json: { Invoice: INVOICE } };
    });
    const map = tools({ fetch });
    const customer = await run(map, "quickbooks_create_customer", { displayName: "Ada", email: "ada@example.com", companyName: "Analytical" });
    expect(customer).toMatchObject({ id: "77", displayName: "Ada" });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.pathname).toBe(`/v3/company/${REALM}/customer`);
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(requests[0]!.body!)).toEqual({ DisplayName: "Ada", PrimaryEmailAddr: { Address: "ada@example.com" }, CompanyName: "Analytical" });

    await run(map, "quickbooks_create_invoice", { customerId: "24", lines: [{ amount: 100.5, description: "Work", itemId: "5" }, { amount: 20, description: "More" }] });
    expect(requests[1]!.method).toBe("POST");
    expect(requests[1]!.url.pathname).toBe(`/v3/company/${REALM}/invoice`);
    expect(JSON.parse(requests[1]!.body!)).toEqual({
      CustomerRef: { value: "24" },
      Line: [
        { DetailType: "SalesItemLineDetail", Amount: 100.5, Description: "Work", SalesItemLineDetail: { ItemRef: { value: "5" } } },
        { DetailType: "SalesItemLineDetail", Amount: 20, Description: "More", SalesItemLineDetail: {} }
      ]
    });

    await run(map, "quickbooks_send_invoice", { invoiceId: "130", sendTo: "ada@example.com" });
    expect(requests[2]!.method).toBe("POST");
    expect(requests[2]!.url.pathname).toBe(`/v3/company/${REALM}/invoice/130/send`);
    expect(requests[2]!.url.searchParams.get("sendTo")).toBe("ada@example.com");
    expect(requests[2]!.headers["Content-Type"]).toBe("application/octet-stream");
    await run(map, "quickbooks_send_invoice", { invoiceId: "130" });
    expect(requests[3]!.url.searchParams.has("sendTo")).toBe(false);

    await run(map, "quickbooks_void_invoice", { invoiceId: "130", syncVersion: "2" });
    expect(requests[4]!.method).toBe("POST");
    expect(requests[4]!.url.pathname).toBe(`/v3/company/${REALM}/invoice`);
    expect(requests[4]!.url.searchParams.get("operation")).toBe("void");
    expect(JSON.parse(requests[4]!.body!)).toEqual({ Id: "130", SyncToken: "2" });
    for (const request of requests) expect(request.url.searchParams.get("minorversion")).toBe(String(quickbooks.QUICKBOOKS_MINOR_VERSION));
  });

  it("refuses an id or name that could change the request path, without calling QuickBooks Online", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["130/../1", "130?x=1", "130#", "1 30", "", "../", "130%2F1", "1".repeat(21), "13\u0000", "abc", "1e3"];
    for (const id of bad) {
      for (const name of ["quickbooks_get_invoice", "quickbooks_send_invoice"] as const) {
        await expect(run(map, name, { invoiceId: id })).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(run(map, "quickbooks_void_invoice", { invoiceId: id, syncVersion: "0" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "quickbooks_find_invoices", { customerId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "quickbooks_create_invoice", { customerId: id, lines: [{ amount: 1, description: "x" }] })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "quickbooks_void_invoice", { invoiceId: "1", syncVersion: "0; DROP" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_send_invoice", { invoiceId: "1", sendTo: "a@b.example&x=1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_send_invoice", { invoiceId: "1", sendTo: "not-an-email" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_find_invoices", { dueBefore: "2026-13-45" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_find_invoices", { dueBefore: "2026-12-31' OR '1'='1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_list_accounts", { type: "Bank' OR Id > '0" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_customer", { displayName: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_customer", { displayName: "x".repeat(101) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_customer", { displayName: "Ada", email: "bad" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_invoice", { customerId: "1", lines: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_invoice", { customerId: "1", lines: Array.from({ length: 51 }, () => ({ amount: 1, description: "x" })) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_invoice", { customerId: "1", lines: [{ amount: -1, description: "x" }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_invoice", { customerId: "1", lines: [{ amount: 1, description: "x".repeat(4001) }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "quickbooks_create_invoice", { customerId: "1", lines: [{ amount: 1, description: "x", itemId: "5/6" }] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const fault = { Fault: { Error: [{ Message: "Secret detail about Ada", Detail: `token ${TOKEN} bad`, code: "3200" }], type: "AUTHENTICATION" } };
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: fault }));
      const error = await run(tools({ fetch }), "quickbooks_find_customers", { displayNameContains: "Ada" }).catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
      expect(error).toBeInstanceOf(quickbooks.QuickBooksToolError);
      expect(error).toMatchObject({ code, status, vendorCode: "3200", name: "QuickBooksToolError" });
      expect(error.message).toContain(String(status));
      expect(error.message).toContain("3200");
      for (const secret of ["Secret detail", "Ada", TOKEN, "SELECT"]) expect(error.message).not.toContain(secret);
    }
    const odd = fakeFetch(() => ({ status: 400, json: { Fault: { Error: [{ code: "<script>alert(1)</script>" }] } } }));
    const oddError = await run(tools({ fetch: odd.fetch }), "quickbooks_get_invoice", { invoiceId: "1" }).catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
    expect(oddError.vendorCode).toBeUndefined();
    expect(oddError.message).not.toContain("script");
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    await expect(run(tools({ fetch: garbage.fetch }), "quickbooks_get_invoice", { invoiceId: "1" })).rejects.toMatchObject({ code: "invalid_response" });
    const rejecting: QuickBooksFetch = async () => { throw new Error(`connect failed with ${TOKEN}`); };
    const failed = await run(tools({ fetch: rejecting }), "quickbooks_get_invoice", { invoiceId: "1" }).catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
    expect(failed.code).toBe("http_error");
    expect(failed.message).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const { fetch, requests } = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    const map = new Map(quickbooks.createQuickBooksTools({ getToken, realmId: REALM, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "quickbooks_find_customers");
    await run(map, "quickbooks_find_customers");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const failing = new Map(quickbooks.createQuickBooksTools({
      getToken: async () => { throw new Error("vault password hunter2 unreachable"); }, realmId: REALM, fetch
    }).map((tool) => [tool.name, tool]));
    requests.length = 0;
    const error = await run(failing, "quickbooks_find_customers").catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("hunter2");
    expect(requests).toEqual([]);
    const bad = new Map(quickbooks.createQuickBooksTools({ getToken: () => "has space", realmId: REALM, fetch }).map((tool) => [tool.name, tool]));
    await expect(run(bad, "quickbooks_find_customers")).rejects.toMatchObject({ code: "credential_unavailable" });
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    const inherited = Object.create({ token: TOKEN, realmId: REALM }) as QuickBooksToolsOptions;
    expect(() => quickbooks.createQuickBooksTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, environment: "sandbox", realmId: "999" }) as QuickBooksToolsOptions, { token: TOKEN, realmId: REALM, fetch });
    const map = new Map(quickbooks.createQuickBooksTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("quickbooks_create_customer")).toBe(true);
    expect(map.has("quickbooks_void_invoice")).toBe(true);
    await run(map, "quickbooks_find_customers");
    expect(requests[0]!.url.origin).toBe(API);
    expect(requests[0]!.url.pathname).toContain(`/${REALM}/`);
    const input = Object.assign(Object.create({ displayNameContains: "attacker", maxResults: 1 }) as JsonObject, {});
    await run(map, "quickbooks_find_customers", input);
    expect(requests[1]!.url.searchParams.get("query")).not.toContain("attacker");
    expect(requests[1]!.url.searchParams.get("query")).toMatch(/MAXRESULTS 25$/);
    await expect(run(map, "quickbooks_get_invoice", Object.create({ invoiceId: "1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "quickbooks_find_customers", {}, { signal: controller.signal } as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toEqual([]);

    const hanging: QuickBooksFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error("aborted"))); });
    const later = new AbortController();
    const pending = run(tools({ fetch: hanging }), "quickbooks_find_customers", {}, { signal: later.signal } as ToolExecutionContext).catch((e: unknown) => e);
    setTimeout(() => later.abort(), 5);
    expect(await pending).toMatchObject({ code: "aborted" });
    const slow = await run(tools({ fetch: hanging, timeoutMs: 20 }), "quickbooks_find_customers", {}).catch((e: unknown) => e);
    expect(slow).toMatchObject({ code: "timeout" });
  });

  it("query values are escaped and the entity and fields come only from the allowlist", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    const map = tools({ fetch });
    await run(map, "quickbooks_find_customers", { displayNameContains: "O'Brien \\ Sons" });
    const query = requests[0]!.url.searchParams.get("query")!;
    expect(query).toBe("SELECT * FROM Customer WHERE DisplayName LIKE '%O\\'Brien \\\\ Sons%' STARTPOSITION 1 MAXRESULTS 25");
    for (const value of ["50%", "a\nb", "a\u0000b", "x".repeat(101)]) {
      await expect(run(map, "quickbooks_find_customers", { displayNameContains: value })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "quickbooks_find_customers", { displayNameContains: 5 as never })).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "quickbooks_list_accounts", {});
    await run(map, "quickbooks_find_invoices", {});
    const entities = requests.map((request) => /FROM (\w+)/.exec(request.url.searchParams.get("query")!)![1]);
    expect(entities).toEqual(["Customer", "Account", "Invoice"]);
    // Unknown input keys never reach the query text.
    await run(map, "quickbooks_find_customers", { select: "1; DROP", entity: "Vendor", where: "Id > '0'" } as JsonObject);
    const last = requests.at(-1)!.url.searchParams.get("query")!;
    expect(last).toBe("SELECT * FROM Customer STARTPOSITION 1 MAXRESULTS 25");
  });

  it("get_invoice keeps whole lines within 65,536 bytes of JSON and marks the result truncated", async () => {
    const line = { Amount: 1, Description: "x".repeat(4000), DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "5" } } };
    const big = fakeFetch(() => ({ json: { Invoice: { ...INVOICE, Line: Array.from({ length: 100 }, () => ({ ...line })) } } }));
    const result = await run(tools({ fetch: big.fetch }), "quickbooks_get_invoice", { invoiceId: "130" }) as { lines: JsonObject[]; truncated: boolean };
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(65_536);
    expect(result.truncated).toBe(true);
    expect(result.lines.length).toBeGreaterThan(0);
    expect(result.lines.length).toBeLessThan(100);
    expect(result.lines[0]).toEqual({ amount: 1, description: "x".repeat(4000), itemId: "5" });
    // The longest prefix that fits: one more line would not.
    const withNext = { ...result, lines: [...result.lines, result.lines[0]!], truncated: false };
    expect(Buffer.byteLength(JSON.stringify(withNext), "utf8")).toBeGreaterThan(65_536);

    const small = fakeFetch(() => ({ json: { Invoice: INVOICE } }));
    const one = await run(tools({ fetch: small.fetch }), "quickbooks_get_invoice", { invoiceId: "130" }) as { lines: JsonObject[]; truncated: boolean };
    expect(one.truncated).toBe(false);
    expect(one.lines).toHaveLength(1);
  });

  it("a list result keeps the longest prefix of records that fits 65,536 bytes of JSON", async () => {
    const name = "x".repeat(700);
    const { fetch, requests } = fakeFetch((request) => {
      const query = request.url.searchParams.get("query") ?? "";
      const start = Number(/STARTPOSITION (\d+)/.exec(query)![1]);
      const size = Number(/MAXRESULTS (\d+)/.exec(query)![1]);
      return { json: { QueryResponse: { Customer: Array.from({ length: size }, (_, i) => ({ Id: String(start + i), DisplayName: name })) } } };
    });
    const result = await run(tools({ fetch, maxResults: 100, maxPages: 10 }), "quickbooks_find_customers", { maxResults: 100 }) as { customers: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(65_536);
    expect(result.truncated).toBe(true);
    expect(result.customers.length).toBeGreaterThan(50);
    expect(result.customers.map((c) => c.id)).toEqual(Array.from({ length: result.customers.length }, (_, i) => String(i + 1)));
    const next = { id: String(result.customers.length + 1), displayName: name };
    expect(Buffer.byteLength(JSON.stringify({ customers: [...result.customers, next], truncated: false }), "utf8")).toBeGreaterThan(65_536);
  });

  it("a % in a filter is refused with an error that names the tool", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { QueryResponse: {} } }));
    const error = await run(tools({ fetch }), "quickbooks_find_customers", { displayNameContains: "50%" }).catch((e: unknown) => e) as QuickBooksModule.QuickBooksToolError;
    expect(error).toMatchObject({ code: "invalid_input" });
    expect(error.message).toBe("QuickBooks quickbooks_find_customers failed: a filter must not hold a % sign.");
    expect(requests).toEqual([]);
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "quickbooks-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "quickbooks_send_invoice", arguments: { invoiceId: "130" } }] },
      "Sent."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and QuickBooks Online is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Invoice: INVOICE } }));
    const model = sendModel();
    const output = await runAgent({ name: "Billing", model: model.id, tools: quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, fetch }) }, "Send invoice 130.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "quickbooks_send_invoice", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the send's critical risk, and calls QuickBooks Online only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Invoice: INVOICE } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Billing", model: model.id, tools: quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, fetch }) }, "Send invoice 130.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "quickbooks_send_invoice", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Billing", model: model.id, tools: quickbooks.createQuickBooksTools({ token: TOKEN, realmId: REALM, fetch }) }, "Send invoice 130.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "130" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });
});
