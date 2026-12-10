import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as HelpScoutModule from "./help-scout.js";
import type { HelpScoutFetch, HelpScoutToolName, HelpScoutToolsOptions } from "./help-scout.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let helpScout: typeof HelpScoutModule;
beforeEach(async () => {
  helpScout ??= await import("./help-scout.js");
});

const TOKEN = "fixture-help-scout-token";
const ORIGIN = "https://api.helpscout.net";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: HelpScoutFetch = async (url, init) => {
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
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<HelpScoutToolsOptions> & { fetch: HelpScoutFetch }): Map<string, ToolDefinition> {
  return new Map(helpScout.createHelpScoutTools({ accessToken: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: HelpScoutToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(promise: Promise<unknown>): Promise<HelpScoutModule.HelpScoutToolError> {
  try {
    await promise;
  } catch (error) {
    return error as HelpScoutModule.HelpScoutToolError;
  }
  throw new Error("expected the call to fail");
}

const READ_TOOLS: HelpScoutToolName[] = [
  "help_scout_list_mailboxes", "help_scout_get_conversation", "help_scout_list_conversations", "help_scout_list_threads", "help_scout_list_customers"
];
const WRITE_TOOLS: HelpScoutToolName[] = ["help_scout_reply_conversation", "help_scout_add_note", "help_scout_update_conversation"];
const DELETE_TOOLS: HelpScoutToolName[] = ["help_scout_delete_conversation"];

const CONVERSATION = {
  id: 1001, number: 7, subject: "Printer", preview: "p".repeat(500), status: "active", state: "published", type: "email", mailboxId: 11,
  assignee: { id: 5, type: "user", first: "Ada", last: "L", email: "ada@example.com", photoUrl: "https://example.com/p.png" },
  primaryCustomer: { id: 9, first: "Grace", last: "H", email: "grace@example.com", phone: "555" },
  tags: [{ id: 1, color: "red", tag: "billing" }], threads: 3, createdAt: "2026-01-01T00:00:00Z", closedAt: null,
  userUpdatedAt: "2026-01-02T00:00:00Z", customerWaitingSince: { time: "2026-01-02T00:00:00Z", friendly: "1 day" },
  cc: ["cc@example.com"], bcc: [], source: { type: "email", via: "customer" }, customFields: [{ id: 2, name: "Plan", text: "Pro", value: "x" }],
  _links: { self: { href: "https://api.helpscout.net/v2/conversations/1001" } }
};

describe("createHelpScoutTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("is exported from the package root", async () => {
    const root = { ...(await import("../index.js")) };
    for (const name of ["createHelpScoutTools", "HelpScoutToolError", "HELP_SCOUT_DEFAULT_TIMEOUT_MS", "HELP_SCOUT_MAX_RESULTS"] as const) {
      expect(Object.getOwnPropertyDescriptor(root, name)?.value, name).toBe(helpScout[name]);
    }
  }, 60_000);

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => helpScout.createHelpScoutTools({})).toThrow(TypeError);
    expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => helpScout.createHelpScoutTools({ accessToken: "" })).toThrow(TypeError);
    for (const accessToken of ["fixture token", "fixture\u0000token", "fixture-té"]) {
      expect(() => helpScout.createHelpScoutTools({ accessToken })).toThrow(TypeError);
      try {
        helpScout.createHelpScoutTools({ accessToken });
      } catch (error) {
        expect(String(error)).not.toContain(accessToken);
      }
    }
    try {
      helpScout.createHelpScoutTools({ accessToken: TOKEN, timeoutMs: 0 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const value of ["false", 0, 1, null, "true"]) {
      expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, readOnly: value as unknown as boolean })).toThrow(TypeError);
      expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, allowDelete: value as unknown as boolean })).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, 2_147_483_648, Number.NaN, Infinity, "30", null]) {
      expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, timeoutMs: value as unknown as number })).toThrow(TypeError);
    }
    expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, maxResults: helpScout.HELP_SCOUT_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(helpScout.HELP_SCOUT_DEFAULT_TIMEOUT_MS).toBe(30_000);
  });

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
    }
    expect(map.get("help_scout_reply_conversation")!.annotations!.risk).toBe("critical");
    expect(map.get("help_scout_delete_conversation")!.annotations!.risk).toBe("critical");
    expect(map.get("help_scout_add_note")!.annotations!.risk).toBe("high");
    expect(map.get("help_scout_update_conversation")!.annotations!.risk).toBe("high");
    expect(map.get("help_scout_reply_conversation")!.description).toMatch(/reopens/);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { mailboxes: [] } } }));
    const inherited = Object.create({ accessToken: TOKEN, readOnly: true }) as HelpScoutToolsOptions;
    expect(() => helpScout.createHelpScoutTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as HelpScoutToolsOptions, { accessToken: TOKEN, fetch });
    const map = new Map(helpScout.createHelpScoutTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("help_scout_reply_conversation")).toBe(true);
    expect(map.has("help_scout_delete_conversation")).toBe(true);
    const input = Object.assign(Object.create({ mailboxId: "1", status: "closed", maxResults: 1 }) as JsonObject, {});
    await run(map, "help_scout_list_conversations", input);
    expect(requests[0]!.url.search).toBe("");
    const write = Object.assign(Object.create({ conversationId: "1001" }) as JsonObject, {});
    expect((await failure(run(map, "help_scout_delete_conversation", write))).code).toBe("invalid_input");
    expect(requests).toHaveLength(1);
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: CONVERSATION }));
    const result = await run(tools({ fetch }), "help_scout_get_conversation", { conversationId: "1001" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.href).toBe(`${ORIGIN}/v3/conversations/1001`);
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers.Accept).toBe("application/json");
    expect(request.headers["Content-Type"]).toBeUndefined();
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    const write = fakeFetch(() => ({ status: 201, headers: { "Resource-Id": "55" } }));
    await run(tools({ fetch: write.fetch }), "help_scout_add_note", { conversationId: "1001", text: "hello" });
    expect(write.requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.stringify(write.requests[0]!.body)).not.toContain(TOKEN);
    expect(write.requests[0]!.url.search).toBe("");
    for (const r of [...requests, ...write.requests]) expect(r.url.origin).toBe(ORIGIN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { mailboxes: [] } } }));
    let n = 0;
    const getAccessToken = vi.fn(async () => `fixture-token-${++n}`);
    const map = new Map(helpScout.createHelpScoutTools({ getAccessToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "help_scout_list_mailboxes");
    await run(map, "help_scout_list_mailboxes");
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(helpScout.createHelpScoutTools({ getAccessToken: async () => { throw new Error("vault says secret-detail"); }, fetch })
      .map((tool) => [tool.name, tool]));
    const error = await failure(run(failing, "help_scout_list_mailboxes"));
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("secret-detail");
    expect(requests).toHaveLength(2);
    const bad = new Map(helpScout.createHelpScoutTools({ getAccessToken: () => "bad token", fetch }).map((tool) => [tool.name, tool]));
    expect(await failure(run(bad, "help_scout_list_mailboxes"))).toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: {} }));
    const controller = new AbortController();
    controller.abort();
    const error = await failure(run(tools({ fetch }), "help_scout_list_mailboxes", {}, { signal: controller.signal } as ToolExecutionContext));
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toEqual([]);
    const live = new AbortController();
    const hang: HelpScoutFetch = () => new Promise(() => undefined);
    const pending = failure(run(tools({ fetch: hang }), "help_scout_list_mailboxes", {}, { signal: live.signal } as ToolExecutionContext));
    live.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    const slow = tools({ fetch: hang, timeoutMs: 20 });
    expect(await failure(run(slow, "help_scout_list_mailboxes"))).toMatchObject({ code: "timeout" });
  });
});

