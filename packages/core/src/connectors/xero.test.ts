import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as XeroModule from "./xero.js";
import type { XeroFetch, XeroToolName, XeroToolsOptions } from "./xero.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let xero: typeof XeroModule;
beforeEach(async () => {
  xero ??= await import("./xero.js");
});

const TOKEN = "fixture-xero-token";
const TENANT = "11111111-2222-3333-4444-555555555555";
const INVOICE_ID = "aaaaaaaa-0000-0000-0000-000000000001";
const CONTACT_ID = "bbbbbbbb-0000-0000-0000-000000000002";
const BASE = "https://api.xero.com/api.xro/2.0";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: XeroFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<XeroToolsOptions> & { fetch: XeroFetch }): Map<string, ToolDefinition> {
  return new Map(xero.createXeroTools({ token: TOKEN, tenantId: TENANT, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: XeroToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: XeroToolName[] = ["xero_find_contacts", "xero_find_invoices", "xero_get_invoice", "xero_list_accounts"];
const WRITE_TOOLS: XeroToolName[] = ["xero_create_contact", "xero_create_invoice"];
const DELETE_TOOLS: XeroToolName[] = ["xero_void_invoice"];

const INVOICE = {
  InvoiceID: INVOICE_ID, InvoiceNumber: "INV-0001", Type: "ACCREC", Status: "AUTHORISED",
  Contact: { ContactID: CONTACT_ID, Name: "Ridgeway University", EmailAddress: "bursar@example.com", Addresses: [{ AddressLine1: "1 Private St" }] },
  Date: "/Date(1700000000000+0000)/", DateString: "2026-11-01T00:00:00", DueDate: "/Date(1701000000000+0000)/", DueDateString: "2026-11-15T00:00:00",
  Total: 120.5, AmountDue: 120.5, AmountPaid: 0, CurrencyCode: "NZD", Reference: "PO 7", UpdatedDateUTC: "/Date(1700000000000+0000)/",
  LineItems: [{ LineItemID: "li-1", Description: "Consulting", Quantity: 2, UnitAmount: 50, AccountCode: "200", LineAmount: 100, Tracking: [{ Name: "Region" }] }],
  Payments: [{ PaymentID: "p-1", Amount: 5 }], HasAttachments: true, Url: "https://go.xero.com/secret"
};

const CONTACT = {
  ContactID: CONTACT_ID, Name: "Ridgeway University", EmailAddress: "bursar@example.com", ContactStatus: "ACTIVE", IsCustomer: true, IsSupplier: false,
  Phones: [{ PhoneNumber: "555" }], Addresses: [{ AddressLine1: "1 Private St" }], BankAccountDetails: "12-3456-7890123-00", UpdatedDateUTC: "/Date(1700000000000+0000)/"
};

const ACCOUNT = { AccountID: "cccccccc-0000-0000-0000-000000000003", Code: "200", Name: "Sales", Type: "REVENUE", Class: "REVENUE", Status: "ACTIVE", BankAccountNumber: "12-3456" };

describe("createXeroTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => xero.createXeroTools({ tenantId: TENANT })).toThrow(TypeError);
    expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => xero.createXeroTools({ tenantId: TENANT, token: "" })).toThrow(TypeError);
    expect(() => xero.createXeroTools({ tenantId: TENANT, token: "bad token" })).toThrow(TypeError);
    expect(() => xero.createXeroTools({ tenantId: TENANT, getToken: "nope" as unknown as () => string })).toThrow(TypeError);
    expect(() => xero.createXeroTools(undefined as unknown as XeroToolsOptions)).toThrow(TypeError);
    for (const bad of [{ token: TOKEN, maxResults: 100_000 }, { token: TOKEN, timeoutMs: 0 }, { token: `${TOKEN}\u0000` }]) {
      try {
        xero.createXeroTools({ tenantId: TENANT, ...bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["false", "true", 0, 1, null, "off", {}]) {
        expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, [key]: value } as unknown as XeroToolsOptions)).toThrow(TypeError);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, timeoutMs } as unknown as XeroToolsOptions)).toThrow(TypeError);
    }
    for (const timeoutMs of [1, 30_000, 2_147_483_647]) {
      expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, timeoutMs })).not.toThrow();
    }
    for (const maxResults of [0, -1, 1.5, "5", null, xero.XERO_MAX_RESULTS + 1]) {
      expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, maxResults } as unknown as XeroToolsOptions)).toThrow(TypeError);
    }
    for (const maxPages of [0, -1, 1.5, "5", null, 101]) {
      expect(() => xero.createXeroTools({ tenantId: TENANT, token: TOKEN, maxPages } as unknown as XeroToolsOptions)).toThrow(TypeError);
    }
    expect(xero.XERO_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends the xero-tenant-id header and refuses a tenantId that is not a UUID", async () => {
    for (const tenantId of [undefined, "", "tenant", TENANT.slice(1), `${TENANT}0`, TENANT.replaceAll("-", ""), "zzzzzzzz-2222-3333-4444-555555555555",
      `${TENANT}\n`, `${TENANT}/x`, 5, null]) {
      expect(() => xero.createXeroTools({ tenantId, token: TOKEN } as unknown as XeroToolsOptions)).toThrow(TypeError);
    }
    const { fetch, requests } = fakeFetch(() => ({ json: { Accounts: [] } }));
    const upper = TENANT.toUpperCase();
    await run(tools({ fetch, tenantId: upper }), "xero_list_accounts");
    await run(tools({ fetch }), "xero_list_accounts");
    expect(requests[0]!.headers["xero-tenant-id"]).toBe(upper);
    expect(requests[1]!.headers["xero-tenant-id"]).toBe(TENANT);
    expect(requests[1]!.rawUrl).not.toContain(TENANT);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Contacts: [] } }));
    const inherited = Object.create({ token: TOKEN, tenantId: TENANT }) as XeroToolsOptions;
    expect(() => xero.createXeroTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, tenantId: "evil" }) as XeroToolsOptions, { token: TOKEN, tenantId: TENANT, fetch });
    const map = new Map(xero.createXeroTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("xero_create_contact")).toBe(true);
    expect(map.has("xero_void_invoice")).toBe(true);
    await run(map, "xero_find_contacts");
    expect(requests[0]!.headers["xero-tenant-id"]).toBe(TENANT);
    const input = Object.assign(Object.create({ nameContains: "inherited", invoiceId: INVOICE_ID }) as JsonObject, {});
    await run(map, "xero_find_contacts", input);
    expect(requests[1]!.url.searchParams.get("where")).toBeNull();
    expect(requests[1]!.url.searchParams.get("searchTerm")).toBeNull();
    await expect(run(map, "xero_get_invoice", input)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(2);
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
      expect(map.get(name)!.annotations?.auth?.length).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly).not.toBe(true);
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("xero_create_contact")!.annotations?.risk).toBe("high");
    expect(map.get("xero_create_invoice")!.annotations?.risk).toBe("high");
    expect(map.get("xero_void_invoice")!.annotations?.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({
      json: request.url.pathname.endsWith("/Contacts") ? { Contacts: [] } : request.url.pathname.endsWith("/Accounts") ? { Accounts: [] } : { Invoices: [INVOICE] }
    }));
    const map = tools({ fetch });
    await run(map, "xero_find_contacts", { nameContains: "Ridge" });
    await run(map, "xero_find_invoices", { status: "AUTHORISED", contactId: CONTACT_ID });
    await run(map, "xero_get_invoice", { invoiceId: INVOICE_ID });
    await run(map, "xero_list_accounts");
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.xero.com");
      expect(request.url.pathname.startsWith("/api.xro/2.0/")).toBe(true);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(JSON.stringify(request.headers).split(TOKEN)).toHaveLength(2);
      expect(request.redirect).toBe("manual");
      expect(request.method).toBe("GET");
    }
    expect(requests[0]!.url.pathname).toBe("/api.xro/2.0/Contacts");
    expect(requests[1]!.url.pathname).toBe("/api.xro/2.0/Invoices");
    expect(requests[1]!.url.searchParams.get("Statuses")).toBe("AUTHORISED");
    expect(requests[1]!.url.searchParams.get("ContactIDs")).toBe(CONTACT_ID);
    expect(requests[2]!.url.pathname).toBe(`/api.xro/2.0/Invoices/${INVOICE_ID}`);
    expect(requests[3]!.url.pathname).toBe("/api.xro/2.0/Accounts");
    expect(requests[0]!.rawUrl.startsWith(`${BASE}/Contacts`)).toBe(true);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Accounts: [] } }));
    let n = 0;
    const getToken = vi.fn(() => `fixture-rotating-${++n}`);
    const map = new Map(xero.createXeroTools({ tenantId: TENANT, getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "xero_list_accounts");
    await run(map, "xero_list_accounts");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-rotating-1", "Bearer fixture-rotating-2"]);
    const failing = new Map(xero.createXeroTools({
      tenantId: TENANT, fetch, getToken: async () => { throw new Error("vault says fixture-secret-detail"); }
    }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "xero_list_accounts").catch((e: unknown) => e) as XeroModule.XeroToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("fixture-secret-detail");
    expect(requests).toHaveLength(2);
    const unusable = new Map(xero.createXeroTools({ tenantId: TENANT, fetch, getToken: () => "bad token" }).map((tool) => [tool.name, tool]));
    await expect(run(unusable, "xero_list_accounts")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Accounts: [] } }));
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "xero_list_accounts", {}, { signal: controller.signal } as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
  });

  it("answers a timeout when the request never completes", async () => {
    const never: XeroFetch = () => new Promise(() => {});
    const map = new Map(xero.createXeroTools({ tenantId: TENANT, token: TOKEN, fetch: never, timeoutMs: 20 }).map((tool) => [tool.name, tool]));
    await expect(run(map, "xero_list_accounts")).rejects.toMatchObject({ code: "timeout" });
  });
});

