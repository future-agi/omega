import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as FreshdeskModule from "./freshdesk.js";
import type { FreshdeskFetch, FreshdeskToolName, FreshdeskToolsOptions } from "./freshdesk.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let freshdesk: typeof FreshdeskModule;
beforeEach(async () => {
  freshdesk ??= await import("./freshdesk.js");
});

const API_KEY = "fixture-freshdesk-token";
const BASIC = `Basic ${Buffer.from(`${API_KEY}:X`).toString("base64")}`;
const BASE = "https://acme.freshdesk.com/api/v2";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; link?: string };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: FreshdeskFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => (name.toLowerCase() === "link" ? answer.link ?? null : null) },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<FreshdeskToolsOptions> & { fetch: FreshdeskFetch }): Map<string, ToolDefinition> {
  return new Map(freshdesk.createFreshdeskTools({ domain: "acme", apiKey: API_KEY, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: FreshdeskToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: FreshdeskToolName[] = ["freshdesk_search_tickets", "freshdesk_get_ticket", "freshdesk_list_tickets", "freshdesk_get_contact"];
const WRITE_TOOLS: FreshdeskToolName[] = ["freshdesk_create_ticket", "freshdesk_reply", "freshdesk_add_note", "freshdesk_update_ticket"];
const DELETE_TOOLS: FreshdeskToolName[] = ["freshdesk_delete_ticket"];

const TICKET = {
  id: 1001, subject: "Printer on fire", description: "<div>html</div>", description_text: "The printer is on fire", status: 2, priority: 4,
  requester_id: 77, responder_id: 5, group_id: 9, tags: ["urgent", "hardware"], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z",
  due_by: "2026-01-03T00:00:00Z", source: 2, email_config_id: 1, custom_fields: { secret: "x" }, cc_emails: ["boss@example.com"], to_emails: null,
  conversations: [
    { id: 2001, body: "<p>html</p>", body_text: "We are looking", incoming: false, private: true, user_id: 5, created_at: "2026-01-01T01:00:00Z", support_email: "s@example.com", to_emails: ["a@example.com"] }
  ]
};

describe("createFreshdeskTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    const make = (options: object) => () => freshdesk.createFreshdeskTools({ domain: "acme", fetch, ...options } as FreshdeskToolsOptions);
    expect(make({})).toThrow(TypeError);
    expect(make({ apiKey: API_KEY, getApiKey: () => API_KEY })).toThrow(TypeError);
    expect(make({ apiKey: "" })).toThrow(TypeError);
    expect(make({ apiKey: "has space" })).toThrow(TypeError);
    expect(make({ apiKey: 7 })).toThrow(TypeError);
    expect(make({ getApiKey: "nope" })).toThrow(TypeError);
    expect(() => freshdesk.createFreshdeskTools(undefined as unknown as FreshdeskToolsOptions)).toThrow(TypeError);
    try {
      make({ apiKey: API_KEY, getApiKey: () => API_KEY })();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(API_KEY);
    }
    expect(make({ apiKey: API_KEY })).not.toThrow();
    expect(make({ getApiKey: () => API_KEY })).not.toThrow();
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    const make = (options: object) => () => freshdesk.createFreshdeskTools({ domain: "acme", apiKey: API_KEY, fetch, ...options } as FreshdeskToolsOptions);
    for (const bad of ["false", 0, 1, null, "true", {}]) {
      expect(make({ readOnly: bad })).toThrow(TypeError);
      expect(make({ allowDelete: bad })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "30", null]) expect(make({ timeoutMs: bad })).toThrow(TypeError);
    expect(make({ timeoutMs: 1 })).not.toThrow();
    expect(make({ timeoutMs: 2147483647 })).not.toThrow();
    for (const bad of [0, 1.5, freshdesk.FRESHDESK_MAX_RESULTS + 1, "5"]) expect(make({ maxResults: bad })).toThrow(TypeError);
    for (const bad of [0, 11, 1.5]) expect(make({ maxPages: bad })).toThrow(TypeError);
    expect(freshdesk.FRESHDESK_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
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
      expect(annotations.readOnly).not.toBe(true);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(map.get("freshdesk_reply")!.annotations!.risk).toBe("critical");
    expect(map.get("freshdesk_delete_ticket")!.annotations!.risk).toBe("critical");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/api/v2/tickets") return { json: [TICKET] };
      if (request.url.pathname === "/api/v2/search/tickets") return { json: { total: 1, results: [TICKET] } };
      return { json: TICKET };
    });
    const map = tools({ fetch });
    await run(map, "freshdesk_get_ticket", { ticketId: "1001" });
    await run(map, "freshdesk_list_tickets", {});
    await run(map, "freshdesk_search_tickets", { query: "priority:4" });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe(BASIC);
      expect(request.url.origin).toBe("https://acme.freshdesk.com");
      expect(request.url.pathname.startsWith("/api/v2/")).toBe(true);
      expect(request.url.href).not.toContain(API_KEY);
      expect(request.redirect).toBe("manual");
    }
    expect(requests[0]!.url.pathname).toBe("/api/v2/tickets/1001");
    expect(requests[0]!.url.searchParams.get("include")).toBe("conversations");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (start: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: start + i, subject: `T${start + i}` }));
    const next = (n: number) => `<${BASE}/tickets?page=${n}&per_page=3>; rel="next"`;
    const { fetch, requests } = fakeFetch((_request, index) => ({ json: page(index * 3 + 1, 3), link: next(index + 2) }));
    const limited = await run(tools({ fetch, maxPages: 2, maxResults: 50 }), "freshdesk_list_tickets", {}) as { tickets: Array<{ id: number }>; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(requests[1]!.url.searchParams.get("page")).toBe("2");
    expect(limited.tickets.map((t) => t.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(limited.truncated).toBe(true);

    const capped = fakeFetch((_request, index) => ({ json: page(index * 3 + 1, 3), link: next(index + 2) }));
    const result = await run(tools({ fetch: capped.fetch, maxResults: 4 }), "freshdesk_list_tickets", {}) as { tickets: unknown[]; truncated: boolean };
    expect(result.tickets).toHaveLength(4);
    expect(result.truncated).toBe(true);
    expect(capped.requests).toHaveLength(2);

    const last = fakeFetch(() => ({ json: page(1, 2) }));
    const whole = await run(tools({ fetch: last.fetch }), "freshdesk_list_tickets", {}) as { tickets: unknown[]; truncated: boolean };
    expect(whole).toMatchObject({ truncated: false });
    expect(whole.tickets).toHaveLength(2);
    expect(last.requests).toHaveLength(1);

    const search = fakeFetch((request) => {
      const n = Number(request.url.searchParams.get("page"));
      return { json: { total: 90, results: page((n - 1) * 30 + 1, 30) } };
    });
    const found = await run(tools({ fetch: search.fetch, maxResults: 100, maxPages: 10 }), "freshdesk_search_tickets", { query: "status:2" }) as { tickets: unknown[]; truncated: boolean };
    expect(found.tickets).toHaveLength(90);
    expect(search.requests).toHaveLength(3);
    expect(found.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [{ id: 1 }], link: `<https://evil.example/api/v2/tickets?page=2>; rel="next"` }));
    await expect(run(tools({ fetch }), "freshdesk_list_tickets", {})).rejects.toMatchObject({ name: "FreshdeskToolError", code: "invalid_response" });
    expect(requests).toHaveLength(1);
    const http = fakeFetch(() => ({ json: [{ id: 1 }], link: `<http://acme.freshdesk.com/api/v2/tickets?page=2>; rel="next"` }));
    await expect(run(tools({ fetch: http.fetch }), "freshdesk_list_tickets", {})).rejects.toMatchObject({ code: "invalid_response" });
    expect(http.requests).toHaveLength(1);
  });

  it("get_ticket marks truncated when Freshdesk embeds its limit of 10 conversations, and not below it", async () => {
    const thread = (count: number) => Array.from({ length: count }, (_, i) => ({ id: 3000 + i, body_text: `m${i}`, incoming: true, private: false, user_id: 77, created_at: "2026-01-01T00:00:00Z" }));
    const full = fakeFetch(() => ({ json: { ...TICKET, conversations: thread(10) } }));
    const partial = await run(tools({ fetch: full.fetch }), "freshdesk_get_ticket", { ticketId: "1001" }) as { conversations: unknown[]; truncated?: boolean };
    expect(partial.conversations).toHaveLength(10);
    expect(partial.truncated).toBe(true);
    const short = fakeFetch(() => ({ json: { ...TICKET, conversations: thread(9) } }));
    const whole = await run(tools({ fetch: short.fetch }), "freshdesk_get_ticket", { ticketId: "1001" }) as { conversations: unknown[]; truncated?: boolean };
    expect(whole.conversations).toHaveLength(9);
    expect(whole.truncated).not.toBe(true);
    expect(tools({ fetch: short.fetch }).get("freshdesk_get_ticket")!.description).toContain("first 10 conversations");
  });

  it("list_tickets states Freshdesk's 30-day default window and points to updatedSince", () => {
    const { fetch } = fakeFetch();
    const description = tools({ fetch }).get("freshdesk_list_tickets")!.description;
    expect(description).toContain("past 30 days");
    expect(description).toContain("updatedSince");
  });

  it("update_ticket states that tags replace the ticket's whole tag list", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    const schema = map.get("freshdesk_update_ticket")!.inputSchema as unknown as { properties: { fields: { properties: { tags: { description?: string } } } } };
    expect(schema.properties.fields.properties.tags.description).toContain("whole tag list");
  });

  it("create_ticket and update_ticket state that Freshdesk's notifications may email the requester", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    expect(map.get("freshdesk_create_ticket")!.description).toContain("email the requester");
    expect(map.get("freshdesk_update_ticket")!.description).toContain("email the requester");
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      if (request.url.pathname.startsWith("/api/v2/contacts/")) {
        return { json: { id: 77, name: "Ada", email: "ada@example.com", company_id: 3, phone: "555", address: "1 Way", custom_fields: { a: 1 } } };
      }
      return { json: TICKET };
    });
    const map = tools({ fetch });
    const ticket = await run(map, "freshdesk_get_ticket", { ticketId: "1001" });
    expect(ticket).toMatchObject({
      id: 1001, subject: "Printer on fire", descriptionText: "The printer is on fire", status: 2, priority: 4, requesterId: 77, tags: ["urgent", "hardware"],
      conversations: [{ id: 2001, bodyText: "We are looking", incoming: false, private: true }]
    });
    const text = JSON.stringify(ticket);
    for (const noise of ["custom_fields", "cc_emails", "email_config_id", "html", "support_email", "boss@example.com"]) expect(text).not.toContain(noise);
    const contact = await run(map, "freshdesk_get_contact", { contactId: "77" });
    expect(contact).toEqual({ id: 77, name: "Ada", companyId: 3 });
    expect(await run(map, "freshdesk_get_contact", { contactId: "77", includeEmail: true })).toMatchObject({ email: "ada@example.com" });
    const long = fakeFetch(() => ({ json: { ...TICKET, description_text: "x".repeat(50_000), conversations: [] } }));
    const big = await run(tools({ fetch: long.fetch }), "freshdesk_get_ticket", { ticketId: "1001" }) as { descriptionText: string };
    expect(big.descriptionText.length).toBeLessThan(5000);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.method === "DELETE") return { status: 204 };
      if (request.url.pathname.endsWith("/reply") || request.url.pathname.endsWith("/notes")) return { status: 201, json: { id: 2002, private: true, created_at: "2026-01-01T00:00:00Z", body_text: "x" } };
      return { status: request.method === "POST" ? 201 : 200, json: TICKET };
    });
    const map = tools({ fetch });
    await run(map, "freshdesk_create_ticket", { subject: "Help", description: "Please", email: "ada@example.com", priority: 3, status: 2 });
    await run(map, "freshdesk_reply", { ticketId: "1001", body: "Fixed" });
    await run(map, "freshdesk_add_note", { ticketId: "1001", body: "Internal" });
    await run(map, "freshdesk_add_note", { ticketId: "1001", body: "Shared", private: false });
    await run(map, "freshdesk_update_ticket", { ticketId: "1001", fields: { status: 4, tags: ["a"], responder_id: 5 } });
    const deleted = await run(map, "freshdesk_delete_ticket", { ticketId: "1001" });
    expect(deleted).toMatchObject({ deleted: true, id: "1001" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /api/v2/tickets", "POST /api/v2/tickets/1001/reply", "POST /api/v2/tickets/1001/notes", "POST /api/v2/tickets/1001/notes",
      "PUT /api/v2/tickets/1001", "DELETE /api/v2/tickets/1001"
    ]);
    expect(requests[0]!.body).toEqual({ subject: "Help", description: "Please", email: "ada@example.com", priority: 3, status: 2 });
    expect(requests[1]!.body).toEqual({ body: "Fixed" });
    expect(requests[2]!.body).toEqual({ body: "Internal", private: true });
    expect(requests[3]!.body).toEqual({ body: "Shared", private: false });
    expect(requests[4]!.body).toEqual({ status: 4, tags: ["a"], responder_id: 5 });
    expect(requests[5]!.body).toBeUndefined();
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    await expect(run(map, "freshdesk_update_ticket", { ticketId: "1001", fields: { subject: "no" } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_update_ticket", { ticketId: "1001", fields: {} })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_create_ticket", { subject: "Help", description: "Please", email: "not an email" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_add_note", { ticketId: "1001", body: "x", private: "no" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(6);
  });

  it("refuses an id or name that could change the request path, without calling Freshdesk", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const bad of ["1/../2", "1?x=1", "1#", "../tickets", "", " 1", "1 ", "a1", "1".repeat(40), 1001, null, "%2e", "1\n"]) {
      await expect(run(map, "freshdesk_get_ticket", { ticketId: bad as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "freshdesk_get_contact", { contactId: bad as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "freshdesk_delete_ticket", { ticketId: bad as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "freshdesk_reply", { ticketId: bad as never, body: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "freshdesk_list_tickets", { filter: "../x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_list_tickets", { updatedSince: "2026-01-01&x=1" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("refuses a domain that is not a bare subdomain", () => {
    const { fetch } = fakeFetch();
    const make = (domain: unknown) => () => freshdesk.createFreshdeskTools({ domain, apiKey: API_KEY, fetch } as FreshdeskToolsOptions);
    for (const bad of ["", "a.b", "evil.com/x", "-a", "a-", "A", "a b", "a@b", "a:80", "a/", "a".repeat(64), "ünï", undefined, null, 5, "acme.freshdesk.com", "a\\b"]) {
      expect(make(bad)).toThrow(TypeError);
    }
    expect(make("a")).not.toThrow();
    expect(make("a-b-9")).not.toThrow();
    expect(make("a".repeat(63))).not.toThrow();
  });

  it("search wraps the query in double quotes and refuses one that holds a double quote", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { total: 0, results: [] } }));
    const map = tools({ fetch });
    await run(map, "freshdesk_search_tickets", { query: "priority:4 AND status:2" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/search/tickets");
    expect(requests[0]!.url.searchParams.get("query")).toBe("\"priority:4 AND status:2\"");
    expect(requests[0]!.url.searchParams.get("page")).toBe("1");
    await expect(run(map, "freshdesk_search_tickets", { query: "a\" OR \"b" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_search_tickets", { query: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_search_tickets", { query: "x".repeat(513) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "freshdesk_search_tickets", { query: 5 as never })).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "freshdesk_search_tickets", { query: "x".repeat(512) });
    expect(requests).toHaveLength(2);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const secretQuery = "secret-customer-name";
    const { fetch } = fakeFetch(() => ({
      status: 400,
      json: { description: `Validation failed for ${secretQuery}`, errors: [{ field: "query", message: `leaked ${API_KEY} ${secretQuery}`, code: "invalid_value" }] }
    }));
    const map = tools({ fetch });
    const error = await run(map, "freshdesk_search_tickets", { query: secretQuery }).catch((e: unknown) => e) as InstanceType<typeof FreshdeskModule.FreshdeskToolError>;
    expect(error).toBeInstanceOf(freshdesk.FreshdeskToolError);
    expect(error).toMatchObject({ name: "FreshdeskToolError", code: "http_error", status: 400, freshdeskCode: "invalid_value" });
    for (const text of [error.message, JSON.stringify(error)]) {
      expect(text).toContain("400");
      expect(text).toContain("invalid_value");
      expect(text).not.toContain(secretQuery);
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain("Validation failed");
    }
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const reply = fakeFetch(() => ({ status, json: {} }));
      await expect(run(tools({ fetch: reply.fetch }), "freshdesk_get_ticket", { ticketId: "1" })).rejects.toMatchObject({ code, status });
    }
    const garbage = fakeFetch(() => ({ text: "<html>nope</html>" }));
    await expect(run(tools({ fetch: garbage.fetch }), "freshdesk_get_ticket", { ticketId: "1" })).rejects.toMatchObject({ code: "invalid_response" });
    const rejecting = async () => { throw new Error(`down ${API_KEY}`); };
    const failed = await run(tools({ fetch: rejecting as unknown as FreshdeskFetch }), "freshdesk_get_ticket", { ticketId: "1" }).catch((e: unknown) => e) as Error;
    expect(failed.message).not.toContain(API_KEY);
    expect(failed).toMatchObject({ code: "http_error" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: TICKET }));
    let n = 0;
    const getApiKey = vi.fn(() => `fixture-key-${++n}`);
    const map = new Map(freshdesk.createFreshdeskTools({ domain: "acme", getApiKey, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "freshdesk_get_ticket", { ticketId: "1" });
    await run(map, "freshdesk_get_ticket", { ticketId: "1" });
    expect(getApiKey).toHaveBeenCalledTimes(2);
    expect(requests[0]!.headers.Authorization).toBe(`Basic ${Buffer.from("fixture-key-1:X").toString("base64")}`);
    expect(requests[1]!.headers.Authorization).toBe(`Basic ${Buffer.from("fixture-key-2:X").toString("base64")}`);
    const failing = new Map(freshdesk.createFreshdeskTools({ domain: "acme", getApiKey: async () => { throw new Error(`vault says ${API_KEY}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "freshdesk_get_ticket", { ticketId: "1" }).catch((e: unknown) => e) as Error;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(API_KEY);
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: TICKET }));
    const inherited = Object.create({ domain: "acme", apiKey: API_KEY, fetch, readOnly: true });
    expect(() => freshdesk.createFreshdeskTools(inherited as FreshdeskToolsOptions)).toThrow(TypeError);
    const options = Object.create({ readOnly: true, allowDelete: false, timeoutMs: -1 }) as Record<string, unknown>;
    Object.assign(options, { domain: "acme", apiKey: API_KEY, fetch });
    const map = new Map(freshdesk.createFreshdeskTools(options as unknown as FreshdeskToolsOptions).map((tool) => [tool.name, tool]));
    expect(map.has("freshdesk_delete_ticket")).toBe(true);
    expect(map.has("freshdesk_reply")).toBe(true);
    const input = Object.create({ ticketId: "1001" }) as JsonObject;
    await expect(run(map, "freshdesk_get_ticket", input)).rejects.toMatchObject({ code: "invalid_input" });
    const fields = Object.create({ status: 4 }) as JsonObject;
    await expect(run(map, "freshdesk_update_ticket", { ticketId: "1001", fields })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(run(tools({ fetch }), "freshdesk_get_ticket", { ticketId: "1" }, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const live = new AbortController();
    const hanging: FreshdeskFetch = () => new Promise(() => undefined);
    const pending = run(tools({ fetch: hanging }), "freshdesk_get_ticket", { ticketId: "1" }, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch: hanging, timeoutMs: 10 }), "freshdesk_get_ticket", { ticketId: "1" })).rejects.toMatchObject({ code: "timeout" });
  });

  it("refuses a write when no approveTool handler is configured, and Freshdesk is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { id: 2002, private: true } }));
    const noteModel = () => scriptedModel({ id: "freshdesk-note-model", turns: [
      { toolCalls: [{ id: "call-1", name: "freshdesk_add_note", arguments: { ticketId: "1001", body: "Looking into it" } }] },
      "Done."
    ] });
    let model = noteModel();
    const output = await runAgent({ name: "Support", model: model.id, tools: freshdesk.createFreshdeskTools({ domain: "acme", apiKey: API_KEY, fetch }) }, "Add a note to 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "freshdesk_add_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(API_KEY);

    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    model = noteModel();
    await runAgent({ name: "Support", model: model.id, tools: freshdesk.createFreshdeskTools({ domain: "acme", apiKey: API_KEY, fetch }) }, "Add a note to 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "freshdesk_add_note", risk: "high" });
    expect(requests).toHaveLength(0);

    model = noteModel();
    const approved = await runAgent({ name: "Support", model: model.id, tools: freshdesk.createFreshdeskTools({ domain: "acme", apiKey: API_KEY, fetch }) }, "Add a note to 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(API_KEY);
  });
});