describe("read tools", () => {
  it("read tools project compact JSON", async () => {
    const thread = {
      id: 31, type: "customer", status: "active", state: "published", body: "b".repeat(5000), createdAt: "2026-01-01T00:00:00Z",
      createdBy: { id: 9, type: "customer", first: "Grace", last: "H", email: "grace@example.com", photoUrl: "https://example.com/p.png" },
      customer: { id: 9, email: "grace@example.com", first: "Grace" }, assignedTo: { id: 5, type: "user", first: "Ada" },
      to: ["support@example.com"], source: { type: "email" },
      _embedded: { attachments: [{ id: 3, filename: "log.txt", mimeType: "text/plain", size: 120, width: 0, _links: { data: { href: "https://example.com/data" } } }] }
    };
    const { fetch, requests } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/v2/mailboxes") return { json: { _embedded: { mailboxes: [{ id: 11, name: "Support", slug: "s", email: "help@example.com", createdAt: "a", updatedAt: "b", _links: {} }] } } };
      if (path === "/v3/conversations") return { json: { _embedded: { conversations: [CONVERSATION] } } };
      if (path === "/v3/conversations/1001") return { json: CONVERSATION };
      if (path === "/v3/conversations/1001/threads") return { json: { _embedded: { threads: [thread] } } };
      return { json: { _embedded: { customers: [{
        id: 9, firstName: "Grace", lastName: "H", organizationId: 4, jobTitle: "CTO", conversationCount: 2, createdAt: "a", updatedAt: "b", background: "secret",
        _embedded: { emails: [{ id: 1, value: "grace@example.com", type: "work" }], phones: [{ value: "555" }], social_profiles: [{ value: "x" }] }
      }] } } };
    });
    const map = tools({ fetch });
    expect(await run(map, "help_scout_list_mailboxes")).toEqual({
      mailboxes: [{ id: 11, name: "Support", email: "help@example.com", createdAt: "a", updatedAt: "b" }], truncated: false
    });
    const listed = await run(map, "help_scout_list_conversations") as { conversations: JsonObject[] };
    expect(listed.conversations[0]).toEqual({
      id: 1001, number: 7, subject: "Printer", preview: "p".repeat(300), status: "active", state: "published", type: "email", mailboxId: 11,
      assignee: { id: 5, type: "user", first: "Ada", last: "L" }, primaryCustomer: { id: 9, first: "Grace", last: "H", email: "grace@example.com" },
      tags: ["billing"], threads: 3, createdAt: "2026-01-01T00:00:00Z", closedAt: null, userUpdatedAt: "2026-01-02T00:00:00Z",
      customerWaitingSince: "2026-01-02T00:00:00Z"
    });
    const one = await run(map, "help_scout_get_conversation", { conversationId: "1001" }) as JsonObject;
    expect(one).toMatchObject({
      id: 1001, cc: ["cc@example.com"], bcc: [], source: { type: "email", via: "customer" }, customFields: [{ id: 2, name: "Plan", text: "Pro" }]
    });
    expect(JSON.stringify(one)).not.toMatch(/photoUrl|phone|_links|friendly/);
    const threads = await run(map, "help_scout_list_threads", { conversationId: "1001" }) as { threads: JsonObject[] };
    expect(threads.threads[0]).toEqual({
      id: 31, type: "customer", status: "active", state: "published", createdAt: "2026-01-01T00:00:00Z", body: "b".repeat(4000),
      createdBy: { id: 9, type: "customer", first: "Grace", last: "H", email: "grace@example.com" },
      customer: { id: 9, email: "grace@example.com" }, assignedTo: { id: 5, type: "user" },
      attachments: [{ name: "log.txt", size: 120 }]
    });
    expect(JSON.stringify(threads)).not.toMatch(/example\.com\/data|mimeType/);
    expect(await run(map, "help_scout_list_customers")).toEqual({
      customers: [{ id: 9, firstName: "Grace", lastName: "H", organizationId: 4, jobTitle: "CTO", conversationCount: 2, createdAt: "a", updatedAt: "b", emails: ["grace@example.com"] }],
      truncated: false
    });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/v2/mailboxes", "/v3/conversations", "/v3/conversations/1001", "/v3/conversations/1001/threads", "/v3/customers"]);
    expect(requests[2]!.url.search).toBe("");
    expect(requests[3]!.url.search).toBe("");
    const empty = fakeFetch(() => ({ json: { page: { size: 50, totalElements: 0 } } }));
    expect(await run(tools({ fetch: empty.fetch }), "help_scout_list_mailboxes")).toEqual({ mailboxes: [], truncated: false });
  });

  it("list_conversations builds only its structured filters from checked values", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { conversations: [] } } }));
    const map = tools({ fetch });
    await run(map, "help_scout_list_conversations", {
      mailboxId: "11", status: "pending", tag: "vip customer_1-a", assignedId: 5, number: "42", modifiedSince: "2026-03-04T05:06:07Z"
    });
    const query = requests[0]!.url.searchParams;
    expect([...query.keys()].sort()).toEqual(["assignedId", "inboxId", "modifiedSince", "number", "status", "tag"]);
    expect(Object.fromEntries(query)).toEqual({
      inboxId: "11", status: "pending", tag: "vip customer_1-a", assignedId: "5", number: "42", modifiedSince: "2026-03-04T05:06:07Z"
    });
    await run(map, "help_scout_list_customers", { email: "grace@example.com", firstName: "Grace", lastName: "H", modifiedSince: "2026-03-04T05:06:07Z" });
    expect(Object.fromEntries(requests[1]!.url.searchParams)).toEqual({
      email: "grace@example.com", firstName: "Grace", lastName: "H", modifiedSince: "2026-03-04T05:06:07Z"
    });
    for (const input of [
      { status: "deleted" }, { modifiedSince: "2026-03-04" }, { modifiedSince: "2026-13-04T05:06:07Z" }, { modifiedSince: "2026-03-04T05:06:07+00:00" },
      { mailboxId: "0" }, { assignedId: "-1" }, { maxResults: 101 }, { maxResults: 0 }, { number: "1.5" }
    ]) {
      expect((await failure(run(map, "help_scout_list_conversations", input as JsonObject))).code, JSON.stringify(input)).toBe("invalid_input");
    }
    for (const input of [
      { email: "a@b@c" }, { email: "a@b.com,c@d.com" }, { email: "a b@c.com" }, { email: "a\"@c.com" }, { email: "nobody" },
      { firstName: "A,B" }, { firstName: "A\nB" }, { firstName: "" }, { lastName: "x".repeat(41) }, { modifiedSince: "yesterday" }
    ]) {
      expect((await failure(run(map, "help_scout_list_customers", input as JsonObject))).code, JSON.stringify(input)).toBe("invalid_input");
    }
    expect(requests).toHaveLength(2);
  });

  it("list_conversations refuses a tag holding a comma and never sends query or customFieldsByIds", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { conversations: [] } } }));
    const map = tools({ fetch });
    for (const tag of ["a,b", "a;b", "a|b", "", "x".repeat(65), "tag\n", "café", "a/b"]) {
      expect((await failure(run(map, "help_scout_list_conversations", { tag }))).code, tag).toBe("invalid_input");
    }
    expect(requests).toEqual([]);
    await run(map, "help_scout_list_conversations", { query: "(subject:x)", customFieldsByIds: "1:2", sortField: "modifiedAt", sortOrder: "asc", embed: "threads", status: "all" } as JsonObject);
    const keys = [...requests[0]!.url.searchParams.keys()];
    expect(keys).toEqual(["status"]);
    expect(requests[0]!.url.href).not.toMatch(/query|customFieldsByIds|sortField|sortOrder|embed/);
    const schema = JSON.stringify(map.get("help_scout_list_conversations")!.inputSchema);
    expect(schema).not.toMatch(/customFieldsByIds|sortField|"query"|"embed"/);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number, count: number, next: boolean): Reply => ({
      json: {
        _embedded: { conversations: Array.from({ length: count }, (_, i) => ({ id: n * 100 + i + 1, number: n * 100 + i + 1 })) },
        ...(next ? { _links: { next: { href: `${ORIGIN}/v3/conversations?cursor=abc${n + 1}&status=active` } } } : {})
      }
    });
    const walk = fakeFetch((request) => {
      const cursor = request.url.searchParams.get("cursor");
      if (cursor === null) return page(1, 2, true);
      if (cursor === "abc2") return page(2, 2, true);
      return page(3, 2, false);
    });
    const all = await run(tools({ fetch: walk.fetch }), "help_scout_list_conversations", { status: "active" }) as { conversations: JsonObject[]; truncated: boolean };
    expect(all.conversations.map((c) => c.id)).toEqual([101, 102, 201, 202, 301, 302]);
    expect(all.truncated).toBe(false);
    expect(walk.requests.map((r) => r.url.href)).toEqual([
      `${ORIGIN}/v3/conversations?status=active`, `${ORIGIN}/v3/conversations?cursor=abc2&status=active`, `${ORIGIN}/v3/conversations?cursor=abc3&status=active`
    ]);

    const byResults = fakeFetch((request) => request.url.searchParams.get("cursor") === null ? page(1, 2, true) : page(2, 2, true));
    const cut = await run(tools({ fetch: byResults.fetch }), "help_scout_list_conversations", { maxResults: 3 }) as { conversations: JsonObject[]; truncated: boolean };
    expect(cut.conversations.map((c) => c.id)).toEqual([101, 102, 201]);
    expect(cut.truncated).toBe(true);
    expect(byResults.requests).toHaveLength(2);

    const exact = fakeFetch(() => page(1, 2, false));
    const same = await run(tools({ fetch: exact.fetch }), "help_scout_list_conversations", { maxResults: 2 }) as { truncated: boolean };
    expect(same.truncated).toBe(false);

    const endless = fakeFetch(() => page(1, 1, true));
    const capped = await run(tools({ fetch: endless.fetch, maxPages: 3 }), "help_scout_list_conversations", { maxResults: 100 }) as { conversations: JsonObject[]; truncated: boolean };
    expect(endless.requests).toHaveLength(3);
    expect(capped.truncated).toBe(true);
    expect(capped.conversations).toHaveLength(3);

    const optionLimit = fakeFetch(() => page(1, 5, false));
    const lowered = await run(tools({ fetch: optionLimit.fetch, maxResults: 2 }), "help_scout_list_conversations") as { conversations: JsonObject[]; truncated: boolean };
    expect(lowered.conversations).toHaveLength(2);
    expect(lowered.truncated).toBe(true);
  });

  it("keeps whole records and the byte cap when a page is large", async () => {
    const big = fakeFetch(() => ({
      json: { _embedded: { threads: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, body: "z".repeat(4000) })) } }
    }));
    const result = await run(tools({ fetch: big.fetch }), "help_scout_list_threads", { conversationId: "1001", maxResults: 30 }) as { threads: JsonObject[]; truncated: boolean };
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65_536);
    expect(result.truncated).toBe(true);
    expect(result.threads.length).toBeLessThan(30);
    for (const thread of result.threads) expect(thread.body).toHaveLength(4000);
  });

  it("refuses a next page link on another origin", async () => {
    for (const href of [
      "https://attacker.example/v3/conversations?cursor=x", "http://api.helpscout.net/v3/conversations?cursor=x",
      "https://api.helpscout.net:8443/v3/conversations?cursor=x", "https://user@api.helpscout.net/v3/conversations?cursor=x",
      "https://api.helpscout.net.evil.example/v3/conversations?cursor=x", "https://api.helpscout.net/v3/customers?cursor=x",
      "https://api.helpscout.net/v2/conversations?cursor=x", "not a url", ""
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { conversations: [{ id: 1 }] }, _links: { next: { href } } } }));
      const error = await failure(run(tools({ fetch }), "help_scout_list_conversations"));
      expect(error, href).toMatchObject({ code: "invalid_response" });
      expect(requests, href).toHaveLength(1);
    }
    const mailboxes = fakeFetch(() => ({ json: { _embedded: { mailboxes: [] }, _links: { next: { href: `${ORIGIN}/v2/mailboxes?page=2` } } } }));
    await run(tools({ fetch: mailboxes.fetch, maxPages: 2 }), "help_scout_list_mailboxes");
    expect(mailboxes.requests.map((r) => r.url.search)).toEqual(["", "?page=2"]);
    const threads = fakeFetch(() => ({ json: { _embedded: { threads: [] }, _links: { next: { href: `${ORIGIN}/v3/conversations/2002/threads?page=2` } } } }));
    expect(await failure(run(tools({ fetch: threads.fetch }), "help_scout_list_threads", { conversationId: "1001" }))).toMatchObject({ code: "invalid_response" });
  });

  it("keeps the records of the last page used when its next link would not be followed", async () => {
    const page = { json: { _embedded: { conversations: [{ id: 1 }, { id: 2 }] }, _links: { next: { href: "https://attacker.example/v3/conversations?cursor=x" } } } };
    const byResults = fakeFetch(() => page);
    const full = await run(tools({ fetch: byResults.fetch }), "help_scout_list_conversations", { maxResults: 2 }) as { conversations: JsonObject[]; truncated: boolean };
    expect(full).toEqual({ conversations: [{ id: 1 }, { id: 2 }], truncated: true });
    expect(byResults.requests).toHaveLength(1);
    const byPages = fakeFetch(() => page);
    const capped = await run(tools({ fetch: byPages.fetch, maxPages: 1 }), "help_scout_list_conversations") as { conversations: JsonObject[]; truncated: boolean };
    expect(capped).toEqual({ conversations: [{ id: 1 }, { id: 2 }], truncated: true });
    expect(byPages.requests).toHaveLength(1);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "POST" ? { status: 201, headers: { "Resource-Id": "777" } } : { status: 204 });
    const map = tools({ fetch });
    expect(await run(map, "help_scout_reply_conversation", { conversationId: "1001", customerId: "9", text: "Hello", status: "pending", draft: false }))
      .toEqual({ threadId: "777" });
    expect(await run(map, "help_scout_reply_conversation", { conversationId: "1001", customerId: 9, text: "Hello" })).toEqual({ threadId: "777" });
    expect(await run(map, "help_scout_add_note", { conversationId: "1001", text: "Internal", status: "closed" })).toEqual({ threadId: "777" });
    expect(await run(map, "help_scout_add_note", { conversationId: "1001", text: "Internal" })).toEqual({ threadId: "777" });
    expect(await run(map, "help_scout_update_conversation", { conversationId: "1001", status: "closed" })).toEqual({ conversationId: "1001", updated: true });
    expect(await run(map, "help_scout_update_conversation", { conversationId: "1001", assigneeId: "5" })).toEqual({ conversationId: "1001", updated: true });
    expect(await run(map, "help_scout_update_conversation", { conversationId: "1001", unassign: true })).toEqual({ conversationId: "1001", updated: true });
    expect(await run(map, "help_scout_delete_conversation", { conversationId: "1001" })).toEqual({ conversationId: "1001", deleted: true });
    expect(requests.map((r) => [r.method, r.url.pathname, r.body])).toEqual([
      ["POST", "/v2/conversations/1001/reply", { customer: { id: 9 }, text: "Hello", status: "pending", draft: false }],
      ["POST", "/v2/conversations/1001/reply", { customer: { id: 9 }, text: "Hello" }],
      ["POST", "/v2/conversations/1001/notes", { text: "Internal", status: "closed" }],
      ["POST", "/v2/conversations/1001/notes", { text: "Internal" }],
      ["PATCH", "/v2/conversations/1001", { op: "replace", path: "/status", value: "closed" }],
      ["PATCH", "/v2/conversations/1001", { op: "replace", path: "/assignTo", value: 5 }],
      ["PATCH", "/v2/conversations/1001", { op: "remove", path: "/assignTo" }],
      ["DELETE", "/v2/conversations/1001", undefined]
    ]);
    expect(typeof (requests[0]!.body as { customer: { id: unknown } }).customer.id).toBe("number");
    for (const r of requests) expect(r.url.search).toBe("");
    // Without a usable Resource-Id the call still reports success, without inventing an id.
    const bare = fakeFetch(() => ({ status: 201, headers: { "Resource-Id": "../x" } }));
    expect(await run(tools({ fetch: bare.fetch }), "help_scout_add_note", { conversationId: "1", text: "n" })).toEqual({ created: true });
  });

  it("update_conversation sends exactly one JSON-patch op and refuses zero or two changes without calling Help Scout", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const map = tools({ fetch });
    for (const input of [
      { conversationId: "1" },
      { conversationId: "1", status: "closed", assigneeId: "5" },
      { conversationId: "1", status: "closed", unassign: true },
      { conversationId: "1", assigneeId: "5", unassign: true },
      { conversationId: "1", status: "closed", assigneeId: "5", unassign: true },
      { conversationId: "1", unassign: false },
      { conversationId: "1", status: "imported" },
      { conversationId: "1", status: "spam" },
      { conversationId: "1", assigneeId: "0" },
      { conversationId: "1", assigneeId: "-5" }
    ]) {
      expect((await failure(run(map, "help_scout_update_conversation", input as JsonObject))).code, JSON.stringify(input)).toBe("invalid_input");
    }
    expect(requests).toEqual([]);
    await run(map, "help_scout_update_conversation", { conversationId: "1", status: "active", subject: "x", mailboxId: 3, draft: true } as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({ op: "replace", path: "/status", value: "active" });
  });

  it("update_conversation reads unassign false as no change and refuses an unassign that is not a boolean", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204 }));
    const map = tools({ fetch });
    expect(await run(map, "help_scout_update_conversation", { conversationId: "1", status: "closed", unassign: false })).toEqual({ conversationId: "1", updated: true });
    expect(await run(map, "help_scout_update_conversation", { conversationId: "1", assigneeId: "5", unassign: false })).toEqual({ conversationId: "1", updated: true });
    expect(requests.map((r) => r.body)).toEqual([{ op: "replace", path: "/status", value: "closed" }, { op: "replace", path: "/assignTo", value: 5 }]);
    for (const unassign of ["true", 1, null]) {
      expect((await failure(run(map, "help_scout_update_conversation", { conversationId: "1", unassign } as JsonObject))).code, String(unassign)).toBe("invalid_input");
    }
    expect(requests).toHaveLength(2);
  });

  it("refuses an id or name that could change the request path, without calling Help Scout", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["", "0", "01", "-1", "+1", "1 ", " 1", "1.5", "1e3", "12/../34", "1/threads", "1%2F2", "1?x=y", "1#x", "1\n", "a1", "١٢٣", "9".repeat(16), "1".repeat(100)];
    for (const conversationId of bad) {
      for (const name of ["help_scout_get_conversation", "help_scout_list_threads", "help_scout_delete_conversation"] as const) {
        expect((await failure(run(map, name, { conversationId }))).code, `${name} ${JSON.stringify(conversationId)}`).toBe("invalid_input");
      }
      expect((await failure(run(map, "help_scout_add_note", { conversationId, text: "n" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "help_scout_reply_conversation", { conversationId, customerId: "9", text: "n" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "help_scout_reply_conversation", { conversationId: "1", customerId: conversationId, text: "n" }))).code).toBe("invalid_input");
    }
    for (const conversationId of [1.5, -1, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, null, true, {}, []] as unknown[]) {
      expect((await failure(run(map, "help_scout_get_conversation", { conversationId } as JsonObject))).code).toBe("invalid_input");
    }
    for (const text of ["", "x".repeat(20_001), 5, null] as unknown[]) {
      expect((await failure(run(map, "help_scout_add_note", { conversationId: "1", text } as JsonObject))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "help_scout_reply_conversation", { conversationId: "1", customerId: "9", text: "n", status: "spam" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "help_scout_reply_conversation", { conversationId: "1", customerId: "9", text: "n", draft: "yes" } as JsonObject))).code).toBe("invalid_input");
    expect(requests).toEqual([]);
    // A valid call reaches the fake, and fields the tool does not offer are not sent.
    await run(map, "help_scout_add_note", { conversationId: "1", text: "n", status: "active", imported: true, user: 3 } as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({ text: "n", status: "active" });
    await run(map, "help_scout_get_conversation", { conversationId: 999_999_999_999_999 });
    expect(requests[1]!.url.pathname).toBe("/v3/conversations/999999999999999");
  });
});