describe("paging", () => {
  const record = (id: number) => ({ InvoiceID: `aaaaaaaa-0000-0000-0000-${String(id).padStart(12, "0")}`, InvoiceNumber: `INV-${id}`, Status: "PAID", Total: 1 });
  const page = (request: Recorded) => Number(request.url.searchParams.get("page") ?? "1");
  const fullPage = (request: Recorded) => Array.from({ length: 100 }, (_, i) => record((page(request) - 1) * 100 + i + 1));

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: { Invoices: fullPage(request), pagination: { page: page(request), pageSize: 100, pageCount: 9, itemCount: 900 } } }));
    const three = await run(tools({ fetch, maxResults: 3 }), "xero_find_invoices") as { invoices: JsonObject[]; truncated: boolean };
    expect(three.invoices.map((i) => i.invoiceNumber)).toEqual(["INV-1", "INV-2", "INV-3"]);
    expect(three.truncated).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.searchParams.get("page")).toBe("1");

    requests.length = 0;
    const pages = await run(tools({ fetch, maxPages: 2, maxResults: xero.XERO_MAX_RESULTS }), "xero_find_invoices") as { invoices: JsonObject[]; truncated: boolean };
    expect(pages.invoices).toHaveLength(200);
    expect(pages.truncated).toBe(true);
    expect(requests.map((request) => request.url.searchParams.get("page"))).toEqual(["1", "2"]);
    for (const request of requests) expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("does not mark truncated when the last page is short", async () => {
    const { fetch, requests } = fakeFetch((request) => ({
      json: { Invoices: page(request) === 1 ? fullPage(request) : [record(101)], pagination: { page: page(request), pageSize: 100, pageCount: 2, itemCount: 101 } }
    }));
    const result = await run(tools({ fetch, maxResults: xero.XERO_MAX_RESULTS }), "xero_find_invoices") as { invoices: JsonObject[]; truncated: boolean };
    expect(result.invoices).toHaveLength(101);
    expect(result.truncated).toBe(false);
    expect(requests).toHaveLength(2);
  });

  it("refuses a next page link on another origin", async () => {
    const hostile = (request: Recorded): Reply => ({
      json: {
        Invoices: fullPage(request), pagination: { page: page(request), pageSize: 100, pageCount: 9, itemCount: 900 },
        next: "https://attacker.example/api.xro/2.0/Invoices?page=2", links: { next: "https://attacker.example/x" }, nextPage: "https://attacker.example/y"
      }
    });
    const { fetch, requests } = fakeFetch(hostile);
    const result = await run(tools({ fetch, maxPages: 3, maxResults: xero.XERO_MAX_RESULTS }), "xero_find_invoices") as { invoices: JsonObject[]; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.url.origin).toBe("https://api.xero.com");
      expect(request.url.pathname).toBe("/api.xro/2.0/Invoices");
    }
    expect(JSON.stringify(result)).not.toContain("attacker");
  });
});

