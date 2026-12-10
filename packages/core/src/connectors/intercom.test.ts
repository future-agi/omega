import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as IntercomModule from "./intercom.js";
import type { IntercomFetch, IntercomToolName, IntercomToolsOptions } from "./intercom.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let intercom: typeof IntercomModule;
beforeEach(async () => {
  intercom ??= await import("./intercom.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-intercom-token";
const ORIGIN = "https://api.intercom.io";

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
  const fetch: IntercomFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method, url: new URL(url), headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body), signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "{}" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<IntercomToolsOptions> & { fetch: IntercomFetch }): Map<string, ToolDefinition> {
  return new Map(intercom.createIntercomTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: IntercomToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof IntercomModule.IntercomToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: IntercomToolName[] = ["intercom_search_contacts", "intercom_search_conversations", "intercom_get_conversation", "intercom_list_admins"];
const WRITE_TOOLS: IntercomToolName[] = ["intercom_reply", "intercom_close_conversation", "intercom_assign_conversation", "intercom_create_contact_note"];
const DELETE_TOOLS: IntercomToolName[] = ["intercom_delete_contact"];

const CONTACT = {
  type: "contact", id: "6657abc0001", external_id: "u-1", role: "user", email: "ada@example.com", name: "Ada", phone: "+100",
  created_at: 1714557600, updated_at: 1714557700, last_seen_at: 1714557800, custom_attributes: { plan: "secret-plan" }, location: { city: "x" }
};

const CONVERSATION = {
  type: "conversation", id: "123456", title: "Printer", state: "open", open: true, read: true, priority: "not_priority",
  admin_assignee_id: 42, team_assignee_id: null, created_at: 1714557600, updated_at: 1714557700,
  source: { type: "conversation", body: "<p>My printer is <b>on fire</b></p>", author: { type: "user", id: "6657abc0001", email: "ada@example.com" } },
  contacts: { contacts: [{ type: "contact", id: "6657abc0001" }] },
  conversation_parts: { total_count: 2, conversation_parts: [
    { id: "p1", part_type: "comment", body: "<p>We are on it &amp; calling the vendor.</p>", author: { type: "admin", id: "42", name: "Grace", email: "grace@example.com" }, created_at: 1714557650, attachments: [{ url: "https://x" }] },
    { id: "p2", part_type: "note", body: `<p>${"x".repeat(5000)}</p>`, author: { type: "admin", id: "42", name: "Grace" }, created_at: 1714557660 }
  ] },
  custom_attributes: { secret: "secret-attr" }
};

function listPage(data: unknown[], startingAfter?: string) {
  return { type: "list", data, total_count: 99, pages: { type: "pages", page: 1, per_page: data.length, ...(startingAfter === undefined ? {} : { next: { page: 2, starting_after: startingAfter } }) } };
}

describe("createIntercomTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<IntercomToolsOptions> = {}) => intercom.createIntercomTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => intercom.createIntercomTools({ fetch, ...extra } as IntercomToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN })).not.toThrow();
    expect(() => create({ getToken: () => TOKEN, region: "eu" })).not.toThrow();
    expect(() => create({ token: TOKEN, region: "mars" })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => create({ token: bad }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", `${ORIGIN}/contacts`, "https://user:pw@api.intercom.io", `${ORIGIN}?q=1`, "ftp://127.0.0.1"]) {
      const thrown = await failure(() => create({ token: TOKEN, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => create({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    for (const extra of [{ maxResults: 0 }, { maxResults: intercom.INTERCOM_MAX_RESULTS + 1 }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { maxPages: 0 }, { maxPages: 101 }]) {
      expect(() => create({ token: TOKEN, ...extra })).toThrow(TypeError);
    }
  });

  it("sends the token only in the documented header to the Intercom API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { type: "admin.list", admins: [] } }));
    await run(tools({ fetch }), "intercom_list_admins");
    expect(requests[0]!.url.href).toBe(`${ORIGIN}/admins`);
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    for (const [region, origin] of [["eu", "https://api.eu.intercom.io"], ["au", "https://api.au.intercom.io"], ["us", ORIGIN]] as const) {
      const regional = fakeFetch(() => ({ json: { admins: [] } }));
      await run(tools({ fetch: regional.fetch, region }), "intercom_list_admins");
      expect(regional.requests[0]!.url.origin).toBe(origin);
    }
    expect(intercom.INTERCOM_API_BASE_URLS).toEqual({ us: ORIGIN, eu: "https://api.eu.intercom.io", au: "https://api.au.intercom.io" });
    expect(intercom.INTERCOM_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends the pinned Intercom-Version header on every request", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? { json: { id: "6657abc0001", object: "contact", deleted: true } }
      : request.url.pathname.endsWith("/search") ? { json: listPage([]) } : request.url.pathname === "/admins" ? { json: { admins: [] } } : { json: CONVERSATION });
    const map = tools({ fetch });
    await run(map, "intercom_list_admins");
    await run(map, "intercom_search_contacts", { field: "email", operator: "=", value: "ada@example.com" });
    await run(map, "intercom_get_conversation", { id: "123456" });
    await run(map, "intercom_reply", { conversationId: "123456", adminId: "42", body: "Hi", type: "note" });
    await run(map, "intercom_delete_contact", { id: "6657abc0001" });
    expect(intercom.INTERCOM_API_VERSION).toMatch(/^\d+\.\d+$/);
    expect(requests).toHaveLength(5);
    for (const request of requests) expect(request.headers["Intercom-Version"]).toBe(intercom.INTERCOM_API_VERSION);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (request.method === "DELETE") return { json: { id: "6657abc0001", object: "contact", deleted: true } };
      if (path.endsWith("/search")) return { json: listPage(path.startsWith("/contacts") ? [CONTACT] : [CONVERSATION]) };
      if (path.endsWith("/notes")) return { json: { type: "note", id: "77", body: "<p>VIP</p>", created_at: 1, author: { type: "admin", id: "42" } } };
      return { json: CONVERSATION };
    });
    const map = tools({ fetch });
    await run(map, "intercom_search_contacts", { field: "email", operator: "=", value: "ada@example.com" });
    expect(requests[0]).toMatchObject({ method: "POST", body: { query: { field: "email", operator: "=", value: "ada@example.com" }, pagination: { per_page: 100 } } });
    expect(requests[0]!.url.pathname).toBe("/contacts/search");
    await run(map, "intercom_search_conversations", { field: "open", operator: "=", value: true });
    expect(requests[1]).toMatchObject({ method: "POST", body: { query: { field: "open", operator: "=", value: true } } });
    expect(requests[1]!.url.pathname).toBe("/conversations/search");
    await run(map, "intercom_get_conversation", { id: "123456" });
    expect(requests[2]!.method).toBe("GET");
    expect(requests[2]!.url.pathname).toBe("/conversations/123456");
    expect(requests[2]!.url.searchParams.get("display_as")).toBeNull();

    await run(map, "intercom_reply", { conversationId: "123456", adminId: "42", body: "On it", type: "comment" });
    expect(requests[3]).toMatchObject({ method: "POST", body: { message_type: "comment", type: "admin", admin_id: "42", body: "On it" } });
    expect(requests[3]!.url.pathname).toBe("/conversations/123456/reply");
    await run(map, "intercom_close_conversation", { conversationId: "123456", adminId: "42" });
    expect(requests[4]).toMatchObject({ method: "POST", body: { message_type: "close", type: "admin", admin_id: "42" } });
    expect(requests[4]!.url.pathname).toBe("/conversations/123456/parts");
    await run(map, "intercom_assign_conversation", { conversationId: "123456", adminId: "42", assigneeId: "43" });
    expect(requests[5]).toMatchObject({ method: "POST", body: { message_type: "assignment", type: "admin", admin_id: "42", assignee_id: "43" } });
    expect(await run(map, "intercom_create_contact_note", { contactId: "6657abc0001", adminId: "42", body: "VIP" })).toMatchObject({ id: "77", body: "VIP" });
    expect(requests[6]).toMatchObject({ method: "POST", body: { admin_id: "42", body: "VIP" } });
    expect(requests[6]!.url.pathname).toBe("/contacts/6657abc0001/notes");
    expect(await run(map, "intercom_delete_contact", { id: "6657abc0001" })).toEqual({ id: "6657abc0001", deleted: true });
    expect(requests[7]!.url.pathname).toBe("/contacts/6657abc0001");
    expect(requests.slice(3, 7).every((request) => request.headers["Content-Type"] === "application/json")).toBe(true);
  });

  it("returns whitelisted projections, with bodies as capped plain text", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname === "/contacts/search" ? { json: listPage([CONTACT]) }
      : request.url.pathname === "/admins" ? { json: { admins: [{ type: "admin", id: "42", name: "Grace", email: "grace@example.com", away_mode_enabled: false, avatar: { image_url: "x" }, team_ids: [1] }] } }
        : { json: CONVERSATION });
    const map = tools({ fetch });
    expect(await run(map, "intercom_search_contacts", { field: "email", operator: "=", value: "ada@example.com" })).toEqual({
      contacts: [{ id: "6657abc0001", external_id: "u-1", role: "user", email: "ada@example.com", name: "Ada", phone: "+100", created_at: 1714557600, updated_at: 1714557700, last_seen_at: 1714557800 }],
      truncated: false
    });
    expect(await run(map, "intercom_list_admins")).toEqual({ admins: [{ id: "42", name: "Grace", email: "grace@example.com", away_mode_enabled: false }], truncated: false });
    const conversation = await run(map, "intercom_get_conversation", { id: "123456" }) as {
      body: string; parts: Array<{ body: string; author: JsonObject; part_type: string }>; truncated: boolean;
    };
    expect(conversation).toMatchObject({ id: "123456", state: "open", admin_assignee_id: 42, body: "My printer is on fire" });
    expect(conversation.parts[0]).toMatchObject({ id: "p1", part_type: "comment", body: "We are on it & calling the vendor.", author: { type: "admin", id: "42", name: "Grace" } });
    expect(conversation.parts[1]!.body.length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(conversation)).not.toContain("secret-attr");
    expect(JSON.stringify(conversation)).not.toContain("attachments");
    expect(JSON.stringify(conversation)).not.toContain("<p>");
  });

  it("reads conversation bodies as HTML and keeps a literal '<' and the text after it", async () => {
    const parts = [
      { id: "p1", part_type: "comment", body: "<p>my bill is &lt; $70 &amp;amp; more</p>", author: { type: "user", id: "6657abc0001" } },
      { id: "p2", part_type: "comment", body: "is 3 <4 or 5", author: { type: "user", id: "6657abc0001" } }
    ];
    const { fetch, requests } = fakeFetch(() => ({ json: { ...CONVERSATION, conversation_parts: { total_count: 2, conversation_parts: parts } } }));
    const conversation = await run(tools({ fetch }), "intercom_get_conversation", { id: "123456" }) as { parts: Array<{ body: string }> };
    expect(requests[0]!.url.searchParams.get("display_as")).toBeNull();
    expect(conversation.parts.map((part) => part.body)).toEqual(["my bill is < $70 &amp; more", "is 3 <4 or 5"]);
  });

  it("refuses readOnly and allowDelete values that are not true or false, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    for (const [key, value] of [["readOnly", "true"], ["readOnly", 1], ["readOnly", null], ["allowDelete", "false"], ["allowDelete", 0], ["allowDelete", "secret-flag"]] as const) {
      const error = await failure(() => intercom.createIntercomTools({ token: TOKEN, fetch, [key]: value } as unknown as IntercomToolsOptions));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe(`createIntercomTools: ${key} must be true or false.`);
    }
    const names = (options: Partial<IntercomToolsOptions>) => intercom.createIntercomTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names({ readOnly: undefined, allowDelete: undefined })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ readOnly: false, allowDelete: true })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
  });

  it("search sends only allowlisted fields and operators", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: listPage([]) }));
    const map = tools({ fetch });
    for (const field of intercom.INTERCOM_CONTACT_SEARCH_FIELDS) {
      await run(map, "intercom_search_contacts", { field, operator: "=", value: "x" });
    }
    for (const field of intercom.INTERCOM_CONVERSATION_SEARCH_FIELDS) {
      await run(map, "intercom_search_conversations", { field, operator: "=", value: "x" });
    }
    for (const operator of intercom.INTERCOM_SEARCH_OPERATORS) {
      await run(map, "intercom_search_contacts", { field: "created_at", operator, value: 1714557600 });
    }
    const sent = requests.length;
    expect(sent).toBe(intercom.INTERCOM_CONTACT_SEARCH_FIELDS.length + intercom.INTERCOM_CONVERSATION_SEARCH_FIELDS.length + intercom.INTERCOM_SEARCH_OPERATORS.length);
    for (const field of ["custom_attributes.secret", "id OR 1", "", "email ", "__proto__", "source.body", 7]) {
      expect((await failure(run(map, "intercom_search_contacts", { field: field as string, operator: "=", value: "x" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_search_conversations", { field: field as string, operator: "=", value: "x" }))).code).toBe("invalid_input");
    }
    for (const operator of ["==", "LIKE", "OR", "", "IN", 1]) {
      expect((await failure(run(map, "intercom_search_contacts", { field: "email", operator: operator as string, value: "x" }))).code).toBe("invalid_input");
    }
    for (const value of [null, {}, [], "x".repeat(257), Number.NaN, Number.POSITIVE_INFINITY]) {
      expect((await failure(run(map, "intercom_search_contacts", { field: "email", operator: "=", value: value as string }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "intercom_search_contacts", Object.assign(Object.create({ field: "email" }) as object, { operator: "=", value: "x" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(sent);
    for (const request of requests) {
      const query = (request.body as { query: JsonObject }).query;
      expect(Object.keys(query).sort()).toEqual(["field", "operator", "value"]);
    }
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = intercom.createIntercomTools({ token: TOKEN, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as IntercomToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "intercom" });
    }
    expect(all.find((tool) => tool.name === "intercom_delete_contact")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const contacts = (index: number) => [{ ...CONTACT, id: `c${index}a` }, { ...CONTACT, id: `c${index}b` }];
    const pages = fakeFetch((_request, index) => ({ json: listPage(contacts(index), `cursor${index}`) }));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "intercom_search_contacts", { field: "role", operator: "=", value: "user" }) as { contacts: unknown[]; truncated: boolean };
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.body).toMatchObject({ query: { field: "role" }, pagination: { starting_after: "cursor0" } });
    expect(capped.truncated).toBe(true);
    expect(capped.contacts).toHaveLength(4);

    const limited = fakeFetch((_request, index) => ({ json: listPage(contacts(index), `cursor${index}`) }));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "intercom_search_contacts", { field: "role", operator: "=", value: "user" }) as { contacts: unknown[]; truncated: boolean };
    expect(result.contacts).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(limited.requests[0]!.body).toMatchObject({ pagination: { per_page: 3 } });

    const done = fakeFetch((_request, index) => ({ json: listPage(contacts(index), index === 0 ? "cursor0" : undefined) }));
    expect(await run(tools({ fetch: done.fetch }), "intercom_search_contacts", { field: "role", operator: "=", value: "user" })).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);

    for (const next of [{ starting_after: "https://evil.example.com/x" }, { starting_after: "bad cursor" }, { starting_after: "" }, { starting_after: 7 }, { starting_after: "a".repeat(600) }, { page: 2 }]) {
      const bad = fakeFetch(() => ({ json: { type: "list", data: contacts(0), pages: { next } } }));
      expect((await failure(run(tools({ fetch: bad.fetch }), "intercom_search_contacts", { field: "role", operator: "=", value: "user" }))).code).toBe("invalid_response");
      expect(bad.requests).toHaveLength(1);
    }
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds: unknown[] = ["", "a".repeat(65), "12/34", "../admins", "12 34", "12?x=1", "12%2F34", "id-1", 12, null, {}];
    for (const id of badIds) {
      expect((await failure(run(map, "intercom_get_conversation", { id: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_delete_contact", { id: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_reply", { conversationId: id as string, adminId: "42", body: "x", type: "note" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_reply", { conversationId: "1", adminId: id as string, body: "x", type: "note" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_close_conversation", { conversationId: id as string, adminId: "42" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_assign_conversation", { conversationId: "1", adminId: "42", assigneeId: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "intercom_create_contact_note", { contactId: id as string, adminId: "42", body: "x" }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "intercom_reply", { conversationId: "1", adminId: "42", body: "x", type: "email" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "intercom_reply", { conversationId: "1", adminId: "42", body: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "intercom_reply", { conversationId: "1", adminId: "42", body: "", type: "note" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "intercom_reply", { conversationId: "1", adminId: "42", body: "x".repeat(10_001), type: "note" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "intercom_create_contact_note", { contactId: "1", adminId: "42", body: "" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-ada";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { type: "error.list", errors: [{ code: "unauthorized", message: secret }] }, "unauthorized", "unauthorized"],
      [403, { type: "error.list", errors: [{ code: "forbidden", message: secret }] }, "forbidden", "forbidden"],
      [404, { type: "error.list", errors: [{ code: "not_found", message: secret }] }, "not_found", "not_found"],
      [409, { type: "error.list", errors: [{ code: "conflict", message: secret }] }, "conflict", "conflict"],
      [400, { type: "error.list", errors: [{ code: `bad ${secret}`, message: secret }] }, "http_error", undefined],
      [500, { message: secret }, "http_error", undefined]
    ];
    for (const [status, json, code, intercomCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "intercom_get_conversation", { id: "123456" }));
      expect(error).toBeInstanceOf(intercom.IntercomToolError);
      expect(error).toMatchObject({ code, status, intercomCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "intercom_get_conversation", { id: "1" }))).code).toBe("invalid_response");
    const dropped: IntercomFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "intercom_get_conversation", { id: "1" }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: CONVERSATION };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { type: "error.list", errors: [{ code: "rate_limit_exceeded" }] }, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "intercom_get_conversation", { id: "1" });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ id: "123456" });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "intercom_get_conversation", { id: "1" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ id: "123456" });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "intercom_get_conversation", { id: "1" }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "intercom_reply", { conversationId: "1", adminId: "42", body: "x", type: "note" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "intercom_delete_contact", { id: "1" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
    const brokenClose = fakeFetch(() => ({ status: 502 }));
    expect(await failure(run(tools({ fetch: brokenClose.fetch }), "intercom_close_conversation", { conversationId: "1", adminId: "42" }))).toMatchObject({ code: "http_error", status: 502 });
    expect(brokenClose.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { admins: [] } }));
    let count = 0;
    const map = new Map(intercom.createIntercomTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "intercom_list_admins");
    await run(map, "intercom_list_admins");
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const rejecting = new Map(intercom.createIntercomTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "intercom_list_admins"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { admins: [] } }));
    expect(() => intercom.createIntercomTools(Object.create({ token: TOKEN, fetch }) as IntercomToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, region: "eu" }) as object, { token: TOKEN, fetch }) as IntercomToolsOptions;
    const all = intercom.createIntercomTools(inherited);
    expect(all.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "intercom_get_conversation", Object.create({ id: "1" }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "intercom_reply", Object.create({ conversationId: "1", adminId: "42", body: "x", type: "note" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(new Map(all.map((tool) => [tool.name, tool])), "intercom_list_admins");
    expect(requests[0]!.url.origin).toBe(ORIGIN);
  });

  function createModel() {
    return scriptedModel({ id: "intercom-model", turns: [
      { toolCalls: [{ id: "call-1", name: "intercom_reply", arguments: { conversationId: "123456", adminId: "42", body: "Vendor called.", type: "note" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Intercom is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: CONVERSATION }));
    const model = createModel();
    const output = await runAgent({ name: "Support", model: model.id, tools: intercom.createIntercomTools({ token: TOKEN, fetch }) }, "Note it.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "intercom_reply", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Support", model: approvedModel.id, tools: intercom.createIntercomTools({ token: TOKEN, fetch }) }, "Note it.", {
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
    const error = await failure(run(tools({ fetch }), "intercom_get_conversation", { id: "1" }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