describe("errors", () => {
  const about = (fragment: string, host = "developer.helpscout.net", path = "/mailbox-api/overview/errors", scheme = "https") =>
    `${scheme}://${host}${path}${fragment === "" ? "" : `#${fragment}`}`;
  const errorBody = (href: string | undefined) => ({
    logRef: "log-secret", message: "Validation failed for token fixture-help-scout-token",
    _embedded: { errors: [{ path: "text", message: "secret message", rejectedValue: "secret value", source: "JSON", _links: { about: { href } } }] },
    _links: { about: { href: "https://developer.helpscout.net/mailbox-api/overview/errors" } }
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string | undefined, string, string | undefined]> = [
      [400, about("NotEmpty"), "http_error", "NotEmpty"],
      [400, about("EnumValue", "developer.helpscout.com", "/mailbox-api/overview/errors/", "http"), "http_error", "EnumValue"],
      [401, about("Unauthorized-1"), "unauthorized", "Unauthorized-1"],
      [403, undefined, "forbidden", undefined],
      [404, about("x"), "not_found", "x"],
      [429, about("TooMany"), "rate_limited", "TooMany"],
      [500, undefined, "http_error", undefined],
      [412, undefined, "http_error", undefined],
      [400, about(""), "http_error", undefined],
      [400, about("bad_frag"), "http_error", undefined],
      [400, about("a".repeat(65)), "http_error", undefined],
      [400, about("NotEmpty", "developer.helpscout.net.evil.example"), "http_error", undefined],
      [400, about("NotEmpty", "evil.example"), "http_error", undefined],
      [400, about("NotEmpty", "developer.helpscout.net", "/mailbox-api/overview/errors/extra"), "http_error", undefined],
      [400, about("NotEmpty", "developer.helpscout.net", "/other"), "http_error", undefined],
      [400, `${about("")}?a=b#NotEmpty`, "http_error", undefined],
      [400, about("NotEmpty", "developer.helpscout.net", "/mailbox-api/overview/errors", "ftp"), "http_error", undefined],
      [400, "javascript:alert(1)", "http_error", undefined]
    ];
    for (const [status, href, code, vendor] of cases) {
      const { fetch, requests } = fakeFetch(() => ({ status, json: errorBody(href) }));
      const error = await failure(run(tools({ fetch }), "help_scout_list_conversations", { tag: "private tag", status: "active" }));
      expect(error, `${status} ${href}`).toMatchObject({ code, status });
      expect(error.helpScoutCode, `${status} ${href}`).toBe(vendor);
      expect(error.message).toBe(`Help Scout help_scout_list_conversations failed: HTTP ${status}${vendor === undefined ? "" : ` (${vendor})`}.`);
      for (const secret of [TOKEN, "secret", "log-secret", "private tag", "Validation", "text"]) expect(error.message).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      expect(requests).toHaveLength(1);
    }
    // The documentation link is parsed, never fetched.
    const { fetch, requests } = fakeFetch(() => ({ status: 400, json: errorBody(about("NotEmpty")) }));
    await failure(run(tools({ fetch }), "help_scout_add_note", { conversationId: "1", text: "n" }));
    expect(requests).toHaveLength(1);
    const notJson = fakeFetch(() => ({ status: 502, text: "<html>secret page</html>" }));
    const html = await failure(run(tools({ fetch: notJson.fetch }), "help_scout_list_mailboxes"));
    expect(html).toMatchObject({ code: "http_error", status: 502 });
    expect(html.message).not.toContain("secret");
    const garbled = fakeFetch(() => ({ status: 200, text: "not json" }));
    expect(await failure(run(tools({ fetch: garbled.fetch }), "help_scout_list_mailboxes"))).toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ status: 200, json: { _embedded: { mailboxes: "nope" } } }));
    expect(await failure(run(tools({ fetch: wrongShape.fetch }), "help_scout_list_mailboxes"))).toMatchObject({ code: "invalid_response" });
    const thrown = tools({ fetch: async () => { throw new Error(`socket closed for ${TOKEN}`); } });
    const network = await failure(run(thrown, "help_scout_list_mailboxes"));
    expect(network.code).toBe("http_error");
    expect(network.message).not.toContain(TOKEN);
  });

  it("a merged conversation's 301 surfaces as a status and its Location is never followed", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 301, headers: { Location: "https://attacker.example/v3/conversations/2" }, text: "" }));
    const error = await failure(run(tools({ fetch }), "help_scout_get_conversation", { conversationId: "1001" }));
    expect(error).toMatchObject({ code: "http_error", status: 301 });
    expect(error.message).not.toContain("attacker");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.redirect).toBe("manual");
    const notFound = fakeFetch(() => ({ status: 404 }));
    expect(await failure(run(tools({ fetch: notFound.fetch }), "help_scout_add_note", { conversationId: "1001", text: "n" }))).toMatchObject({ code: "not_found", status: 404 });
    const locked = fakeFetch(() => ({ status: 412 }));
    expect(await failure(run(tools({ fetch: locked.fetch }), "help_scout_update_conversation", { conversationId: "1001", status: "closed" }))).toMatchObject({ status: 412 });
  });
});