describe("projection", () => {
  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/Contacts")) return { json: { Contacts: [CONTACT] } };
      if (request.url.pathname.endsWith("/Accounts")) return { json: { Accounts: [ACCOUNT] } };
      if (request.url.pathname.endsWith(`/${INVOICE_ID}`)) return { json: { Invoices: [INVOICE] } };
      return { json: { Invoices: [INVOICE] } };
    });
    const map = tools({ fetch });
    const contacts = await run(map, "xero_find_contacts") as { contacts: JsonObject[]; truncated: boolean };
    expect(contacts).toEqual({
      contacts: [{ contactId: CONTACT_ID, name: "Ridgeway University", emailAddress: "bursar@example.com", contactStatus: "ACTIVE", isCustomer: true, isSupplier: false }],
      truncated: false
    });
    const list = await run(map, "xero_find_invoices") as { invoices: JsonObject[]; truncated: boolean };
    expect(list.truncated).toBe(false);
    expect(list.invoices[0]).toEqual({
      invoiceId: INVOICE_ID, invoiceNumber: "INV-0001", type: "ACCREC", status: "AUTHORISED",
      contact: { contactId: CONTACT_ID, name: "Ridgeway University" },
      date: "2026-11-01T00:00:00", dueDate: "2026-11-15T00:00:00", total: 120.5, amountDue: 120.5, currencyCode: "NZD"
    });
    const invoice = await run(map, "xero_get_invoice", { invoiceId: INVOICE_ID }) as JsonObject;
    expect(invoice).toMatchObject(list.invoices[0]!);
    expect(invoice.lineItems).toEqual([{ description: "Consulting", quantity: 2, unitAmount: 50, accountCode: "200", lineAmount: 100 }]);
    const accounts = await run(map, "xero_list_accounts") as { accounts: JsonObject[]; truncated: boolean };
    expect(accounts).toEqual({
      accounts: [{ accountId: ACCOUNT.AccountID, code: "200", name: "Sales", type: "REVENUE", class: "REVENUE", status: "ACTIVE" }],
      truncated: false
    });
    expect(JSON.stringify([contacts, list, invoice, accounts])).not.toMatch(/Private St|12-3456|Payments|Tracking|go\.xero|bursar@example.com.*bursar|UpdatedDate|Reference|HasAttachments|Phones/);
  });

  it("caps long text fields and the size of a result, and returns whole records only", async () => {
    const long = "x".repeat(5000);
    const many = Array.from({ length: 100 }, (_, i) => ({ ...INVOICE, InvoiceNumber: `N${i}`, Contact: { ContactID: CONTACT_ID, Name: long } }));
    const { fetch } = fakeFetch(() => ({ json: { Invoices: many } }));
    const result = await run(tools({ fetch, maxResults: 100 }), "xero_find_invoices") as { invoices: Array<{ contact: { name: string }; status: string }>; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(result.invoices.length).toBeGreaterThan(0);
    expect(result.invoices.length).toBeLessThan(100);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(xero.XERO_MAX_RESULT_BYTES);
    for (const invoice of result.invoices) {
      expect(invoice.contact.name.length).toBeLessThanOrEqual(500);
      expect(invoice.status).toBe("AUTHORISED");
    }
  });

  it("keeps at most 50 line items of one invoice", async () => {
    const items = Array.from({ length: 80 }, (_, i) => ({ Description: `item ${i}`, Quantity: 1, UnitAmount: 1, LineAmount: 1 }));
    const { fetch } = fakeFetch(() => ({ json: { Invoices: [{ ...INVOICE, LineItems: items }] } }));
    const invoice = await run(tools({ fetch }), "xero_get_invoice", { invoiceId: INVOICE_ID }) as { lineItems: unknown[] };
    expect(invoice.lineItems).toHaveLength(50);
  });
});

