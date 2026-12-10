import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ZendeskModule from "./zendesk.js";
import type { ZendeskFetch, ZendeskToolName, ZendeskToolsOptions } from "./zendesk.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let zendesk: typeof ZendeskModule;
beforeEach(async () => {
  zendesk ??= await import("./zendesk.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-zendesk-token";
const SUB = "fixture-co";
const ORIGIN = `https://${SUB}.zendesk.com`;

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
  const fetch: ZendeskFetch = async (url, init) => {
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

function tools(options: Partial<ZendeskToolsOptions> & { fetch: ZendeskFetch }): Map<string, ToolDefinition> {
  return new Map(zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ZendeskToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof ZendeskModule.ZendeskToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: ZendeskToolName[] = ["zendesk_search", "zendesk_get_ticket", "zendesk_list_ticket_comments", "zendesk_get_user"];
const WRITE_TOOLS: ZendeskToolName[] = ["zendesk_create_ticket", "zendesk_update_ticket", "zendesk_add_comment"];
const DELETE_TOOLS: ZendeskToolName[] = ["zendesk_delete_ticket"];

const TICKET = {
  id: 35436, subject: "Printer on fire", description: "It is on fire.", status: "open", priority: "high", type: "incident", requester_id: 7, assignee_id: 9,
  organization_id: 3, tags: ["fire", "printer"], created_at: "2024-05-01T10:00:00Z", updated_at: "2024-05-02T10:00:00Z", via: { channel: "web" }, custom_fields: [{ id: 1, value: "x" }]
};

describe("createZendeskTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<ZendeskToolsOptions> = {}) => zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch, ...extra } as ZendeskToolsOptions);
    for (const [name, value] of [["readOnly", "true"], ["readOnly", 1], ["readOnly", null], ["allowDelete", "false"], ["allowDelete", 0], ["allowDelete", null]] as const) {
      const thrown = (() => {
        try {
          create({ [name]: value });
        } catch (error) {
          return error;
        }
        return undefined;
      })();
      expect(thrown, `${name}: ${String(value)}`).toBeInstanceOf(TypeError);
      expect((thrown as TypeError).message).toBe(`createZendeskTools: ${name} must be true or false.`);
    }
    for (const value of [undefined, true, false]) {
      expect(() => create({ readOnly: value, allowDelete: value })).not.toThrow();
    }
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    const create = (extra: object) => zendesk.createZendeskTools({ subdomain: SUB, fetch, ...extra } as ZendeskToolsOptions);
    expect(() => create({})).toThrow(TypeError);
    expect(() => create({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => create({ token: TOKEN, email: "no-at-sign" })).toThrow(TypeError);
    expect(() => create({ token: TOKEN, email: "a b@example.com" })).toThrow(TypeError);
    expect(() => create({ token: TOKEN, email: "agent@example.com" })).not.toThrow();
    const bad = "bad token with spaces";
    const error = await failure(() => create({ token: bad }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", `${ORIGIN}/api/v2`, "https://user:pw@x.zendesk.com", `${ORIGIN}?q=1`, "ftp://127.0.0.1"]) {
      const thrown = await failure(() => create({ token: TOKEN, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => create({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    for (const extra of [{ maxResults: 0 }, { maxResults: zendesk.ZENDESK_MAX_RESULTS + 1 }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 31 }, { maxPages: 0 }]) {
      expect(() => create({ token: TOKEN, ...extra })).toThrow(TypeError);
    }
    for (const subdomain of ["", "a.b", "a/b", "a b", "-a", "a-", "A_B", "x".repeat(64), "a:80", "a@b"]) {
      expect(() => zendesk.createZendeskTools({ token: TOKEN, subdomain, fetch })).toThrow(TypeError);
    }
    expect(() => zendesk.createZendeskTools({ token: TOKEN, fetch } as ZendeskToolsOptions)).toThrow(TypeError);
  });

  it("sends the token only in the documented header to the Zendesk API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ticket: TICKET } }));
    await run(tools({ fetch }), "zendesk_get_ticket", { id: 35436 });
    expect(requests[0]!.url.origin).toBe(ORIGIN);
    expect(requests[0]!.url.pathname).toBe("/api/v2/tickets/35436.json");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(zendesk.ZENDESK_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    const basic = fakeFetch(() => ({ json: { ticket: TICKET } }));
    await run(tools({ fetch: basic.fetch, email: "agent@example.com" }), "zendesk_get_ticket", { id: 1 });
    expect(basic.requests[0]!.headers.Authorization).toBe(`Basic ${Buffer.from(`agent@example.com/token:${TOKEN}`).toString("base64")}`);
    expect(basic.requests[0]!.url.href).not.toContain(TOKEN);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "DELETE" ? { status: 204, text: "" }
      : request.url.pathname.endsWith("/comments.json") ? { json: { comments: [] } }
        : request.url.pathname === "/api/v2/search.json" ? { json: { results: [] } } : { json: { ticket: TICKET, user: { id: 7, name: "Ada" } } });
    const map = tools({ fetch });
    await run(map, "zendesk_search", { query: "printer status:open", type: "ticket" });
    expect(requests[0]!.url.pathname).toBe("/api/v2/search.json");
    expect(requests[0]!.url.searchParams.get("query")).toBe("printer status:open type:ticket");
    await run(map, "zendesk_list_ticket_comments", { id: 35436 });
    expect(requests[1]!.url.pathname).toBe("/api/v2/tickets/35436/comments.json");
    await run(map, "zendesk_get_user", { id: 7 });
    expect(requests[2]!.url.pathname).toBe("/api/v2/users/7.json");
    await run(map, "zendesk_create_ticket", { subject: "Help", comment: "Please help", requester: { email: "ada@example.com", name: "Ada" }, priority: "high", tags: ["a", "b"] });
    expect(requests[3]).toMatchObject({ method: "POST", body: { ticket: { subject: "Help", comment: { body: "Please help" }, requester: { email: "ada@example.com", name: "Ada" }, priority: "high", tags: ["a", "b"] } } });
    expect(requests[3]!.url.pathname).toBe("/api/v2/tickets.json");
    await run(map, "zendesk_update_ticket", { id: 35436, status: "solved", assignee_id: 9 });
    expect(requests[4]).toMatchObject({ method: "PUT", body: { ticket: { status: "solved", assignee_id: 9 } } });
    expect(requests[4]!.url.pathname).toBe("/api/v2/tickets/35436.json");
    await run(map, "zendesk_add_comment", { id: 35436, body: "Fixed", public: true });
    expect(requests[5]).toMatchObject({ method: "PUT", body: { ticket: { comment: { body: "Fixed", public: true } } } });
    expect(await run(map, "zendesk_delete_ticket", { id: 35436 })).toEqual({ id: 35436, deleted: true });
    expect(requests[6]).toMatchObject({ method: "DELETE" });
    expect(requests[6]!.url.pathname).toBe("/api/v2/tickets/35436.json");
  });

  it("returns whitelisted projections, with the comment visibility flagged", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/comments.json")
      ? { json: { comments: [{ id: 1, author_id: 7, body: "hello", public: true, created_at: "t1", via: { x: 1 }, attachments: [{ id: 1 }] }, { id: 2, author_id: 9, body: "x".repeat(5000), public: false, created_at: "t2" }] } }
      : request.url.pathname.startsWith("/api/v2/users/") ? { json: { user: { id: 7, name: "Ada", email: "ada@example.com", role: "end-user", organization_id: 3, phone: "123", notes: "private" } } }
        : request.url.pathname === "/api/v2/search.json" ? { json: { results: [{ result_type: "ticket", id: 1, subject: "S", status: "open", url: "https://x", secret: "s" }] } }
          : { json: { ticket: TICKET } });
    const map = tools({ fetch });
    expect(await run(map, "zendesk_get_ticket", { id: 35436 })).toEqual({
      id: 35436, subject: "Printer on fire", description: "It is on fire.", status: "open", priority: "high", type: "incident", requester_id: 7, assignee_id: 9,
      organization_id: 3, tags: ["fire", "printer"], created_at: "2024-05-01T10:00:00Z", updated_at: "2024-05-02T10:00:00Z"
    });
    const comments = await run(map, "zendesk_list_ticket_comments", { id: 35436 }) as { comments: Array<{ body: string; public: boolean }>; truncated: boolean };
    expect(comments.comments.map((c) => c.public)).toEqual([true, false]);
    expect(comments.comments[1]!.body.length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(comments)).not.toContain("attachments");
    expect(await run(map, "zendesk_get_user", { id: 7 })).toEqual({ id: 7, name: "Ada", email: "ada@example.com", role: "end-user", organization_id: 3 });
    expect(await run(map, "zendesk_search", { query: "printer" })).toEqual({ results: [{ result_type: "ticket", id: 1, subject: "S", status: "open" }], truncated: false });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as ZendeskToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", name: "zendesk" });
    }
    expect(all.find((tool) => tool.name === "zendesk_delete_ticket")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number) => ({ json: { results: [{ id: index * 2 + 1, result_type: "ticket", subject: "a" }, { id: index * 2 + 2, result_type: "ticket", subject: "b" }], next_page: `${ORIGIN}/api/v2/search.json?page=${index + 2}&query=x` } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "zendesk_search", { query: "x" });
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("page")).toBe("2");
    expect(capped).toMatchObject({ truncated: true });
    expect((capped as { results: unknown[] }).results).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "zendesk_search", { query: "x" });
    expect((result as { results: unknown[] }).results).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { comments: [{ id: 1, body: "a", public: true }], links: { next: `${ORIGIN}/api/v2/tickets/1/comments.json?page[after]=abc` } } }
      : { json: { comments: [{ id: 2, body: "b", public: true }], links: { next: null } } });
    expect(await run(tools({ fetch: done.fetch }), "zendesk_list_ticket_comments", { id: 1 })).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);
  });

  it("follows a next link only on the same subdomain under /api/v2/", async () => {
    for (const next of [
      "https://evil.example.com/api/v2/search.json?page=2", `${ORIGIN}/other/path?page=2`, `https://user:pw@${SUB}.zendesk.com/api/v2/search.json`,
      `https://other-co.zendesk.com/api/v2/search.json?page=2`, `http://${SUB}.zendesk.com/api/v2/search.json?page=2`, `${ORIGIN}/api/v2/../v1/x`, "not a url", 7
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { results: [], next_page: next } }));
      const error = await failure(run(tools({ fetch }), "zendesk_search", { query: "x" }));
      expect(error.code).toBe("invalid_response");
      expect(requests).toHaveLength(1);
    }
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds: unknown[] = ["1", "1/../2", -1, 0, 1.5, 2 ** 53, Number.NaN, null, "", {}, [1]];
    for (const id of badIds) {
      for (const name of ["zendesk_get_ticket", "zendesk_list_ticket_comments", "zendesk_get_user", "zendesk_delete_ticket"] as const) {
        expect((await failure(run(map, name, { id: id as number }))).code).toBe("invalid_input");
      }
      expect((await failure(run(map, "zendesk_update_ticket", { id: id as number, status: "open" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "zendesk_add_comment", { id: id as number, body: "x", public: false }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "zendesk_search", { query: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_search", { query: "x".repeat(513) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_search", { query: "x", type: "everything" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", { subject: "", comment: "c" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", { subject: "s", comment: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", { subject: "s", comment: "c", priority: "asap" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", { subject: "s", comment: "c", tags: ["a b"] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", { subject: "s", comment: "c", requester: { email: "nope" } }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_update_ticket", { id: 1 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_update_ticket", { id: 1, status: "closed" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("add_comment requires public to be given explicitly", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ticket: TICKET } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "zendesk_add_comment", { id: 1, body: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_add_comment", { id: 1, body: "x", public: "yes" as unknown as boolean }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_add_comment", { id: 1, body: "x", public: null as unknown as boolean }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_add_comment", { id: 1, body: "x", ...(Object.create({ public: true }) as object) }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "zendesk_add_comment", { id: 1, body: "internal note", public: false });
    expect(requests[0]!.body).toEqual({ ticket: { comment: { body: "internal note", public: false } } });
    const schema = zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch }).find((tool) => tool.name === "zendesk_add_comment")!.inputSchema as { required: string[] };
    expect(schema.required).toContain("public");
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-ticket-Printer";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { error: "Couldn'tAuthenticate", description: secret }, "unauthorized", undefined],
      [403, { error: "Forbidden", description: secret }, "forbidden", "Forbidden"],
      [404, { error: "RecordNotFound", description: secret }, "not_found", "RecordNotFound"],
      [409, { error: "Conflict", description: secret }, "conflict", "Conflict"],
      [422, { error: { title: "Invalid attribute", message: secret } }, "http_error", "Invalid attribute"],
      [500, { error: "x ".repeat(50) + secret }, "http_error", undefined]
    ];
    for (const [status, json, code, zendeskCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "zendesk_get_ticket", { id: 1 }));
      expect(error).toBeInstanceOf(zendesk.ZendeskToolError);
      expect(error).toMatchObject({ code, status, zendeskCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "zendesk_get_ticket", { id: 1 }))).code).toBe("invalid_response");
    const dropped: ZendeskFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "zendesk_get_ticket", { id: 1 }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: { ticket: TICKET } };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { error: "TooManyRequests" }, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "zendesk_get_ticket", { id: 1 });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ id: 35436 });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "zendesk_get_ticket", { id: 1 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ id: 35436 });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "zendesk_get_ticket", { id: 1 }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "zendesk_create_ticket", { subject: "s", comment: "c" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "zendesk_delete_ticket", { id: 1 }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ticket: TICKET } }));
    let count = 0;
    const map = new Map(zendesk.createZendeskTools({ subdomain: SUB, getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "zendesk_get_ticket", { id: 1 });
    await run(map, "zendesk_get_ticket", { id: 1 });
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const rejecting = new Map(zendesk.createZendeskTools({ subdomain: SUB, getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "zendesk_get_ticket", { id: 1 }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => zendesk.createZendeskTools(Object.create({ token: TOKEN, subdomain: SUB, fetch }) as ZendeskToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, email: "x@example.com" }) as object, { token: TOKEN, subdomain: SUB, fetch }) as ZendeskToolsOptions;
    expect(zendesk.createZendeskTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "zendesk_get_ticket", Object.create({ id: 1 }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "zendesk_create_ticket", Object.create({ subject: "s", comment: "c" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "zendesk-model", turns: [
      { toolCalls: [{ id: "call-1", name: "zendesk_add_comment", arguments: { id: 35436, body: "We are on it.", public: true } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Zendesk is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { ticket: TICKET } }));
    const model = createModel();
    const output = await runAgent({ name: "Support", model: model.id, tools: zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch }) }, "Reply.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "zendesk_add_comment", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Support", model: approvedModel.id, tools: zendesk.createZendeskTools({ token: TOKEN, subdomain: SUB, fetch }) }, "Reply.", {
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
    const error = await failure(run(tools({ fetch }), "zendesk_get_ticket", { id: 1 }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