describe("approval", () => {
  function noteModel() {
    return scriptedModel({ id: "help-scout-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "help_scout_reply_conversation", arguments: { conversationId: "1001", customerId: "9", text: "Hello", status: "pending" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Help Scout is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, headers: { "Resource-Id": "5" } }));
    const model = noteModel();
    const output = await runAgent({ name: "Support", model: model.id, tools: helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch }) }, "Reply to conversation 1001.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "help_scout_reply_conversation", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the reply's critical risk, and calls Help Scout only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, headers: { "Resource-Id": "5" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = noteModel();
    const denied = await runAgent({ name: "Support", model: model.id, tools: helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch }) }, "Reply to conversation 1001.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "help_scout_reply_conversation", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = noteModel();
    const approved = await runAgent({ name: "Support", model: model.id, tools: helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch }) }, "Reply to conversation 1001.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { threadId: "5" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _embedded: { mailboxes: [{ id: 11, name: "Support" }] } } }));
    const model = scriptedModel({ id: "help-scout-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "help_scout_list_mailboxes", arguments: {} }] },
      "Listed."
    ] });
    const output = await runAgent({ name: "Support", model: model.id, tools: helpScout.createHelpScoutTools({ accessToken: TOKEN, fetch, readOnly: true }) }, "Which mailboxes?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { mailboxes: [{ id: 11, name: "Support" }] } });
    expect(requests).toHaveLength(1);
  });
});