describe("contact search", () => {
  it("nameContains goes to Xero's searchTerm parameter as typed, with no where expression", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Contacts: [] } }));
    const map = tools({ fetch });
    // A quote or a backslash is part of a real name; it reaches Xero unchanged and builds no filter expression.
    const texts = ["Ridge", 'O"Brien', "back\\slash & more=1 #x", 'x") || Name.Contains("y'];
    for (const nameContains of texts) await run(map, "xero_find_contacts", { nameContains });
    expect(requests.map((request) => request.url.searchParams.get("searchTerm"))).toEqual(texts);
    for (const request of requests) {
      expect(request.url.searchParams.has("where")).toBe(false);
      expect(request.url.searchParams.getAll("searchTerm")).toHaveLength(1);
      expect(request.url.searchParams.getAll("page")).toHaveLength(1);
    }
    await run(map, "xero_find_contacts", { nameContains: "" });
    expect(requests[texts.length]!.url.searchParams.has("searchTerm")).toBe(false);
    for (const nameContains of ["a\nb", "a\u0000b", "x".repeat(xero.XERO_MAX_QUERY_LENGTH + 1), 5, ["a"]]) {
      await expect(run(map, "xero_find_contacts", { nameContains } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(texts.length + 1);
  });
});

describe("writes", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/Contacts")) return { json: { Contacts: [CONTACT] } };
      if (request.method === "POST") return { json: { Invoices: [{ ...INVOICE, Status: "VOIDED" }] } };
      return { json: { Invoices: [{ ...INVOICE, Status: "DRAFT" }] } };
    });
    const map = tools({ fetch });
    const contact = await run(map, "xero_create_contact", { name: "Ridgeway University", email: "bursar@example.com" }) as JsonObject;
    expect(contact).toMatchObject({ contactId: CONTACT_ID, name: "Ridgeway University" });
    expect(requests[0]).toMatchObject({ method: "POST", body: { Name: "Ridgeway University", EmailAddress: "bursar@example.com" } });
    expect(requests[0]!.url.pathname).toBe("/api.xro/2.0/Contacts");
    expect(requests[0]!.url.search).toBe("");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");

    await run(map, "xero_create_contact", { name: "No Email Ltd" });
    expect(requests[1]!.body).toEqual({ Name: "No Email Ltd" });

    const draft = await run(map, "xero_create_invoice", {
      contactId: CONTACT_ID, lineItems: [{ description: "Consulting", quantity: 2, unitAmount: 50, accountCode: "200" }, { description: "Travel", quantity: 1, unitAmount: 12.5 }]
    }) as JsonObject;
    expect(draft).toMatchObject({ invoiceId: INVOICE_ID, status: "DRAFT" });
    expect(requests[2]).toMatchObject({ method: "PUT" });
    expect(requests[2]!.url.pathname).toBe("/api.xro/2.0/Invoices");
    expect(requests[2]!.body).toEqual({
      Type: "ACCREC", Status: "DRAFT", Contact: { ContactID: CONTACT_ID },
      LineItems: [{ Description: "Consulting", Quantity: 2, UnitAmount: 50, AccountCode: "200" }, { Description: "Travel", Quantity: 1, UnitAmount: 12.5 }]
    });
    await run(map, "xero_create_invoice", { contactId: CONTACT_ID, type: "ACCPAY", lineItems: [{ description: "Rent", quantity: 1, unitAmount: 900 }] });
    expect((requests[3]!.body as { Type: string; Status: string }).Type).toBe("ACCPAY");
    expect((requests[3]!.body as { Type: string; Status: string }).Status).toBe("DRAFT");

    const voided = await run(map, "xero_void_invoice", { invoiceId: INVOICE_ID }) as JsonObject;
    expect(voided).toMatchObject({ invoiceId: INVOICE_ID, status: "VOIDED" });
    expect(requests[4]).toMatchObject({ method: "POST", body: { Status: "VOIDED" } });
    expect(requests[4]!.url.pathname).toBe(`/api.xro/2.0/Invoices/${INVOICE_ID}`);
    expect(requests[4]!.url.search).toBe("");
  });

  it("refuses a write with a value outside the allowed set, without calling Xero", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const line = { description: "d", quantity: 1, unitAmount: 1 };
    for (const input of [
      { contactId: CONTACT_ID, lineItems: [] }, { contactId: CONTACT_ID }, { contactId: CONTACT_ID, lineItems: "x" },
      { contactId: CONTACT_ID, lineItems: Array.from({ length: 51 }, () => line) },
      { contactId: CONTACT_ID, lineItems: [{ ...line, quantity: 0 }] }, { contactId: CONTACT_ID, lineItems: [{ ...line, quantity: "1" }] },
      { contactId: CONTACT_ID, lineItems: [{ ...line, unitAmount: Number.NaN }] }, { contactId: CONTACT_ID, lineItems: [{ ...line, description: "" }] },
      { contactId: CONTACT_ID, lineItems: [{ ...line, accountCode: "../x" }] }, { contactId: CONTACT_ID, lineItems: [{ ...line, extra: 1 }] },
      { contactId: CONTACT_ID, lineItems: [null] }, { contactId: CONTACT_ID, lineItems: [line], type: "DRAFT" }, { contactId: "1001", lineItems: [line] }
    ] as unknown as JsonObject[]) {
      await expect(run(map, "xero_create_invoice", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{}, { name: "" }, { name: 5 }, { name: "a\nb" }, { name: "x".repeat(300) }, { name: "ok", email: "not an email" }, { name: "ok", email: 5 },
      { name: "ok", email: `${"a".repeat(300)}@example.com` }] as unknown as JsonObject[]) {
      await expect(run(map, "xero_create_contact", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling Xero", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Invoices: [INVOICE] } }));
    const map = tools({ fetch });
    const bad = ["", "../x", "1/2", `${INVOICE_ID}?x=1`, `${INVOICE_ID}#f`, `${INVOICE_ID}%2f`, "a b", `${INVOICE_ID}\n`, "x".repeat(65), "..", ".", "1001", `${INVOICE_ID}\u0000`, "é"];
    for (const invoiceId of bad) {
      for (const name of ["xero_get_invoice", "xero_void_invoice"] as const) {
        await expect(run(map, name, { invoiceId })).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(run(map, "xero_find_invoices", { contactId: invoiceId })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const invoiceId of [5, null, [INVOICE_ID], { a: 1 }, undefined]) {
      await expect(run(map, "xero_get_invoice", { invoiceId } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{ status: "AUTHORISED,DELETED" }, { status: "authorised" }, { status: "x&Statuses=PAID" }, { status: 5 }] as JsonObject[]) {
      await expect(run(map, "xero_find_invoices", input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    await run(map, "xero_get_invoice", { invoiceId: INVOICE_ID.toUpperCase() });
    expect(requests[0]!.url.pathname).toBe(`/api.xro/2.0/Invoices/${INVOICE_ID.toUpperCase()}`);
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string, unknown]> = [
      [401, "unauthorized", { Title: "Unauthorized", Detail: `AuthenticationUnsuccessful ${TOKEN}` }],
      [403, "forbidden", { Type: "AuthorizationUnsuccessful", Message: `no, ${TOKEN}` }],
      [404, "not_found", { Message: "The resource you're looking for cannot be found" }],
      [429, "rate_limited", { Message: "Rate limit exceeded sentinel-secret-query" }],
      [500, "http_error", { Message: "boom sentinel-secret-query" }],
      [302, "http_error", {}],
      [400, "http_error", { Type: "Not A Code!", Message: "m" }]
    ];
    for (const [status, code, body] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "xero_find_contacts", { nameContains: "sentinel-secret-query" }).catch((e: unknown) => e) as XeroModule.XeroToolError;
      expect(error).toBeInstanceOf(xero.XeroToolError);
      expect(error).toMatchObject({ code, status });
      expect(error.message).toContain(`HTTP ${status}`);
      for (const secret of [TOKEN, "sentinel-secret-query", "AuthenticationUnsuccessful", "cannot be found", "Rate limit", "boom", "no,", "Not A Code"]) {
        expect(error.message).not.toContain(secret);
        expect(JSON.stringify(error)).not.toContain(secret);
      }
    }
    const { fetch } = fakeFetch(() => ({ status: 400, json: { Type: "ValidationException", Message: "A validation exception occurred" } }));
    const error = await run(tools({ fetch }), "xero_get_invoice", { invoiceId: INVOICE_ID }).catch((e: unknown) => e) as XeroModule.XeroToolError;
    expect(error.xeroCode).toBe("ValidationException");
    expect(error.message).toContain("ValidationException");
    expect(error.message).not.toContain("A validation exception");
  });

  it("answers invalid_response for a body that is not the expected JSON, and drops a throwing fetch's message", async () => {
    for (const text of ["not json", "\"string\"", "{}", "[]"]) {
      const { fetch } = fakeFetch(() => ({ text }));
      await expect(run(tools({ fetch }), "xero_list_accounts")).rejects.toMatchObject({ code: "invalid_response" });
    }
    const throwing: XeroFetch = async () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); };
    const error = await run(tools({ fetch: throwing }), "xero_list_accounts").catch((e: unknown) => e) as XeroModule.XeroToolError;
    expect(error).toBeInstanceOf(xero.XeroToolError);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("ECONNREFUSED");
  });
});

describe("approval", () => {
  function draftModel() {
    return scriptedModel({ id: "xero-write-model", turns: [
      { toolCalls: [{ id: "call-1", name: "xero_create_invoice", arguments: { contactId: CONTACT_ID, lineItems: [{ description: "Consulting", quantity: 1, unitAmount: 50 }] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Xero is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Invoices: [INVOICE] } }));
    const model = draftModel();
    const output = await runAgent({ name: "Bookkeeper", model: model.id, tools: xero.createXeroTools({ token: TOKEN, tenantId: TENANT, fetch }) }, "Draft an invoice.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "xero_create_invoice", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the write's risk, and calls Xero only once approved; a void asks at critical risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Invoices: [{ ...INVOICE, Status: "DRAFT" }] } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = draftModel();
    const denied = await runAgent({ name: "Bookkeeper", model: model.id, tools: xero.createXeroTools({ token: TOKEN, tenantId: TENANT, fetch }) }, "Draft an invoice.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "xero_create_invoice", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = draftModel();
    const approved = await runAgent({ name: "Bookkeeper", model: model.id, tools: xero.createXeroTools({ token: TOKEN, tenantId: TENANT, fetch }) }, "Draft an invoice.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { invoiceId: INVOICE_ID, status: "DRAFT" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "PUT" });

    const voidModel = scriptedModel({ id: "xero-void-model", turns: [
      { toolCalls: [{ id: "call-1", name: "xero_void_invoice", arguments: { invoiceId: INVOICE_ID } }] },
      "Done."
    ] });
    const asked = vi.fn(() => ({ approved: false }));
    await runAgent({ name: "Bookkeeper", model: voidModel.id, tools: xero.createXeroTools({ token: TOKEN, tenantId: TENANT, fetch }) }, "Void it.", {
      providers: [voidModel], autoTracing: false, approveTool: asked
    });
    expect(asked.mock.calls[0]![0]).toMatchObject({ toolName: "xero_void_invoice", risk: "critical" });
    expect(requests).toHaveLength(1);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { Accounts: [ACCOUNT] } }));
    const model = scriptedModel({ id: "xero-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "xero_list_accounts", arguments: {} }] },
      "Accounts read."
    ] });
    const output = await runAgent({ name: "Bookkeeper", model: model.id, tools: xero.createXeroTools({ token: TOKEN, tenantId: TENANT, fetch, readOnly: true }) }, "Accounts?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { accounts: [{ code: "200", name: "Sales" }] } });
    expect(requests).toHaveLength(1);
  });
});
